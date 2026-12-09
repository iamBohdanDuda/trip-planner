import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '../config/env';
import {
  buildAirbnbSearchLink,
  buildBookingComSearchLink,
  IsoDateSchema,
} from '../links/deep-link-builders';
import { deterministicLink, type VerifiedLink } from '../links/link-verifier';
import { VerifiedLinkSchema } from '../schemas/trip';
import { getCachedJson, setCachedJson } from '../storage/cache';
import { geocodeCity } from './geo-weather-fx';

const FETCH_TIMEOUT_MS = 6_500;
const STAY_TTL_MS = 6 * 60 * 60 * 1000;

const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
};

const StayOptionSchema = z.object({
  name: z.string(),
  area: z.string().nullable(),
  nightlyCents: z.number().int().nonnegative().nullable(),
  totalCents: z.number().int().nonnegative().nullable(),
  rating: z.number().nullable(),
  source: z.enum(['serpapi', 'geoapify']),
});

const StaySearchOutputSchema = z.object({
  source: z.enum(['serpapi', 'geoapify', 'cache', 'deterministic_fallback']),
  options: z.array(StayOptionSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

type StayOption = z.infer<typeof StayOptionSchema>;
type StaySearchOutput = z.infer<typeof StaySearchOutputSchema>;
type StayCachePayload = Pick<StaySearchOutput, 'options' | 'verifiedLinks'>;

type SerpApiHotelProperty = {
  name?: string;
  overall_rating?: number;
  rate_per_night?: { lowest?: string | number; extracted_lowest?: number };
  total_rate?: { lowest?: string | number; extracted_lowest?: number };
  nearby_places?: Array<{ name?: string }>;
};

type SerpApiHotelsResponse = {
  error?: string;
  properties?: SerpApiHotelProperty[];
};

type GeoapifyPlacesResponse = {
  features?: Array<{
    properties?: { name?: string; address_line2?: string };
  }>;
};

const parseMoneyToCents = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value * 100);
  if (typeof value !== 'string') return null;
  const match = value.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  return match ? Math.round(Number(match[0]) * 100) : null;
};

export const stayCacheKey = (p: {
  city: string;
  checkin: string;
  checkout: string;
  adults: number;
  children: number;
  stayType: string;
  currency: string;
}): string =>
  `stay:${p.city}:${p.checkin}:${p.checkout}:${p.adults}:${p.children}:${p.stayType}:${p.currency}`;

const toStayOptions = (data: SerpApiHotelsResponse): StayOption[] =>
  (data.properties ?? [])
    .flatMap((property) => {
      if (!property.name) return [];
      const area =
        property.nearby_places
          ?.map((place) => place.name)
          .filter((name): name is string => Boolean(name))
          .slice(0, 2)
          .join(', ') || null;

      return [
        {
          name: property.name,
          area,
          nightlyCents:
            property.rate_per_night?.extracted_lowest ??
            parseMoneyToCents(property.rate_per_night?.lowest),
          totalCents:
            property.total_rate?.extracted_lowest ??
            parseMoneyToCents(property.total_rate?.lowest),
          rating: property.overall_rating ?? null,
          source: 'serpapi' as const,
        },
      ];
    })
    .slice(0, 8);

const buildVerifiedLinks = (input: {
  city: string;
  checkin: string;
  checkout: string;
  adults: number;
  children: number;
  stayType: 'apartment' | 'hotel' | 'either';
  currency: string;
}): VerifiedLink[] => [
  deterministicLink({
    label: input.stayType === 'apartment' ? 'Booking.com apartments' : 'Booking.com stays',
    url: buildBookingComSearchLink(input),
    category: 'stay',
    provider: 'Booking.com',
  }),
  deterministicLink({
    label: 'Airbnb stays',
    url: buildAirbnbSearchLink({
      citySlug: input.city,
      checkin: input.checkin,
      checkout: input.checkout,
      adults: input.adults,
      children: input.children,
    }),
    category: 'stay',
    provider: 'Airbnb',
  }),
];

export const staySearchTool = createTool({
  id: 'search-stays',
  description:
    'Search live Google Hotels rates through SerpApi (6h cache), with Geoapify accommodation fallback and deterministic Booking.com/Airbnb deep links.',
  inputSchema: z
    .object({
      city: z.string().min(2).max(120),
      checkin: IsoDateSchema,
      checkout: IsoDateSchema,
      adults: z.number().int().min(1).max(9).default(2),
      children: z.number().int().min(0).max(8).default(0),
      stayType: z.enum(['apartment', 'hotel', 'either']).default('either'),
      currency: z.string().regex(/^[A-Z]{3}$/).default('EUR'),
      bypassCache: z.boolean().optional(),
    })
    .refine((value) => value.checkout > value.checkin, {
      message: 'checkout must be after checkin',
      path: ['checkout'],
    }),
  outputSchema: StaySearchOutputSchema,
  execute: async (input): Promise<StaySearchOutput> => {
    const cacheKey = stayCacheKey(input);
    const cached = input.bypassCache
      ? null
      : await getCachedJson<StayCachePayload>(cacheKey).catch(() => null);
    if (cached) return { ...cached, source: 'cache' };

    const verifiedLinks = buildVerifiedLinks(input);

    // shortcut: LiteAPI sandbox search belongs to the Phase 4 adapter; this tool covers
    // SerpApi + Geoapify + deterministic links.
    if (env.SERPAPI_API_KEY) {
      try {        const url = new URL('https://serpapi.com/search.json');
        url.searchParams.set('engine', 'google_hotels');
        url.searchParams.set('q', input.city);
        url.searchParams.set('check_in_date', input.checkin);
        url.searchParams.set('check_out_date', input.checkout);
        url.searchParams.set('adults', String(input.adults));
        url.searchParams.set('children', String(input.children));
        url.searchParams.set('currency', input.currency);
        url.searchParams.set('hl', 'en');
        url.searchParams.set('api_key', env.SERPAPI_API_KEY);

        const data = await fetchJson<SerpApiHotelsResponse>(url.toString());
        if (data.error) throw new Error(data.error);

        const options = toStayOptions(data);
        const payload: StayCachePayload = { options, verifiedLinks };
        await setCachedJson(cacheKey, 'serpapi', payload, STAY_TTL_MS).catch(() => undefined);
        return { source: 'serpapi', ...payload };
      } catch {
        // Fall through to the Geoapify accommodation fallback.
      }
    }

    if (env.GEOAPIFY_API_KEY) {
      try {
        const geocode = await geocodeCity(input.city);
        if (geocode) {
          const url = new URL('https://api.geoapify.com/v2/places');
          url.searchParams.set(
            'categories',
            input.stayType === 'apartment'
              ? 'accommodation.apartment'
              : 'accommodation.hotel,accommodation.apartment',
          );
          url.searchParams.set('filter', `circle:${geocode.lon},${geocode.lat},5000`);
          url.searchParams.set('limit', '5');
          url.searchParams.set('apiKey', env.GEOAPIFY_API_KEY);

          const data = await fetchJson<GeoapifyPlacesResponse>(url.toString());
          const options = (data.features ?? []).flatMap((feature) => {
            const name = feature.properties?.name;
            if (!name) return [];
            return [
              {
                name,
                area: feature.properties?.address_line2 ?? null,
                nightlyCents: null,
                totalCents: null,
                rating: null,
                source: 'geoapify' as const,
              },
            ];
          });
          if (options.length > 0) return { source: 'geoapify', options, verifiedLinks };
        }
      } catch {
        // Fall through to deterministic links only.
      }
    }

    return { source: 'deterministic_fallback', options: [], verifiedLinks };
  },
});
