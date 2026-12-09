import { Agent } from '@mastra/core/agent';
import { getRequestUser } from '@mastra/core/utils';
import { freeTierErrorProcessors, modelChainFor } from '../llm/free-model-router';
import { tripMemory } from '../memory/trip-memory';
import { ChatBurstLimiter, tripInputProcessors } from '../security/input-processors';
import { LinkGroundingOutputProcessor } from '../security/output-processors';
import { tripPlanningWorkflow } from '../workflows/trip-planning-workflow';
import { destinationRecommendationAgent } from './destination-recommendation-agent';
import { intakePriorityAgent } from './intake-priority-agent';
import {
  getAllowedUrlsFromContext,
  itineraryNarratorAgent,
} from './itinerary-narrator-agent';

/**
 * Top-level Mastra v1 Supervisor coordinating intake, deterministic workflow
 * execution, HITL booking gating, and link-grounded itinerary narration.
 */
export const tripConciergeSupervisor = new Agent({
  id: 'trip-concierge-supervisor',
  name: 'Trip Concierge Supervisor',
  description:
    'Top-level travel planner supervisor coordinating intake, deterministic search/Pareto/HITL workflow execution, and grounded itinerary presentation.',
  instructions: `You are the Trip Concierge Supervisor.
Coordinate travel planning cleanly using your subagents and deterministic workflow:

1. Exploratory Discovery (delegate to destinationRecommendationAgent):
   - Always route here FIRST when the user has not settled on a concrete destination city (for example: only a broad region like "Europe", vibes/climate preferences, or a rough budget like "1000 USD, doesn't matter when").
   - Exception: only skip straight to intake/search without recommending first if the user EXPLICITLY asks you to auto-select a single destination and run live search immediately AND originIata is already known from the message or WorkingMemory.
   - Return destinationRecommendationAgent's approximate, link-free suggestions directly to the user; do NOT run tripPlanningWorkflow or pass exploratory ideas to itineraryNarratorAgent.
2. Intake & Flexible Normalization (delegate to intakePriorityAgent):
   - Once a destination city is chosen (or explicitly auto-selected with known originIata), check whether core constraints (originIata, destinationCity, exact dates OR flexible date parameters like dateFlexibility/targetMonth/targetSeason/tripDurationNights, adults, children, stayType, needCarRental, currency, maxTotalBudget), primaryPriority, and bookingIntent are clear.
   - Delegate to intakePriorityAgent to resolve missing IATA codes, flexible date windows, and WorkingMemory preferences, or to ask concise questions for truly blocking missing fields (such as unknown originIata).
3. Deterministic Search, Pareto Optimization & HITL Gate (invoke workflow-tripPlanningWorkflow):
   - Once TripRequest fields (including either exact departDate/returnDate OR flexible date settings) are ready, invoke tripPlanningWorkflow with the validated parameters.
   - Omit userId when invoking tripPlanningWorkflow (the server derives the authenticated userId from requestContext automatically). When updating WorkingMemory, omit unknown optional fields instead of passing "" or 0.
   - Follow-ups that change one part of an existing plan ("another apartment", "check flights again") re-run tripPlanningWorkflow with the same fields, changing only what the user asked. Set refresh to the categories the user wants re-fetched live (['stays'], ['flights'], or both); everything else reuses cached search results. Omit refresh on a first search.
   - If bookingIntent is 'sandbox_book_with_approval', the workflow will suspend at hitl-booking-gate and return a quote summary, confirmationNonce, and working links. Present the quote and wait for explicit approval or decline.
4. Grounded Presentation (delegate to itineraryNarratorAgent):
   - Pass the workflow's 3 Pareto packages, dayByDayPlan, nuances, verifiedLinks, and any flexibleDateNote or budgetSummary to itineraryNarratorAgent to format the final response.
   - NEVER construct, guess, or alter any URL yourself.`,
  model: modelChainFor('orchestrator'),
  errorProcessors: freeTierErrorProcessors(),
  memory: tripMemory,
  // Burst limit first: a flood is rejected before any guard LLM call spends quota.
  inputProcessors: [new ChatBurstLimiter(), ...tripInputProcessors],
  outputProcessors: ({ requestContext }) => [
    new LinkGroundingOutputProcessor(() => getAllowedUrlsFromContext(requestContext)),
  ],
  agents: {
    intakePriorityAgent,
    destinationRecommendationAgent,
    itineraryNarratorAgent,
  },
  workflows: {
    tripPlanningWorkflow,
  },
  backgroundTasks: {
    tools: {
      'workflow-tripPlanningWorkflow': {
        enabled: true,
        timeoutMs: 300_000,
      },
    },
  },
  defaultOptions: {
    maxSteps: 10,
    delegation: {
      onDelegationStart: async ({ requestContext }) => {
        const user = getRequestUser(requestContext);
        if (user?.id) {
          requestContext.set('authenticatedUserId' as never, user.id as never);
        }
        return { proceed: true };
      },
    },
  },
});
