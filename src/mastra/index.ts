import { Mastra } from '@mastra/core/mastra';
import { destinationRecommendationAgent } from './agents/destination-recommendation-agent';
import { intakePriorityAgent } from './agents/intake-priority-agent';
import { itineraryNarratorAgent } from './agents/itinerary-narrator-agent';
import { quarantineExtractorAgent } from './agents/quarantine-extractor-agent';
import { tripConciergeSupervisor } from './agents/trip-concierge-supervisor';
import {
  budgetMathScorer,
  linkGroundingScorer,
  priorityAlignmentScorer,
} from './evals/trip-scorers';
import { mastraJwtAuth } from './security/auth';
import { storage, vectorStore } from './storage/libsql';
import { tripPlanningWorkflow } from './workflows/trip-planning-workflow';

export const mastra = new Mastra({
  storage,
  vectors: {
    tripVectors: vectorStore,
  },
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
  agents: {
    tripConciergeSupervisor,
    intakePriorityAgent,
    destinationRecommendationAgent,
    quarantineExtractorAgent,
    itineraryNarratorAgent,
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
