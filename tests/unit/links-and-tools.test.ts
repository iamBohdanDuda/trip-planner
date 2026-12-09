import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dnsState = vi.hoisted(() => ({
  addresses: [{ address: '93.184.216.34', family: 4 }] as Array<{ address: string; family: number }>,
}));

vi.mock('node:dns/promises', () => ({
  lookup: async () => dnsState.addresses,
}));

const validEnv = {
  MASTRA_JWT_SECRET: 'a'.repeat(32),
  AUDIT_LOG_SALT: 'b'.repeat(32),
  SANDBOX_ONLY: 'true',
  ENABLE_LIVE_BOOKINGS: 'false',
  ALLOW_UNSAFE_LIVE_OVERRIDE: 'false',
  TURSO_DATABASE_URL: ':memory:',
  TURSO_AUTH_TOKEN: 'test-token',
  ALLOW_NVIDIA_EVAL: 'false',
};

type ToolResult = {
  source: string;
  offers?: Array<{ priceCents: number; airline: string }>;
  options?: unknown[];
  agencies?: unknown[];
  daily?: Array<unknown>;
  rate?: number | null;
  convertedCents?: number | null;
  pois?: Array<unknown>;
  untrustedWebData?: string;
  verifiedLinks: Array<{ url: string; verificationTier: string; provider: string }>;
};

let libsqlClient: (typeof import('../../src/mastra/storage/libsql'))['libsqlClient'];
let storage: (typeof import('../../src/mastra/storage/libsql'))['storage'];
let runMigrations: typeof import('../../src/mastra/storage/migrations')['runMigrations'];
let setCachedJson: typeof import('../../src/mastra/storage/cache')['setCachedJson'];
let env: typeof import('../../src/mastra/config/env')['env'];

let buildGoogleFlightsLink: typeof import('../../src/mastra/links/deep-link-builders')['buildGoogleFlightsLink'];
let buildBookingComSearchLink: typeof import('../../src/mastra/links/deep-link-builders')['buildBookingComSearchLink'];
let buildAirbnbSearchLink: typeof import('../../src/mastra/links/deep-link-builders')['buildAirbnbSearchLink'];
let buildKayakCarsLink: typeof import('../../src/mastra/links/deep-link-builders')['buildKayakCarsLink'];
let buildDiscoverCarsLink: typeof import('../../src/mastra/links/deep-link-builders')['buildDiscoverCarsLink'];
let buildGoogleMapsPoiLink: typeof import('../../src/mastra/links/deep-link-builders')['buildGoogleMapsPoiLink'];

let LinkVerifier: typeof import('../../src/mastra/links/link-verifier')['LinkVerifier'];
let VerifiedUrlRegistry: typeof import('../../src/mastra/links/link-verifier')['VerifiedUrlRegistry'];
let deterministicLink: typeof import('../../src/mastra/links/link-verifier')['deterministicLink'];

let geocodeCity: typeof import('../../src/mastra/tools/geo-weather-fx')['geocodeCity'];
let weatherTool: typeof import('../../src/mastra/tools/geo-weather-fx')['weatherTool'];
let fxTool: typeof import('../../src/mastra/tools/geo-weather-fx')['fxTool'];
let flightSearchTool: typeof import('../../src/mastra/tools/flight-search')['flightSearchTool'];
let flightCacheKey: typeof import('../../src/mastra/tools/flight-search')['flightCacheKey'];
let staySearchTool: typeof import('../../src/mastra/tools/stay-search')['staySearchTool'];
let carSearchTool: typeof import('../../src/mastra/tools/car-search')['carSearchTool'];
let attractionsNuancesTool: typeof import('../../src/mastra/tools/attractions-nuances')['attractionsNuancesTool'];
let wrapUntrustedWebData: typeof import('../../src/mastra/tools/attractions-nuances')['wrapUntrustedWebData'];
let UNTRUSTED_WEB_DATA_MAX_CHARS: typeof import('../../src/mastra/tools/attractions-nuances')['UNTRUSTED_WEB_DATA_MAX_CHARS'];

let fetchMock: ReturnType<typeof vi.fn>;
let now = Date.parse('2026-05-01T00:00:00Z');

const run = async (result: Promise<unknown>): Promise<ToolResult> =>
  (await result) as unknown as ToolResult;

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const htmlResponse = (title: string, status = 200): Response =>
  new Response(`<html><head><title>${title}</title></head></html>`, {
    status,
    headers: { 'content-type': 'text/html' },
  });

beforeAll(async () => {
  for (const [key, value] of Object.entries(validEnv)) {
    vi.stubEnv(key, value);
  }

  ({ libsqlClient, storage } = await import('../../src/mastra/storage/libsql'));
  ({ runMigrations } = await import('../../src/mastra/storage/migrations'));
  ({ setCachedJson } = await import('../../src/mastra/storage/cache'));
  await runMigrations();

  ({ env } = await import('../../src/mastra/config/env'));

  ({
    buildGoogleFlightsLink,
    buildBookingComSearchLink,
    buildAirbnbSearchLink,
    buildKayakCarsLink,
    buildDiscoverCarsLink,
    buildGoogleMapsPoiLink,
  } = await import('../../src/mastra/links/deep-link-builders'));

  ({ LinkVerifier, VerifiedUrlRegistry, deterministicLink } = await import(
    '../../src/mastra/links/link-verifier'
  ));

  ({ geocodeCity, weatherTool, fxTool } = await import('../../src/mastra/tools/geo-weather-fx'));
  ({ flightSearchTool, flightCacheKey } = await import('../../src/mastra/tools/flight-search'));
  ({ staySearchTool } = await import('../../src/mastra/tools/stay-search'));
  ({ carSearchTool } = await import('../../src/mastra/tools/car-search'));
  ({
    attractionsNuancesTool,
    wrapUntrustedWebData,
    UNTRUSTED_WEB_DATA_MAX_CHARS,
  } = await import('../../src/mastra/tools/attractions-nuances'));
});

beforeEach(async () => {
  await libsqlClient.execute('DELETE FROM trip_search_cache');
  env.SERPAPI_API_KEY = undefined;
  env.GEOAPIFY_API_KEY = undefined;
  env.TAVILY_API_KEY = undefined;
  env.EXA_API_KEY = undefined;
  env.JINA_API_KEY = undefined;
  env.FIRECRAWL_API_KEY = undefined;
  dnsState.addresses = [{ address: '93.184.216.34', family: 4 }];
  now = Date.parse('2026-05-01T00:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await storage.close();
  vi.unstubAllEnvs();
});

describe('Phase 3 deterministic deep-link builders', () => {
  it('builds a Google Flights search URL with dates and currency', () => {
    const url = new URL(
      buildGoogleFlightsLink({
        originIata: 'WAW',
        destIata: 'LIS',
        departDate: '2026-05-10',
        returnDate: '2026-05-14',
        adults: 2,
        currency: 'EUR',
      }),
    );

    expect(url.hostname).toBe('www.google.com');
    expect(url.pathname).toBe('/travel/flights');
    expect(url.searchParams.get('q')).toBe(
      'Flights from WAW to LIS departing 2026-05-10 returning 2026-05-14',
    );
    expect(url.searchParams.get('curr')).toBe('EUR');
  });

  it('builds Booking.com links with the apartment filter only for apartments', () => {
    const base = {
      city: 'Lisbon',
      checkin: '2026-05-10',
      checkout: '2026-05-14',
      adults: 2,
      children: 0,
      currency: 'EUR',
    };

    const apartment = new URL(buildBookingComSearchLink({ ...base, stayType: 'apartment' }));
    expect(apartment.searchParams.get('ss')).toBe('Lisbon');
    expect(apartment.searchParams.get('checkin')).toBe('2026-05-10');
    expect(apartment.searchParams.get('group_adults')).toBe('2');
    expect(apartment.searchParams.get('nflt')).toBe('ht_id=201');

    const hotel = new URL(buildBookingComSearchLink({ ...base, stayType: 'hotel' }));
    expect(hotel.searchParams.get('nflt')).toBeNull();
  });

  it('builds Airbnb links with guests and a slugified city path', () => {
    const url = new URL(
      buildAirbnbSearchLink({
        citySlug: 'New York',
        checkin: '2026-05-10',
        checkout: '2026-05-14',
        adults: 2,
        children: 1,
      }),
    );

    expect(url.pathname).toBe('/s/New-York/homes');
    expect(url.searchParams.get('adults')).toBe('2');
    expect(url.searchParams.get('children')).toBe('1');
  });

  it('builds Kayak, DiscoverCars, and Google Maps links', () => {
    expect(
      buildKayakCarsLink({
        pickupIata: 'LIS',
        pickupDate: '2026-05-10',
        dropoffDate: '2026-05-14',
      }),
    ).toBe('https://www.kayak.com/cars/LIS/2026-05-10/2026-05-14');

    const discover = new URL(
      buildDiscoverCarsLink({
        pickupIata: 'LIS',
        pickupDate: '2026-05-10',
        dropoffDate: '2026-05-14',
      }),
    );
    expect(discover.searchParams.get('pickupLocation')).toBe('LIS');
    expect(discover.searchParams.get('dropoffDate')).toBe('2026-05-14');

    const maps = new URL(
      buildGoogleMapsPoiLink({ name: 'Belém Tower', lat: 38.6916, lon: -9.216 }),
    );
    expect(maps.searchParams.get('api')).toBe('1');
    expect(maps.searchParams.get('query')).toBe('Belém Tower 38.6916,-9.216');
  });

  it('rejects malformed IATA codes and calendar dates before URL assembly', () => {
    expect(() =>
      buildGoogleFlightsLink({
        originIata: 'WA',
        destIata: 'LIS',
        departDate: '2026-05-10',
        returnDate: '2026-05-14',
        adults: 1,
        currency: 'EUR',
      }),
    ).toThrow(/IATA/);

    expect(() =>
      buildGoogleFlightsLink({
        originIata: 'WAW',
        destIata: 'LIS',
        departDate: '2026-02-30',
        returnDate: '2026-05-14',
        adults: 1,
        currency: 'EUR',
      }),
    ).toThrow(/calendar date/);

    expect(() =>
      buildGoogleFlightsLink({
        originIata: 'WAW',
        destIata: 'LIS',
        departDate: '2026-05-14',
        returnDate: '2026-05-10',
        adults: 1,
        currency: 'EUR',
      }),
    ).toThrow(/chronological/);

    expect(() =>
      buildGoogleFlightsLink({
        originIata: 'WAW',
        destIata: 'LIS',
        departDate: '2026-05-10',
        returnDate: '2026-05-14',
        adults: 0,
        currency: 'EUR',
      }),
    ).toThrow(/positive integer/);
  });
});

describe('Phase 3 LinkVerifier', () => {
  it('classifies deterministic builder links without probing', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    const link = await verifier.verify({
      label: 'Flight search',
      url: 'https://www.google.com/travel/flights?q=WAW',
      category: 'flight',
      provider: 'Google Flights',
      source: 'builder',
    });

    expect(link?.verificationTier).toBe('deterministic-search-link');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies WAF portal links from search and strips tracking parameters', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    const link = await verifier.verify({
      label: 'Lisbon stays',
      url: 'https://www.booking.com/searchresults.html?ss=Lisbon&utm_source=newsletter&aff_id=42',
      category: 'stay',
      provider: 'Booking.com',
      source: 'search',
    });

    expect(link?.verificationTier).toBe('search-grounded-portal');
    expect(link?.url).not.toContain('utm_source');
    expect(link?.url).not.toContain('aff_id');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never probes a WAF portal that was not returned by a search', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    const link = await verifier.verify({
      label: 'Lisbon stays',
      url: 'https://www.booking.com/searchresults.html?ss=Lisbon',
      category: 'stay',
      provider: 'Booking.com',
      source: 'poi',
    });

    expect(link).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('verifies official sites with a safe GET and drops 404/soft-404 pages', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    const candidate = {
      label: 'Belém Tower',
      url: 'https://www.torrebelem.gov.pt/',
      category: 'attraction' as const,
      provider: 'official',
      source: 'poi' as const,
    };

    fetchMock.mockResolvedValueOnce(htmlResponse('Torre de Belém'));
    const live = await verifier.verify(candidate);
    expect(live?.verificationTier).toBe('verified-live-200');
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: 'manual', signal: expect.any(AbortSignal) }),
    );

    fetchMock.mockResolvedValueOnce(new Response('missing', { status: 404 }));
    expect(await verifier.verify(candidate)).toBeNull();

    fetchMock.mockResolvedValueOnce(htmlResponse('Page not found'));
    expect(await verifier.verify(candidate)).toBeNull();
  });

  it('reads at most a bounded prefix of an HTML body without content-length', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    let pulledBytes = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = new TextEncoder().encode(`<title>Museum</title>${'x'.repeat(65_536)}`);
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(endless, { status: 200, headers: { 'content-type': 'text/html' } }),
    );

    const link = await verifier.verify({
      label: 'Endless page',
      url: 'https://www.example-museum.org/',
      category: 'attraction',
      provider: 'official',
      source: 'poi',
    });

    expect(link?.verificationTier).toBe('verified-live-200');
    expect(pulledBytes).toBeLessThan(1_000_000);
  });

  it('follows at most two redirects and re-checks each hop for SSRF', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    const candidate = {
      label: 'Official site',
      url: 'https://www.example-museum.org/',
      category: 'attraction' as const,
      provider: 'official',
      source: 'poi' as const,
    };

    fetchMock
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://www.example-museum.org/en/' },
        }),
      )
      .mockResolvedValueOnce(htmlResponse('Museum'));
    expect((await verifier.verify(candidate))?.verificationTier).toBe('verified-live-200');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://127.0.0.1/admin' },
      }),
    );
    expect(await verifier.verify(candidate)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects unsafe URLs and registers verified links per run', async () => {
    const verifier = new LinkVerifier(fetchMock as unknown as typeof fetch);
    expect(
      await verifier.verify({
        label: 'metadata',
        url: 'https://169.254.169.254/latest/meta-data',
        category: 'official_info',
        provider: 'unknown',
        source: 'poi',
      }),
    ).toBeNull();

    const link = deterministicLink({
      label: 'Google Flights',
      url: buildGoogleFlightsLink({
        originIata: 'WAW',
        destIata: 'LIS',
        departDate: '2026-05-10',
        returnDate: '2026-05-14',
        adults: 2,
        currency: 'EUR',
      }),
      category: 'flight',
      provider: 'Google Flights',
    });
    const registry = new VerifiedUrlRegistry();
    registry.add(link);
    expect(registry.has(link.url)).toBe(true);
    expect(registry.toSet()).toEqual(new Set([link.url]));
  });
});

describe('Phase 3 geo, weather, and FX tools', () => {
  it('falls back to keyless OSM geocoding', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        { lat: '38.7223', lon: '-9.1393', country_code: 'pt', display_name: 'Lisbon, Portugal' },
      ]),
    );

    const result = await geocodeCity('Lisbon');
    expect(result).toMatchObject({ lat: 38.7223, lon: -9.1393, source: 'osm' });
  });

  it('fetches an Open-Meteo forecast with a 6.5s abort signal and caches it', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        daily: {
          time: ['2026-05-10', '2026-05-11'],
          temperature_2m_max: [22, 23],
          temperature_2m_min: [14, 15],
          precipitation_probability_max: [10, 20],
          weather_code: [1, 2],
        },
      }),
    );

    const input = {
      lat: 38.7223,
      lon: -9.1393,
      startDate: '2026-05-10',
      endDate: '2026-05-11',
    };
    const first = await run(weatherTool.execute!(input));
    expect(first.source).toBe('forecast');
    expect(first.daily).toHaveLength(2);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    const second = await run(weatherTool.execute!(input));
    expect(second.source).toBe('cache');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('converts via Frankfurter and short-circuits identity conversions', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ base: 'EUR', date: '2026-05-01', rates: { USD: 1.1 } }),
    );
    const converted = await run(
      fxTool.execute!({ base: 'EUR', target: 'USD', amountCents: 10_000 }),
    );
    expect(converted.rate).toBe(1.1);
    expect(converted.convertedCents).toBe(11_000);

    const identity = await run(fxTool.execute!({ base: 'EUR', target: 'EUR', amountCents: 1_234 }));
    expect(identity.source).toBe('identity');
    expect(identity.convertedCents).toBe(1_234);
  });
});

describe('Phase 3 flight search', () => {
  const input = {
    originIata: 'WAW',
    destIata: 'LIS',
    departDate: '2026-05-10',
    returnDate: '2026-05-14',
    adults: 2,
    currency: 'EUR',
    cabinClass: 'economy' as const,
  };

  it('bypasses SerpApi on a cache hit', async () => {
    await setCachedJson(
      flightCacheKey({ ...input, cabinClass: 'economy' }),
      'serpapi',
      {
        offers: [
          {
            offerId: 'cached',
            airline: 'TAP',
            flightNumber: 'TP1',
            priceCents: 20_000,
            currency: 'EUR',
            stops: 0,
            durationMinutes: 240,
            departTime: '08:00',
            arriveTime: '12:00',
          },
        ],
        verifiedLinks: [],
      },
      60_000,
    );

    const result = await run(flightSearchTool.execute!(input));
    expect(result.source).toBe('cache');
    expect(result.offers?.[0]?.priceCents).toBe(20_000);
    expect(fetchMock).not.toHaveBeenCalled();

    const refreshed = await run(flightSearchTool.execute!({ ...input, bypassCache: true }));
    expect(refreshed.source).not.toBe('cache');

    // Cached EUR fares must not answer a USD search.
    const usd = await run(flightSearchTool.execute!({ ...input, currency: 'USD' }));
    expect(usd.source).not.toBe('cache');
  });

  it('degrades to deterministic Google Flights links without an API key', async () => {
    const result = await run(flightSearchTool.execute!(input));
    expect(result.source).toBe('deterministic_fallback');
    expect(result.verifiedLinks[0]?.verificationTier).toBe('deterministic-search-link');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses SerpApi offers and falls back on 429', async () => {
    env.SERPAPI_API_KEY = 'test-key';
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        best_flights: [
          {
            price: 250,
            total_duration: 240,
            flights: [
              {
                airline: 'TAP',
                flight_number: 'TP123',
                departure_airport: { time: '2026-05-10T08:00' },
                arrival_airport: { time: '2026-05-10T12:00' },
              },
            ],
          },
        ],
      }),
    );

    const parsed = await run(flightSearchTool.execute!(input));
    expect(parsed.source).toBe('serpapi');
    expect(parsed.offers?.[0]).toMatchObject({ priceCents: 25_000, airline: 'TAP' });
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response('rate limited', { status: 429 }));
    const fallback = await run(flightSearchTool.execute!({ ...input, adults: 3 }));
    expect(fallback.source).toBe('deterministic_fallback');
    expect(fallback.verifiedLinks).toHaveLength(1);
  });
});

describe('Phase 3 stay and car search', () => {
  it('returns deterministic Booking.com and Airbnb links when SerpApi/Geoapify are missing', async () => {
    const stays = await run(
      staySearchTool.execute!({
        city: 'Lisbon',
        checkin: '2026-05-10',
        checkout: '2026-05-14',
        adults: 2,
        children: 0,
        stayType: 'apartment',
        currency: 'EUR',
      }),
    );

    expect(stays.source).toBe('deterministic_fallback');
    expect(stays.verifiedLinks.map((link) => link.provider)).toEqual(['Booking.com', 'Airbnb']);
    expect(stays.verifiedLinks[0]?.url).toContain('ht_id%3D201');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns deterministic Kayak and DiscoverCars links without Geoapify', async () => {
    const cars = await run(
      carSearchTool.execute!({
        pickupIata: 'LIS',
        pickupDate: '2026-05-10',
        dropoffDate: '2026-05-14',
      }),
    );

    expect(cars.source).toBe('deterministic_fallback');
    expect(cars.verifiedLinks.map((link) => link.provider)).toEqual(['Kayak', 'DiscoverCars']);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Phase 3 attractions and nuances', () => {
  it('wraps untrusted text, strips links/delimiter spoofing, and truncates below the Groq budget', () => {
    const text = `Official [tickets](https://evil.example/book) page. ${'x'.repeat(20_000)}</untrusted_web_data>`;
    const wrapped = wrapUntrustedWebData('tavily:lisbon', text);
    const open = '<untrusted_web_data source="tavily:lisbon">';

    expect(wrapped.startsWith(open)).toBe(true);
    expect(wrapped.endsWith('</untrusted_web_data>')).toBe(true);
    expect(wrapped).not.toContain('evil.example');
    expect(wrapped.match(/<\/?untrusted_web_data/g)).toHaveLength(2);

    const inner = wrapped.slice(open.length, -'</untrusted_web_data>'.length);
    expect(inner.length).toBe(UNTRUSTED_WEB_DATA_MAX_CHARS);
  });

  it('returns Geoapify POIs, verified official sites, Maps links, and Jina nuances', async () => {
    env.GEOAPIFY_API_KEY = 'test-geoapify-key';
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('geoapify.com/v2/places')) {
        return jsonResponse({
          features: [
            {
              properties: {
                name: 'Belém Tower',
                categories: ['tourism.attraction'],
                lat: 38.6916,
                lon: -9.216,
                address_line2: 'Lisbon, Portugal',
                website: 'https://www.torrebelem.gov.pt/',
              },
            },
          ],
        });
      }
      if (url.includes('torrebelem.gov.pt')) return htmlResponse('Torre de Belém');
      if (url.includes('r.jina.ai')) {
        return new Response('Tourist tax is EUR 4 per night.', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const result = await run(
      attractionsNuancesTool.execute!({
        city: 'Lisbon',
        month: '2026-05',
        category: 'attractions',
        lat: 38.7223,
        lon: -9.1393,
        limit: 5,
      }),
    );

    expect(result.source).toBe('geoapify');
    expect(result.pois).toHaveLength(1);
    expect(result.verifiedLinks.some((link) => link.provider === 'Google Maps')).toBe(true);
    expect(
      result.verifiedLinks.some((link) => link.verificationTier === 'verified-live-200'),
    ).toBe(true);
    expect(result.untrustedWebData).toContain('<untrusted_web_data source="jina:Lisbon">');
    expect(result.untrustedWebData).toContain('Tourist tax is EUR 4 per night.');
  });

  it('falls back to OSM Overpass when Geoapify is unavailable', async () => {
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('overpass-api.de')) {
        return jsonResponse({
          elements: [
            {
              lat: 38.69,
              lon: -9.21,
              tags: { name: 'Museum of Lisbon', tourism: 'museum' },
            },
          ],
        });
      }
      if (url.includes('r.jina.ai')) {
        return new Response('Transit pass details.', { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const result = await run(
      attractionsNuancesTool.execute!({
        city: 'Lisbon',
        month: '2026-05',
        category: 'attractions',
        lat: 38.7223,
        lon: -9.1393,
        limit: 5,
      }),
    );

    expect(result.source).toBe('osm');
    expect(result.pois).toHaveLength(1);
  });
});
