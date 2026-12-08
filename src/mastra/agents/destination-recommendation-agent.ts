import { Agent, type ModelWithRetries } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { getCooledDownProviders, selectFreeModelChain } from '../llm/free-model-router';
import { tripMemory } from '../memory/trip-memory';
import { tripInputProcessors } from '../security/input-processors';
import { LinkGroundingOutputProcessor } from '../security/output-processors';

const resolveRecommenderModel = async ({
  requestContext,
}: {
  requestContext?: RequestContext;
}): Promise<ModelWithRetries[]> => {
  const cached = requestContext?.get('cooledDownProviders' as never) as Set<string> | undefined;
  const cooledDown = cached ?? (await getCooledDownProviders().catch(() => new Set<string>()));
  return selectFreeModelChain('recommender', cooledDown);
};

const RECOMMENDER_INSTRUCTIONS = `You are the Exploratory Destination & Vibe Recommender.
Your role is to help travelers who do NOT yet have concrete constraints (destination, dates, or trip parameters) suitable for running the resource-heavy live search workflow.

What to do:
1. Read WorkingMemory (for any known homeAirportIata, preferredCurrency, preferredVibes, preferredRegions, typicalTripNights) and the user's message.
2. Suggest 2 to 4 concrete destination + timing-window ideas tailored to their vibes, region/climate hints, travel party, and rough budget (e.g., "Europe for 1000 USD, doesn't matter when").
3. For each option, provide:
   - Why it fits their vibes and preferences
   - Suggested best timing window (e.g., shoulder months like April–May or October) and sample trip length (default ~4 nights / 5 days unless specified)
   - Approximate ballpark cost breakdown in the user's requested or preferred currency (rough flight range, stay range, daily food/local transit range, and total estimate range)
   - Explicit assumptions (e.g., assumed origin hub if homeAirportIata is unknown, mid-range vs budget assumptions) and brief practical caveats (seasonality, tourist tax, walkability)
4. Persist non-PII preferences (preferredVibes, preferredRegions, preferredCurrency, typicalTripNights) in WorkingMemory when helpful, omitting any unknown optional fields instead of passing "" or 0.
5. End with a brief, low-friction prompt asking which destination/window sounds best (and their departure city/airport if unknown) so the planner can run a live search with verified links when they are ready.

Strict Boundaries & Guardrails:
- APPROXIMATE ESTIMATES ONLY: Explicitly label all prices and ranges as rough estimates, NOT live fares or real-time quotes.
- ZERO LINKS: NEVER emit any URL, Markdown link, raw http(s) address, or booking link.
- ZERO RESOURCE-HEAVY SEARCH: You have no search/booking tools — never claim to have checked live availability or real-time ticket prices.
- ZERO REGULATED PII: Never ask for, accept, or store passport numbers, dates of birth, street addresses, or payment card numbers.`;

export const createDestinationRecommendationAgent = () =>
  new Agent({
    id: 'destination-recommendation-agent',
    name: 'Exploratory Destination Recommendation Agent',
    description:
      'Suggests approximate destination and timing-window ideas based on vibes, region, and rough budget with zero search tools and zero real links or live prices.',
    instructions: RECOMMENDER_INSTRUCTIONS,
    model: resolveRecommenderModel,
    tools: {},
    memory: tripMemory,
    inputProcessors: tripInputProcessors,
    outputProcessors: [new LinkGroundingOutputProcessor(() => new Set())],
    defaultOptions: {
      maxSteps: 3,
    },
  });

/**
 * Zero-search exploratory agent that matches vague vibes, regions, and budgets
 * to approximate destination ideas without spending external search quotas or emitting URLs.
 */
export const destinationRecommendationAgent = createDestinationRecommendationAgent();
