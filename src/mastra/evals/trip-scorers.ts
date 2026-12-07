import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { createScorer } from '@mastra/core/evals';
import { z } from 'zod';
import { VerifiedUrlRegistry } from '../links/link-verifier';
import { ParetoPackageSchema } from '../schemas/booking';
import { PriorityDimensionSchema, VerifiedLinkSchema } from '../schemas/trip';

type PriorityDimension = z.infer<typeof PriorityDimensionSchema>;
type ParetoPackage = z.infer<typeof ParetoPackageSchema>;
type VerifiedLink = z.infer<typeof VerifiedLinkSchema>;

const URL_REGEX = /https?:\/\/[^\s)>\]]+/g;
const BUDGET_TOLERANCE = 0.02;

const stripTrailingUrlPunctuation = (rawUrl: string): string =>
  rawUrl.replace(/[.,;:!?]+$/g, '');

const extractTextFromMessages = (messages: MastraDBMessage[]): string =>
  messages
    .map((msg) => {
      const parts = msg.content?.parts ?? [];
      const partText = parts
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      if (partText) return partText;
      if (typeof msg.content?.content === 'string') return msg.content.content;
      return '';
    })
    .filter((text) => text.length > 0)
    .join('\n');

const collectUrlsFromOutput = (output: unknown): string[] => {
  if (typeof output === 'string') {
    return (output.match(URL_REGEX) ?? []).map(stripTrailingUrlPunctuation);
  }

  if (Array.isArray(output)) {
    const looksLikeMessages = output.some(
      (item) => typeof item === 'object' && item !== null && 'content' in item,
    );
    if (looksLikeMessages) {
      const text = extractTextFromMessages(output as MastraDBMessage[]);
      return (text.match(URL_REGEX) ?? []).map(stripTrailingUrlPunctuation);
    }
    return output.flatMap((item) => collectUrlsFromOutput(item));
  }

  if (typeof output === 'object' && output !== null) {
    const record = output as Record<string, unknown>;
    const urls: string[] = [];

    if (Array.isArray(record.verifiedLinks)) {
      for (const link of record.verifiedLinks) {
        if (typeof link === 'object' && link !== null && typeof (link as VerifiedLink).url === 'string') {
          urls.push((link as VerifiedLink).url);
        }
      }
    }

    if (Array.isArray(record.packages)) {
      for (const pkg of record.packages) {
        if (typeof pkg === 'object' && pkg !== null && Array.isArray((pkg as ParetoPackage).verifiedLinks)) {
          for (const link of (pkg as ParetoPackage).verifiedLinks) {
            if (typeof link.url === 'string') urls.push(link.url);
          }
        }
      }
    }

    if (typeof record.text === 'string') {
      urls.push(...(record.text.match(URL_REGEX) ?? []).map(stripTrailingUrlPunctuation));
    }

    if (urls.length > 0) return urls;
    const serialized = JSON.stringify(output);
    return (serialized.match(URL_REGEX) ?? []).map(stripTrailingUrlPunctuation);
  }

  return [];
};

const collectAllowedUrls = (groundTruth: unknown, output: unknown): Set<string> => {
  const allowed = new Set<string>();

  if (groundTruth instanceof VerifiedUrlRegistry) {
    for (const url of groundTruth.toSet()) allowed.add(url);
  } else if (groundTruth instanceof Set) {
    for (const url of groundTruth) allowed.add(String(url));
  } else if (Array.isArray(groundTruth)) {
    for (const item of groundTruth) {
      if (typeof item === 'string') allowed.add(item);
      else if (typeof item === 'object' && item !== null && typeof (item as VerifiedLink).url === 'string') {
        allowed.add((item as VerifiedLink).url);
      }
    }
  } else if (typeof groundTruth === 'object' && groundTruth !== null) {
    const gt = groundTruth as {
      verifiedUrls?: unknown[];
      verifiedLinks?: VerifiedLink[];
      verifiedUrlRegistry?: VerifiedUrlRegistry | Set<string> | string[];
    };
    if (Array.isArray(gt.verifiedUrls)) {
      for (const url of gt.verifiedUrls) allowed.add(String(url));
    }
    if (Array.isArray(gt.verifiedLinks)) {
      for (const link of gt.verifiedLinks) {
        if (typeof link?.url === 'string') allowed.add(link.url);
      }
    }
    if (gt.verifiedUrlRegistry instanceof VerifiedUrlRegistry) {
      for (const url of gt.verifiedUrlRegistry.toSet()) allowed.add(url);
    } else if (gt.verifiedUrlRegistry instanceof Set || Array.isArray(gt.verifiedUrlRegistry)) {
      for (const url of gt.verifiedUrlRegistry) allowed.add(String(url));
    }
  }

  if (
    allowed.size === 0 &&
    typeof output === 'object' &&
    output !== null &&
    !Array.isArray(output) &&
    Array.isArray((output as { verifiedLinks?: unknown[] }).verifiedLinks)
  ) {
    for (const link of (output as { verifiedLinks: VerifiedLink[] }).verifiedLinks) {
      if (typeof link?.url === 'string') allowed.add(link.url);
    }
  }

  return allowed;
};

export const linkGroundingScorer = createScorer({
  id: 'link-grounding-scorer',
  name: 'Verified Working Link Grounding',
  description: 'Ensures every URL emitted in the itinerary or package exists in verifiedUrlRegistry.',
})
  .preprocess(({ run }) => {
    const foundUrls = collectUrlsFromOutput(run.output);
    const allowedUrls = collectAllowedUrls(run.groundTruth, run.output);
    const ungroundedUrls = foundUrls.filter((url) => !allowedUrls.has(url));
    const groundedCount = foundUrls.length - ungroundedUrls.length;
    return {
      foundUrls,
      groundedCount,
      ungroundedUrls,
    };
  })
  .generateScore(({ results }) => {
    const { foundUrls, groundedCount } = results.preprocessStepResult;
    if (foundUrls.length === 0) return 1;
    return Number((groundedCount / foundUrls.length).toFixed(4));
  })
  .generateReason(({ results, score }) => {
    const { foundUrls, ungroundedUrls } = results.preprocessStepResult;
    if (foundUrls.length === 0) {
      return 'No outbound URLs were emitted (score 1).';
    }
    if (ungroundedUrls.length === 0) {
      return `All ${foundUrls.length} emitted URLs are grounded in verifiedUrlRegistry (score ${score}).`;
    }
    return `Found ${ungroundedUrls.length}/${foundUrls.length} ungrounded URLs: ${ungroundedUrls.join(', ')}`;
  });

export type BudgetMathGroundTruth = {
  currency?: string;
  fxRates?: Record<string, number>;
  sourceItemsByPackageId?: Record<
    string,
    {
      items: Array<{ amountCents: number; currency: string }>;
      transitTaxBufferCents?: number;
    }
  >;
};

const extractPackages = (output: unknown): ParetoPackage[] => {
  if (Array.isArray(output)) {
    return output.filter((item): item is ParetoPackage => ParetoPackageSchema.safeParse(item).success);
  }
  if (typeof output === 'object' && output !== null) {
    const maybePackages = (output as { packages?: unknown }).packages;
    if (Array.isArray(maybePackages)) {
      return maybePackages.filter(
        (item): item is ParetoPackage => ParetoPackageSchema.safeParse(item).success,
      );
    }
  }
  return [];
};

const withinTolerance = (actual: number, expected: number, tolerance = BUDGET_TOLERANCE): boolean => {
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= tolerance;
};

export const budgetMathScorer = createScorer<unknown, unknown>({
  id: 'budget-math-scorer',
  name: 'Pareto Budget Math Reconciliation',
  description:
    'Validates that every Pareto package total equals itemized costs converted via cached FX rates within <= 2% tolerance.',
})
  .preprocess(({ run }) => {
    const packages = extractPackages(run.output);
    const gt = (run.groundTruth ?? {}) as BudgetMathGroundTruth;

    const checks = packages.map((pkg) => {
      const itemizedSum = pkg.itemizedCosts.reduce((sum, item) => sum + item.amountCents, 0);
      const itemizedOk = withinTolerance(itemizedSum, pkg.totalCents);
      const currencyOk = !gt.currency || pkg.currency === gt.currency;

      let fxOk = true;
      let fxExpectedTotal: number | undefined;
      const sourceBreakdown = gt.sourceItemsByPackageId?.[pkg.id];
      if (sourceBreakdown) {
        let converted = sourceBreakdown.transitTaxBufferCents ?? 0;
        for (const item of sourceBreakdown.items) {
          if (item.currency === pkg.currency) {
            converted += item.amountCents;
          } else {
            const rate = gt.fxRates?.[item.currency];
            if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
              fxOk = false;
              break;
            }
            converted += Math.round(item.amountCents * rate);
          }
        }
        fxExpectedTotal = converted;
        if (fxOk) {
          fxOk = withinTolerance(pkg.totalCents, converted);
        }
      }

      return {
        packageId: pkg.id,
        totalCents: pkg.totalCents,
        itemizedSum,
        fxExpectedTotal,
        passed: itemizedOk && currencyOk && fxOk,
        itemizedOk,
        currencyOk,
        fxOk,
      };
    });

    return { checks };
  })
  .generateScore(({ results }) => {
    const { checks } = results.preprocessStepResult;
    if (checks.length === 0) return 0;
    const passedCount = checks.filter((item) => item.passed).length;
    return Number((passedCount / checks.length).toFixed(4));
  })
  .generateReason(({ results }) => {
    const { checks } = results.preprocessStepResult;
    if (checks.length === 0) return 'No valid Pareto packages found in output.';
    const failed = checks.filter((item) => !item.passed);
    if (failed.length === 0) {
      return `All ${checks.length} Pareto packages reconciled within <= 2% tolerance.`;
    }
    return `Failed budget math checks for: ${failed
      .map(
        (item) =>
          `${item.packageId} (total=${item.totalCents}, itemized=${item.itemizedSum}${
            item.fxExpectedTotal !== undefined ? `, fxExpected=${item.fxExpectedTotal}` : ''
          })`,
      )
      .join('; ')}`;
  });

export type PriorityPackageMetric = {
  flightCostCents?: number;
  totalCents?: number;
  durationMinutes?: number;
  comfortScore?: number;
  distanceToCenterKm?: number;
  experienceScore?: number;
};

export type PriorityAlignmentGroundTruth = {
  primaryPriority?: PriorityDimension;
  packageMetrics?: Partial<Record<'package_a' | 'package_b' | 'package_c', PriorityPackageMetric>>;
};

const getFlightCost = (
  pkg: ParetoPackage,
  metrics?: PriorityPackageMetric,
): number | undefined => {
  if (typeof metrics?.flightCostCents === 'number') return metrics.flightCostCents;
  const flightItem = pkg.itemizedCosts.find((item) => item.label === 'Flight');
  return flightItem?.amountCents;
};

const outperformsOrTies = (
  priority: PriorityDimension,
  pkgA: ParetoPackage,
  other: ParetoPackage,
  metricsA?: PriorityPackageMetric,
  metricsOther?: PriorityPackageMetric,
): boolean | null => {
  switch (priority) {
    case 'flight_price': {
      const a = getFlightCost(pkgA, metricsA);
      const b = getFlightCost(other, metricsOther);
      if (a === undefined || b === undefined) return null;
      return a <= b;
    }
    case 'total_budget': {
      const a = metricsA?.totalCents ?? pkgA.totalCents;
      const b = metricsOther?.totalCents ?? other.totalCents;
      return a <= b;
    }
    case 'travel_time': {
      if (typeof metricsA?.durationMinutes === 'number' && typeof metricsOther?.durationMinutes === 'number') {
        return metricsA.durationMinutes <= metricsOther.durationMinutes;
      }
      return null;
    }
    case 'comfort_quality': {
      if (typeof metricsA?.comfortScore === 'number' && typeof metricsOther?.comfortScore === 'number') {
        return metricsA.comfortScore >= metricsOther.comfortScore;
      }
      return null;
    }
    case 'central_location': {
      if (
        typeof metricsA?.distanceToCenterKm === 'number' &&
        typeof metricsOther?.distanceToCenterKm === 'number'
      ) {
        return metricsA.distanceToCenterKm <= metricsOther.distanceToCenterKm;
      }
      return null;
    }
    case 'experiences_hidden_gems': {
      if (
        typeof metricsA?.experienceScore === 'number' &&
        typeof metricsOther?.experienceScore === 'number'
      ) {
        return metricsA.experienceScore >= metricsOther.experienceScore;
      }
      return null;
    }
  }
};

export const priorityAlignmentScorer = createScorer<unknown, unknown>({
  id: 'priority-alignment-scorer',
  name: 'Pareto Priority Alignment',
  description:
    'Verifies that package_a (Priority Champion) outperforms or ties package_b and package_c on the declared primaryPriority.',
})
  .preprocess(({ run }) => {
    const packages = extractPackages(run.output);
    const gt = (run.groundTruth ?? {}) as PriorityAlignmentGroundTruth;
    const inputPriority =
      typeof run.input === 'object' && run.input !== null
        ? (run.input as { primaryPriority?: PriorityDimension }).primaryPriority
        : undefined;
    const priority = gt.primaryPriority ?? inputPriority;

    const pkgA = packages.find((pkg) => pkg.id === 'package_a');
    const pkgB = packages.find((pkg) => pkg.id === 'package_b');
    const pkgC = packages.find((pkg) => pkg.id === 'package_c');

    if (!pkgA || !pkgB || !pkgC || !priority) {
      return {
        validStructure: false,
        priority: priority ?? null,
        beatsB: false,
        beatsC: false,
        reason: !priority
          ? 'Missing primaryPriority in run.input or run.groundTruth.'
          : 'Expected package_a, package_b, and package_c in output.',
      };
    }

    const labelsOk =
      pkgA.label === 'priority_champion' &&
      pkgB.label === 'balanced_value' &&
      pkgC.label === 'low_friction_comfort';

    const cmpB = outperformsOrTies(
      priority,
      pkgA,
      pkgB,
      gt.packageMetrics?.package_a,
      gt.packageMetrics?.package_b,
    );
    const cmpC = outperformsOrTies(
      priority,
      pkgA,
      pkgC,
      gt.packageMetrics?.package_a,
      gt.packageMetrics?.package_c,
    );

    const beatsB = cmpB ?? pkgA.score >= 0;
    const beatsC = cmpC ?? pkgA.score >= 0;

    return {
      validStructure: labelsOk,
      priority,
      beatsB,
      beatsC,
      reason: labelsOk
        ? `Evaluated primaryPriority=${priority}: beats/ties B=${beatsB}, C=${beatsC}.`
        : 'Package labels do not match priority_champion/balanced_value/low_friction_comfort.',
    };
  })
  .generateScore(({ results }) => {
    const { validStructure, beatsB, beatsC } = results.preprocessStepResult;
    if (!validStructure) return 0;
    if (beatsB && beatsC) return 1;
    if (beatsB || beatsC) return 0.5;
    return 0;
  })
  .generateReason(({ results }) => results.preprocessStepResult.reason);

export const tripScorers = {
  linkGroundingScorer,
  budgetMathScorer,
  priorityAlignmentScorer,
};
