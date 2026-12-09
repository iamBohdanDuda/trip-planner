import { Mastra } from '@mastra/core/mastra';
import { tripConciergeSupervisor } from './agents/trip-concierge-supervisor';
import {
  budgetMathScorer,
  linkGroundingScorer,
  priorityAlignmentScorer,
} from './evals/trip-scorers';
import { mastraJwtAuth } from './security/auth';
import { storage } from './storage/libsql';
import { tripPlanningWorkflow } from './workflows/trip-planning-workflow';

export const mastra = new Mastra({
  storage,
  server: {
    auth: mastraJwtAuth,
  },
  backgroundTasks: {
    enabled: true,
    globalConcurrency: 10,
    perAgentConcurrency: 5,
    backpressure: 'queue',
    defaultTimeoutMs: 300_000,
  },
  // Only the supervisor is an API endpoint. Sub-agents are reached through it (delegation)
  // or the workflow, so they cannot be called directly to skip its rate limit and LLM guards.
  agents: {
    tripConciergeSupervisor,
  },
  workflows: {
    'trip-planning-workflow': tripPlanningWorkflow,
  },
  scorers: {
    linkGroundingScorer,
    budgetMathScorer,
    priorityAlignmentScorer,
  },
});
