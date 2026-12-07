import { ModelRouterEmbeddingModel } from '@mastra/core/llm';
import { Memory } from '@mastra/memory';
import { UserTravelProfileSchema } from '../schemas/trip';
import { storage, vectorStore } from '../storage/libsql';

export const tripMemory = new Memory({
  storage,
  vector: vectorStore,
  embedder: new ModelRouterEmbeddingModel('google/gemini-embedding-001'),
  options: {
    lastMessages: 12,
    semanticRecall: {
      topK: 4,
      messageRange: 2,
      scope: 'resource',
    },
    workingMemory: {
      enabled: true,
      scope: 'resource',
      schema: UserTravelProfileSchema,
    },
    generateTitle: true,
  },
});
