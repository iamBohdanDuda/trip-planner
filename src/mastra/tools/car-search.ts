import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '../config/env';
import {
  buildDiscoverCarsLink,
  buildKayakCarsLink,
  IataSchema,
  IsoDateSchema,
} from '../links/deep-link-builders';
import { deterministicLink, type VerifiedLink } from '../links/link-verifier';
import { VerifiedLinkSchema } from '../schemas/trip';
import { getCachedJson, setCachedJson } from '../storage/cache';
import { geocodeCity } from './geo-weather-fx';

const FETCH_TIMEOUT_MS = 6_500;
const CAR_TTL_MS = 12 * 60 * 60 * 1000;

const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
};

const CarAgencySchema = z.object({
  name: z.string(),
  address: z.string().nullable(),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
});

const CarSearchOutputSchema = z.object({
  source: z.enum(['geoapify', 'cache', 'deterministic_fallback']),
  agencies: z.array(CarAgencySchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

type CarAgency = z.infer<typeof CarAgencySchema>;
type CarSearchOutput = z.infer<typeof CarSearchOutputSchema>;
type CarCachePayload = Pick<CarSearchOutput, 'agencies' | 'verifiedLinks'>;

type GeoapifyPlacesResponse = {
  features?: Array<{
    properties?: {
      name?: string;
      address_line2?: string;
      lat?: number;
      lon?: number;
    };
  }>;
};

export const carCacheKey = (p: {
  pickupIata: string;
  pickupDate: string;
  dropoffDate: string;
}): string => `car:${p.pickupIata}:${p.pickupDate}:${p.dropoffDate}`;

const buildVerifiedLinks = (input: {
  pickupIata: string;
  pickupDate: string;
  dropoffDate: string;
}): VerifiedLink[] => [
  deterministicLink({
    label: `Kayak cars at ${input.pickupIata}`,
    url: buildKayakCarsLink(input),
    category: 'car',
    provider: 'Kayak',
  }),
  deterministicLink({
    label: `DiscoverCars at ${input.pickupIata}`,
    url: buildDiscoverCarsLink(input),
    category: 'car',
    provider: 'DiscoverCars',
  }),
];

export const carSearchTool = createTool({
  id: 'search-cars',
  description:
    'Find Geoapify rental agencies near the pickup point (12h cache) and always return deterministic Kayak Cars and DiscoverCars deep links. No live booking API exists in v1.',
  inputSchema: z
    .object({
      pickupIata: IataSchema,
      pickupDate: IsoDateSchema,
      dropoffDate: IsoDateSchema,
      pickupLat: z.number().min(-90).max(90).optional(),
      pickupLon: z.number().min(-180).max(180).optional(),
    })
    .refine((value) => value.dropoffDate > value.pickupDate, {
      message: 'dropoffDate must be after pickupDate',
      path: ['dropoffDate'],
    }),
  outputSchema: CarSearchOutputSchema,
  execute: async (input): Promise<CarSearchOutput> => {
    const cacheKey = carCacheKey(input);
    const cached = await getCachedJson<CarCachePayload>(cacheKey).catch(() => null);
    if (cached) return { ...cached, source: 'cache' };

    const verifiedLinks = buildVerifiedLinks(input);
    // shortcut: Geoapify agencies only; add a Tavily/SerpApi agency fallback if
    // Geoapify's 3,000 credits/day coverage is insufficient.
    if (!env.GEOAPIFY_API_KEY) {
      return { source: 'deterministic_fallback', agencies: [], verifiedLinks };
    }

    try {
      let lat = input.pickupLat;
      let lon = input.pickupLon;
      if (lat === undefined || lon === undefined) {
        const geocode = await geocodeCity(`${input.pickupIata} airport`);
        lat = geocode?.lat;
        lon = geocode?.lon;
      }
      if (lat === undefined || lon === undefined) throw new Error('Missing pickup coordinates');

      const url = new URL('https://api.geoapify.com/v2/places');
      url.searchParams.set('categories', 'service.vehicle.rental');
      url.searchParams.set('filter', `circle:${lon},${lat},5000`);
      url.searchParams.set('limit', '8');
      url.searchParams.set('apiKey', env.GEOAPIFY_API_KEY);

      const data = await fetchJson<GeoapifyPlacesResponse>(url.toString());
      const agencies = (data.features ?? []).flatMap((feature) => {
        const name = feature.properties?.name;
        if (!name) return [];
        return [
          {
            name,
            address: feature.properties?.address_line2 ?? null,
            lat: feature.properties?.lat ?? null,
            lon: feature.properties?.lon ?? null,
          },
        ];
      });

      const payload: CarCachePayload = { agencies, verifiedLinks };
      await setCachedJson(cacheKey, 'geoapify', payload, CAR_TTL_MS).catch(() => undefined);
      return { source: 'geoapify', ...payload };
    } catch {
      return { source: 'deterministic_fallback', agencies: [], verifiedLinks };
    }
  },
});
