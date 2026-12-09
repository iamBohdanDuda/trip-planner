import { Agent } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { VerifiedUrlRegistry } from '../links/link-verifier';
import { freeTierErrorProcessors, modelChainFor } from '../llm/free-model-router';
import { hashUserId } from '../security/audit-logger';
import { deterministicInputProcessors } from '../security/input-processors';
import { LinkGroundingOutputProcessor } from '../security/output-processors';
import { getCachedJson, setCachedJson } from '../storage/cache';

export const VERIFIED_URL_REGISTRY_KEY = 'verifiedUrlRegistry';

const VERIFIED_URLS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PERSISTED_URLS = 500;
const verifiedUrlsKey = (userId: string): string => `verified-urls:${hashUserId(userId)}`;

/**
 * Persists a run's verified URLs per user. A HITL resume or a follow-up turn is a new
 * request with a fresh requestContext, so without this every valid link would be stripped.
 */
// ponytail: read-merge-write, so two runs finishing at once for one user can drop a few URLs
// from the allowlist (links get stripped, never leaked). Use a per-URL table if that matters.
export const persistVerifiedUrls = async (userId: string, urls: Iterable<string>): Promise<void> => {
  const key = verifiedUrlsKey(userId);
  const existing = (await getCachedJson<string[]>(key)) ?? [];
  const merged = [...new Set([...existing, ...urls])].slice(-MAX_PERSISTED_URLS);
  await setCachedJson(key, 'link-verifier', merged, VERIFIED_URLS_TTL_MS);
};

/** This request's registry plus every URL verified for the same user in the last 24 h. */
export const getAllowedUrlsFromContext = async (
  requestContext?: RequestContext,
): Promise<Set<string>> => {
  const value = requestContext?.get(VERIFIED_URL_REGISTRY_KEY as never) as unknown;
  const allowed =
    value instanceof VerifiedUrlRegistry
      ? value.toSet()
      : value instanceof Set || Array.isArray(value)
        ? new Set([...value].map(String))
        : new Set<string>();

  const user = getRequestUser(requestContext);
  if (user?.id) {
    const persisted = await getCachedJson<string[]>(verifiedUrlsKey(user.id)).catch(() => null);
    for (const url of persisted ?? []) allowed.add(url);
  }
  return allowed;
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

export const createItineraryNarratorAgent = (
  getAllowedUrls?: () => Set<string> | Promise<Set<string>>,
) =>
  new Agent({
    id: 'itinerary-narrator-agent',
    name: 'Grounded Itinerary Narrator Agent',
    description:
      'Formats Pareto packages, spatial day-by-day plans, operational nuances, and verified booking links with strict LinkGroundingOutputProcessor enforcement.',
    instructions: NARRATOR_INSTRUCTIONS,
    model: modelChainFor('narrator'),
    errorProcessors: freeTierErrorProcessors(),
    tools: {},
    // Reached only via the supervisor, whose LLM guards already checked the user's turn.
    inputProcessors: deterministicInputProcessors,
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
