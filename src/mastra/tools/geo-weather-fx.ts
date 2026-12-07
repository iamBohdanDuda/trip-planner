import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '../config/env';
import { IsoDateSchema } from '../links/deep-link-builders';
import { VerifiedLinkSchema } from '../schemas/trip';
import { getCachedJson, setCachedJson } from '../storage/cache';

const FETCH_TIMEOUT_MS = 6_500;
const WEATHER_TTL_MS = 3 * 60 * 60 * 1000;
const FX_TTL_MS = 12 * 60 * 60 * 1000;
const FORECAST_WINDOW_MS = 16 * 86_400_000;

const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
};

export type GeocodeResult = {
  lat: number;
  lon: number;
  countryCode: string;
  formatted: string;
  source: 'geoapify' | 'osm';
};

type GeoapifyGeocodeResponse = {
  results?: Array<{
    lat?: number;
    lon?: number;
    country_code?: string;
    formatted?: string;
  }>;
};

type NominatimResult = {
  lat?: string;
  lon?: string;
  country_code?: string;
  display_name?: string;
};

/** Geoapify geocoding with a keyless OpenStreetMap/Nominatim fallback. */
export const geocodeCity = async (query: string): Promise<GeocodeResult | null> => {
  if (env.GEOAPIFY_API_KEY) {
    try {
      const url = new URL('https://api.geoapify.com/v1/geocode/search');
      url.searchParams.set('text', query);
      url.searchParams.set('format', 'json');
      url.searchParams.set('limit', '1');
      url.searchParams.set('apiKey', env.GEOAPIFY_API_KEY);
      const data = await fetchJson<GeoapifyGeocodeResponse>(url.toString());
      const hit = data.results?.[0];
      if (hit && typeof hit.lat === 'number' && typeof hit.lon === 'number') {
        return {
          lat: hit.lat,
          lon: hit.lon,
          countryCode: hit.country_code ?? '',
          formatted: hit.formatted ?? query,
          source: 'geoapify',
        };
      }
    } catch {
      // Fall through to the keyless OSM geocoder.
    }
  }

  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    const data = await fetchJson<NominatimResult[]>(url.toString(), {
      headers: { 'user-agent': 'trip-planner/0.1 (OSM geocoding fallback)' },
    });
    const hit = data[0];
    if (hit?.lat && hit.lon) {
      return {
        lat: Number(hit.lat),
        lon: Number(hit.lon),
        countryCode: hit.country_code ?? '',
        formatted: hit.display_name ?? query,
        source: 'osm',
      };
    }
  } catch {
    // No geocoder available.
  }

  return null;
};

export const geocodeTool = createTool({
  id: 'geocode-destination',
  description:
    'Geocode a city or place name to coordinates and country code. Uses Geoapify, falling back to OpenStreetMap Nominatim.',
  inputSchema: z.object({ query: z.string().min(2).max(200) }),
  outputSchema: z.object({
    lat: z.number(),
    lon: z.number(),
    countryCode: z.string(),
    formatted: z.string(),
    source: z.enum(['geoapify', 'osm']),
    verifiedLinks: z.array(VerifiedLinkSchema),
  }),
  execute: async ({ query }) => {
    const result = await geocodeCity(query);
    if (!result) throw new Error(`Could not geocode "${query}"`);
    return { ...result, verifiedLinks: [] };
  },
});

export const weatherCacheKey = (p: {
  lat: number;
  lon: number;
  startDate: string;
  endDate: string;
}): string => `wx:${p.lat.toFixed(2)}:${p.lon.toFixed(2)}:${p.startDate}:${p.endDate}`;

type OpenMeteoDaily = {
  time?: string[];
  temperature_2m_max?: number[];
  temperature_2m_min?: number[];
  precipitation_probability_max?: number[];
  precipitation_sum?: number[];
  weather_code?: number[];
};

type OpenMeteoResponse = { daily?: OpenMeteoDaily };

type WeatherDay = {
  date: string;
  tempMaxC: number | null;
  tempMinC: number | null;
  precipitationProbabilityMax: number | null;
  precipitationSumMm: number | null;
  weatherCode: number | null;
};

const toWeatherDays = (daily: OpenMeteoDaily | undefined): WeatherDay[] =>
  (daily?.time ?? []).map((date, index) => ({
    date,
    tempMaxC: daily?.temperature_2m_max?.[index] ?? null,
    tempMinC: daily?.temperature_2m_min?.[index] ?? null,
    precipitationProbabilityMax: daily?.precipitation_probability_max?.[index] ?? null,
    precipitationSumMm: daily?.precipitation_sum?.[index] ?? null,
    weatherCode: daily?.weather_code?.[index] ?? null,
  }));

const isForecastWindow = (startDate: string): boolean => {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const now = new Date(Date.now());
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return startMs >= todayMs && startMs <= Date.now() + FORECAST_WINDOW_MS;
};

const shiftYearBack = (date: string): string => {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year! - 1, month! - 1, day!)).toISOString().slice(0, 10);
};

export const weatherTool = createTool({
  id: 'get-weather',
  description:
    'Fetch an Open-Meteo forecast for imminent trips or prior-year climate normals for distant dates. No API key required.',
  inputSchema: z
    .object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
      startDate: IsoDateSchema,
      endDate: IsoDateSchema,
    })
    .refine((value) => value.endDate >= value.startDate, {
      message: 'endDate must be on or after startDate',
      path: ['endDate'],
    }),
  outputSchema: z.object({
    source: z.enum(['forecast', 'climate-normals', 'cache', 'unavailable']),
    daily: z.array(
      z.object({
        date: z.string(),
        tempMaxC: z.number().nullable(),
        tempMinC: z.number().nullable(),
        precipitationProbabilityMax: z.number().nullable(),
        precipitationSumMm: z.number().nullable(),
        weatherCode: z.number().nullable(),
      }),
    ),
    verifiedLinks: z.array(VerifiedLinkSchema),
  }),
  execute: async (input) => {
    const cacheKey = weatherCacheKey(input);
    const cached = await getCachedJson<{
      source: 'forecast' | 'climate-normals';
      daily: WeatherDay[];
    }>(cacheKey).catch(() => null);
    if (cached) return { ...cached, source: 'cache' as const, verifiedLinks: [] };

    const forecast = isForecastWindow(input.startDate);
    // shortcut: distant dates use the same calendar window one year back as a climate proxy.
    // Upgrade to a multi-year normals dataset if trip planning needs tighter precision.
    try {
      const url = new URL(
        forecast
          ? 'https://api.open-meteo.com/v1/forecast'
          : 'https://archive-api.open-meteo.com/v1/archive',
      );
      url.searchParams.set('latitude', String(input.lat));
      url.searchParams.set('longitude', String(input.lon));
      url.searchParams.set('start_date', forecast ? input.startDate : shiftYearBack(input.startDate));
      url.searchParams.set('end_date', forecast ? input.endDate : shiftYearBack(input.endDate));
      url.searchParams.set('timezone', 'auto');
      url.searchParams.set(
        'daily',
        forecast
          ? 'temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code'
          : 'temperature_2m_max,temperature_2m_min,precipitation_sum',
      );

      const data = await fetchJson<OpenMeteoResponse>(url.toString());
      const daily = toWeatherDays(data.daily);
      const source = forecast ? ('forecast' as const) : ('climate-normals' as const);
      await setCachedJson(cacheKey, 'open-meteo', { source, daily }, WEATHER_TTL_MS).catch(
        () => undefined,
      );
      return { source, daily, verifiedLinks: [] };
    } catch {
      return { source: 'unavailable' as const, daily: [], verifiedLinks: [] };
    }
  },
});

export const fxCacheKey = (base: string, target: string): string => `fx:${base}:${target}`;

type FrankfurterResponse = {
  base?: string;
  date?: string;
  rates?: Record<string, number>;
};

export const fxTool = createTool({
  id: 'convert-currency',
  description:
    'Fetch an ECB Frankfurter FX rate and optionally convert an amount in cents. No API key required.',
  inputSchema: z.object({
    base: z.string().regex(/^[A-Z]{3}$/),
    target: z.string().regex(/^[A-Z]{3}$/),
    amountCents: z.number().int().nonnegative().optional(),
  }),
  outputSchema: z.object({
    base: z.string(),
    target: z.string(),
    rate: z.number().positive().nullable(),
    date: z.string().nullable(),
    convertedCents: z.number().int().nonnegative().nullable(),
    source: z.enum(['frankfurter', 'identity', 'cache', 'unavailable']),
    verifiedLinks: z.array(VerifiedLinkSchema),
  }),
  execute: async ({ base, target, amountCents }) => {
    const convert = (rate: number | null): number | null =>
      rate === null || amountCents === undefined ? null : Math.round(amountCents * rate);

    if (base === target) {
      return {
        base,
        target,
        rate: 1,
        date: new Date(Date.now()).toISOString().slice(0, 10),
        convertedCents: amountCents ?? null,
        source: 'identity' as const,
        verifiedLinks: [],
      };
    }

    const cacheKey = fxCacheKey(base, target);
    const cached = await getCachedJson<{ rate: number; date: string }>(cacheKey).catch(() => null);
    if (cached) {
      return {
        base,
        target,
        rate: cached.rate,
        date: cached.date,
        convertedCents: convert(cached.rate),
        source: 'cache' as const,
        verifiedLinks: [],
      };
    }

    try {
      const url = new URL('https://api.frankfurter.app/latest');
      url.searchParams.set('from', base);
      url.searchParams.set('to', target);
      const data = await fetchJson<FrankfurterResponse>(url.toString());
      const rate = data.rates?.[target];
      if (typeof rate !== 'number' || rate <= 0) throw new Error('Missing FX rate');

      const date = data.date ?? new Date(Date.now()).toISOString().slice(0, 10);
      await setCachedJson(cacheKey, 'frankfurter', { rate, date }, FX_TTL_MS).catch(
        () => undefined,
      );
      return {
        base,
        target,
        rate,
        date,
        convertedCents: convert(rate),
        source: 'frankfurter' as const,
        verifiedLinks: [],
      };
    } catch {
      return {
        base,
        target,
        rate: null,
        date: null,
        convertedCents: null,
        source: 'unavailable' as const,
        verifiedLinks: [],
      };
    }
  },
});
