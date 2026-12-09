import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '../config/env';
import {
  buildGoogleFlightsLink,
  IataSchema,
  IsoDateSchema,
} from '../links/deep-link-builders';
import { deterministicLink, type VerifiedLink } from '../links/link-verifier';
import { VerifiedLinkSchema } from '../schemas/trip';
import { getCachedJson, setCachedJson } from '../storage/cache';

const FETCH_TIMEOUT_MS = 6_500;
const FLIGHT_TTL_MS = 6 * 60 * 60 * 1000;

const CabinClassSchema = z.enum(['economy', 'premium_economy', 'business', 'first']);
type CabinClass = z.infer<typeof CabinClassSchema>;

const TRAVEL_CLASS: Record<CabinClass, string> = {
  economy: '1',
  premium_economy: '2',
  business: '3',
  first: '4',
};

const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
};

const FlightOfferSchema = z.object({
  offerId: z.string(),
  airline: z.string(),
  flightNumber: z.string(),
  priceCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
  stops: z.number().int().nonnegative(),
  durationMinutes: z.number().int().nonnegative(),
  departTime: z.string(),
  arriveTime: z.string(),
});

const FlightSearchOutputSchema = z.object({
  source: z.enum(['serpapi', 'cache', 'deterministic_fallback']),
  offers: z.array(FlightOfferSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

type FlightOffer = z.infer<typeof FlightOfferSchema>;
type FlightSearchOutput = z.infer<typeof FlightSearchOutputSchema>;
type FlightCachePayload = Pick<FlightSearchOutput, 'offers' | 'verifiedLinks'>;

type SerpApiFlightGroup = {
  price?: number;
  total_duration?: number;
  flights?: Array<{
    airline?: string;
    flight_number?: string;
    departure_airport?: { id?: string; time?: string };
    arrival_airport?: { id?: string; time?: string };
  }>;
};

type SerpApiFlightsResponse = {
  error?: string;
  best_flights?: SerpApiFlightGroup[];
  other_flights?: SerpApiFlightGroup[];
};

export const flightCacheKey = (p: {
  originIata: string;
  destIata: string;
  departDate: string;
  returnDate: string;
  adults: number;
  cabinClass: CabinClass;
  currency: string;
}): string =>
  `flight:${p.originIata}:${p.destIata}:${p.departDate}:${p.returnDate}:${p.adults}:${p.cabinClass}:${p.currency}`;

const toOffers = (data: SerpApiFlightsResponse, currency: string): FlightOffer[] => {
  const groups = [...(data.best_flights ?? []), ...(data.other_flights ?? [])];

  return groups
    .flatMap((group, index) => {
      const legs = group.flights ?? [];
      const first = legs[0];
      const last = legs[legs.length - 1];
      if (typeof group.price !== 'number' || !first) return [];

      return [
        {
          offerId: `serpapi-flight-${index}`,
          airline: first.airline ?? 'Unknown',
          flightNumber: first.flight_number ?? '',
          priceCents: Math.round(group.price * 100),
          currency,
          stops: Math.max(0, legs.length - 1),
          durationMinutes: group.total_duration ?? 0,
          departTime: first.departure_airport?.time ?? '',
          arriveTime: last?.arrival_airport?.time ?? '',
        },
      ];
    })
    .slice(0, 8);
};

const buildVerifiedLinks = (input: {
  originIata: string;
  destIata: string;
  departDate: string;
  returnDate: string;
  adults: number;
  currency: string;
}): VerifiedLink[] => [
  deterministicLink({
    label: `Google Flights ${input.originIata} → ${input.destIata}`,
    url: buildGoogleFlightsLink(input),
    category: 'flight',
    provider: 'Google Flights',
  }),
];

export const flightSearchTool = createTool({
  id: 'search-flights',
  description:
    'Search live Google Flights fares through SerpApi (6h cache), with deterministic Google Flights deep links when SerpApi is missing or exhausted.',
  inputSchema: z.object({
    originIata: IataSchema,
    destIata: IataSchema,
    departDate: IsoDateSchema,
    returnDate: IsoDateSchema,
    adults: z.number().int().min(1).max(9).default(1),
    currency: z.string().regex(/^[A-Z]{3}$/).default('EUR'),
    cabinClass: CabinClassSchema.default('economy'),
    bypassCache: z.boolean().optional(),
  }),
  outputSchema: FlightSearchOutputSchema,
  execute: async (input): Promise<FlightSearchOutput> => {
    const cacheKey = flightCacheKey(input);
    const cached = input.bypassCache
      ? null
      : await getCachedJson<FlightCachePayload>(cacheKey).catch(() => null);
    if (cached) return { ...cached, source: 'cache' };

    const verifiedLinks = buildVerifiedLinks(input);
    if (!env.SERPAPI_API_KEY) {
      return { source: 'deterministic_fallback', offers: [], verifiedLinks };
    }

    try {
      const url = new URL('https://serpapi.com/search.json');
      url.searchParams.set('engine', 'google_flights');
      url.searchParams.set('departure_id', input.originIata);
      url.searchParams.set('arrival_id', input.destIata);
      url.searchParams.set('outbound_date', input.departDate);
      url.searchParams.set('return_date', input.returnDate);
      url.searchParams.set('adults', String(input.adults));
      url.searchParams.set('currency', input.currency);
      url.searchParams.set('travel_class', TRAVEL_CLASS[input.cabinClass]);
      url.searchParams.set('type', '1');
      url.searchParams.set('hl', 'en');
      url.searchParams.set('api_key', env.SERPAPI_API_KEY);

      const data = await fetchJson<SerpApiFlightsResponse>(url.toString());
      if (data.error) throw new Error(data.error);

      const offers = toOffers(data, input.currency);
      const payload: FlightCachePayload = { offers, verifiedLinks };
      await setCachedJson(cacheKey, 'serpapi', payload, FLIGHT_TTL_MS).catch(() => undefined);
      return { source: 'serpapi', ...payload };
    } catch {
      return { source: 'deterministic_fallback', offers: [], verifiedLinks };
    }
  },
});
