import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { env } from '../config/env';
import { buildGoogleMapsPoiLink } from '../links/deep-link-builders';
import {
  deterministicLink,
  LinkVerifier,
  type VerifiedLink,
} from '../links/link-verifier';
import { VerifiedLinkSchema } from '../schemas/trip';
import { getCachedJson, setCachedJson } from '../storage/cache';
import { geocodeCity } from './geo-weather-fx';

const FETCH_TIMEOUT_MS = 6_500;
const POI_TTL_MS = 24 * 60 * 60 * 1000;
/** ~2,500 tokens at ~4 characters per token, keeping Groq under its 8k TPM ceiling. */
export const UNTRUSTED_WEB_DATA_MAX_CHARS = 9_500;

const fetchJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
};

const PoiSchema = z.object({
  name: z.string(),
  category: z.string(),
  lat: z.number(),
  lon: z.number(),
  address: z.string().nullable(),
  website: z.string().url().nullable(),
  mapsLink: z.string().url(),
});

const AttractionsOutputSchema = z.object({
  source: z.enum(['geoapify', 'osm', 'cache', 'unavailable']),
  pois: z.array(PoiSchema),
  untrustedWebData: z.string(),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

type Poi = z.infer<typeof PoiSchema>;
type AttractionsOutput = z.infer<typeof AttractionsOutputSchema>;
type PoiCachePayload = Pick<AttractionsOutput, 'pois' | 'untrustedWebData' | 'verifiedLinks'>;

type GeoapifyPlacesResponse = {
  features?: Array<{
    properties?: {
      name?: string;
      categories?: string[];
      address_line2?: string;
      lat?: number;
      lon?: number;
      website?: string;
    };
  }>;
};

type OverpassElement = {
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
};

type OverpassResponse = { elements?: OverpassElement[] };

type TavilyResponse = {
  results?: Array<{ title?: string; content?: string }>;
};

type ExaResponse = {
  results?: Array<{ title?: string; text?: string }>;
};

/** Strips Markdown links and delimiter spoofing, then caps the chunk for Groq's TPM limit. */
export const sanitizeUntrustedText = (
  text: string,
  maxChars = UNTRUSTED_WEB_DATA_MAX_CHARS,
): string => {
  const withoutLinks = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  const withoutDelimiters = withoutLinks.replace(/<\/?untrusted_web_data[^>]*>/gi, '');
  return withoutDelimiters.slice(0, maxChars);
};

export const wrapUntrustedWebData = (
  source: string,
  text: string,
  maxChars = UNTRUSTED_WEB_DATA_MAX_CHARS,
): string => {
  const safeSource = source.replace(/["<>]/g, '');
  return `<untrusted_web_data source="${safeSource}">${sanitizeUntrustedText(text, maxChars)}</untrusted_web_data>`;
};

export const poiCacheKey = (p: {
  city: string;
  countryCode?: string;
  month: string;
  category: string;
}): string => `poi:${p.city.toLowerCase()}:${p.countryCode ?? ''}:${p.month}:${p.category}`;

const normalizeWebsite = (value: string | undefined): string | null => {
  if (!value) return null;
  try {
    return new URL(value).toString();
  } catch {
    return null;
  }
};

const fetchGeoapifyPois = async (p: {
  lat: number;
  lon: number;
  limit: number;
  apiKey: string;
}): Promise<Poi[]> => {
  const url = new URL('https://api.geoapify.com/v2/places');
  url.searchParams.set(
    'categories',
    'tourism.attraction,tourism.sights,tourism.museum,entertainment.museum',
  );
  url.searchParams.set('filter', `circle:${p.lon},${p.lat},8000`);
  url.searchParams.set('limit', String(p.limit));
  url.searchParams.set('apiKey', p.apiKey);

  const data = await fetchJson<GeoapifyPlacesResponse>(url.toString());
  return (data.features ?? []).flatMap((feature) => {
    const properties = feature.properties;
    if (
      !properties?.name ||
      typeof properties.lat !== 'number' ||
      typeof properties.lon !== 'number'
    ) {
      return [];
    }

    return [
      {
        name: properties.name,
        category: properties.categories?.[0] ?? 'tourism.attraction',
        lat: properties.lat,
        lon: properties.lon,
        address: properties.address_line2 ?? null,
        website: normalizeWebsite(properties.website),
        mapsLink: buildGoogleMapsPoiLink({
          name: properties.name,
          lat: properties.lat,
          lon: properties.lon,
        }),
      },
    ];
  });
};

const fetchOverpassPois = async (p: { lat: number; lon: number; limit: number }): Promise<Poi[]> => {
  const query = `[out:json][timeout:5];node["tourism"~"attraction|museum|sights"](around:8000,${p.lat},${p.lon});out body ${p.limit};`;
  const url = new URL('https://overpass-api.de/api/interpreter');
  url.searchParams.set('data', query);

  const data = await fetchJson<OverpassResponse>(url.toString());
  return (data.elements ?? [])
    .flatMap((element) => {
      const name = element.tags?.name;
      const lat = element.lat ?? element.center?.lat;
      const lon = element.lon ?? element.center?.lon;
      if (!name || typeof lat !== 'number' || typeof lon !== 'number') return [];

      return [
        {
          name,
          category: `tourism.${element.tags?.tourism ?? 'attraction'}`,
          lat,
          lon,
          address: null,
          website: normalizeWebsite(element.tags?.website),
          mapsLink: buildGoogleMapsPoiLink({ name, lat, lon }),
        },
      ];
    })
    .slice(0, p.limit);
};

const fetchTavilyNuances = async (query: string): Promise<string | null> => {
  if (!env.TAVILY_API_KEY) return null;
  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${env.TAVILY_API_KEY}`,
      },
      body: JSON.stringify({
        api_key: env.TAVILY_API_KEY,
        query,
        search_depth: 'basic',
        max_results: 3,
        include_answer: false,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as TavilyResponse;
    const text = (data.results ?? [])
      .map((result) => `${result.title ?? ''}\n${result.content ?? ''}`)
      .join('\n\n')
      .trim();
    return text || null;
  } catch {
    return null;
  }
};

const fetchExaNuances = async (query: string): Promise<string | null> => {
  if (!env.EXA_API_KEY) return null;
  try {
    const response = await fetch('https://api.exa.ai/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': env.EXA_API_KEY,
      },
      body: JSON.stringify({
        query,
        numResults: 3,
        contents: { text: { maxCharacters: 4_000 } },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as ExaResponse;
    const text = (data.results ?? [])
      .map((result) => `${result.title ?? ''}\n${result.text ?? ''}`)
      .join('\n\n')
      .trim();
    return text || null;
  } catch {
    return null;
  }
};

const fetchJinaNuances = async (city: string): Promise<string | null> => {
  try {
    const response = await fetch(
      `https://r.jina.ai/https://en.wikivoyage.org/wiki/${encodeURIComponent(city)}`,
      {
        headers: env.JINA_API_KEY ? { authorization: `Bearer ${env.JINA_API_KEY}` } : {},
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!response.ok) return null;
    const text = (await response.text()).trim();
    return text || null;
  } catch {
    return null;
  }
};

const fetchFirecrawlNuances = async (city: string): Promise<string | null> => {
  if (!env.FIRECRAWL_API_KEY) return null;
  try {
    const response = await fetch('https://api.firecrawl.dev/v1/scrape', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${env.FIRECRAWL_API_KEY}`,
      },
      body: JSON.stringify({
        url: `https://en.wikivoyage.org/wiki/${encodeURIComponent(city)}`,
        formats: ['markdown'],
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { data?: { markdown?: string } };
    const text = data.data?.markdown?.trim();
    return text || null;
  } catch {
    return null;
  }
};

const fetchNuances = async (input: {
  city: string;
  countryCode?: string;
  month: string;
}): Promise<string> => {
  // shortcut: providers run sequentially; a total outage can take ~26s. Add a shared
  // deadline when the workflow's fan-out latency budget becomes tighter.
  const place = input.countryCode ? `${input.city}, ${input.countryCode}` : input.city;
  const query = `${place} tourist tax transit pass ${input.month.slice(0, 4)} official`;
  const tavily = await fetchTavilyNuances(query);
  if (tavily) return wrapUntrustedWebData(`tavily:${input.city}`, tavily);

  const exa = await fetchExaNuances(query);
  if (exa) return wrapUntrustedWebData(`exa:${input.city}`, exa);

  const jina = await fetchJinaNuances(input.city);
  if (jina) return wrapUntrustedWebData(`jina:${input.city}`, jina);

  const firecrawl = await fetchFirecrawlNuances(input.city);
  if (firecrawl) return wrapUntrustedWebData(`firecrawl:${input.city}`, firecrawl);

  return '';
};

const verifyPoiWebsites = async (pois: Poi[]): Promise<VerifiedLink[]> => {
  const verifier = new LinkVerifier();
  const results = await Promise.all(
    pois.slice(0, 5).flatMap((poi) =>
      poi.website
        ? [
            verifier.verify({
              label: `${poi.name} official site`,
              url: poi.website,
              category: 'attraction',
              provider: 'official',
              source: 'poi',
            }),
          ]
        : [],
    ),
  );

  return results.filter((link): link is VerifiedLink => link !== null);
};

const dedupeLinks = (links: VerifiedLink[]): VerifiedLink[] =>
  links.filter((link, index) => links.findIndex((candidate) => candidate.url === link.url) === index);

export const attractionsNuancesTool = createTool({
  id: 'research-attractions-nuances',
  description:
    'Fetch Geoapify/OSM attractions with Google Maps links, verify official sites, and gather tourist-tax/transit nuances from Tavily, Exa, Jina or Firecrawl wrapped in <untrusted_web_data> for the zero-tool quarantine extractor.',
  inputSchema: z.object({
    city: z.string().min(2).max(120),
    countryCode: z.string().length(2).optional(),
    month: z.string().regex(/^\d{4}-\d{2}$/),
    category: z.string().min(2).max(60).default('attractions'),
    lat: z.number().min(-90).max(90).optional(),
    lon: z.number().min(-180).max(180).optional(),
    limit: z.number().int().min(1).max(10).default(5),
  }),
  outputSchema: AttractionsOutputSchema,
  execute: async (input): Promise<AttractionsOutput> => {
    const cacheKey = poiCacheKey(input);
    const cached = await getCachedJson<PoiCachePayload>(cacheKey).catch(() => null);
    if (cached) return { ...cached, source: 'cache' };

    let lat = input.lat;
    let lon = input.lon;
    if (lat === undefined || lon === undefined) {
      const geocode = await geocodeCity(input.city);
      lat = geocode?.lat;
      lon = geocode?.lon;
    }

    let pois: Poi[] = [];
    let source: 'geoapify' | 'osm' | 'unavailable' = 'unavailable';

    if (lat !== undefined && lon !== undefined) {
      if (env.GEOAPIFY_API_KEY) {
        try {
          pois = await fetchGeoapifyPois({
            lat,
            lon,
            limit: input.limit,
            apiKey: env.GEOAPIFY_API_KEY,
          });
          if (pois.length > 0) source = 'geoapify';
        } catch {
          // Fall through to Overpass.
        }
      }

      if (pois.length === 0) {
        try {
          pois = await fetchOverpassPois({ lat, lon, limit: input.limit });
          if (pois.length > 0) source = 'osm';
        } catch {
          // Keep an empty POI list; deterministic links below still work.
        }
      }
    }

    const [untrustedWebData, officialLinks] = await Promise.all([
      fetchNuances(input),
      verifyPoiWebsites(pois),
    ]);

    const mapsLinks = pois.map((poi) =>
      deterministicLink({
        label: `${poi.name} on Google Maps`,
        url: poi.mapsLink,
        category: 'attraction',
        provider: 'Google Maps',
      }),
    );
    const verifiedLinks = dedupeLinks([...mapsLinks, ...officialLinks]);

    const payload: PoiCachePayload = { pois, untrustedWebData, verifiedLinks };
    if (pois.length > 0 || untrustedWebData) {
      await setCachedJson(cacheKey, 'attractions', payload, POI_TTL_MS).catch(() => undefined);
    }

    return { source, ...payload };
  },
});
