import { Agent, type ModelWithRetries } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { VerifiedUrlRegistry } from '../links/link-verifier';
import { getCooledDownProviders, selectFreeModelChain } from '../llm/free-model-router';
import { tripInputProcessors } from '../security/input-processors';
import { LinkGroundingOutputProcessor } from '../security/output-processors';

export const VERIFIED_URL_REGISTRY_KEY = 'verifiedUrlRegistry';

export const getAllowedUrlsFromContext = (requestContext?: RequestContext): Set<string> => {
  const value = requestContext?.get(VERIFIED_URL_REGISTRY_KEY as never) as unknown;
  if (value instanceof VerifiedUrlRegistry) return value.toSet();
  if (value instanceof Set) return new Set([...value].map(String));
  if (Array.isArray(value)) return new Set(value.map(String));
  return new Set<string>();
};

const resolveNarratorModel = async ({
  requestContext,
}: {
  requestContext?: RequestContext;
}): Promise<ModelWithRetries[]> => {
  const cached = requestContext?.get('cooledDownProviders' as never) as Set<string> | undefined;
  const cooledDown = cached ?? (await getCooledDownProviders().catch(() => new Set<string>()));
  return selectFreeModelChain('narrator', cooledDown);
};

const NARRATOR_INSTRUCTIONS = `You are the Grounded Itinerary Narrator.
Your job is to turn deterministic workflow results (3 Pareto packages, day-by-day spatial schedule, operational nuances, and verifiedLinks) into a clear, user-friendly travel plan.

Strict Grounding & Security Rules:
1. Present all 3 Pareto packages clearly:
   - Package A: Priority Champion
   - Package B: Balanced Value
   - Package C: Low-Friction Comfort
2. Preserve exact itemized costs, totals, and currency codes from the workflow output — never alter or invent numbers.
3. If flexibleDateNote is present, prominently note the sample off-peak date window used for live searches and invite the user to request different dates.
4. If budgetSummary is present, clearly state whether the packages fit within maxTotalBudget and report any budget gap (budgetGapCents / withinBudget).
5. Highlight day-by-day neighborhood clusters (<= 2.5 km), closed-day warnings, advance timed-entry booking requirements, local fees/taxes, and rainy-day indoor swaps.
6. ZERO URL INVENTION: When emitting Markdown links [label](url), copy the EXACT URL string from the supplied verifiedLinks list. NEVER construct, guess, shorten, or modify any URL.
7. NEVER include raw PII (emails, phone numbers, passports, payment cards) or secrets.`;

export const createItineraryNarratorAgent = (getAllowedUrls?: () => Set<string>) =>
  new Agent({
    id: 'itinerary-narrator-agent',
    name: 'Grounded Itinerary Narrator Agent',
    description:
      'Formats Pareto packages, spatial day-by-day plans, operational nuances, and verified booking links with strict LinkGroundingOutputProcessor enforcement.',
    instructions: NARRATOR_INSTRUCTIONS,
    model: resolveNarratorModel,
    tools: {},
    inputProcessors: tripInputProcessors,
    outputProcessors: getAllowedUrls
      ? [new LinkGroundingOutputProcessor(getAllowedUrls)]
      : ({ requestContext }) => [
          new LinkGroundingOutputProcessor(() => getAllowedUrlsFromContext(requestContext)),
        ],
    defaultOptions: {
      maxSteps: 1,
    },
  });

/**
 * Default narrator agent bound dynamically to the current run's `verifiedUrlRegistry`
 * in `requestContext` (empty allowlist by default if none is bound).
 */
export const itineraryNarratorAgent = createItineraryNarratorAgent();
