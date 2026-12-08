import { Agent, type ModelWithRetries } from '@mastra/core/agent';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { getCooledDownProviders, selectFreeModelChain } from '../llm/free-model-router';
import { tripMemory } from '../memory/trip-memory';
import { tripInputProcessors } from '../security/input-processors';
import { LinkGroundingOutputProcessor } from '../security/output-processors';
import { tripPlanningWorkflow } from '../workflows/trip-planning-workflow';
import { intakePriorityAgent } from './intake-priority-agent';
import {
  getAllowedUrlsFromContext,
  itineraryNarratorAgent,
} from './itinerary-narrator-agent';

const resolveOrchestratorModel = async ({
  requestContext,
}: {
  requestContext?: RequestContext;
}): Promise<ModelWithRetries[]> => {
  const cached = requestContext?.get('cooledDownProviders' as never) as Set<string> | undefined;
  const cooledDown = cached ?? (await getCooledDownProviders().catch(() => new Set<string>()));
  return selectFreeModelChain('orchestrator', cooledDown);
};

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

1. Intake & Priorities (delegate to intakePriorityAgent):
   - Always check if core trip constraints (originIata, destinationCity, departDate, returnDate, adults, children, stayType, needCarRental, currency), primaryPriority, and bookingIntent ('links_only' or 'sandbox_book_with_approval') are clear.
   - If any are missing or ambiguous, delegate to intakePriorityAgent to clarify with the user first.
2. Deterministic Search, Pareto Optimization & HITL Gate (invoke workflow-tripPlanningWorkflow):
   - Once all required TripRequest fields are confirmed, invoke tripPlanningWorkflow with the validated parameters.
   - Always use the authenticated userId from the server context; never invent or impersonate another userId.
   - If bookingIntent is 'sandbox_book_with_approval', the workflow will suspend at hitl-booking-gate and return a quote summary, confirmationNonce, and working links. Present the quote and wait for explicit approval or decline.
3. Grounded Presentation (delegate to itineraryNarratorAgent):
   - Pass the workflow's 3 Pareto packages, dayByDayPlan, nuances, and verifiedLinks to itineraryNarratorAgent to format the final response.
   - NEVER construct, guess, or alter any URL yourself.`,
  model: resolveOrchestratorModel,
  memory: tripMemory,
  inputProcessors: tripInputProcessors,
  outputProcessors: ({ requestContext }) => [
    new LinkGroundingOutputProcessor(() => getAllowedUrlsFromContext(requestContext)),
  ],
  agents: {
    intakePriorityAgent,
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
