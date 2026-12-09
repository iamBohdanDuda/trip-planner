import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

let libsqlClient: (typeof import('../../src/mastra/storage/libsql'))['libsqlClient'];
let storage: (typeof import('../../src/mastra/storage/libsql'))['storage'];
let runMigrations: typeof import('../../src/mastra/storage/migrations')['runMigrations'];
let env: typeof import('../../src/mastra/config/env')['env'];

let DuffelTestAdapter: typeof import('../../src/mastra/adapters/duffel-test-adapter')['DuffelTestAdapter'];
let LiteApiSandboxAdapter: typeof import('../../src/mastra/adapters/liteapi-sandbox-adapter')['LiteApiSandboxAdapter'];
let DeepLinkCarRentalAdapter: typeof import('../../src/mastra/adapters/car-rental-adapter')['DeepLinkCarRentalAdapter'];
let haversineKm: typeof import('../../src/mastra/domain/spatial-clustering')['haversineKm'];
let clusterPois: typeof import('../../src/mastra/domain/spatial-clustering')['clusterPois'];
let buildDayPlans: typeof import('../../src/mastra/domain/spatial-clustering')['buildDayPlans'];
let optimizeParetoPackages: typeof import('../../src/mastra/domain/pareto-optimizer')['optimizeParetoPackages'];
let DEFAULT_WEIGHT_PRESETS: typeof import('../../src/mastra/domain/pareto-optimizer')['DEFAULT_WEIGHT_PRESETS'];
let resolveFlexibleDateWindow: typeof import('../../src/mastra/domain/flexible-dates')['resolveFlexibleDateWindow'];
type Candidate = import('../../src/mastra/domain/pareto-optimizer').ParetoBundleCandidate;

let fetchMock: ReturnType<typeof vi.fn>;

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const flightInput = {
  originIata: 'WAW',
  destIata: 'LIS',
  departDate: '2026-05-10',
  returnDate: '2026-05-14',
  adults: 2,
  children: 0,
  cabinClass: 'economy' as const,
  currency: 'EUR',
};

const flight = (
  overrides: Partial<NonNullable<Candidate['flight']>> = {},
): NonNullable<Candidate['flight']> => ({
  offerId: 'flight',
  airline: 'TAP',
  flightNumber: 'TP1',
  totalCents: 30_000,
  currency: 'EUR',
  stops: 1,
  durationMinutes: 480,
  departTime: '',
  arriveTime: '',
  verifiedLinks: [],
  ...overrides,
});

const stay = (
  overrides: Partial<NonNullable<Candidate['stay']>> = {},
): NonNullable<Candidate['stay']> => ({
  optionId: 'stay',
  name: 'Stay',
  area: null,
  nightlyCents: null,
  totalCents: 60_000,
  currency: 'EUR',
  rating: 8,
  distanceToCenterKm: 2,
  cancellationPolicy: null,
  source: 'test',
  verifiedLinks: [],
  ...overrides,
});

const candidates = (): Candidate[] => [
  {
    id: 'cheap',
    flight: flight({ offerId: 'cheap-flight', totalCents: 20_000, stops: 2, durationMinutes: 600 }),
    stay: stay({ optionId: 'cheap-stay', totalCents: 40_000, rating: 7, distanceToCenterKm: 6 }),
    car: null,
    attractions: [],
    transitTaxBufferCents: 0,
  },
  {
    id: 'balanced',
    flight: flight({ offerId: 'balanced-flight', totalCents: 30_000 }),
    stay: stay({ optionId: 'balanced-stay', rating: 8.5 }),
    car: null,
    attractions: [
      {
        optionId: 'ticket-1',
        name: 'Museum',
        totalCents: 5_000,
        currency: 'EUR',
        indoor: true,
        appealScore: 0.6,
        verifiedLinks: [],
      },
    ],
    transitTaxBufferCents: 0,
  },
  {
    id: 'comfort',
    flight: flight({
      offerId: 'comfort-flight',
      totalCents: 45_000,
      stops: 0,
      durationMinutes: 300,
    }),
    stay: stay({
      optionId: 'comfort-stay',
      totalCents: 90_000,
      rating: 9.5,
      distanceToCenterKm: 0.5,
    }),
    car: null,
    attractions: [
      {
        optionId: 'ticket-2',
        name: 'Palace',
        totalCents: 8_000,
        currency: 'EUR',
        indoor: true,
        appealScore: 0.9,
        verifiedLinks: [],
      },
    ],
    transitTaxBufferCents: 0,
  },
];

beforeAll(async () => {
  for (const [key, value] of Object.entries(validEnv)) {
    vi.stubEnv(key, value);
  }

  ({ libsqlClient, storage } = await import('../../src/mastra/storage/libsql'));
  ({ runMigrations } = await import('../../src/mastra/storage/migrations'));
  await runMigrations();
  ({ env } = await import('../../src/mastra/config/env'));

  ({ DuffelTestAdapter } = await import('../../src/mastra/adapters/duffel-test-adapter'));
  ({ LiteApiSandboxAdapter } = await import('../../src/mastra/adapters/liteapi-sandbox-adapter'));
  ({ DeepLinkCarRentalAdapter } = await import('../../src/mastra/adapters/car-rental-adapter'));
  ({ haversineKm, clusterPois, buildDayPlans } = await import(
    '../../src/mastra/domain/spatial-clustering'
  ));
  ({ optimizeParetoPackages, DEFAULT_WEIGHT_PRESETS } = await import(
    '../../src/mastra/domain/pareto-optimizer'
  ));
  ({ resolveFlexibleDateWindow } = await import('../../src/mastra/domain/flexible-dates'));
});

beforeEach(async () => {
  await libsqlClient.execute('DELETE FROM trip_search_cache');
  env.SANDBOX_ONLY = true;
  env.ENABLE_LIVE_BOOKINGS = false;
  env.GEOAPIFY_API_KEY = undefined;
  env.DUFFEL_ACCESS_TOKEN = undefined;
  env.LITEAPI_API_KEY = undefined;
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

describe('Phase 4 sandbox adapters', () => {
  it('throws the live-mode lock when SANDBOX_ONLY is false', () => {
    env.SANDBOX_ONLY = false;

    expect(() => new DuffelTestAdapter({ accessToken: 'duffel_test_abc' })).toThrow(
      /SANDBOX_ONLY/,
    );
    expect(() => new LiteApiSandboxAdapter({ apiKey: 'sandbox-key' })).toThrow(/SANDBOX_ONLY/);
  });

  it('resolves a city to its own airport via Duffel Places', async () => {
    const adapter = new DuffelTestAdapter({
      accessToken: 'duffel_test_abc',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            { type: 'city', iata_code: 'LON' },
            { type: 'airport', iata_code: 'LHR' },
          ],
        }),
        { status: 200 },
      ),
    );
    expect(await adapter.suggestAirportIata('Málaga')).toBe('LHR');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.duffel.com/places/suggestions?query=M%C3%A1laga',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ type: 'airport', iata_code: '<x>' }] }), { status: 200 }),
    );
    expect(await adapter.suggestAirportIata('nowhere')).toBeNull();
  });

  it('rejects a non-test Duffel token before any network call', async () => {
    const adapter = new DuffelTestAdapter({
      accessToken: 'duffel_live_abc',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(adapter.searchOffers(flightInput)).rejects.toThrow(/duffel_test_/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses Duffel test offers with money, stops, and ISO duration', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          offers: [
            {
              id: 'off_1',
              total_amount: '250.00',
              total_currency: 'EUR',
              expires_at: '2026-05-01T10:00:00Z',
              slices: [
                {
                  duration: 'PT4H30M',
                  segments: [
                    {
                      marketing_carrier: { name: 'TAP', iata_code: 'TP' },
                      marketing_carrier_flight_number: '123',
                      departing_at: '2026-05-10T08:00:00',
                      arriving_at: '2026-05-10T10:00:00',
                    },
                    {
                      marketing_carrier: { name: 'TAP', iata_code: 'TP' },
                      marketing_carrier_flight_number: '456',
                      departing_at: '2026-05-10T10:30:00',
                      arriving_at: '2026-05-10T12:30:00',
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    const adapter = new DuffelTestAdapter({
      accessToken: 'duffel_test_abc',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const offers = await adapter.searchOffers(flightInput);

    expect(offers[0]).toMatchObject({
      offerId: 'off_1',
      airline: 'TAP',
      totalCents: 25_000,
      currency: 'EUR',
      stops: 1,
      durationMinutes: 270,
    });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      signal: expect.any(AbortSignal),
      headers: expect.objectContaining({ authorization: 'Bearer duffel_test_abc' }),
    });
  });

  it('reprices before creating a Duffel order and sends the idempotency key', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            id: 'off_1',
            total_amount: '250.00',
            total_currency: 'EUR',
            expires_at: '2026-05-01T10:00:00Z',
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            id: 'ord_1',
            booking_reference: 'ABC123',
            total_amount: '250.00',
            total_currency: 'EUR',
          },
        }),
      );

    const adapter = new DuffelTestAdapter({
      accessToken: 'duffel_test_abc',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const order = await adapter.createOrder({
      offerId: 'off_1',
      idempotencyKey: 'run-1:step-1:flight',
      passengers: [{ givenName: 'Ada', familyName: 'Lovelace', email: 'ada@example.com' }],
    });

    expect(order).toMatchObject({
      orderId: 'ord_1',
      bookingReference: 'ABC123',
      totalCents: 25_000,
      currency: 'EUR',
      isSandbox: true,
    });

    const orderCall = fetchMock.mock.calls[1];
    expect(orderCall?.[1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ 'idempotency-key': 'run-1:step-1:flight' }),
    });
    const body = JSON.parse(String((orderCall?.[1] as RequestInit).body)) as {
      data: { payments: Array<{ amount: string; currency: string }> };
    };
    expect(body.data.payments[0]).toEqual({ type: 'balance', amount: '250.00', currency: 'EUR' });
  });

  it('refuses a non-sandbox LiteAPI base URL', () => {
    expect(
      () =>
        new LiteApiSandboxAdapter({
          apiKey: 'sandbox-key',
          baseUrl: 'https://api.liteapi.travel/v3.0',
        }),
    ).toThrow(/sandbox/);
  });

  it('searches LiteAPI sandbox rates and maps the cheapest retail total', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ data: [{ id: 'h1', name: 'Lisbon Suites' }] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              hotelId: 'h1',
              roomTypes: [
                {
                  rates: [
                    {
                      rateId: 'r1',
                      retailRate: { total: [{ amount: 420.5, currency: 'EUR' }] },
                      cancellationPolicies: {
                        cancelPolicyInfos: [{ cancelTime: '2026-05-01T00:00:00Z', amount: 0 }],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );

    const adapter = new LiteApiSandboxAdapter({
      apiKey: 'sandbox-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const rates = await adapter.searchRates({
      city: 'Lisbon',
      countryCode: 'PT',
      checkin: '2026-05-10',
      checkout: '2026-05-14',
      adults: 2,
      children: 0,
      currency: 'EUR',
    });

    expect(rates[0]).toMatchObject({
      optionId: 'r1',
      name: 'Lisbon Suites',
      totalCents: 42_050,
      currency: 'EUR',
      source: 'liteapi_sandbox',
    });
    expect(rates[0]?.cancellationPolicy).toContain('2026-05-01');

    const ratesCall = fetchMock.mock.calls[1];
    const body = JSON.parse(String((ratesCall?.[1] as RequestInit).body)) as {
      hotelIds: string[];
      occupancies: Array<{ adults: number; children: number[] }>;
    };
    expect(body.hotelIds).toEqual(['h1']);
    expect(body.occupancies[0]).toEqual({ adults: 2, children: [] });
  });

  it('prebooks and confirms a LiteAPI sandbox booking with an idempotency key', async () => {
    const adapter = new LiteApiSandboxAdapter({
      apiKey: 'sandbox-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          prebookId: 'pb1',
          price: 420.5,
          currency: 'EUR',
          cancellationPolicies: {
            cancelPolicyInfos: [{ cancelTime: '2026-05-01T00:00:00Z', amount: 0 }],
          },
        },
      }),
    );
    const prebook = await adapter.prebook('r1');
    expect(prebook).toMatchObject({
      prebookId: 'pb1',
      totalCents: 42_050,
      currency: 'EUR',
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ data: { bookingId: 'bk1', hotelConfirmationCode: 'CONF1' } }),
    );
    const booking = await adapter.confirmBooking({
      prebookId: 'pb1',
      idempotencyKey: 'run-1:step-1:stay',
      guestContact: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
    });

    expect(booking).toMatchObject({
      bookingId: 'bk1',
      hotelConfirmationCode: 'CONF1',
      isSandbox: true,
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: expect.objectContaining({ 'idempotency-key': 'run-1:step-1:stay' }),
    });
  });

  it('returns deterministic car links and a price band without a Geoapify key', async () => {
    const adapter = new DeepLinkCarRentalAdapter();
    const options = await adapter.searchOptions({
      pickupIata: 'LIS',
      pickupDate: '2026-05-10',
      dropoffDate: '2026-05-14',
      currency: 'EUR',
    });

    expect(adapter.mode).toBe('deep_link_only');
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      optionId: 'deep-link-handoff',
      agency: 'Local rental agencies',
      priceBandCents: { min: 4 * 2_800, max: 4 * 7_200 },
      currency: 'EUR',
    });
    expect(options[0]?.verifiedLinks.map((link) => link.provider)).toEqual([
      'Kayak',
      'DiscoverCars',
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Phase 4 spatial clustering', () => {
  it('computes Haversine distance in kilometres', () => {
    expect(haversineKm({ lat: 38.7223, lon: -9.1393 }, { lat: 38.73, lon: -9.1393 })).toBeCloseTo(
      0.86,
      1,
    );
  });

  it('groups POIs within 2.5 km and keeps distant POIs in a separate zone', () => {
    const zones = clusterPois([
      { id: 'a', name: 'A', lat: 38.7223, lon: -9.1393 },
      { id: 'b', name: 'B', lat: 38.73, lon: -9.1393 },
      { id: 'c', name: 'C', lat: 38.8, lon: -9.1393 },
    ]);

    expect(zones).toHaveLength(2);
    expect(zones[0]?.pois.map((poi) => poi.id)).toEqual(['a', 'b']);
    expect(zones[1]?.pois.map((poi) => poi.id)).toEqual(['c']);
    expect(zones[0]?.radiusKm).toBeLessThanOrEqual(2.5);
  });

  it('never schedules a Monday-closed museum on Monday', () => {
    const plans = buildDayPlans(
      [
        { id: 'museum', name: 'Museum', lat: 38.72, lon: -9.14, closedDays: [1] },
        { id: 'park', name: 'Park', lat: 38.73, lon: -9.14 },
      ],
      [{ date: '2026-05-11' }, { date: '2026-05-12' }],
    );

    const monday = plans.find((plan) => plan.date === '2026-05-11');
    const tuesday = plans.find((plan) => plan.date === '2026-05-12');
    const names = (plan: typeof monday) =>
      plan?.zones.flatMap((zone) => zone.pois.map((poi) => poi.name)) ?? [];

    expect(monday?.weekday).toBe(1);
    expect(names(monday)).not.toContain('Museum');
    expect(names(tuesday)).toContain('Museum');
  });

  it('swaps outdoor POIs for indoor ones on rainy days and flags advance booking', () => {
    const [plan] = buildDayPlans(
      [
        {
          id: 'indoor',
          name: 'Indoor Museum',
          lat: 38.72,
          lon: -9.14,
          indoor: true,
          advanceBookingRequired: true,
        },
        { id: 'outdoor', name: 'City Park', lat: 38.73, lon: -9.14, indoor: false },
      ],
      [{ date: '2026-05-10', rainExpected: true }],
    );

    expect(plan?.advanceBookingRequired).toEqual(['Indoor Museum']);
    expect(plan?.rainSwapAlternatives).toEqual(['City Park']);
    expect(plan?.zones.flatMap((zone) => zone.pois.map((poi) => poi.name))).toEqual([
      'Indoor Museum',
    ]);
  });
});

describe('Phase 4 Pareto optimizer', () => {
  it('keeps the documented presets normalized to 1.0', () => {
    for (const preset of Object.values(DEFAULT_WEIGHT_PRESETS)) {
      expect(
        preset.cost +
          preset.timeConvenience +
          preset.comfortQuality +
          preset.locationWalkability,
      ).toBeCloseTo(1);
    }
  });

  it('returns exactly three packages and makes package_a the flight-price champion', () => {
    const packages = optimizeParetoPackages({
      currency: 'EUR',
      primaryPriority: 'flight_price',
      candidates: candidates(),
    });

    expect(packages.map((pkg) => pkg.id)).toEqual(['package_a', 'package_b', 'package_c']);
    expect(packages.map((pkg) => pkg.label)).toEqual([
      'priority_champion',
      'balanced_value',
      'low_friction_comfort',
    ]);

    const flightCost = (pkg: (typeof packages)[number]) =>
      pkg.itemizedCosts.find((item) => item.label === 'Flight')?.amountCents ?? 0;

    expect(flightCost(packages[0]!)).toBe(20_000);
    expect(flightCost(packages[0]!)).toBeLessThan(flightCost(packages[1]!));
    expect(flightCost(packages[0]!)).toBeLessThan(flightCost(packages[2]!));
  });

  it('makes package_a the total-budget champion', () => {
    const packages = optimizeParetoPackages({
      currency: 'EUR',
      primaryPriority: 'total_budget',
      candidates: candidates(),
    });

    expect(packages[0]?.totalCents).toBe(60_000);
    expect(packages[0]?.totalCents).toBeLessThan(packages[1]!.totalCents);
    expect(packages[0]?.totalCents).toBeLessThan(packages[2]!.totalCents);
  });

  it('makes package_a the travel-time champion', () => {
    const packages = optimizeParetoPackages({
      currency: 'EUR',
      primaryPriority: 'travel_time',
      candidates: candidates(),
    });

    expect(
      packages[0]?.itemizedCosts.find((item) => item.label === 'Flight')?.amountCents,
    ).toBe(45_000);
    expect(packages[0]?.totalCents).toBe(143_000);
  });

  it('converts USD candidates into the requested currency within the FX tolerance', () => {
    const usdCandidates = candidates().map((candidate) => ({
      ...candidate,
      flight: candidate.flight ? { ...candidate.flight, currency: 'USD' } : null,
      stay: candidate.stay ? { ...candidate.stay, currency: 'USD' } : null,
      attractions: candidate.attractions.map((attraction) => ({
        ...attraction,
        currency: 'USD',
      })),
    }));

    const packages = optimizeParetoPackages({
      currency: 'EUR',
      primaryPriority: 'total_budget',
      candidates: usdCandidates,
      fxRates: { USD: 0.9 },
    });

    const expected = Math.round(60_000 * 0.9);
    const actual = packages[0]!.totalCents;
    expect(Math.abs(actual - expected) / expected).toBeLessThanOrEqual(0.02);
    expect(packages[0]?.currency).toBe('EUR');
    expect(packages.every((pkg) => pkg.currency === 'EUR')).toBe(true);
  });

  it('rejects a missing FX rate and fewer than three candidates', () => {
    const usdCandidates = candidates().map((candidate) => ({
      ...candidate,
      flight: candidate.flight ? { ...candidate.flight, currency: 'USD' } : null,
    }));

    expect(() =>
      optimizeParetoPackages({
        currency: 'EUR',
        primaryPriority: 'total_budget',
        candidates: usdCandidates,
      }),
    ).toThrow(/Missing FX rate/);

    expect(() =>
      optimizeParetoPackages({
        currency: 'EUR',
        primaryPriority: 'total_budget',
        candidates: candidates().slice(0, 2),
      }),
    ).toThrow(/at least 3/);
  });

  it('prefers within-budget candidates and annotates budget compliance metadata', () => {
    const base = candidates();
    const budgetPool: Candidate[] = [
      ...base,
      {
        id: 'budget-opt-2',
        flight: flight({ offerId: 'flight-2', totalCents: 25_000, stops: 1, durationMinutes: 420 }),
        stay: stay({ optionId: 'stay-2', totalCents: 45_000, rating: 8.2, distanceToCenterKm: 2.5 }),
        car: null,
        attractions: [],
        transitTaxBufferCents: 0,
      },
      {
        id: 'budget-opt-3',
        flight: flight({ offerId: 'flight-3', totalCents: 28_000, stops: 0, durationMinutes: 300 }),
        stay: stay({ optionId: 'stay-3', totalCents: 50_000, rating: 8.9, distanceToCenterKm: 1.0 }),
        car: null,
        attractions: [],
        transitTaxBufferCents: 0,
      },
    ];

    const packages = optimizeParetoPackages({
      currency: 'EUR',
      primaryPriority: 'total_budget',
      candidates: budgetPool,
      maxTotalBudgetCents: 95_000,
    });

    expect(packages.every((pkg) => pkg.withinBudget === true)).toBe(true);
    expect(packages.every((pkg) => (pkg.budgetDeltaCents ?? 1) <= 0)).toBe(true);

    const overBudget = optimizeParetoPackages({
      currency: 'EUR',
      primaryPriority: 'total_budget',
      candidates: base,
      maxTotalBudgetCents: 50_000,
    });
    expect(overBudget[0]?.withinBudget).toBe(false);
    expect(overBudget[0]?.budgetDeltaCents).toBe(10_000);
  });
});

describe('Deterministic flexible date resolver', () => {
  const fixedNow = new Date('2026-12-08T12:00:00Z');

  it('resolves anytime, month, and season modes deterministically to off-peak mid-week windows', () => {
    const anytime = resolveFlexibleDateWindow(
      { dateFlexibility: 'anytime', tripDurationNights: 4 },
      fixedNow,
    );
    expect(anytime.wasResolved).toBe(true);
    expect(anytime.departDate).toBe('2027-01-19');
    expect(anytime.returnDate).toBe('2027-01-23');
    expect(anytime.note).toContain('4 nights');

    const month = resolveFlexibleDateWindow(
      { dateFlexibility: 'month', targetMonth: '2027-05', tripDurationNights: 5 },
      fixedNow,
    );
    expect(month.wasResolved).toBe(true);
    expect(month.departDate.startsWith('2027-05-')).toBe(true);
    expect(month.returnDate).toBe('2027-05-09');

    const spring = resolveFlexibleDateWindow(
      { dateFlexibility: 'season', targetSeason: 'spring', tripDurationNights: 4 },
      fixedNow,
    );
    expect(spring.wasResolved).toBe(true);
    expect(spring.departDate.startsWith('2027-04-')).toBe(true);

    const winter = resolveFlexibleDateWindow(
      { dateFlexibility: 'season', targetSeason: 'winter', tripDurationNights: 4 },
      fixedNow,
    );
    expect(winter.wasResolved).toBe(true);
    expect(winter.departDate.startsWith('2027-02-')).toBe(true);
  });

  it('rejects past target months and preserves exact dates unchanged', () => {
    expect(() =>
      resolveFlexibleDateWindow({ dateFlexibility: 'month', targetMonth: '2026-10' }, fixedNow),
    ).toThrow(/past/);

    const exact = resolveFlexibleDateWindow(
      { departDate: '2027-05-10', returnDate: '2027-05-14', dateFlexibility: 'exact' },
      fixedNow,
    );
    expect(exact).toEqual({
      departDate: '2027-05-10',
      returnDate: '2027-05-14',
      wasResolved: false,
      note: null,
    });
  });
});
