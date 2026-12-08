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

let libsqlClient: typeof import('../../src/mastra/storage/libsql')['libsqlClient'];
let storage: typeof import('../../src/mastra/storage/libsql')['storage'];
let vectorStore: typeof import('../../src/mastra/storage/libsql')['vectorStore'];
let runMigrations: typeof import('../../src/mastra/storage/migrations')['runMigrations'];
let mastra: typeof import('../../src/mastra/index')['mastra'];
let quarantineExtractorAgent: typeof import('../../src/mastra/agents/quarantine-extractor-agent')['quarantineExtractorAgent'];
let intakePriorityAgent: typeof import('../../src/mastra/agents/intake-priority-agent')['intakePriorityAgent'];
let destinationRecommendationAgent: typeof import('../../src/mastra/agents/destination-recommendation-agent')['destinationRecommendationAgent'];
let itineraryNarratorAgent: typeof import('../../src/mastra/agents/itinerary-narrator-agent')['itineraryNarratorAgent'];
let VERIFIED_URL_REGISTRY_KEY: typeof import('../../src/mastra/agents/itinerary-narrator-agent')['VERIFIED_URL_REGISTRY_KEY'];
let tripConciergeSupervisor: typeof import('../../src/mastra/agents/trip-concierge-supervisor')['tripConciergeSupervisor'];
let createTripPlanningWorkflow: typeof import('../../src/mastra/workflows/trip-planning-workflow')['createTripPlanningWorkflow'];
let VerifiedUrlRegistry: typeof import('../../src/mastra/links/link-verifier')['VerifiedUrlRegistry'];

const makeAuthContext = (userId: string): RequestContext => {
  const ctx = new RequestContext();
  ctx.setRaw(MASTRA_NORMALIZED_USER_KEY, { id: userId });
  return ctx;
};

const registerWithStorage = (
  wf: ReturnType<typeof createTripPlanningWorkflow>,
) => {
  const instance = new Mastra({
    storage,
    workflows: { 'trip-planning-workflow': wf },
  });
  return instance.getWorkflow('trip-planning-workflow');
};

const baseTripInput = (userId = 'user-1', bookingIntent: 'links_only' | 'sandbox_book_with_approval' = 'links_only') => ({
  userId,
  originIata: 'WAW',
  destinationCity: 'Lisbon',
  destinationIata: 'LIS',
  departDate: '2026-05-10',
  returnDate: '2026-05-14',
  adults: 2,
  children: 0,
  currency: 'EUR',
  primaryPriority: 'total_budget' as const,
  needCarRental: false,
  stayType: 'apartment' as const,
  bookingIntent,
});

beforeAll(async () => {
  for (const [key, value] of Object.entries(validEnv)) {
    vi.stubEnv(key, value);
  }

  ({ libsqlClient, storage, vectorStore } = await import('../../src/mastra/storage/libsql'));
  ({ runMigrations } = await import('../../src/mastra/storage/migrations'));
  await runMigrations();

  ({ mastra } = await import('../../src/mastra/index'));
  ({ quarantineExtractorAgent } = await import('../../src/mastra/agents/quarantine-extractor-agent'));
  ({ intakePriorityAgent } = await import('../../src/mastra/agents/intake-priority-agent'));
  ({ destinationRecommendationAgent } = await import(
    '../../src/mastra/agents/destination-recommendation-agent'
  ));
  ({ itineraryNarratorAgent, VERIFIED_URL_REGISTRY_KEY } = await import(
    '../../src/mastra/agents/itinerary-narrator-agent'
  ));
  ({ tripConciergeSupervisor } = await import('../../src/mastra/agents/trip-concierge-supervisor'));
  ({ createTripPlanningWorkflow } = await import('../../src/mastra/workflows/trip-planning-workflow'));
  ({ VerifiedUrlRegistry } = await import('../../src/mastra/links/link-verifier'));
});

beforeEach(async () => {
  await libsqlClient.execute('DELETE FROM booking_quotes');
  await libsqlClient.execute('DELETE FROM security_audit_logs');
  await libsqlClient.execute('DELETE FROM rate_limit_buckets');
  await libsqlClient.execute('DELETE FROM trip_search_cache');

  // Offline fetch stub so parallel tools degrade deterministically without network access.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3, 0.4] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('offline stub', { status: 503 });
    }),
  );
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

describe('Phase 5 Mastra v1 wiring and workflow lifecycle', () => {
  it('registers agents, workflow, storage, vectors, auth, and wired scorers map', async () => {
    const workflows = mastra.listWorkflows();
    expect(Object.keys(workflows)).toContain('trip-planning-workflow');
    expect(mastra.getWorkflow('trip-planning-workflow').id).toBe('trip-planning-workflow');

    const agents = mastra.listAgents();
    expect(Object.keys(agents)).toEqual(
      expect.arrayContaining([
        'tripConciergeSupervisor',
        'intakePriorityAgent',
        'destinationRecommendationAgent',
        'quarantineExtractorAgent',
        'itineraryNarratorAgent',
      ]),
    );
    expect(Object.keys(mastra.listScorers() ?? {})).toEqual(
      expect.arrayContaining([
        'linkGroundingScorer',
        'budgetMathScorer',
        'priorityAlignmentScorer',
      ]),
    );
    expect(mastra.getServer()?.auth).toBeDefined();
  });

  it('enforces zero tools on quarantineExtractorAgent and Supervisor v1 config', async () => {
    const quarantineTools = await quarantineExtractorAgent.listTools();
    expect(Object.keys(quarantineTools)).toHaveLength(0);

    const subagents = await tripConciergeSupervisor.listAgents();
    expect(Object.keys(subagents)).toEqual(
      expect.arrayContaining([
        'intakePriorityAgent',
        'destinationRecommendationAgent',
        'itineraryNarratorAgent',
      ]),
    );

    const recommenderTools = await destinationRecommendationAgent.listTools();
    expect(Object.keys(recommenderTools)).toHaveLength(0);

    const { LinkGroundingOutputProcessor } = await import(
      '../../src/mastra/security/output-processors'
    );
    const recommenderOutputs = await destinationRecommendationAgent.listConfiguredOutputProcessors();
    expect(recommenderOutputs.length).toBe(1);
    const recGuard = recommenderOutputs[0];
    if (!(recGuard instanceof LinkGroundingOutputProcessor)) {
      throw new Error('Expected LinkGroundingOutputProcessor');
    }
    const [scrubbedRec] = await recGuard.processOutputResult({
      messages: [
        {
          id: 'rec-1',
          role: 'assistant',
          createdAt: new Date(0),
          content: {
            format: 2,
            parts: [
              {
                type: 'text',
                text: 'Visit Krakow (~$850 approx). Link: https://booking.com/krakow and [Flights](https://google.com/flights).',
              },
            ],
          },
        },
      ],
      abort: (reason?: string): never => {
        throw new Error(reason);
      },
    });
    const recText = scrubbedRec!.content.parts
      .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
      .map((p) => p.text)
      .join('');
    expect(recText).not.toContain('https://');
    expect(recText).toContain('[unverified link removed]');

    const intakeTools = await intakePriorityAgent.listTools();
    expect(Object.keys(intakeTools)).toContain('resolveFlexibleDatesTool');

    const supervisorWorkflows = await tripConciergeSupervisor.listWorkflows();
    expect(Object.keys(supervisorWorkflows)).toContain('tripPlanningWorkflow');

    const bgConfig = tripConciergeSupervisor.getBackgroundTasksConfig();
    const bgTools =
      bgConfig?.tools && typeof bgConfig.tools === 'object' ? bgConfig.tools : undefined;
    expect(bgTools?.['workflow-tripPlanningWorkflow']).toEqual({
      enabled: true,
      timeoutMs: 300_000,
    });

    const narratorOutputs = await itineraryNarratorAgent.listOutputProcessors(
      (() => {
        const ctx = new RequestContext();
        ctx.set(
          VERIFIED_URL_REGISTRY_KEY,
          new VerifiedUrlRegistry().add({
            label: 'Google Flights',
            url: 'https://www.google.com/travel/flights?q=WAW+LIS',
            category: 'flight',
            verificationTier: 'deterministic-search-link',
            provider: 'Google Flights',
          }),
        );
        return ctx;
      })(),
    );
    expect(narratorOutputs.length).toBeGreaterThan(0);

    const intakeInputs = await intakePriorityAgent.listInputProcessors();
    expect(intakeInputs.length).toBeGreaterThanOrEqual(1);
  });

  it('completes links_only flow with 3 Pareto packages and verified links', async () => {
    const wf = registerWithStorage(createTripPlanningWorkflow({ enforceDailyRateLimit: false }));
    const run = await wf.createRun();
    const result = await run.start({
      inputData: baseTripInput('user-1', 'links_only'),
      requestContext: makeAuthContext('user-1'),
    });

    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('Expected success');

    expect(result.result.status).toBe('completed_links_delivered');
    expect(result.result.packages).toHaveLength(3);
    expect(result.result.packages.map((p) => p.id)).toEqual([
      'package_a',
      'package_b',
      'package_c',
    ]);
    expect(result.result.verifiedLinks.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects workflow invocation when authenticated user mismatches inputData.userId', async () => {
    const wf = registerWithStorage(createTripPlanningWorkflow({ enforceDailyRateLimit: false }));
    const run = await wf.createRun();
    const result = await run.start({
      inputData: baseTripInput('victim-user', 'links_only'),
      requestContext: makeAuthContext('attacker-user'),
    });

    expect(result.status).toBe('failed');
  });

  it('suspends for HITL approval and executes idempotent sandbox bookings on valid resume', async () => {
    const createOrderMock = vi.fn(async () => ({
      orderId: 'ord_test_1',
      bookingReference: 'DUFFEL123',
      totalCents: 30_000,
      currency: 'EUR',
      isSandbox: true,
    }));
    const confirmBookingMock = vi.fn(async () => ({
      bookingId: 'lite_book_1',
      hotelConfirmationCode: 'LITE456',
      isSandbox: true,
    }));

    const mockFlightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_test_a',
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
        {
          offerId: 'off_test_b',
          airline: 'Ryanair',
          flightNumber: 'FR202',
          totalCents: 20_000,
          currency: 'EUR',
          stops: 1,
          durationMinutes: 360,
          departTime: '2026-05-10T06:00:00Z',
          arriveTime: '2026-05-10T12:00:00Z',
          verifiedLinks: [],
        },
      ],
      repriceOffer: async (offerId) => ({
        offerId,
        totalCents: offerId === 'off_test_b' ? 20_000 : 30_000,
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: createOrderMock,
    };

    const mockStayAdapter: StayBookingAdapter = {
      mode: 'sandbox',
      searchRates: async () => [
        {
          optionId: 'rate_test_a',
          name: 'Chiado Loft',
          area: 'Chiado',
          nightlyCents: 12_500,
          totalCents: 50_000,
          currency: 'EUR',
          rating: 9.0,
          distanceToCenterKm: 0.8,
          cancellationPolicy: 'Free cancel until May 5',
          source: 'liteapi_sandbox',
          verifiedLinks: [],
        },
      ],
      prebook: async () => ({
        prebookId: 'prebook_1',
        totalCents: 50_000,
        currency: 'EUR',
        cancellationPolicy: 'Free cancel until May 5',
      }),
      confirmBooking: confirmBookingMock,
    };

    const wf = registerWithStorage(
      createTripPlanningWorkflow({
        flightAdapter: () => mockFlightAdapter,
        stayAdapter: () => mockStayAdapter,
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

    const suspendStepId = initial.suspended[0]![0]!;
    const suspendPayload = initial.steps[suspendStepId]?.suspendPayload as {
      quoteId: string;
      quotedTotalCents: number;
      confirmationNonce: string;
    };
    expect(suspendPayload.confirmationNonce.length).toBeGreaterThanOrEqual(32);

    const resumed = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: true,
        maxApprovedCents: suspendPayload.quotedTotalCents + 10_000,
        confirmationNonce: suspendPayload.confirmationNonce,
        ephemeralTravelerContact: {
          fullName: 'Ada Lovelace',
          email: 'ada@example.test',
        },
      },
      requestContext: makeAuthContext('user-1'),
    });

    expect(resumed.status).toBe('success');
    if (resumed.status !== 'success') throw new Error('Expected success');
    expect(resumed.result.status).toBe('sandbox_booked');
    expect(createOrderMock).toHaveBeenCalledTimes(1);
    expect(confirmBookingMock).toHaveBeenCalledTimes(1);
  });

  it('bails with working links when user declines on resume', async () => {
    const wf = registerWithStorage(createTripPlanningWorkflow({ enforceDailyRateLimit: false }));
    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('user-1', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('user-1'),
    });

    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const suspendStepId = initial.suspended[0]![0]!;
    const suspendPayload = initial.steps[suspendStepId]?.suspendPayload as {
      confirmationNonce: string;
    };

    const resumed = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'decline',
        bookFlights: false,
        bookStay: false,
        maxApprovedCents: 0,
        confirmationNonce: suspendPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-1'),
    });

    expect(resumed.status).toBe('success');
    if (resumed.status !== 'success') throw new Error('Expected success');
    expect(resumed.result.status).toBe('declined_links_delivered');
    expect(resumed.result.verifiedLinks.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects cross-user resume hijack without booking and logs AUTH_DENIED', async () => {
    const createOrderMock = vi.fn(async () => ({
      orderId: 'ord_should_not_exist',
      bookingReference: 'NONE',
      totalCents: 99_000,
      currency: 'EUR',
      isSandbox: true,
    }));

    const flightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_hijack',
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

    const wf = registerWithStorage(
      createTripPlanningWorkflow({
        flightAdapter: () => flightAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('owner-user', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('owner-user'),
    });
    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const suspendStepId = initial.suspended[0]![0]!;
    const suspendPayload = initial.steps[suspendStepId]?.suspendPayload as {
      quotedTotalCents: number;
      confirmationNonce: string;
    };

    const hijack = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: suspendPayload.quotedTotalCents + 100_000,
        confirmationNonce: suspendPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('attacker-user'),
    });
    expect(hijack.status).toBe('failed');
    expect(createOrderMock).not.toHaveBeenCalled();

    const auditRows = await libsqlClient.execute(
      'SELECT event_type FROM security_audit_logs ORDER BY created_at_ms ASC',
    );
    expect(auditRows.rows.map((r) => String(r.event_type))).toContain('AUTH_DENIED');
  });

  it('re-suspends on >5% price drift without booking and logs PRICE_DRIFT_RESUSPEND', async () => {
    const createOrderMock = vi.fn(async () => ({
      orderId: 'ord_should_not_exist',
      bookingReference: 'NONE',
      totalCents: 99_000,
      currency: 'EUR',
      isSandbox: true,
    }));

    const driftFlightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_drift',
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
        totalCents: 60_000, // +30,000 cents -> >5% total drift
        currency: 'EUR',
        expiresAt: '2026-05-10T00:00:00Z',
      }),
      createOrder: createOrderMock,
    };

    const wf = registerWithStorage(
      createTripPlanningWorkflow({
        flightAdapter: () => driftFlightAdapter,
        enforceDailyRateLimit: false,
      }),
    );

    const run = await wf.createRun();
    const initial = await run.start({
      inputData: baseTripInput('owner-user', 'sandbox_book_with_approval'),
      requestContext: makeAuthContext('owner-user'),
    });
    expect(initial.status).toBe('suspended');
    if (initial.status !== 'suspended') throw new Error('Expected suspended');

    const suspendStepId = initial.suspended[0]![0]!;
    const suspendPayload = initial.steps[suspendStepId]?.suspendPayload as {
      quotedTotalCents: number;
      confirmationNonce: string;
    };

    const drifted = await run.resume({
      step: 'hitl-booking-gate',
      resumeData: {
        decision: 'approve',
        selectedPackageId: 'package_a',
        bookFlights: true,
        bookStay: false,
        maxApprovedCents: suspendPayload.quotedTotalCents + 100_000,
        confirmationNonce: suspendPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('owner-user'),
    });
    expect(drifted.status).toBe('suspended');
    expect(createOrderMock).not.toHaveBeenCalled();

    const auditRows = await libsqlClient.execute(
      'SELECT event_type FROM security_audit_logs ORDER BY created_at_ms ASC',
    );
    expect(auditRows.rows.map((r) => String(r.event_type))).toContain('PRICE_DRIFT_RESUSPEND');
  });

  it('prevents duplicate orders on concurrent resume()', async () => {
    const createOrderMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        orderId: 'ord_once',
        bookingReference: 'ONCE123',
        totalCents: 30_000,
        currency: 'EUR',
        isSandbox: true,
      };
    });

    const slowFlightAdapter: FlightBookingAdapter = {
      mode: 'sandbox',
      searchOffers: async () => [
        {
          offerId: 'off_once',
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

    const wf = registerWithStorage(
      createTripPlanningWorkflow({
        flightAdapter: () => slowFlightAdapter,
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

    const suspendStepId = initial.suspended[0]![0]!;
    const suspendPayload = initial.steps[suspendStepId]?.suspendPayload as {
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
        maxApprovedCents: suspendPayload.quotedTotalCents + 10_000,
        confirmationNonce: suspendPayload.confirmationNonce,
      },
      requestContext: makeAuthContext('user-1'),
    };

    const [first, second] = await Promise.allSettled([
      run.resume(resumeArgs),
      run.resume(resumeArgs),
    ]);

    const statuses = [first, second].map((res) =>
      res.status === 'fulfilled' ? res.value.status : 'rejected',
    );
    expect(statuses).toContain('success');
    expect(createOrderMock).toHaveBeenCalledTimes(1);
  });

  it('completes links_only flow with flexible anytime dates and budget-gap metadata', async () => {
    const wf = registerWithStorage(createTripPlanningWorkflow({ enforceDailyRateLimit: false }));
    const run = await wf.createRun();
    const result = await run.start({
      inputData: {
        userId: 'user-1',
        originIata: 'JFK',
        destinationCity: 'Krakow',
        dateFlexibility: 'anytime',
        tripDurationNights: 4,
        adults: 2,
        children: 0,
        currency: 'USD',
        maxTotalBudget: 500,
        primaryPriority: 'total_budget',
        needCarRental: false,
        stayType: 'either',
        bookingIntent: 'links_only',
      },
      requestContext: makeAuthContext('user-1'),
    });

    expect(result.status).toBe('success');
    if (result.status !== 'success') throw new Error('Expected success');

    expect(result.result.status).toBe('completed_links_delivered');
    expect(result.result.flexibleDateNote).toContain('4 nights');
    expect(result.result.budgetSummary).toMatchObject({
      maxTotalBudgetCents: 50_000,
      currency: 'USD',
      exceedsMaxBudget: true,
    });
    expect(result.result.budgetSummary!.budgetGapCents).toBeGreaterThan(0);
    expect(result.result.packages.every((pkg) => pkg.withinBudget === false)).toBe(true);
    expect(result.result.nuances.some((n) => n.includes('Budget alert:'))).toBe(true);
    expect(result.result.verifiedLinks.length).toBeGreaterThanOrEqual(3);
  });
});
