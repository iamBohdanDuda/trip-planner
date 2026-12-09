import { Memory } from '@mastra/memory';
import { UserTravelProfileSchema } from '../schemas/trip';
import { storage } from '../storage/libsql';

// ponytail: no semantic recall. WorkingMemory already carries the traveler's preferences, and
// recall across past trips pulled stale destinations into new ones while costing an embedding
// call plus a second DB connection (LibSQLVector cannot share libsqlClient) on every turn.
// Add `semanticRecall` + `vector` + `embedder` back if cross-thread recall is ever needed.
export const tripMemory = new Memory({
  storage,
  options: {
    lastMessages: 12,
    workingMemory: {
      enabled: true,
      scope: 'resource',
      schema: UserTravelProfileSchema,
    },
    // Titles need no reasoning: use the cheapest model, not the agent's orchestrator chain.
    generateTitle: { model: 'google/gemini-3.1-flash-lite' },
  },
});
