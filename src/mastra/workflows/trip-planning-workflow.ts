import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  type CarRentalAdapter,
  type EphemeralGuestContact,
  type EphemeralTraveler,
  type FlightBookingAdapter,
  type NormalizedCarOption,
  NormalizedCarOptionSchema,
  type NormalizedFlightOffer,
  NormalizedFlightOfferSchema,
  type NormalizedStayOption,
  NormalizedStayOptionSchema,
  type StayBookingAdapter,
} from '../adapters/booking-types';
import { DeepLinkCarRentalAdapter } from '../adapters/car-rental-adapter';
import { DuffelTestAdapter } from '../adapters/duffel-test-adapter';
import { LiteApiSandboxAdapter } from '../adapters/liteapi-sandbox-adapter';
import { resolveIataCodeForCity } from '../agents/intake-priority-agent';
import { persistVerifiedUrls, VERIFIED_URL_REGISTRY_KEY } from '../agents/itinerary-narrator-agent';
import {
  EMPTY_QUARANTINE_EXTRACTION,
  type QuarantineExtraction,
  QuarantineExtractionSchema,
  quarantineExtractorAgent,
  sanitizeQuarantineExtraction,
} from '../agents/quarantine-extractor-agent';
import { env } from '../config/env';
import { resolveFlexibleDateWindow } from '../domain/flexible-dates';
import { buildDayPlans, type ClusterablePoi, type DayWindow } from '../domain/spatial-clustering';
import {
  optimizeParetoPackages,
  type ParetoBundleCandidate,
} from '../domain/pareto-optimizer';
import { LinkVerifier, type VerifiedLink, VerifiedUrlRegistry } from '../links/link-verifier';
import { BudgetSummarySchema, HitlResumeSchema, ParetoPackageSchema } from '../schemas/booking';
import {
  ResolvedTripRequestSchema,
  TripRequestSchema,
  VerifiedLinkSchema,
} from '../schemas/trip';
import { writeAuditEvent } from '../security/audit-logger';
import { assertQuoteOwnership, requireAuthenticatedUser } from '../security/auth';
import { consumeDailySearchBudget } from '../security/rate-limiter';
import { libsqlClient } from '../storage/libsql';
import { ensureMigrations } from '../storage/migrations';
import { attractionsNuancesTool, sanitizeUntrustedText } from '../tools/attractions-nuances';
import { flightSearchTool } from '../tools/flight-search';
import { fxTool, geocodeCity, weatherTool } from '../tools/geo-weather-fx';
import { staySearchTool } from '../tools/stay-search';

const MS_PER_DAY = 86_400_000;
const QUOTE_TTL_MS = 15 * 60 * 1000;
const MAX_PRICE_DRIFT_RATIO = 0.05;
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const FALLBACK_CITY_COORDS: Record<string, { lat: number; lon: number; countryCode: string }> = {
  amsterdam: { lat: 52.3676, lon: 4.9041, countryCode: 'NL' },
  barcelona: { lat: 41.3874, lon: 2.1686, countryCode: 'ES' },
  berlin: { lat: 52.52, lon: 13.405, countryCode: 'DE' },
  lisbon: { lat: 38.7223, lon: -9.1393, countryCode: 'PT' },
  london: { lat: 51.5072, lon: -0.1276, countryCode: 'GB' },
  madrid: { lat: 40.4168, lon: -3.7038, countryCode: 'ES' },
  paris: { lat: 48.8566, lon: 2.3522, countryCode: 'FR' },
  rome: { lat: 41.9028, lon: 12.4964, countryCode: 'IT' },
  warsaw: { lat: 52.2297, lon: 21.0122, countryCode: 'PL' },
};

const NormalizedContextSchema = z.object({
  request: ResolvedTripRequestSchema,
  destinationIata: z.string().length(3).nullable(),
  coords: z.object({
    lat: z.number(),
    lon: z.number(),
    countryCode: z.string(),
  }),
});

const FlightStepOutputSchema = z.object({
  offers: z.array(NormalizedFlightOfferSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

const StayStepOutputSchema = z.object({
  options: z.array(NormalizedStayOptionSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

const CarStepOutputSchema = z.object({
  options: z.array(NormalizedCarOptionSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
});

const WorkflowPoiSchema = z.object({
  name: z.string(),
  category: z.string(),
  lat: z.number(),
  lon: z.number(),
  address: z.string().nullable(),
  website: z.string().nullable(),
  mapsLink: z.string(),
});

const AttractionsStepOutputSchema = z.object({
  pois: z.array(WorkflowPoiSchema),
  extraction: QuarantineExtractionSchema,
  verifiedLinks: z.array(VerifiedLinkSchema),
});

const WeatherDaySchema = z.object({
  date: z.string(),
  tempMaxC: z.number().nullable(),
  tempMinC: z.number().nullable(),
  precipitationProbabilityMax: z.number().nullable(),
  precipitationSumMm: z.number().nullable(),
  weatherCode: z.number().nullable(),
});

const WeatherFxStepOutputSchema = z.object({
  weatherDaily: z.array(WeatherDaySchema),
  fxRates: z.record(z.string(), z.number().positive()),
});

const OfferBindingSchema = z.object({
  flightOfferId: z.string().nullable(),
  stayOptionId: z.string().nullable(),
  flightCents: z.number().int().nonnegative(),
  stayCents: z.number().int().nonnegative(),
  otherCents: z.number().int().nonnegative(),
  totalCents: z.number().int().nonnegative(),
});

const ParetoStepOutputSchema = z.object({
  packages: z.array(ParetoPackageSchema).length(3),
  verifiedLinks: z.array(VerifiedLinkSchema),
  dayByDayPlan: z.array(z.any()),
  nuances: z.array(z.string()),
  flexibleDateNote: z.string().nullable().optional(),
  budgetSummary: BudgetSummarySchema.optional(),
  bookingIntent: z.enum(['links_only', 'sandbox_book_with_approval']),
  quoteId: z.string(),
  quotedTotalCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
  expiresAtMs: z.number().int().nonnegative(),
  confirmationNonce: z.string().min(16),
  offerBindings: z.record(z.string(), OfferBindingSchema),
});

const SandboxReservationSchema = z.object({
  itemType: z.enum(['flight', 'stay']),
  provider: z.enum(['duffel_test', 'liteapi_sandbox']),
  reservationId: z.string(),
  reference: z.string(),
  totalCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
  isSandbox: z.boolean(),
});

export const HitlSuspendPayloadSchema = z.object({
  quoteId: z.string(),
  quotedTotalCents: z.number().int().nonnegative(),
  previousQuotedTotalCents: z.number().int().nonnegative().optional(),
  currency: z.string().length(3),
  expiresAtMs: z.number().int().nonnegative(),
  confirmationNonce: z.string(),
  packages: z.array(ParetoPackageSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
  cancellationSummary: z.string(),
  message: z.string(),
  /** Set on a price-drift re-suspend: the package whose live price `quotedTotalCents` is. */
  requotedPackageId: z.string().optional(),
});

export const TripPlanningWorkflowOutputSchema = z.object({
  status: z.enum(['completed_links_delivered', 'declined_links_delivered', 'sandbox_booked']),
  packages: z.array(ParetoPackageSchema),
  verifiedLinks: z.array(VerifiedLinkSchema),
  dayByDayPlan: z.array(z.any()),
  nuances: z.array(z.string()),
  flexibleDateNote: z.string().nullable().optional(),
  budgetSummary: BudgetSummarySchema.optional(),
  sandboxReservations: z.array(SandboxReservationSchema).optional(),
});

export type TripPlanningWorkflowDeps = {
  flightAdapter?: () => FlightBookingAdapter;
  stayAdapter?: () => StayBookingAdapter;
  carAdapter?: () => CarRentalAdapter;
  extractQuarantine?: (
    untrustedWebData: string,
    requestContext?: RequestContext,
  ) => Promise<QuarantineExtraction>;
  enforceDailyRateLimit?: boolean;
};

const tripNights = (departDate: string, returnDate: string): number =>
  Math.max(1, Math.round((Date.parse(returnDate) - Date.parse(departDate)) / MS_PER_DAY));

const tripDateRange = (departDate: string, returnDate: string): string[] => {
  const start = Date.parse(`${departDate}T00:00:00Z`);
  const end = Date.parse(`${returnDate}T00:00:00Z`);
  const dates: string[] = [];
  for (let ms = start; ms <= end && dates.length < 31; ms += MS_PER_DAY) {
    dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
};

const dedupeLinks = (links: VerifiedLink[]): VerifiedLink[] =>
  links.filter((link, index) => links.findIndex((candidate) => candidate.url === link.url) === index);

const safeNonceEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
};

const fallbackCoordsFor = (city: string) =>
  FALLBACK_CITY_COORDS[city.trim().toLowerCase()] ?? { lat: 0, lon: 0, countryCode: '' };

/** (0, 0) is the "geocoding failed" sentinel: never search weather or POIs at Null Island. */
const hasKnownCoords = (coords: { lat: number; lon: number }): boolean =>
  !(coords.lat === 0 && coords.lon === 0);

/** Adds `base -> target` rates for every base not already in `fxRates`; unavailable pairs are skipped. */
const addFxRates = async (
  fxRates: Record<string, number>,
  bases: Iterable<string>,
  target: string,
): Promise<void> => {
  const missing = [...new Set(bases)].filter((base) => base !== target && !(base in fxRates));
  await Promise.all(
    missing.map(async (base) => {
      try {
        const fx = await fxTool.execute!({ base, target }, {});
        if (fx && 'rate' in fx && typeof fx.rate === 'number' && fx.rate > 0) {
          fxRates[base] = fx.rate;
        }
      } catch {
        // Skip unavailable FX pair.
      }
    }),
  );
};

const formatMoneyCents = (cents: number, currency: string): string =>
  `${(cents / 100).toFixed(2)} ${currency}`;

const buildCandidateBundles = (params: {
  request: z.infer<typeof ResolvedTripRequestSchema>;
  flights: NormalizedFlightOffer[];
  stays: NormalizedStayOption[];
  cars: NormalizedCarOption[];
  attractions: AttractionsStepOutput;
  nights: number;
}): {
  candidates: ParetoBundleCandidate[];
  metaByCandidateId: Record<string, { flightOfferId: string | null; stayOptionId: string | null }>;
} => {
  const { request, flights, stays, cars, attractions, nights } = params;

  const flightPool = [...flights].sort((a, b) => a.totalCents - b.totalCents);
  const stayPool = [...stays].sort((a, b) => a.totalCents - b.totalCents);

  const cheapFlight: NormalizedFlightOffer = flightPool[0] ?? {
    offerId: 'est-flight-budget',
    airline: 'Estimated Economy (2 stops)',
    flightNumber: '',
    totalCents: 18_000 * (request.adults + request.children),
    currency: request.currency,
    stops: 2,
    durationMinutes: 480,
    departTime: '',
    arriveTime: '',
    verifiedLinks: [],
  };
  const balancedFlight: NormalizedFlightOffer = flightPool[Math.floor(flightPool.length / 2)] ?? {
    ...cheapFlight,
    offerId: 'est-flight-balanced',
    airline: 'Estimated Economy (1 stop)',
    totalCents: Math.round(cheapFlight.totalCents * 1.25),
    stops: Math.min(1, cheapFlight.stops),
    durationMinutes: Math.max(120, Math.round(cheapFlight.durationMinutes * 0.8)),
  };
  const comfortFlight: NormalizedFlightOffer =
    [...flights].sort((a, b) => a.stops - b.stops || a.durationMinutes - b.durationMinutes)[0] ?? {
      ...cheapFlight,
      offerId: 'est-flight-comfort',
      airline: 'Estimated Direct / Priority',
      totalCents: Math.round(cheapFlight.totalCents * 1.55),
      stops: 0,
      durationMinutes: Math.max(90, Math.round(cheapFlight.durationMinutes * 0.6)),
    };

  const cheapStay: NormalizedStayOption = stayPool[0] ?? {
    optionId: 'est-stay-budget',
    name: `Budget ${request.stayType} in ${request.destinationCity}`,
    area: null,
    nightlyCents: 8_500,
    totalCents: 8_500 * nights,
    currency: request.currency,
    rating: 7.4,
    distanceToCenterKm: 4.5,
    cancellationPolicy: null,
    source: 'estimate',
    verifiedLinks: [],
  };
  const balancedStay: NormalizedStayOption = stayPool[Math.floor(stayPool.length / 2)] ?? {
    ...cheapStay,
    optionId: 'est-stay-balanced',
    name: `Central ${request.stayType} in ${request.destinationCity}`,
    nightlyCents: 13_000,
    totalCents: Math.round(cheapStay.totalCents * 1.4),
    rating: 8.5,
    distanceToCenterKm: 1.8,
  };
  const comfortStay: NormalizedStayOption =
    [...stays].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0] ?? {
      ...cheapStay,
      optionId: 'est-stay-comfort',
      name: `Top-rated ${request.stayType} in ${request.destinationCity}`,
      nightlyCents: 19_000,
      totalCents: Math.round(cheapStay.totalCents * 1.9),
      rating: 9.3,
      distanceToCenterKm: 0.9,
    };

  const car = request.needCarRental ? cars[0] ?? null : null;
  const ticketCurrency = attractions.extraction.currency ?? request.currency;
  const ticketPerPersonCents =
    attractions.extraction.ticketPrice != null
      ? Math.round(attractions.extraction.ticketPrice * 100)
      : 0;
  const attractionItems =
    ticketPerPersonCents > 0
      ? [
          {
            optionId: 'extracted-tickets',
            name: 'Flagship attractions',
            totalCents: ticketPerPersonCents * (request.adults + request.children),
            currency: ticketCurrency,
            indoor: true,
            appealScore: 0.85,
            verifiedLinks: [],
          },
        ]
      : [];

  const toRealOfferId = (id: string): string | null =>
    id.startsWith('est-') || id.startsWith('serpapi-') || id.startsWith('geoapify-') ? null : id;

  const baseTriples: Array<{
    id: string;
    flight: NormalizedFlightOffer;
    stay: NormalizedStayOption;
    transitTaxBufferCents: number;
  }> = [
    {
      id: 'candidate-budget',
      flight: cheapFlight,
      stay: cheapStay,
      transitTaxBufferCents: nights * 400 * request.adults,
    },
    {
      id: 'candidate-balanced',
      flight: balancedFlight,
      stay: balancedStay,
      transitTaxBufferCents: nights * 500 * request.adults,
    },
    {
      id: 'candidate-comfort',
      flight: comfortFlight,
      stay: comfortStay,
      transitTaxBufferCents: nights * 700 * request.adults,
    },
  ];

  // Add cross-tier combinations when real offers exist so budget-capped searches can trade off flight vs stay tiers.
  const distinctFlights = [cheapFlight, balancedFlight, comfortFlight].filter(
    (item, idx, arr) => arr.findIndex((other) => other.offerId === item.offerId) === idx,
  );
  const distinctStays = [cheapStay, balancedStay, comfortStay].filter(
    (item, idx, arr) => arr.findIndex((other) => other.optionId === item.optionId) === idx,
  );

  const seenPairs = new Set<string>(
    baseTriples.map((entry) => `${entry.flight.offerId}::${entry.stay.optionId}`),
  );
  if (flights.length > 0 || stays.length > 0) {
    for (const f of distinctFlights) {
      for (const s of distinctStays) {
        const pairKey = `${f.offerId}::${s.optionId}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        baseTriples.push({
          id: `candidate-mix-${baseTriples.length}`,
          flight: f,
          stay: s,
          transitTaxBufferCents: nights * 500 * request.adults,
        });
      }
    }
  }

  const candidates: ParetoBundleCandidate[] = baseTriples.map((entry) => ({
    id: entry.id,
    flight: entry.flight,
    stay: entry.stay,
    car,
    attractions: attractionItems,
    transitTaxBufferCents: entry.transitTaxBufferCents,
  }));

  const metaByCandidateId: Record<
    string,
    { flightOfferId: string | null; stayOptionId: string | null }
  > = Object.fromEntries(
    baseTriples.map((entry) => [
      entry.id,
      {
        flightOfferId: toRealOfferId(entry.flight.offerId),
        stayOptionId: toRealOfferId(entry.stay.optionId),
      },
    ]),
  );

  return { candidates, metaByCandidateId };
};

type AttractionsStepOutput = z.infer<typeof AttractionsStepOutputSchema>;

const splitTravelerName = (fullName?: string): { firstName: string; lastName: string } => {
  const parts = (fullName ?? 'Sandbox Traveler').trim().split(/\s+/);
  const firstName = parts[0] || 'Sandbox';
  const lastName = parts.slice(1).join(' ') || 'Traveler';
  return { firstName, lastName };
};

export const createTripPlanningWorkflow = (deps: TripPlanningWorkflowDeps = {}) => {
  const getFlightAdapter = (): FlightBookingAdapter =>
    deps.flightAdapter ? deps.flightAdapter() : new DuffelTestAdapter();
  const getStayAdapter = (): StayBookingAdapter =>
    deps.stayAdapter ? deps.stayAdapter() : new LiteApiSandboxAdapter();
  const getCarAdapter = (): CarRentalAdapter =>
    deps.carAdapter ? deps.carAdapter() : new DeepLinkCarRentalAdapter();

  const normalizeStep = createStep({
    id: 'normalize-and-geocode',
    inputSchema: TripRequestSchema,
    outputSchema: NormalizedContextSchema,
    execute: async ({ inputData, requestContext, runId }) => {
      await ensureMigrations();

      const authedUser = getRequestUser(requestContext);
      if (!authedUser?.id || (inputData.userId && authedUser.id !== inputData.userId)) {
        await writeAuditEvent({
          userId: authedUser?.id ?? inputData.userId ?? 'anonymous',
          runId,
          eventType: 'AUTH_DENIED',
          severity: 'error',
          details: { step: 'normalize-and-geocode' },
        }).catch(() => undefined);
        throw new Error(
          'Unauthorized workflow invocation: authenticated user does not match inputData.userId.',
        );
      }

      const resolvedDates = resolveFlexibleDateWindow({
        departDate: inputData.departDate,
        returnDate: inputData.returnDate,
        dateFlexibility: inputData.dateFlexibility,
        targetMonth: inputData.targetMonth,
        targetSeason: inputData.targetSeason,
        tripDurationNights: inputData.tripDurationNights,
      });

      if (deps.enforceDailyRateLimit !== false) {
        const budget = await consumeDailySearchBudget(authedUser.id);
        if (!budget.allowed) {
          await writeAuditEvent({
            userId: authedUser.id,
            runId,
            eventType: 'RATE_LIMITED',
            severity: 'warn',
            details: { kind: 'daily_search', retryAfterMs: budget.retryAfterMs },
          }).catch(() => undefined);
          throw new Error('Daily live search cap exceeded. Please retry later.');
        }
      }

      const originIata = inputData.originIata.toUpperCase();
      const currency = inputData.currency.toUpperCase();

      const geocoded = await geocodeCity(inputData.destinationCity).catch(() => null);
      const fallbackCoords = fallbackCoordsFor(inputData.destinationCity);
      const coords = geocoded
        ? {
            lat: geocoded.lat,
            lon: geocoded.lon,
            countryCode: geocoded.countryCode.toUpperCase(),
          }
        : fallbackCoords;

      let destinationIata = inputData.destinationIata?.toUpperCase() ?? null;
      if (!destinationIata) {
        const resolved = await resolveIataCodeForCity(inputData.destinationCity);
        destinationIata = resolved.iata;
      }

      return {
        request: {
          ...inputData,
          userId: authedUser.id,
          dateFlexibility: inputData.dateFlexibility ?? 'exact',
          tripDurationNights: inputData.tripDurationNights ?? 4,
          departDate: resolvedDates.departDate,
          returnDate: resolvedDates.returnDate,
          resolvedFromFlexibleDates: resolvedDates.wasResolved,
          flexibleDateNote: resolvedDates.note,
          originIata,
          ...(destinationIata ? { destinationIata } : {}),
          currency,
        },
        destinationIata,
        coords,
      };
    },
  });

  const flightStep = createStep({
    id: 'search-flights',
    inputSchema: NormalizedContextSchema,
    outputSchema: FlightStepOutputSchema,
    execute: async ({ inputData }) => {
      const { request, destinationIata } = inputData;
      const destIata = destinationIata ?? request.destinationIata;
      if (!destIata) return { offers: [], verifiedLinks: [] };

      let offers: NormalizedFlightOffer[] = [];
      let verifiedLinks: VerifiedLink[] = [];

      try {
        const searchResult = await flightSearchTool.execute!(
          {
            originIata: request.originIata,
            destIata,
            departDate: request.departDate,
            returnDate: request.returnDate,
            adults: request.adults,
            currency: request.currency,
            cabinClass: 'economy',
          },
          {},
        );
        if (searchResult && 'offers' in searchResult) {
          verifiedLinks = searchResult.verifiedLinks;
          offers = searchResult.offers.map((offer) => ({
            offerId: offer.offerId,
            airline: offer.airline,
            flightNumber: offer.flightNumber,
            totalCents: offer.priceCents,
            currency: offer.currency,
            stops: offer.stops,
            durationMinutes: offer.durationMinutes,
            departTime: offer.departTime,
            arriveTime: offer.arriveTime,
            verifiedLinks: searchResult.verifiedLinks,
          }));
        }
      } catch {
        // Resilient parallel step: degrade cleanly to empty offers.
      }

      if (
        request.bookingIntent === 'sandbox_book_with_approval' &&
        (deps.flightAdapter || env.DUFFEL_ACCESS_TOKEN?.startsWith('duffel_test_'))
      ) {
        try {
          const sandboxOffers = await getFlightAdapter().searchOffers({
            originIata: request.originIata,
            destIata,
            departDate: request.departDate,
            returnDate: request.returnDate,
            adults: request.adults,
            children: request.children,
            cabinClass: 'economy',
            currency: request.currency,
          });
          if (sandboxOffers.length > 0) {
            offers = sandboxOffers.map((offer) => ({
              ...offer,
              verifiedLinks: dedupeLinks([...offer.verifiedLinks, ...verifiedLinks]),
            }));
          }
        } catch {
          // Keep tool search offers + deep links when Duffel sandbox is unavailable.
        }
      }

      return { offers, verifiedLinks };
    },
  });

  const stayStep = createStep({
    id: 'search-stays',
    inputSchema: NormalizedContextSchema,
    outputSchema: StayStepOutputSchema,
    execute: async ({ inputData }) => {
      const { request, coords } = inputData;
      const nights = tripNights(request.departDate, request.returnDate);
      let options: NormalizedStayOption[] = [];
      let verifiedLinks: VerifiedLink[] = [];

      try {
        const searchResult = await staySearchTool.execute!(
          {
            city: request.destinationCity,
            checkin: request.departDate,
            checkout: request.returnDate,
            adults: request.adults,
            children: request.children,
            stayType: request.stayType,
            currency: request.currency,
          },
          {},
        );
        if (searchResult && 'options' in searchResult) {
          verifiedLinks = searchResult.verifiedLinks;
          options = searchResult.options.flatMap((option, index) => {
            const totalCents =
              option.totalCents ??
              (option.nightlyCents !== null ? option.nightlyCents * nights : null);
            if (totalCents === null) return [];
            return [
              {
                optionId: `${option.source}-stay-${index}`,
                name: option.name,
                area: option.area,
                nightlyCents: option.nightlyCents,
                totalCents,
                currency: request.currency,
                rating: option.rating,
                distanceToCenterKm: null,
                cancellationPolicy: null,
                source: option.source,
                verifiedLinks: searchResult.verifiedLinks,
              },
            ];
          });
        }
      } catch {
        // Resilient parallel step.
      }

      if (
        request.bookingIntent === 'sandbox_book_with_approval' &&
        (deps.stayAdapter || env.LITEAPI_API_KEY)
      ) {
        try {
          const sandboxRates = await getStayAdapter().searchRates({
            city: request.destinationCity,
            ...(coords.countryCode.length === 2 ? { countryCode: coords.countryCode } : {}),
            checkin: request.departDate,
            checkout: request.returnDate,
            adults: request.adults,
            children: request.children,
            currency: request.currency,
          });
          if (sandboxRates.length > 0) {
            options = sandboxRates.map((option) => ({
              ...option,
              verifiedLinks: dedupeLinks([...option.verifiedLinks, ...verifiedLinks]),
            }));
          }
        } catch {
          // Keep SerpApi/Geoapify options + deterministic links when LiteAPI is unavailable.
        }
      }

      return { options, verifiedLinks };
    },
  });

  const carStep = createStep({
    id: 'search-cars',
    inputSchema: NormalizedContextSchema,
    outputSchema: CarStepOutputSchema,
    execute: async ({ inputData }) => {
      const { request, destinationIata, coords } = inputData;
      const pickupIata = destinationIata ?? request.destinationIata;
      if (!request.needCarRental || !pickupIata) {
        return { options: [], verifiedLinks: [] };
      }

      try {
        const options = await getCarAdapter().searchOptions({
          pickupIata,
          pickupDate: request.departDate,
          dropoffDate: request.returnDate,
          currency: request.currency,
          ...(hasKnownCoords(coords) ? { pickupLat: coords.lat, pickupLon: coords.lon } : {}),
        });
        const verifiedLinks = dedupeLinks(options.flatMap((option) => option.verifiedLinks));
        return { options, verifiedLinks };
      } catch {
        return { options: [], verifiedLinks: [] };
      }
    },
  });

  const attractionsNuancesStep = createStep({
    id: 'research-attractions-nuances',
    inputSchema: NormalizedContextSchema,
    outputSchema: AttractionsStepOutputSchema,
    execute: async ({ inputData, requestContext }) => {
      const { request, coords } = inputData;
      let pois: z.infer<typeof WorkflowPoiSchema>[] = [];
      let verifiedLinks: VerifiedLink[] = [];
      let extraction: QuarantineExtraction = EMPTY_QUARANTINE_EXTRACTION;

      try {
        const result = await attractionsNuancesTool.execute!(
          {
            city: request.destinationCity,
            ...(coords.countryCode.length === 2 ? { countryCode: coords.countryCode } : {}),
            month: request.departDate.slice(0, 7),
            category: 'attractions',
            ...(hasKnownCoords(coords) ? { lat: coords.lat, lon: coords.lon } : {}),
            limit: 6,
          },
          {},
        );

        if (result && 'pois' in result) {
          pois = result.pois;
          verifiedLinks = result.verifiedLinks;

          if (result.untrustedWebData) {
            try {
              const rawExtraction = deps.extractQuarantine
                ? await deps.extractQuarantine(result.untrustedWebData, requestContext)
                : ((
                    await quarantineExtractorAgent.generate(result.untrustedWebData, {
                      requestContext,
                      maxSteps: 1,
                      structuredOutput: {
                        schema: QuarantineExtractionSchema,
                        jsonPromptInjection: 'auto',
                        errorStrategy: 'fallback',
                        fallbackValue: EMPTY_QUARANTINE_EXTRACTION,
                      },
                    })
                  ).object ?? EMPTY_QUARANTINE_EXTRACTION);

              extraction = sanitizeQuarantineExtraction(rawExtraction);
            } catch {
              extraction = EMPTY_QUARANTINE_EXTRACTION;
            }
          }
        }
      } catch {
        // Resilient parallel step.
      }

      // Ensure any additional candidate POI URLs are verified via 3-tier LinkVerifier.
      const verifier = new LinkVerifier();
      const extraChecks = await Promise.all(
        pois
          .filter(
            (poi) =>
              poi.website && !verifiedLinks.some((verified) => verified.url === poi.website),
          )
          .slice(0, 3)
          .map((poi) =>
            verifier.verify({
              label: `${poi.name} official site`,
              url: poi.website!,
              category: 'attraction',
              provider: 'official',
              source: 'poi',
            }),
          ),
      );
      const validExtra = extraChecks.filter((link): link is VerifiedLink => link !== null);

      return {
        pois,
        extraction,
        verifiedLinks: dedupeLinks([...verifiedLinks, ...validExtra]),
      };
    },
  });

  const weatherFxStep = createStep({
    id: 'fetch-weather-fx',
    inputSchema: NormalizedContextSchema,
    outputSchema: WeatherFxStepOutputSchema,
    execute: async ({ inputData }) => {
      const { request, coords } = inputData;
      let weatherDaily: z.infer<typeof WeatherDaySchema>[] = [];
      const fxRates: Record<string, number> = { [request.currency]: 1 };

      if (hasKnownCoords(coords)) {
        try {
          const wx = await weatherTool.execute!(
            {
              lat: coords.lat,
              lon: coords.lon,
              startDate: request.departDate,
              endDate: request.returnDate,
            },
            {},
          );
          if (wx && 'daily' in wx) weatherDaily = wx.daily;
        } catch {
          // Weather is optional enrichment.
        }
      }

      await addFxRates(fxRates, ['EUR', 'USD', 'GBP'], request.currency);

      return { weatherDaily, fxRates };
    },
  });

  const paretoOptimizerStep = createStep({
    id: 'pareto-optimizer',
    inputSchema: z.object({
      'search-flights': FlightStepOutputSchema,
      'search-stays': StayStepOutputSchema,
      'search-cars': CarStepOutputSchema,
      'research-attractions-nuances': AttractionsStepOutputSchema,
      'fetch-weather-fx': WeatherFxStepOutputSchema,
    }),
    outputSchema: ParetoStepOutputSchema,
    execute: async ({ inputData, getStepResultAsync, requestContext, runId }) => {
      const { request } = await getStepResultAsync(normalizeStep);
      const nights = tripNights(request.departDate, request.returnDate);

      const flights = inputData['search-flights'];
      const stays = inputData['search-stays'];
      const cars = inputData['search-cars'];
      const attractions = inputData['research-attractions-nuances'];
      const weatherFx = inputData['fetch-weather-fx'];

      const verifiedLinks = dedupeLinks([
        ...flights.verifiedLinks,
        ...stays.verifiedLinks,
        ...cars.verifiedLinks,
        ...attractions.verifiedLinks,
      ]);

      const registry = new VerifiedUrlRegistry().addAll(verifiedLinks);
      if (requestContext) {
        requestContext.set(VERIFIED_URL_REGISTRY_KEY as never, registry as never);
      }
      // Later requests (resume, follow-up turns) get a fresh requestContext: persist the allowlist.
      await persistVerifiedUrls(request.userId, registry.toSet()).catch(() => undefined);

      // The FX step ran in parallel, before offer currencies were known: fetch any missing
      // pair now, and drop offers still unconvertible rather than failing the whole run.
      const fxRates = { ...weatherFx.fxRates, [request.currency]: 1 };
      const ticketCurrency = attractions.extraction.currency;
      await addFxRates(
        fxRates,
        [
          ...flights.offers.map((offer) => offer.currency),
          ...stays.options.map((option) => option.currency),
          ...cars.options.map((option) => option.currency),
          ...(ticketCurrency ? [ticketCurrency] : []),
        ],
        request.currency,
      );
      const convertible = (currency: string): boolean => currency in fxRates;

      const { candidates, metaByCandidateId } = buildCandidateBundles({
        request,
        flights: flights.offers.filter((offer) => convertible(offer.currency)),
        stays: stays.options.filter((option) => convertible(option.currency)),
        cars: cars.options.filter((option) => convertible(option.currency)),
        attractions:
          ticketCurrency && !convertible(ticketCurrency)
            ? { ...attractions, extraction: { ...attractions.extraction, ticketPrice: null } }
            : attractions,
        nights,
      });

      const maxTotalBudgetCents =
        request.maxTotalBudget != null ? Math.round(request.maxTotalBudget * 100) : undefined;

      const scoredPackages = optimizeParetoPackages({
        currency: request.currency,
        primaryPriority: request.primaryPriority,
        candidates,
        maxTotalBudgetCents,
        fxRates,
      });
      const packages = scoredPackages.map(({ candidateId: _candidateId, ...pkg }) => pkg);

      const budgetSummary =
        maxTotalBudgetCents !== undefined
          ? (() => {
              const lowestPackageTotalCents = Math.min(...packages.map((pkg) => pkg.totalCents));
              const budgetGapCents = lowestPackageTotalCents - maxTotalBudgetCents;
              return {
                maxTotalBudgetCents,
                currency: request.currency,
                lowestPackageTotalCents,
                exceedsMaxBudget: budgetGapCents > 0,
                budgetGapCents,
              };
            })()
          : undefined;

      // Bind each package to its candidate's real offer ids, in request-currency cents.
      const offerBindings: Record<string, z.infer<typeof OfferBindingSchema>> = {};
      for (const pkg of scoredPackages) {
        const flightCents = pkg.itemizedCosts.find((c) => c.label === 'Flight')?.amountCents ?? 0;
        const stayCents = pkg.itemizedCosts.find((c) => c.label === 'Stay')?.amountCents ?? 0;
        offerBindings[pkg.id] = {
          ...metaByCandidateId[pkg.candidateId]!,
          flightCents,
          stayCents,
          otherCents: pkg.totalCents - flightCents - stayCents,
          totalCents: pkg.totalCents,
        };
      }

      const weatherByDate = new Map(weatherFx.weatherDaily.map((day) => [day.date, day]));
      const dayWindows: DayWindow[] = tripDateRange(request.departDate, request.returnDate).map(
        (date) => {
          const wx = weatherByDate.get(date);
          const rainExpected =
            (wx?.precipitationProbabilityMax ?? 0) >= 50 || (wx?.precipitationSumMm ?? 0) >= 5;
          return { date, rainExpected };
        },
      );

      const clusterablePois: ClusterablePoi[] = attractions.pois.map((poi, index) => ({
        id: `poi-${index}`,
        name: poi.name,
        lat: poi.lat,
        lon: poi.lon,
        indoor: /museum|gallery|indoor|aquarium/i.test(`${poi.category} ${poi.name}`),
        // The extraction summarises one scraped page, not each venue: stamping its closed days
        // on every POI dropped whole itineraries. It is reported in `nuances` instead.
        closedDays: [],
        advanceBookingRequired: false,
      }));

      const dayByDayPlan = buildDayPlans(clusterablePois, dayWindows);
      const nuances = [
        ...(request.flexibleDateNote ? [request.flexibleDateNote] : []),
        ...(budgetSummary?.exceedsMaxBudget
          ? [
              `Budget alert: lowest available package (${formatMoneyCents(budgetSummary.lowestPackageTotalCents, request.currency)}) exceeds target budget (${formatMoneyCents(budgetSummary.maxTotalBudgetCents, request.currency)}) by ${formatMoneyCents(budgetSummary.budgetGapCents, request.currency)}.`,
            ]
          : []),
        ...(attractions.extraction.openingHours
          ? [`Opening hours note: ${attractions.extraction.openingHours}`]
          : []),
        ...(attractions.extraction.closedDays.length > 0
          ? [
              `Some attractions are closed on ${attractions.extraction.closedDays
                .map((day) => WEEKDAY_NAMES[day])
                .join(', ')}; check each venue's hours before visiting.`,
            ]
          : []),
        ...(attractions.extraction.advanceBookingRequired
          ? ['At least one flagship attraction requires advance or timed-entry booking.']
          : []),
        ...attractions.extraction.nuances,
      ].map((note) => sanitizeUntrustedText(note, 240));

      const quoteId = randomUUID();
      const confirmationNonce = randomBytes(32).toString('hex');
      const expiresAtMs = Date.now() + QUOTE_TTL_MS;
      const quotedTotalCents = packages[0]!.totalCents;

      const defaultBinding = offerBindings.package_a;
      const provider = defaultBinding?.flightOfferId
        ? 'duffel_test'
        : defaultBinding?.stayOptionId
          ? 'liteapi_sandbox'
          : 'deep_link';

      await libsqlClient.execute({
        sql: `INSERT INTO booking_quotes (
          quote_id, run_id, owner_user_id, item_type, provider,
          quoted_total_cents, currency, confirmation_nonce, idempotency_key,
          status, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          quoteId,
          runId,
          request.userId,
          'bundle',
          provider,
          quotedTotalCents,
          request.currency,
          confirmationNonce,
          `${runId}:pareto-optimizer:${quoteId}`,
          'pending_hitl',
          expiresAtMs,
        ],
      });

      return {
        packages,
        verifiedLinks,
        dayByDayPlan,
        nuances,
        ...(request.flexibleDateNote ? { flexibleDateNote: request.flexibleDateNote } : {}),
        ...(budgetSummary ? { budgetSummary } : {}),
        bookingIntent: request.bookingIntent,
        quoteId,
        quotedTotalCents,
        currency: request.currency,
        expiresAtMs,
        confirmationNonce,
        offerBindings,
      };
    },
  });

  const deliverLinksStep = createStep({
    id: 'deliver-links-only',
    inputSchema: ParetoStepOutputSchema,
    outputSchema: TripPlanningWorkflowOutputSchema,
    execute: async ({ inputData }) => {
      await libsqlClient
        .execute({
          sql: `UPDATE booking_quotes SET status = 'confirmed' WHERE quote_id = ? AND status = 'pending_hitl'`,
          args: [inputData.quoteId],
        })
        .catch(() => undefined);

      return {
        status: 'completed_links_delivered' as const,
        packages: inputData.packages,
        verifiedLinks: inputData.verifiedLinks,
        dayByDayPlan: inputData.dayByDayPlan,
        nuances: inputData.nuances,
        ...(inputData.flexibleDateNote ? { flexibleDateNote: inputData.flexibleDateNote } : {}),
        ...(inputData.budgetSummary ? { budgetSummary: inputData.budgetSummary } : {}),
      };
    },
  });

  const prepareHitlStep = createStep({
    id: 'prepare-hitl-gate',
    inputSchema: ParetoStepOutputSchema,
    outputSchema: ParetoStepOutputSchema,
    execute: async ({ inputData }) => inputData,
  });

  const HitlStepInputSchema = z.object({
    'deliver-links-only': TripPlanningWorkflowOutputSchema.optional(),
    'prepare-hitl-gate': ParetoStepOutputSchema.optional(),
  });

  const hitlBookingStep = createStep({
    id: 'hitl-booking-gate',
    inputSchema: HitlStepInputSchema,
    resumeSchema: HitlResumeSchema,
    suspendSchema: HitlSuspendPayloadSchema,
    outputSchema: TripPlanningWorkflowOutputSchema,
    execute: async ({
      inputData: branchInput,
      resumeData,
      suspendData,
      suspend,
      bail,
      requestContext,
      runId,
    }) => {
      if (branchInput['deliver-links-only']) {
        return branchInput['deliver-links-only'];
      }
      const inputData = branchInput['prepare-hitl-gate'];
      if (!inputData) {
        throw new Error('Missing HITL gate payload from workflow branch.');
      }

      if (!resumeData) {
        const authedUser = getRequestUser(requestContext);
        if (authedUser?.id) {
          await writeAuditEvent({
            userId: authedUser.id,
            runId,
            eventType: 'HITL_SUSPENDED',
            severity: 'info',
            details: {
              quoteId: inputData.quoteId,
              quotedTotalCents: inputData.quotedTotalCents,
              currency: inputData.currency,
            },
          }).catch(() => undefined);
        }

        return await suspend({
          quoteId: inputData.quoteId,
          quotedTotalCents: inputData.quotedTotalCents,
          currency: inputData.currency,
          expiresAtMs: inputData.expiresAtMs,
          confirmationNonce: inputData.confirmationNonce,
          packages: inputData.packages,
          verifiedLinks: inputData.verifiedLinks,
          cancellationSummary:
            'Sandbox test policies only; verify refundable cutoff and local taxes before any live booking.',
          message:
            'Review the 3 Pareto packages and resume with approve + confirmationNonce + maxApprovedCents, or decline for working links only.',
        });
      }

      const actor = requireAuthenticatedUser(requestContext);
      const quoteResult = await libsqlClient.execute({
        sql: 'SELECT * FROM booking_quotes WHERE quote_id = ?',
        args: [inputData.quoteId],
      });
      const quoteRow = quoteResult.rows[0];
      if (!quoteRow) {
        throw new Error(`Quote ${inputData.quoteId} not found.`);
      }

      try {
        assertQuoteOwnership(actor.id, String(quoteRow.owner_user_id));
      } catch (error) {
        await writeAuditEvent({
          userId: actor.id,
          runId,
          eventType: 'AUTH_DENIED',
          severity: 'error',
          details: { quoteId: inputData.quoteId, reason: 'owner_mismatch' },
        }).catch(() => undefined);
        throw error;
      }

      if (!safeNonceEqual(resumeData.confirmationNonce, String(quoteRow.confirmation_nonce))) {
        await writeAuditEvent({
          userId: actor.id,
          runId,
          eventType: 'AUTH_DENIED',
          severity: 'error',
          details: { quoteId: inputData.quoteId, reason: 'nonce_mismatch' },
        }).catch(() => undefined);
        throw new Error('Forbidden: invalid confirmationNonce.');
      }

      if (Date.now() > Number(quoteRow.expires_at_ms)) {
        await libsqlClient.execute({
          sql: `UPDATE booking_quotes SET status = 'expired' WHERE quote_id = ? AND status = 'pending_hitl'`,
          args: [inputData.quoteId],
        });
        throw new Error('Quote has expired. Please run a fresh trip search.');
      }

      if (resumeData.decision === 'decline') {
        await libsqlClient.execute({
          sql: `UPDATE booking_quotes SET status = 'bailed' WHERE quote_id = ? AND status = 'pending_hitl'`,
          args: [inputData.quoteId],
        });
        await writeAuditEvent({
          userId: actor.id,
          runId,
          eventType: 'HITL_BAILED',
          severity: 'info',
          details: { quoteId: inputData.quoteId },
        }).catch(() => undefined);

        return bail({
          status: 'declined_links_delivered' as const,
          packages: inputData.packages,
          verifiedLinks: inputData.verifiedLinks,
          dayByDayPlan: inputData.dayByDayPlan,
          nuances: inputData.nuances,
          ...(inputData.flexibleDateNote ? { flexibleDateNote: inputData.flexibleDateNote } : {}),
          ...(inputData.budgetSummary ? { budgetSummary: inputData.budgetSummary } : {}),
        });
      }

      const cas = await libsqlClient.execute({
        sql: `UPDATE booking_quotes
              SET status = 'confirming'
              WHERE quote_id = ? AND status = 'pending_hitl'
              RETURNING quote_id`,
        args: [inputData.quoteId],
      });
      if (cas.rows.length === 0) {
        throw new Error(
          `Idempotency guard: quote ${inputData.quoteId} is already confirming or processed.`,
        );
      }

      let orderPlaced = false;
      try {
        const selectedId = resumeData.selectedPackageId ?? 'package_a';
        const selectedPackage =
          inputData.packages.find((pkg) => pkg.id === selectedId) ?? inputData.packages[0]!;
        const binding = inputData.offerBindings[selectedPackage.id] ?? {
          flightOfferId: null,
          stayOptionId: null,
          flightCents: 0,
          stayCents: 0,
          otherCents: selectedPackage.totalCents,
          totalCents: selectedPackage.totalCents,
        };
        // Drift is measured against the package being approved. The stored quote is package_a's
        // total, or, after a drift re-suspend, the live re-quote of `requotedPackageId`.
        const quotedReferenceCents =
          suspendData?.requotedPackageId === selectedPackage.id
            ? Number(quoteRow.quoted_total_cents)
            : selectedPackage.totalCents;

        let liveFlightCents = binding.flightCents;
        let liveStayCents = binding.stayCents;
        let prebookedStay: { prebookId: string; totalCents: number; currency: string; cancellationPolicy: string } | null =
          null;

        // Live prices arrive in the provider's currency; the quote is in the trip currency.
        const toQuoteCurrency = async (cents: number, currency: string): Promise<number> => {
          if (currency === inputData.currency) return cents;
          const rates: Record<string, number> = {};
          await addFxRates(rates, [currency], inputData.currency);
          const rate = rates[currency];
          if (!rate) {
            throw new Error(
              `No FX rate for ${currency}->${inputData.currency}: cannot verify the live price.`,
            );
          }
          return Math.round(cents * rate);
        };

        const flightAdapter =
          resumeData.bookFlights && binding.flightOfferId ? getFlightAdapter() : null;
        if (flightAdapter && binding.flightOfferId) {
          const repriced = await flightAdapter.repriceOffer(binding.flightOfferId);
          liveFlightCents = await toQuoteCurrency(repriced.totalCents, repriced.currency);
        }

        const stayAdapter =
          resumeData.bookStay && binding.stayOptionId ? getStayAdapter() : null;
        if (stayAdapter && binding.stayOptionId) {
          prebookedStay = await stayAdapter.prebook(binding.stayOptionId);
          liveStayCents = await toQuoteCurrency(prebookedStay.totalCents, prebookedStay.currency);
        }

        const liveTotalCents = liveFlightCents + liveStayCents + binding.otherCents;
        const driftRatio =
          quotedReferenceCents > 0
            ? Math.abs(liveTotalCents - quotedReferenceCents) / quotedReferenceCents
            : 0;

        if (driftRatio > MAX_PRICE_DRIFT_RATIO || liveTotalCents > resumeData.maxApprovedCents) {
          await libsqlClient.execute({
            sql: `UPDATE booking_quotes
                  SET status = 'pending_hitl', quoted_total_cents = ?
                  WHERE quote_id = ?`,
            args: [liveTotalCents, inputData.quoteId],
          });

          await writeAuditEvent({
            userId: actor.id,
            runId,
            eventType: 'PRICE_DRIFT_RESUSPEND',
            severity: 'warn',
            details: {
              quoteId: inputData.quoteId,
              quotedReferenceCents,
              liveTotalCents,
              driftRatio: Number(driftRatio.toFixed(4)),
              maxApprovedCents: resumeData.maxApprovedCents,
            },
          }).catch(() => undefined);

          return await suspend({
            quoteId: inputData.quoteId,
            quotedTotalCents: liveTotalCents,
            previousQuotedTotalCents: quotedReferenceCents,
            requotedPackageId: selectedPackage.id,
            currency: inputData.currency,
            expiresAtMs: Number(quoteRow.expires_at_ms),
            confirmationNonce: String(quoteRow.confirmation_nonce),
            packages: inputData.packages,
            verifiedLinks: inputData.verifiedLinks,
            cancellationSummary:
              prebookedStay?.cancellationPolicy ??
              'Live re-pricing exceeded approved drift or budget cap; explicit re-approval required.',
            message: `Live price (${liveTotalCents} ${inputData.currency}) exceeded drift/approval limit from ${quotedReferenceCents}. Re-approve with updated maxApprovedCents or decline.`,
          });
        }

        const { firstName, lastName } = splitTravelerName(
          resumeData.ephemeralTravelerContact?.fullName,
        );
        const contactEmail =
          resumeData.ephemeralTravelerContact?.email ?? 'sandbox-traveler@example.test';

        const sandboxReservations: z.infer<typeof SandboxReservationSchema>[] = [];

        if (flightAdapter && binding.flightOfferId) {
          const passengers: EphemeralTraveler[] = [
            { givenName: firstName, familyName: lastName, email: contactEmail },
          ];
          const order = await flightAdapter.createOrder({
            offerId: binding.flightOfferId,
            idempotencyKey: `${runId}:hitl-booking-gate:flight`,
            passengers,
          });
          orderPlaced = true;
          sandboxReservations.push({
            itemType: 'flight',
            provider: 'duffel_test',
            reservationId: order.orderId,
            reference: order.bookingReference,
            totalCents: order.totalCents,
            currency: order.currency,
            isSandbox: order.isSandbox,
          });
        }

        if (stayAdapter && prebookedStay) {
          const guestContact: EphemeralGuestContact = {
            firstName,
            lastName,
            email: contactEmail,
          };
          const booking = await stayAdapter.confirmBooking({
            prebookId: prebookedStay.prebookId,
            idempotencyKey: `${runId}:hitl-booking-gate:stay`,
            guestContact,
          });
          orderPlaced = true;
          sandboxReservations.push({
            itemType: 'stay',
            provider: 'liteapi_sandbox',
            reservationId: booking.bookingId,
            reference: booking.hotelConfirmationCode,
            totalCents: prebookedStay.totalCents,
            currency: prebookedStay.currency,
            isSandbox: booking.isSandbox,
          });
        }

        await libsqlClient.execute({
          sql: `UPDATE booking_quotes
                SET status = 'confirmed', quoted_total_cents = ?
                WHERE quote_id = ?`,
          args: [liveTotalCents, inputData.quoteId],
        });

        await writeAuditEvent({
          userId: actor.id,
          runId,
          eventType: 'HITL_APPROVED',
          severity: 'info',
          details: {
            quoteId: inputData.quoteId,
            liveTotalCents,
            reservationCount: sandboxReservations.length,
          },
        }).catch(() => undefined);

        return {
          status: 'sandbox_booked' as const,
          packages: inputData.packages,
          sandboxReservations,
          verifiedLinks: inputData.verifiedLinks,
          dayByDayPlan: inputData.dayByDayPlan,
          nuances: inputData.nuances,
          ...(inputData.flexibleDateNote ? { flexibleDateNote: inputData.flexibleDateNote } : {}),
          ...(inputData.budgetSummary ? { budgetSummary: inputData.budgetSummary } : {}),
        };
      } catch (error) {
        if (!orderPlaced) {
          await libsqlClient
            .execute({
              sql: `UPDATE booking_quotes SET status = 'pending_hitl' WHERE quote_id = ? AND status = 'confirming'`,
              args: [inputData.quoteId],
            })
            .catch(() => undefined);
        }
        throw error;
      }
    },
  });

  return createWorkflow({
    id: 'trip-planning-workflow',
    description:
      'Deterministic travel search fan-out, Pareto package optimizer, spatial day-by-day itinerary builder, and HITL sandbox booking gate.',
    inputSchema: TripRequestSchema,
    outputSchema: TripPlanningWorkflowOutputSchema,
  })
    .then(normalizeStep)
    .parallel([flightStep, stayStep, carStep, attractionsNuancesStep, weatherFxStep])
    .then(paretoOptimizerStep)
    .branch([
      [async ({ inputData }) => inputData.bookingIntent === 'links_only', deliverLinksStep],
      [
        async ({ inputData }) => inputData.bookingIntent === 'sandbox_book_with_approval',
        prepareHitlStep,
      ],
    ])
    .then(hitlBookingStep)
    .commit();
};

export const tripPlanningWorkflow = createTripPlanningWorkflow();
