import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BookingQuoteRecordSchema,
  HitlResumeSchema,
  ParetoPackageSchema,
} from '../../src/mastra/schemas/booking';
import {
  TripRequestSchema,
  UserTravelProfileSchema,
  VerifiedLinkSchema,
} from '../../src/mastra/schemas/trip';

const validTrip = {
  userId: 'user-1',
  originIata: 'WAW',
  destinationCity: 'Lisbon',
  departDate: '2026-05-10',
  returnDate: '2026-05-14',
  primaryPriority: 'total_budget' as const,
};

const validEnv = {
  MASTRA_JWT_SECRET: 'a'.repeat(32),
  AUDIT_LOG_SALT: 'b'.repeat(32),
  SANDBOX_ONLY: 'true',
  ENABLE_LIVE_BOOKINGS: 'false',
  ALLOW_UNSAFE_LIVE_OVERRIDE: 'false',
  TURSO_DATABASE_URL: ':memory:',
  TURSO_AUTH_TOKEN: 'test-token',
};

let storage: (typeof import('../../src/mastra/storage/libsql'))['storage'];
let vectorStore: (typeof import('../../src/mastra/storage/libsql'))['vectorStore'];
let libsqlClient: (typeof import('../../src/mastra/storage/libsql'))['libsqlClient'];
let runMigrations: typeof import('../../src/mastra/storage/migrations')['runMigrations'];
let getCachedJson: typeof import('../../src/mastra/storage/cache')['getCachedJson'];
let setCachedJson: typeof import('../../src/mastra/storage/cache')['setCachedJson'];

describe('Phase 1 schemas', () => {
  it('applies user travel profile defaults', () => {
    const profile = UserTravelProfileSchema.parse({});

    expect(profile.preferredCurrency).toBe('USD');
    expect(profile.primaryPriority).toBe('total_budget');
    expect(profile.priorityWeights.cost).toBe(0.4);
    expect(profile.bookingModePreference).toBe('links_only');
  });

  it('normalizes empty homeAirportIata and zero typicalTripNights in profile', () => {
    const profile = UserTravelProfileSchema.parse({
      homeAirportIata: '',
      typicalTripNights: 0,
    });

    expect(profile.homeAirportIata).toBeUndefined();
    expect(profile.typicalTripNights).toBeUndefined();
  });

  it('accepts trip request without userId', () => {
    const { userId: _omitted, ...withoutUserId } = validTrip;
    const request = TripRequestSchema.parse(withoutUserId);
    expect(request.userId).toBeUndefined();
  });

  it('accepts a valid trip request and applies defaults', () => {
    const request = TripRequestSchema.parse(validTrip);

    expect(request.adults).toBe(2);
    expect(request.children).toBe(0);
    expect(request.currency).toBe('EUR');
    expect(request.bookingIntent).toBe('links_only');
  });

  it.each(['WA', 'WARSAW', ''])('rejects invalid origin IATA code %j', (originIata) => {
    expect(TripRequestSchema.safeParse({ ...validTrip, originIata }).success).toBe(false);
  });

  it.each(['2026/05/10', '2026-02-30', 'not-a-date'])(
    'rejects invalid departure date %j',
    (departDate) => {
      expect(TripRequestSchema.safeParse({ ...validTrip, departDate }).success).toBe(false);
    },
  );

  it('rejects a negative maximum budget', () => {
    expect(TripRequestSchema.safeParse({ ...validTrip, maxTotalBudget: -1 }).success).toBe(false);
  });

  it('supports flexible date modes without exact dates and enforces required flex parameters', () => {
    const anytime = TripRequestSchema.parse({
      userId: 'user-1',
      originIata: 'WAW',
      destinationCity: 'Krakow',
      dateFlexibility: 'anytime',
      maxTotalBudget: 1000,
      currency: 'USD',
    });
    expect(anytime.dateFlexibility).toBe('anytime');
    expect(anytime.tripDurationNights).toBeUndefined();
    expect(anytime.primaryPriority).toBe('total_budget');

    const seasonal = TripRequestSchema.parse({
      userId: 'user-1',
      originIata: 'WAW',
      destinationCity: 'Porto',
      dateFlexibility: 'season',
      targetSeason: 'autumn',
      tripDurationNights: 5,
    });
    expect(seasonal.targetSeason).toBe('autumn');
    expect(seasonal.tripDurationNights).toBe(5);

    expect(
      TripRequestSchema.safeParse({
        userId: 'user-1',
        originIata: 'WAW',
        destinationCity: 'Lisbon',
        dateFlexibility: 'exact',
      }).success,
    ).toBe(false);

    expect(
      TripRequestSchema.safeParse({
        userId: 'user-1',
        originIata: 'WAW',
        destinationCity: 'Lisbon',
        dateFlexibility: 'month',
      }).success,
    ).toBe(false);

    expect(
      TripRequestSchema.safeParse({
        userId: 'user-1',
        originIata: 'WAW',
        destinationCity: 'Lisbon',
        dateFlexibility: 'season',
      }).success,
    ).toBe(false);

    const profile = UserTravelProfileSchema.parse({
      preferredVibes: ['walkable', 'food'],
      preferredRegions: ['Europe'],
      typicalTripNights: 4,
    });
    expect(profile.preferredVibes).toEqual(['walkable', 'food']);
    expect(profile.typicalTripNights).toBe(4);
  });

  it('validates verified links, packages, quotes, and HITL resumes', () => {
    expect(
      VerifiedLinkSchema.parse({
        label: 'Flight search',
        url: 'https://www.google.com/travel/flights',
        category: 'flight',
        verificationTier: 'deterministic-search-link',
        provider: 'Google Flights',
      }).url,
    ).toContain('google.com');

    const packageRecord = ParetoPackageSchema.parse({
      id: 'package_a',
      label: 'priority_champion',
      itemizedCosts: [{ label: 'Flight', amountCents: 50_000 }],
      totalCents: 50_000,
      currency: 'EUR',
      score: 0.9,
    });
    expect(packageRecord.verifiedLinks).toEqual([]);

    expect(
      BookingQuoteRecordSchema.parse({
        quoteId: 'quote-1',
        runId: 'run-1',
        ownerUserId: 'user-1',
        itemType: 'bundle',
        provider: 'duffel_test',
        quotedTotalCents: 50_000,
        currency: 'EUR',
        confirmationNonce: 'a'.repeat(32),
        idempotencyKey: 'run-1:step-1:bundle',
        status: 'pending_hitl',
        expiresAtMs: 1_800_000_000_000,
      }).status,
    ).toBe('pending_hitl');

    expect(
      HitlResumeSchema.parse({
        decision: 'decline',
        maxApprovedCents: 0,
        confirmationNonce: 'a'.repeat(32),
      }).bookFlights,
    ).toBe(false);
  });
});

describe('Phase 1 storage', () => {
  let now = 1_000_000;

  beforeAll(async () => {
    for (const [key, value] of Object.entries(validEnv)) {
      vi.stubEnv(key, value);
    }

    ({ storage, vectorStore, libsqlClient } = await import('../../src/mastra/storage/libsql'));
    ({ runMigrations } = await import('../../src/mastra/storage/migrations'));
    ({ getCachedJson, setCachedJson } = await import('../../src/mastra/storage/cache'));
    await runMigrations();
  });

  beforeEach(async () => {
    await libsqlClient.execute('DELETE FROM trip_search_cache');
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await storage.close();
    await vectorStore.close();
    vi.unstubAllEnvs();
  });

  it('creates all custom tables and is idempotent', async () => {
    await expect(runMigrations()).resolves.toBeUndefined();

    const result = await libsqlClient.execute(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (
         'trip_search_cache',
         'provider_quota_state',
         'rate_limit_buckets',
         'booking_quotes',
         'security_audit_logs'
       )`,
    );

    expect(result.rows).toHaveLength(5);
  });

  it('returns cached JSON before expiry and treats expired entries as misses', async () => {
    await setCachedJson('flight:WAW:LIS:2026-05-10', 'serpapi', { totalCents: 42_000 }, 100);

    expect(await getCachedJson('flight:WAW:LIS:2026-05-10')).toEqual({ totalCents: 42_000 });

    now += 100;
    expect(await getCachedJson('flight:WAW:LIS:2026-05-10')).toBeNull();
    expect(await getCachedJson('missing-key')).toBeNull();
  });
});
