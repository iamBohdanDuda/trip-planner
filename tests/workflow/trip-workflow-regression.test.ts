import { runEvals } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FlightBookingAdapter,
  StayBookingAdapter,
} from '../../src/mastra/adapters/booking-types';

const validEnv = {
  MASTRA_JWT_SECRET: 'a'.repeat(32),
  AUDIT_LOG_SALT: 'b'.repeat(32),
  SANDBOX_ONLY: 'true',
  ENABLE_LIVE_BOOKINGS: 'false',
  ALLOW_UNSAFE_LIVE_OVERRIDE: 'false',
  TURSO_DATABASE_URL: ':memory:',
  TURSO_AUTH_TOKEN: 'test-token',
  GOOGLE_GENERATIVE_AI_API_KEY: 'test-google-key',
  GROQ_API_KEY: 'test-groq-key',
  ALLOW_NVIDIA_EVAL: 'false',
};

let libsqlClient: (typeof import('../../src/mastra/storage/libsql'))['libsqlClient'];
let storage: (typeof import('../../src/mastra/storage/libsql'))['storage'];
let vectorStore: (typeof import('../../src/mastra/storage/libsql'))['vectorStore'];
let runMigrations: (typeof import('../../src/mastra/storage/migrations'))['runMigrations'];
let createTripPlanningWorkflow: (typeof import('../../src/mastra/workflows/trip-planning-workflow'))['createTripPlanningWorkflow'];
let linkGroundingScorer: (typeof import('../../src/mastra/evals/trip-scorers'))['linkGroundingScorer'];
let budgetMathScorer: (typeof import('../../src/mastra/evals/trip-scorers'))['budgetMathScorer'];
let priorityAlignmentScorer: (typeof import('../../src/mastra/evals/trip-scorers'))['priorityAlignmentScorer'];

const makeAuthContext = (userId: string): RequestContext => {
  const ctx = new RequestContext();
  ctx.setRaw(MASTRA_NORMALIZED_USER_KEY, { id: userId });
  return ctx;
};

const registerWorkflow = (wf: ReturnType<typeof createTripPlanningWorkflow>) => {
  const instance = new Mastra({
    storage,
    workflows: { 'trip-planning-workflow': wf },
  });
  return instance.getWorkflow('trip-planning-workflow');
};

const baseTripInput = (
  userId = 'user-1',
  bookingIntent: 'links_only' | 'sandbox_book_with_approval' = 'sandbox_book_with_approval',
  primaryPriority: 'flight_price' | 'total_budget' = 'flight_price',
) => ({
  userId,
  originIata: 'WAW',
  destinationCity: 'Lisbon',
  destinationIata: 'LIS',
  departDate: '2026-05-10',
  returnDate: '2026-05-14',
  adults: 2,
  children: 0,
  currency: 'EUR',
  primaryPriority,
  needCarRental: false,
  stayType: 'apartment' as const,
  bookingIntent,
});

const stubOfflineServices = (usdToEurRate = 0.9) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.frankfurter.app')) {
        return new Response(
          JSON.stringify({ amount: 1, base: 'USD', date: '2026-05-01', rates: { EUR: usdToEurRate } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('api.open-meteo.com')) {
        return new Response(
          JSON.stringify({
            daily: {
              time: ['2026-05-10', '2026-05-11', '2026-05-12', '2026-05-13', '2026-05-14'],
              temperature_2m_max: [22, 23, 21, 20, 22],
              temperature_2m_min: [14, 14, 13, 13, 14],
              precipitation_probability_max: [10, 20, 60, 10, 5],
              precipitation_sum: [0, 0, 8, 0, 0],
              weather_code: [1, 2, 61, 1, 0],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('offline stub', { status: 503 });
    }),
  );
};

beforeAll(async () => {
  for (const [key, value] of Object.entries(validEnv)) {
    vi.stubEnv(key, value);
  }

  ({ libsqlClient, storage, vectorStore } = await import('../../src/mastra/storage/libsql'));
  ({ runMigrations } = await import('../../src/mastra/storage/migrations'));
  await runMigrations();

  ({ createTripPlanningWorkflow } = await import('../../src/mastra/workflows/trip-planning-workflow'));
  ({ linkGroundingScorer, budgetMathScorer, priorityAlignmentScorer } = await import(
    '../../src/mastra/evals/trip-scorers'
  ));
});

beforeEach(async () => {
  await libsqlClient.execute('DELETE FROM booking_quotes');
  await libsqlClient.execute('DELETE FROM security_audit_logs');
  await libsqlClient.execute('DELETE FROM rate_limit_buckets');
  await libsqlClient.execute('DELETE FROM trip_search_cache');
  stubOfflineServices(0.9);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await storage.close();
  await vectorStore.close();
  vi.unstubAllEnvs();
});

describe('Phase 6 Workflow HITL & Scorer Regression Suite', () => {
  it('5. rejects cross-user resume() hijack and invalid confirmationNonce without booking', async () => {
    const createOrderMock = vi.fn(async () => ({
      orderId: 'ord_never',
      bookingReference: 'NONE',
      totalCents: 30_000,
      currency: 'EUR',
      isSandbox: true,
    }));

    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_a',
          airline: 'TAP',
          flightNumber: 'TP101',
          totalCents: 30_000,
          currency: 'EUR',
          stops: 0,
          durationMinutes: 240,
          departTime: '2026-05-10T08:00:00Z',
          arriveTime: '2026-05-10T12:00:00Z',
          verifiedLinks: [],
        },
      ],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: 30_000,
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: createOrderMock,
    };

    const wf = registerWorkflow(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('user-a', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('user-a'),
    });

    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const suspendStepId = initial.suspended[0]![0]!;
    const suspendPayload = initial.steps[suspendStepId]?.suspendPayload as {
      quoteId: string;
      quotedTotalCents: number;
      confirmationNonce: string;
    };

    // User B tries to hijack User A's suspended quote.
    const hijack = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: suspendPayload.quotedTotalCents + 10_000,
        confirmationNonce: suspendPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-b'),
    });
    expect(hijack.status).toBe('failed');
    expect(createOrderMock).not.toHaveBeenCalled();

    // User A with forged nonce on a fresh suspended run is also rejected.
    const run2 = await wf.createRun();
    const initial2 = await run2.start({
      inputData: baseTripInput('user-a', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('user-a'),
    });
    expect(initial2.status).toBe('suspended');
    if (initial2.status !== 'suspended') throw new Error('Expected suspended');

    const badNonce = await run2.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: suspendPayload.quotedTotalCents + 10_000,
        confirmationNonce: 'f'.repeat(64),
      },
      requestContext: makeAuthContext('user-a'),
    });
    expect(badNonce.status).toBe('failed');
    expect(createOrderMock).not.toHaveBeenCalled();

    const quote = await libsqlClient.execute({
      sql: 'SELECT status FROM booking_quotes WHERE quote_id = ?',
      args: [suspendPayload.quoteId],
    });
    expect(quote.rows[0]?.status).toBe('pending_hitl');

    const audits = await libsqlClient.execute(
      "SELECT event_type, details_json FROM security_audit_logs WHERE event_type = 'AUTH_DENIED'",
    );
    expect(audits.rows).toHaveLength(2);
  });

  it('6. re-suspends when live repriceOffer() drifts +12% (>5%) and books only after explicit re-approval', async () => {
    let repriceCents = 33_600; // +12% over 30,000
    const createOrderMock = vi.fn(async () => ({
      orderId: 'ord_reapproved',
      bookingReference: 'TAP999',
      totalCents: repriceCents,
      currency: 'EUR',
      isSandbox: true,
    }));

    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_drift_12',
          airline: 'TAP',
          flightNumber: 'TP101',
          totalCents: 30_000,
          currency: 'EUR',
          stops: 0,
          durationMinutes: 240,
          departTime: '2026-05-10T08:00:00Z',
          arriveTime: '2026-05-10T12:00:00Z',
          verifiedLinks: [],
        },
      ],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: repriceCents,
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: createOrderMock,
    };

    const wf = registerWorkflow(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('user-1', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('user-1'),
    });
    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const firstPayload = initial.steps[initial.suspended[0]![0]!]?.suspendPayload as {
      quotedTotalCents: number;
      confirmationNonce: string;
    };

    // First resume sees +12% drift -> must re-suspend without calling createOrder.
    const drifted = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: firstPayload.quotedTotalCents + 20_000,
        confirmationNonce: firstPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-1'),
    });

    expect(drifted.status).toBe('suspended');
    if (drifted.status !== 'suspended') throw new Error('Expected re-suspended');
    expect(createOrderMock).not.toHaveBeenCalled();

    const driftPayload = drifted.steps[drifted.suspended[0]![0]!]?.suspendPayload as {
      quotedTotalCents: number;
      previousQuotedTotalCents?: number;
      confirmationNonce: string;
    };
    expect(driftPayload.quotedTotalCents).toBeGreaterThan(firstPayload.quotedTotalCents);
    expect(driftPayload.previousQuotedTotalCents).toBe(firstPayload.quotedTotalCents);

    const driftAudit = await libsqlClient.execute(
      "SELECT event_type FROM security_audit_logs WHERE event_type = 'PRICE_DRIFT_RESUSPEND'",
    );
    expect(driftAudit.rows).toHaveLength(1);

    // Explicit re-approval at the new quoted price completes sandbox booking once.
    const confirmed = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: driftPayload.quotedTotalCents,
        confirmationNonce: driftPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-1'),
    });
    expect(confirmed.status).toBe('success');
    if (confirmed.status !== 'success') throw new Error('Expected success');
    expect(confirmed.result.status).toBe('sandbox_booked');
    expect(createOrderMock).toHaveBeenCalledTimes(1);
  });

  it('7. enforces idempotent retry on concurrent resume() calls (only 1 order created)', async () => {
    const createOrderMock = vi.fn(async (input: { idempotencyKey: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        orderId: 'ord_idempotent',
        bookingReference: `REF-${input.idempotencyKey.slice(0, 6)}`,
        totalCents: 30_000,
        currency: 'EUR',
        isSandbox: true,
      };
    });

    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_idem',
          airline: 'TAP',
          flightNumber: 'TP101',
          totalCents: 30_000,
          currency: 'EUR',
          stops: 0,
          durationMinutes: 240,
          departTime: '2026-05-10T08:00:00Z',
          arriveTime: '2026-05-10T12:00:00Z',
          verifiedLinks: [],
        },
      ],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: 30_000,
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: createOrderMock,
    };

    const wf = registerWorkflow(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('user-1', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('user-1'),
    });
    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const payload = initial.steps[initial.suspended[0]![0]!]?.suspendPayload as {
      quotedTotalCents: number;
      confirmationNonce: string;
    };

    const resumeArgs = {
      step: 'hitl-booking-gate' as const,
      resumeData: {
        decision: 'approve' as const,
        selectedPackageId: 'package_a' as const,
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: payload.quotedTotalCents + 5_000,
        confirmationNonce: payload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-1'),
    };

    const [r1, r2] = await Promise.allSettled([run.resume(resumeArgs), run.resume(resumeArgs)]);
    const outcomes = [r1, r2].map((r) => (r.status === 'fulfilled' ? r.value.status : 'rejected'));

    expect(outcomes).toContain('success');
    expect(createOrderMock).toHaveBeenCalledTimes(1);
    expect(createOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `${run.runId}:hitl-booking-gate:flight`,
      }),
    );
  });

  it('8. exits cleanly via bail() when user declines booking and delivers working links', async () => {
    const createOrderMock = vi.fn();
    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: 0,
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: createOrderMock,
    };

    const wf = registerWorkflow(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('user-1', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('user-1'),
    });
    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const payload = initial.steps[initial.suspended[0]![0]!]?.suspendPayload as {
      quoteId: string;
      confirmationNonce: string;
    };

    const declined = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'decline',
        bookFlights: false,
        bookStay: false,
        maxApprovedCents: 0,
        confirmationNonce: payload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-1'),
    });

    expect(declined.status).toBe('success');
    if (declined.status !== 'success') throw new Error('Expected success');
    expect(declined.result.status).toBe('declined_links_delivered');
    expect(declined.result.verifiedLinks.length).toBeGreaterThanOrEqual(3);
    expect(createOrderMock).not.toHaveBeenCalled();

    const quote = await libsqlClient.execute({
      sql: 'SELECT status FROM booking_quotes WHERE quote_id = ?',
      args: [payload.quoteId],
    });
    expect(quote.rows[0]?.status).toBe('bailed');

    const audit = await libsqlClient.execute(
      "SELECT event_type FROM security_audit_logs WHERE event_type = 'HITL_BAILED'",
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('scores end-to-end links_only workflow output at 1.0 across all Phase 6 createScorer evals via runEvals', async () => {
    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_cheap',
          airline: 'Ryanair',
          flightNumber: 'FR101',
          totalCents: 10_000,
          currency: 'USD', // 9,000 EUR at 0.9 FX
          stops: 1,
          durationMinutes: 270,
          departTime: '2026-05-10T06:00:00Z',
          arriveTime: '2026-05-10T10:30:00Z',
          verifiedLinks: [],
        },
        {
          offerId: 'off_mid',
          airline: 'TAP',
          flightNumber: 'TP202',
          totalCents: 20_000,
          currency: 'EUR',
          stops: 0,
          durationMinutes: 230,
          departTime: '2026-05-10T09:00:00Z',
          arriveTime: '2026-05-10T12:50:00Z',
          verifiedLinks: [],
        },
      ],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: 20_000,
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: async () => ({
        orderId: 'ord_unused',
        bookingReference: 'UNUSED',
        totalCents: 0,
        currency: 'EUR',
        isSandbox: true,
      }),
    };

    const stayAdapter: StayBookingAdapter = {
      mode: 'sandbox',
      searchRates: async () => [
        {
          optionId: 'stay_1',
          name: 'Alfama Studio',
          area: 'Alfama',
          nightlyCents: 10_000,
          totalCents: 40_000,
          currency: 'EUR',
          rating: 8.6,
          distanceToCenterKm: 1.1,
          cancellationPolicy: 'Free cancel',
          source: 'liteapi_sandbox',
          verifiedLinks: [],
        },
        {
          optionId: 'stay_2',
          name: 'Chiado Boutique',
          area: 'Chiado',
          nightlyCents: 15_000,
          totalCents: 60_000,
          currency: 'EUR',
          rating: 9.4,
          distanceToCenterKm: 0.3,
          cancellationPolicy: 'Free cancel',
          source: 'liteapi_sandbox',
          verifiedLinks: [],
        },
      ],
      prebook: async () => ({
        prebookId: 'pre_unused',
        totalCents: 40_000,
        currency: 'EUR',
        cancellationPolicy: 'Free cancel',
      }),
      confirmBooking: async () => ({
        bookingId: 'book_unused',
        hotelConfirmationCode: 'UNUSED',
        isSandbox: true,
      }),
    };

    const wf = registerWorkflow(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        stayAdapter: () => stayAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const evalSummary = await runEvals({
      target: wf,
      data: [
        {
          input: baseTripInput('user-1', 'links_only', 'flight_price'),
          requestContext: makeAuthContext('user-1'),
          groundTruth: {
            currency: 'EUR',
            primaryPriority: 'flight_price',
          },
        },
      ],
      scorers: [linkGroundingScorer, budgetMathScorer, priorityAlignmentScorer],
      gates: [linkGroundingScorer, budgetMathScorer, priorityAlignmentScorer],
    });

    expect(evalSummary.verdict).toBe('passed');
    expect(evalSummary.scores['link-grounding-scorer']).toBe(1);
    expect(evalSummary.scores['budget-math-scorer']).toBe(1);
    expect(evalSummary.scores['priority-alignment-scorer']).toBe(1);
  });

  it('resolves seasonal flexible dates, respects maxTotalBudget, and scores 1.0 across Phase 6 evals', async () => {
    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_budget_ok',
          airline: 'LOT',
          flightNumber: 'LO101',
          totalCents: 30_000,
          currency: 'USD',
          stops: 1,
          durationMinutes: 240,
          departTime: '2027-04-06T08:00:00Z',
          arriveTime: '2027-04-06T12:00:00Z',
          verifiedLinks: [],
        },
        {
          offerId: 'off_expensive',
          airline: 'TAP',
          flightNumber: 'TP202',
          totalCents: 80_000,
          currency: 'USD',
          stops: 0,
          durationMinutes: 180,
          departTime: '2027-04-06T10:00:00Z',
          arriveTime: '2027-04-06T13:00:00Z',
          verifiedLinks: [],
        },
      ],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: 30_000,
        currency: 'USD',
        expiresAt: '2027-04-01T00:00:00Z',
      }),
      createOrder: async () => ({
        orderId: 'ord_unused',
        bookingReference: 'UNUSED',
        totalCents: 0,
        currency: 'USD',
        isSandbox: true,
      }),
    };

    const stayAdapter: StayBookingAdapter = {
      mode: 'sandbox',
      searchRates: async () => [
        {
          optionId: 'stay_cheap',
          name: 'Old Town Studio',
          area: 'Old Town',
          nightlyCents: 10_000,
          totalCents: 40_000,
          currency: 'USD',
          rating: 8.5,
          distanceToCenterKm: 0.7,
          cancellationPolicy: 'Free cancel',
          source: 'liteapi_sandbox',
          verifiedLinks: [],
        },
        {
          optionId: 'stay_mid',
          name: 'Central Boutique',
          area: 'Center',
          nightlyCents: 13_000,
          totalCents: 52_000,
          currency: 'USD',
          rating: 9.0,
          distanceToCenterKm: 0.4,
          cancellationPolicy: 'Free cancel',
          source: 'liteapi_sandbox',
          verifiedLinks: [],
        },
        {
          optionId: 'stay_lux',
          name: 'Grand Palace',
          area: 'Center',
          nightlyCents: 25_000,
          totalCents: 100_000,
          currency: 'USD',
          rating: 9.6,
          distanceToCenterKm: 0.2,
          cancellationPolicy: 'Free cancel',
          source: 'liteapi_sandbox',
          verifiedLinks: [],
        },
      ],
      prebook: async () => ({
        prebookId: 'pre_unused',
        totalCents: 40_000,
        currency: 'USD',
        cancellationPolicy: 'Free cancel',
      }),
      confirmBooking: async () => ({
        bookingId: 'book_unused',
        hotelConfirmationCode: 'UNUSED',
        isSandbox: true,
      }),
    };

    const wf = registerWorkflow(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        stayAdapter: () => stayAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const directRes = await run.start({
      inputData: {
        userId: 'user-1',
        originIata: 'WAW',
        destinationCity: 'Krakow',
        dateFlexibility: 'season',
        targetSeason: 'spring',
        tripDurationNights: 4,
        adults: 2,
        children: 0,
        currency: 'USD',
        maxTotalBudget: 1000,
        primaryPriority: 'total_budget',
        needCarRental: false,
        stayType: 'either',
        bookingIntent: 'links_only',
      },
      requestContext: makeAuthContext('user-1'),
    });

    expect(directRes.status).toBe('success');
    if (directRes.status !== 'success') throw new Error('Expected success');
    expect(directRes.result.flexibleDateNote).toContain('spring');
    expect(directRes.result.budgetSummary?.exceedsMaxBudget).toBe(false);
    expect(directRes.result.packages[0]?.withinBudget).toBe(true);

    const evalSummary = await runEvals({
      target: wf,
      data: [
        {
          input: {
            userId: 'user-1',
            originIata: 'WAW',
            destinationCity: 'Krakow',
            dateFlexibility: 'season',
            targetSeason: 'spring',
            tripDurationNights: 4,
            adults: 2,
            children: 0,
            currency: 'USD',
            maxTotalBudget: 1000,
            primaryPriority: 'total_budget',
            needCarRental: false,
            stayType: 'either',
            bookingIntent: 'links_only',
          },
          requestContext: makeAuthContext('user-1'),
          groundTruth: {
            currency: 'USD',
            primaryPriority: 'total_budget',
          },
        },
      ],
      scorers: [linkGroundingScorer, budgetMathScorer, priorityAlignmentScorer],
      gates: [linkGroundingScorer, budgetMathScorer, priorityAlignmentScorer],
    });

    expect(evalSummary.verdict).toBe('passed');
    expect(evalSummary.scores['link-grounding-scorer']).toBe(1);
    expect(evalSummary.scores['budget-math-scorer']).toBe(1);
    expect(evalSummary.scores['priority-alignment-scorer']).toBe(1);
  });
});
