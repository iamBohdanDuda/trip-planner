import { createClient } from '@libsql/client';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';
import { env } from '../config/env';

export const libsqlClient = createClient({
  url: env.TURSO_DATABASE_URL,
  authToken: env.TURSO_AUTH_TOKEN,
});

export const storage = new LibSQLStore({
  id: 'trip-planner-storage',
  client: libsqlClient,
});

export const vectorStore = new LibSQLVector({
  id: 'trip-planner-vectors',
  url: env.TURSO_DATABASE_URL,
  authToken: env.TURSO_AUTH_TOKEN,
});
