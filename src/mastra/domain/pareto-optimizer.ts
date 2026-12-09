import { z } from 'zod';
import {
  NormalizedCarOptionSchema,
  NormalizedFlightOfferSchema,
  NormalizedStayOptionSchema,
} from '../adapters/booking-types';
import { ParetoPackageSchema } from '../schemas/booking';
import { PriorityDimensionSchema, VerifiedLinkSchema } from '../schemas/trip';

export type PriorityDimension = z.infer<typeof PriorityDimensionSchema>;
export type WeightDimension = 'cost' | 'timeConvenience' | 'comfortQuality' | 'locationWalkability';
export type PriorityWeights = Record<WeightDimension, number>;
type ParetoPackage = z.infer<typeof ParetoPackageSchema>;
/** A package plus the candidate it was built from, so callers can bind real offer ids. */
export type ScoredParetoPackage = ParetoPackage & { candidateId: string };
type PackageId = ParetoPackage['id'];
type PackageLabel = ParetoPackage['label'];
type VerifiedLink = z.infer<typeof VerifiedLinkSchema>;

export const DEFAULT_WEIGHT_PRESETS: Record<PriorityDimension, PriorityWeights> = {
  flight_price: { cost: 0.55, timeConvenience: 0.15, comfortQuality: 0.1, locationWalkability: 0.2 },
  total_budget: { cost: 0.6, timeConvenience: 0.15, comfortQuality: 0.1, locationWalkability: 0.15 },
  travel_time: { cost: 0.15, timeConvenience: 0.55, comfortQuality: 0.15, locationWalkability: 0.15 },
  comfort_quality: { cost: 0.15, timeConvenience: 0.2, comfortQuality: 0.45, locationWalkability: 0.2 },
  central_location: {
    cost: 0.2,
    timeConvenience: 0.15,
    comfortQuality: 0.15,
    locationWalkability: 0.5,
  },
  experiences_hidden_gems: {
    cost: 0.25,
    timeConvenience: 0.15,
    comfortQuality: 0.25,
    locationWalkability: 0.35,
  },
};

export const ParetoAttractionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  totalCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
  indoor: z.boolean().default(false),
  appealScore: z.number().min(0).max(1).default(0.5),
  verifiedLinks: z.array(VerifiedLinkSchema).default([]),
});

export const ParetoBundleCandidateSchema = z.object({
  id: z.string().min(1),
  flight: NormalizedFlightOfferSchema.nullable(),
  stay: NormalizedStayOptionSchema.nullable(),
  car: NormalizedCarOptionSchema.nullable(),
  attractions: z.array(ParetoAttractionSchema).default([]),
  transitTaxBufferCents: z.number().int().nonnegative().default(0),
});

export type ParetoAttraction = z.infer<typeof ParetoAttractionSchema>;
export type ParetoBundleCandidate = z.infer<typeof ParetoBundleCandidateSchema>;

export type ParetoOptimizerInput = {
  currency: string;
  primaryPriority: PriorityDimension;
  candidates: ParetoBundleCandidate[];
  priorityWeights?: Partial<PriorityWeights>;
  maxTotalBudgetCents?: number;
  /** 1 unit of source currency expressed in `currency`, e.g. `{ USD: 0.9 }` for EUR output. */
  fxRates?: Record<string, number>;
};

type ComputedCandidate = {
  candidate: ParetoBundleCandidate;
  flightCents: number;
  stayCents: number;
  carCents: number;
  attractionCents: number;
  totalCents: number;
  durationMinutes: number;
  comfortRaw: number;
  locationRaw: number;
  experienceRaw: number;
  verifiedLinks: VerifiedLink[];
};

const normalize = (values: number[], invert = false): number[] => {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return values.map(() => 1);
  return values.map((value) => (invert ? (max - value) / (max - min) : (value - min) / (max - min)));
};

const normalizeWeights = (weights: Partial<PriorityWeights>): PriorityWeights => {
  const merged: PriorityWeights = {
    cost: weights.cost ?? 0,
    timeConvenience: weights.timeConvenience ?? 0,
    comfortQuality: weights.comfortQuality ?? 0,
    locationWalkability: weights.locationWalkability ?? 0,
  };
  const sum =
    merged.cost + merged.timeConvenience + merged.comfortQuality + merged.locationWalkability;
  if (sum <= 0) throw new Error('Pareto weights must sum to a positive value');
  return {
    cost: merged.cost / sum,
    timeConvenience: merged.timeConvenience / sum,
    comfortQuality: merged.comfortQuality / sum,
    locationWalkability: merged.locationWalkability / sum,
  };
};

const dedupeLinks = (links: VerifiedLink[]): VerifiedLink[] =>
  links.filter((link, index) => links.findIndex((other) => other.url === link.url) === index);

const collectLinks = (candidate: ParetoBundleCandidate): VerifiedLink[] =>
  dedupeLinks([
    ...(candidate.flight?.verifiedLinks ?? []),
    ...(candidate.stay?.verifiedLinks ?? []),
    ...(candidate.car?.verifiedLinks ?? []),
    ...candidate.attractions.flatMap((attraction) => attraction.verifiedLinks),
  ]);

const pick = (pool: number[], scores: number[], computed: ComputedCandidate[]): number =>
  [...pool].sort((a, b) => {
    const byScore = scores[b]! - scores[a]!;
    if (byScore !== 0) return byScore;
    const byTotal = computed[a]!.totalCents - computed[b]!.totalCents;
    if (byTotal !== 0) return byTotal;
    return computed[a]!.candidate.id.localeCompare(computed[b]!.candidate.id);
  })[0]!;

const toPackage = (
  computed: ComputedCandidate,
  id: PackageId,
  label: PackageLabel,
  score: number,
  currency: string,
  maxTotalBudgetCents?: number,
): ScoredParetoPackage => {
  const itemizedCosts = [
    { label: 'Flight', amountCents: computed.flightCents },
    { label: 'Stay', amountCents: computed.stayCents },
    { label: 'Car rental (estimated)', amountCents: computed.carCents },
    { label: 'Attractions', amountCents: computed.attractionCents },
    { label: 'Local transit/tax buffer', amountCents: computed.candidate.transitTaxBufferCents },
  ].filter((item) => item.amountCents > 0);

  return {
    id,
    candidateId: computed.candidate.id,
    label,
    itemizedCosts,
    totalCents: computed.totalCents,
    currency,
    score: Number(score.toFixed(4)),
    ...(maxTotalBudgetCents !== undefined
      ? {
          withinBudget: computed.totalCents <= maxTotalBudgetCents,
          budgetDeltaCents: computed.totalCents - maxTotalBudgetCents,
        }
      : {}),
    verifiedLinks: computed.verifiedLinks,
  };
};

/**
 * Scores explicit bundle candidates and always returns the three v1 packages.
 * Phase 5 builds candidates from search results; this module stays pure TypeScript.
 */
export const optimizeParetoPackages = (input: ParetoOptimizerInput): ScoredParetoPackage[] => {
  if (input.candidates.length < 3) {
    throw new Error('Pareto optimizer requires at least 3 candidate bundles');
  }

  const target = input.currency;
  const convert = (cents: number, currency: string): number => {
    if (currency === target) return cents;
    const rate = input.fxRates?.[currency];
    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
      throw new Error(`Missing FX rate for ${currency}->${target}`);
    }
    return Math.round(cents * rate);
  };

  const computed: ComputedCandidate[] = input.candidates.map((candidate) => {
    const flightCents = candidate.flight
      ? convert(candidate.flight.totalCents, candidate.flight.currency)
      : 0;
    const stayCents = candidate.stay
      ? convert(candidate.stay.totalCents, candidate.stay.currency)
      : 0;
    const carCents = candidate.car
      ? convert(
          Math.round((candidate.car.priceBandCents.min + candidate.car.priceBandCents.max) / 2),
          candidate.car.currency,
        )
      : 0;
    const attractionCents = candidate.attractions.reduce(
      (sum, attraction) => sum + convert(attraction.totalCents, attraction.currency),
      0,
    );

    const flightComfort = candidate.flight
      ? 1 - Math.min(candidate.flight.stops, 3) * 0.2
      : 0.4;
    const stayComfort =
      candidate.stay?.rating != null ? Math.min(1, candidate.stay.rating / 10) : 0.5;
    const distance = candidate.stay?.distanceToCenterKm;
    const appeal = candidate.attractions.reduce(
      (sum, attraction) => sum + attraction.appealScore,
      0,
    );

    return {
      candidate,
      flightCents,
      stayCents,
      carCents,
      attractionCents,
      totalCents:
        flightCents + stayCents + carCents + attractionCents + candidate.transitTaxBufferCents,
      durationMinutes: candidate.flight?.durationMinutes ?? 24 * 60,
      comfortRaw: (flightComfort + stayComfort) / 2,
      locationRaw: distance == null ? 0.5 : Math.max(0, 1 - distance / 10),
      experienceRaw: candidate.attractions.length === 0 ? 0 : Math.min(1, appeal / 3),
      verifiedLinks: collectLinks(candidate),
    };
  });

  const costNorm = normalize(
    computed.map((item) => item.totalCents),
    true,
  );
  const timeNorm = normalize(
    computed.map((item) => item.durationMinutes),
    true,
  );
  const comfortNorm = normalize(computed.map((item) => item.comfortRaw));
  const locationNorm = normalize(computed.map((item) => item.locationRaw));
  const experienceNorm = normalize(computed.map((item) => item.experienceRaw));

  const weights = normalizeWeights(
    input.priorityWeights ?? DEFAULT_WEIGHT_PRESETS[input.primaryPriority],
  );
  const composites = computed.map(
    (_, index) =>
      weights.cost * costNorm[index]! +
      weights.timeConvenience * timeNorm[index]! +
      weights.comfortQuality * comfortNorm[index]! +
      weights.locationWalkability * locationNorm[index]!,
  );
  const lowFriction = computed.map(
    (_, index) =>
      0.5 * comfortNorm[index]! + 0.3 * timeNorm[index]! + 0.2 * locationNorm[index]!,
  );
  const primaryScores = computed.map((item) => {
    switch (input.primaryPriority) {
      case 'flight_price':
        return item.candidate.flight ? -item.flightCents : Number.NEGATIVE_INFINITY;
      case 'total_budget':
        return -item.totalCents;
      case 'travel_time':
        return item.candidate.flight ? -item.durationMinutes : Number.NEGATIVE_INFINITY;
      case 'comfort_quality':
        return item.comfortRaw;
      case 'central_location':
        return item.locationRaw;
      case 'experiences_hidden_gems':
        return item.experienceRaw;
    }
  });

  const allIndices = computed.map((_, index) => index);
  const withinBudgetIndices =
    input.maxTotalBudgetCents !== undefined
      ? allIndices.filter((index) => computed[index]!.totalCents <= input.maxTotalBudgetCents!)
      : [];
  const selectionPool = withinBudgetIndices.length >= 3 ? withinBudgetIndices : allIndices;

  const priorityChampion = pick(selectionPool, primaryScores, computed);
  const remaining = selectionPool.filter((index) => index !== priorityChampion);
  const balancedBudgetPool =
    input.maxTotalBudgetCents !== undefined
      ? remaining.filter((index) => computed[index]!.totalCents <= input.maxTotalBudgetCents!)
      : [];
  const balancedValue = pick(
    balancedBudgetPool.length > 0 ? balancedBudgetPool : remaining,
    composites,
    computed,
  );
  const lowFrictionComfort = pick(
    remaining.filter((index) => index !== balancedValue),
    lowFriction,
    computed,
  );

  return [
    toPackage(
      computed[priorityChampion]!,
      'package_a',
      'priority_champion',
      composites[priorityChampion]!,
      target,
      input.maxTotalBudgetCents,
    ),
    toPackage(
      computed[balancedValue]!,
      'package_b',
      'balanced_value',
      composites[balancedValue]!,
      target,
      input.maxTotalBudgetCents,
    ),
    toPackage(
      computed[lowFrictionComfort]!,
      'package_c',
      'low_friction_comfort',
      composites[lowFrictionComfort]!,
      target,
      input.maxTotalBudgetCents,
    ),
  ];
};
