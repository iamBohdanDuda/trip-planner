import { env } from '../config/env';
import { libsqlClient } from '../storage/libsql';

export type PlannerTaskRole =
  | 'orchestrator'
  | 'intake'
  | 'quarantine_extract'
  | 'security_guard'
  | 'narrator';

const WATERFALL: Record<PlannerTaskRole, string[]> = {
  security_guard: [
    'groq/meta-llama/llama-prompt-guard-2-22m',
    'nvidia/nvidia/llama-3.1-nemotron-safety-guard-8b-v3',
    'google/gemini-3.5-flash-lite',
  ],
  quarantine_extract: [
    'groq/qwen/qwen3.8-27b',
    'groq/openai/gpt-oss-20b',
    'google/gemini-3.5-flash-lite',
    'openrouter/free',
  ],
  intake: [
    'google/gemini-3.8-flash',
    'groq/openai/gpt-oss-120b',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
  ],
  orchestrator: [
    'google/gemini-4-hydrogen',
    'google/gemini-3.8-flash',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
  ],
  narrator: [
    'google/gemini-3.8-flash',
    'nvidia/meta/llama-3.3-70b-instruct',
    'openrouter/free',
  ],
};

const FALLBACK_MODEL_ID = 'google/gemini-3.5-flash-lite';

export const selectFreeModelId = (
  role: PlannerTaskRole,
  cooledDownProviders: Set<string>,
  allowNvidiaEval = env.ALLOW_NVIDIA_EVAL,
): string => {
  for (const modelId of WATERFALL[role]) {
    const provider = modelId.split('/')[0]!;
    if (provider === 'nvidia' && !allowNvidiaEval) continue;
    if (!cooledDownProviders.has(provider)) return modelId;
  }

  return FALLBACK_MODEL_ID;
};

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
