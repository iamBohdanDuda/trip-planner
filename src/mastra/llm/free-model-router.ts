import type { ModelWithRetries } from '@mastra/core/agent';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import { StreamErrorRetryProcessor } from '@mastra/core/processors';
import { env } from '../config/env';
import { libsqlClient } from '../storage/libsql';

export type PlannerTaskRole =
  | 'orchestrator'
  | 'intake'
  | 'recommender'
  | 'quarantine_extract'
  | 'security_guard'
  | 'narrator';

// Every ID must exist in @mastra/core's provider-registry.json; an unknown ID fails at call time.
const WATERFALL: Record<PlannerTaskRole, string[]> = {
  security_guard: [
    'groq/openai/gpt-oss-20b',
    'cerebras/gpt-oss-120b',
    'google/gemini-3.5-flash-lite',
  ],
  quarantine_extract: [
    'groq/qwen/qwen3.8-27b',
    'cerebras/qwen-3.8-27b',
    'groq/openai/gpt-oss-20b',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'openrouter/openrouter/free',
    'google/gemma-4-31b-it',
  ],
  intake: [
    'google/gemini-3.8-flash',
    'groq/openai/gpt-oss-120b',
    'cerebras/gpt-oss-120b',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    'openrouter/openrouter/free',
    'google/gemma-4-31b-it',
  ],
  recommender: [
    'google/gemini-3.8-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'groq/openai/gpt-oss-120b',
    'cerebras/gpt-oss-120b',
    'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    'openrouter/openrouter/free',
    'google/gemma-4-31b-it',
  ],
  orchestrator: [
    'google/gemini-4-hydrogen',
    'google/gemini-3.8-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'cerebras/gpt-oss-120b',
    'groq/openai/gpt-oss-120b',
    'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    'openrouter/openrouter/free',
    'google/gemma-4-31b-it',
  ],
  narrator: [
    'google/gemini-3.8-flash',
    'google/gemini-3.5-flash-lite',
    'google/gemini-3.1-flash-lite',
    'cerebras/gpt-oss-120b',
    'groq/openai/gpt-oss-120b',
    'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    'openrouter/openrouter/free',
    'google/gemma-4-31b-it',
  ],
};

const FALLBACK_MODEL_ID = 'google/gemini-3.5-flash-lite';
const DEFAULT_COOLDOWN_MS = 60_000;

const providerOf = (modelId: string): string => modelId.split('/')[0]!;

const isAvailable = (
  modelId: string,
  excludedProviders: Set<string>,
  allowNvidiaEval: boolean,
): boolean => {
  const provider = providerOf(modelId);
  if (provider === 'nvidia' && !allowNvidiaEval) return false;
  return !excludedProviders.has(provider);
};

const availableModelIds = (
  role: PlannerTaskRole,
  excludedProviders: Set<string>,
  allowNvidiaEval: boolean,
): string[] => {
  const models = WATERFALL[role].filter((modelId) =>
    isAvailable(modelId, excludedProviders, allowNvidiaEval),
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
  // No same-model retry: Mastra's per-entry retry waits out Retry-After (often 30-60 s on
  // free tiers) before falling back. Transient non-429 errors still get Mastra's default
  // single retry from its StreamErrorRetryProcessor.
  return availableModelIds(role, cooledDownProviders, allowNvidiaEval).map((model) => ({
    model,
    maxRetries: 0,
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

/** Records a cooldown when a provider call failed with HTTP 429. Never throws. */
export const recordCooldownFromError = async (provider: string, error: unknown): Promise<void> => {
  const { statusCode, responseHeaders } = (error ?? {}) as {
    statusCode?: number;
    responseHeaders?: Record<string, string>;
  };
  if (statusCode !== 429) return;
  const retryAfterSec = Number(responseHeaders?.['retry-after']);
  const retryAfterMs = retryAfterSec > 0 ? retryAfterSec * 1000 : DEFAULT_COOLDOWN_MS;
  await markProviderCooldown(provider, retryAfterMs).catch(() => undefined);
};

/** Router model that writes a `provider_quota_state` cooldown when its provider returns 429. */
class CooldownRecordingModel extends ModelRouterLanguageModel {
  constructor(private readonly routerProvider: string, modelId: string) {
    super(modelId as ConstructorParameters<typeof ModelRouterLanguageModel>[0]);
  }

  override async doGenerate(options: Parameters<ModelRouterLanguageModel['doGenerate']>[0]) {
    try {
      return await super.doGenerate(options);
    } catch (error) {
      await recordCooldownFromError(this.routerProvider, error);
      throw error;
    }
  }

  override async doStream(options: Parameters<ModelRouterLanguageModel['doStream']>[0]) {
    try {
      return await super.doStream(options);
    } catch (error) {
      await recordCooldownFromError(this.routerProvider, error);
      throw error;
    }
  }
}

const modelCache = new Map<string, CooldownRecordingModel>();
const routerModel = (modelId: string): CooldownRecordingModel => {
  let model = modelCache.get(modelId);
  if (!model) {
    model = new CooldownRecordingModel(providerOf(modelId), modelId);
    modelCache.set(modelId, model);
  }
  return model;
};

/**
 * Providers whose API key is unset. Mastra does NOT fall back past a model whose
 * key is missing (it throws), so these must be filtered out of every chain.
 */
export const providersWithoutKey = (): Set<string> => {
  const keys: Record<string, string | undefined> = {
    google: env.GOOGLE_GENERATIVE_AI_API_KEY,
    groq: env.GROQ_API_KEY,
    cerebras: env.CEREBRAS_API_KEY,
    nvidia: env.NVIDIA_API_KEY,
    openrouter: env.OPENROUTER_API_KEY,
  };
  return new Set(Object.keys(keys).filter((provider) => !keys[provider]));
};

const isRateLimited = (error: unknown): boolean =>
  (error as { statusCode?: number } | null)?.statusCode === 429;

/**
 * Agent `errorProcessors`: never retry a 429 on the same model. Mastra's default retry
 * waits out Retry-After (up to 30 s) before the fallback chain gets a turn; here the
 * chain moves on at once and the 429 is already recorded as a Turso cooldown.
 * Mastra merges its other stability defaults in around this one.
 */
export const freeTierErrorProcessors = () => [
  new StreamErrorRetryProcessor({ matchers: [{ match: isRateLimited, maxRetries: 0 }] }),
];

/**
 * Dynamic `model` for an agent: the role's waterfall minus cooled-down and keyless
 * providers, each entry recording 429 cooldowns in Turso.
 */
export const modelChainFor =
  (role: PlannerTaskRole) => async (): Promise<ModelWithRetries[]> => {
    const cooledDown = await getCooledDownProviders().catch(() => new Set<string>());
    const excluded = new Set([...cooledDown, ...providersWithoutKey()]);
    return selectFreeModelChain(role, excluded).map((entry) => ({
      ...entry,
      model: routerModel(String(entry.model)),
    }));
  };
