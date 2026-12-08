import { env } from '../config/env';
import { libsqlClient } from '../storage/libsql';
import type { ModelWithRetries } from '@mastra/core/agent';

export type PlannerTaskRole =
  | 'orchestrator'
  | 'intake'
  | 'recommender'
  | 'quarantine_extract'
  | 'security_guard'
  | 'narrator';

const WATERFALL: Record<PlannerTaskRole, string[]> = {
  security_guard: [
    'groq/openai/gpt-oss-20b',
    'nvidia/nvidia/llama-3.1-nemotron-safety-guard-8b-v3',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'google/gemma-4-31B'
  ],
  quarantine_extract: [
    'groq/qwen/qwen3.8-27b',
    'groq/openai/gpt-oss-20b',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'openrouter/free',
    'google/gemma-4-31B'
  ],
  intake: [
    'google/gemini-3.8-flash',
    'groq/openai/gpt-oss-120b',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
    'google/gemma-4-31B'
  ],
  recommender: [
    'google/gemini-3.8-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'groq/openai/gpt-oss-120b',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
    'google/gemma-4-31B'
  ],
  orchestrator: [
    'google/gemini-4-hydrogen',
    'google/gemini-3.8-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
    'google/gemma-4-31B'
  ],
  narrator: [
    'google/gemini-3.8-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
    'google/gemma-4-31B'
  ],
};

const FALLBACK_MODEL_ID = 'google/gemini-3.5-flash-lite';

const isAvailable = (
  modelId: string,
  cooledDownProviders: Set<string>,
  allowNvidiaEval: boolean,
): boolean => {
  const provider = modelId.split('/')[0]!;
  if (provider === 'nvidia' && !allowNvidiaEval) return false;
  return !cooledDownProviders.has(provider);
};

const availableModelIds = (
  role: PlannerTaskRole,
  cooledDownProviders: Set<string>,
  allowNvidiaEval: boolean,
): string[] => {
  const models = WATERFALL[role].filter((modelId) =>
    isAvailable(modelId, cooledDownProviders, allowNvidiaEval),
  );
  if (!models.includes(FALLBACK_MODEL_ID)) models.push(FALLBACK_MODEL_ID);
  return models;
};

/**
 * Ordered fallback list for an agent's `model`, so Mastra moves to the next
 * provider when the current model errors instead of retrying a dead one.
 */
export const selectFreeModelChain = (
  role: PlannerTaskRole,
  cooledDownProviders: Set<string>,
  allowNvidiaEval = env.ALLOW_NVIDIA_EVAL,
): ModelWithRetries[] => {
  // One retry per entry: a fully-failing stack still ends in seconds, not minutes.
  return availableModelIds(role, cooledDownProviders, allowNvidiaEval).map((model) => ({
    model,
    maxRetries: 1,
  }));
};

export const selectFreeModelId = (
  role: PlannerTaskRole,
  cooledDownProviders: Set<string>,
  allowNvidiaEval = env.ALLOW_NVIDIA_EVAL,
): string => availableModelIds(role, cooledDownProviders, allowNvidiaEval)[0]!;

export const markProviderCooldown = async (
  providerId: string,
  retryAfterMs: number,
): Promise<void> => {
  const now = Date.now();
  const cooldownUntilMs = now + Math.max(0, retryAfterMs);

  await libsqlClient.execute({
    sql: `INSERT INTO provider_quota_state (provider_id, cooldown_until_ms, window_date)
          VALUES (?, ?, ?)
          ON CONFLICT(provider_id) DO UPDATE SET
            cooldown_until_ms = MAX(provider_quota_state.cooldown_until_ms, excluded.cooldown_until_ms)`,
    args: [providerId, cooldownUntilMs, new Date(now).toISOString().slice(0, 10)],
  });
};

export const getCooledDownProviders = async (): Promise<Set<string>> => {
  const result = await libsqlClient.execute({
    sql: 'SELECT provider_id FROM provider_quota_state WHERE cooldown_until_ms > ?',
    args: [Date.now()],
  });

  return new Set(result.rows.map((row) => String(row.provider_id)));
};
