import { z } from 'zod';

const booleanFlag = z.enum(['true', 'false']).transform((value) => value === 'true');

const envSchema = z
  .object({
    MASTRA_JWT_SECRET: z.string().min(32),
    /** Expected JWT `iss`; set it when the signing secret is shared with other services. */
    MASTRA_JWT_ISSUER: z.string().optional(),
    AUDIT_LOG_SALT: z.string().min(32),
    SANDBOX_ONLY: booleanFlag.default(true),
    ENABLE_LIVE_BOOKINGS: booleanFlag.default(false),
    ALLOW_UNSAFE_LIVE_OVERRIDE: booleanFlag.default(false),
    TURSO_DATABASE_URL: z.string().min(1),
    TURSO_AUTH_TOKEN: z.string().min(1),
    GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
    GROQ_API_KEY: z.string().optional(),
    NVIDIA_API_KEY: z.string().optional(),
    ALLOW_NVIDIA_EVAL: booleanFlag.default(false),
    CEREBRAS_API_KEY: z.string().optional(),
    OPENROUTER_API_KEY: z.string().optional(),
    SERPAPI_API_KEY: z.string().optional(),
    TAVILY_API_KEY: z.string().optional(),
    EXA_API_KEY: z.string().optional(),
    FIRECRAWL_API_KEY: z.string().optional(),
    GEOAPIFY_API_KEY: z.string().optional(),
    JINA_API_KEY: z.string().optional(),
    DUFFEL_ACCESS_TOKEN: z.string().optional(),
    LITEAPI_API_KEY: z.string().optional(),
  })
  .refine(
    (config) =>
      config.ALLOW_UNSAFE_LIVE_OVERRIDE ||
      (config.SANDBOX_ONLY && !config.ENABLE_LIVE_BOOKINGS),
    {
      message:
        'SANDBOX_ONLY must be true and ENABLE_LIVE_BOOKINGS must be false unless ALLOW_UNSAFE_LIVE_OVERRIDE=true.',
      path: ['SANDBOX_ONLY'],
    },
  );

export const env = envSchema.parse(process.env);
