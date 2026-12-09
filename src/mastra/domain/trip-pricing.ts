import type { z } from 'zod';
import type {
  NormalizedCarOption,
  NormalizedFlightOffer,
  NormalizedStayOption,
} from '../adapters/booking-types';
import type { ResolvedTripRequestSchema } from '../schemas/trip';
import type { ParetoBundleCandidate } from './pareto-optimizer';

type ResolvedTripRequest = z.infer<typeof ResolvedTripRequestSchema>;

/** A live reprice that moves more than this from the quote re-suspends for approval. */
export const MAX_PRICE_DRIFT_RATIO = 0.05;

export const priceDriftRatio = (liveCents: number, quotedCents: number): number =>
  quotedCents > 0 ? Math.abs(liveCents - quotedCents) / quotedCents : 0;

/**
 * Builds budget / balanced / comfort candidates (plus cross-tier mixes when real offers exist),
 * filling gaps with labelled estimates, and maps each candidate to its bookable offer ids.
 */
export const buildCandidateBundles = (params: {
  request: ResolvedTripRequest;
  flights: NormalizedFlightOffer[];
  stays: NormalizedStayOption[];
  cars: NormalizedCarOption[];
  /** Quarantine-extracted ticket price; `ticketPrice: null` when absent or unconvertible. */
  extraction: { ticketPrice: number | null; currency: string | null };
  nights: number;
  /** EUR -> request-currency rate: fallback estimates are calibrated in EUR. */
  eurRate: number;
}): {
  candidates: ParetoBundleCandidate[];
  metaByCandidateId: Record<string, { flightOfferId: string | null; stayOptionId: string | null }>;
} => {
  const { request, flights, stays, cars, extraction, nights } = params;
  const est = (eurCents: number): number => Math.round(eurCents * params.eurRate);

  const flightPool = [...flights].sort((a, b) => a.totalCents - b.totalCents);
  const stayPool = [...stays].sort((a, b) => a.totalCents - b.totalCents);

  const cheapFlight: NormalizedFlightOffer = flightPool[0] ?? {
    offerId: 'est-flight-budget',
    airline: 'Estimated Economy (2 stops)',
    flightNumber: '',
    totalCents: est(18_000) * (request.adults + request.children),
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
    nightlyCents: est(8_500),
    totalCents: est(8_500) * nights,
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
    nightlyCents: est(13_000),
    totalCents: Math.round(cheapStay.totalCents * 1.4),
    rating: 8.5,
    distanceToCenterKm: 1.8,
  };
  const comfortStay: NormalizedStayOption =
    [...stays].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0] ?? {
      ...cheapStay,
      optionId: 'est-stay-comfort',
      name: `Top-rated ${request.stayType} in ${request.destinationCity}`,
      nightlyCents: est(19_000),
      totalCents: Math.round(cheapStay.totalCents * 1.9),
      rating: 9.3,
      distanceToCenterKm: 0.9,
    };

  const car = request.needCarRental ? cars[0] ?? null : null;
  const ticketCurrency = extraction.currency ?? request.currency;
  const ticketPerPersonCents =
    extraction.ticketPrice != null
      ? Math.round(extraction.ticketPrice * 100)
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
      transitTaxBufferCents: nights * est(400) * request.adults,
    },
    {
      id: 'candidate-balanced',
      flight: balancedFlight,
      stay: balancedStay,
      transitTaxBufferCents: nights * est(500) * request.adults,
    },
    {
      id: 'candidate-comfort',
      flight: comfortFlight,
      stay: comfortStay,
      transitTaxBufferCents: nights * est(700) * request.adults,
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
          transitTaxBufferCents: nights * est(500) * request.adults,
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
