import { createHash } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dnsState = vi.hoisted(() => ({
  addresses: [{ address: '93.184.216.34', family: 4 }] as Array<{ address: string; family: number }>,
  fail: false,
}));

vi.mock('node:dns/promises', () => ({
  lookup: async () => {
    if (dnsState.fail) throw new Error('ENOTFOUND');
    return dnsState.addresses;
  },
}));

const validEnv = {
  MASTRA_JWT_SECRET: 'a'.repeat(32),
  AUDIT_LOG_SALT: 'b'.repeat(32),
  SANDBOX_ONLY: 'true',
  ENABLE_LIVE_BOOKINGS: 'false',
  ALLOW_UNSAFE_LIVE_OVERRIDE: 'false',
  TURSO_DATABASE_URL: ':memory:',
  TURSO_AUTH_TOKEN: 'test-token',
  ALLOW_NVIDIA_EVAL: 'false',
};

let libsqlClient: (typeof import('../../src/mastra/storage/libsql'))['libsqlClient'];
let storage: (typeof import('../../src/mastra/storage/libsql'))['storage'];
let runMigrations: typeof import('../../src/mastra/storage/migrations')['runMigrations'];
let mastraJwtAuth: typeof import('../../src/mastra/security/auth')['mastraJwtAuth'];
let requireAuthenticatedUser: typeof import('../../src/mastra/security/auth')['requireAuthenticatedUser'];
let assertQuoteOwnership: typeof import('../../src/mastra/security/auth')['assertQuoteOwnership'];
let DeterministicPiiScrubber: typeof import('../../src/mastra/security/input-processors')['DeterministicPiiScrubber'];
let tripInputProcessors: typeof import('../../src/mastra/security/input-processors')['tripInputProcessors'];
let LinkGroundingOutputProcessor: typeof import('../../src/mastra/security/output-processors')['LinkGroundingOutputProcessor'];
let consumeChatBurst: typeof import('../../src/mastra/security/rate-limiter')['consumeChatBurst'];
let consumeDailySearchBudget: typeof import('../../src/mastra/security/rate-limiter')['consumeDailySearchBudget'];
let assertSafeOutboundUrl: typeof import('../../src/mastra/security/ssrf-guard')['assertSafeOutboundUrl'];
let writeAuditEvent: typeof import('../../src/mastra/security/audit-logger')['writeAuditEvent'];
let selectFreeModelId: typeof import('../../src/mastra/llm/free-model-router')['selectFreeModelId'];
let selectFreeModelChain: typeof import('../../src/mastra/llm/free-model-router')['selectFreeModelChain'];
let markProviderCooldown: typeof import('../../src/mastra/llm/free-model-router')['markProviderCooldown'];
let getCooledDownProviders: typeof import('../../src/mastra/llm/free-model-router')['getCooledDownProviders'];

let now = 1_000_000;

const message = (text: string): MastraDBMessage => ({
  id: 'msg-1',
  role: 'user',
  createdAt: new Date(0),
  content: { format: 2, parts: [{ type: 'text', text }] },
});

const textOf = (msg: MastraDBMessage): string => {
  const part = msg.content.parts[0];
  if (part?.type !== 'text') throw new Error('Expected a text part');
  return part.text;
};

beforeAll(async () => {
  for (const [key, value] of Object.entries(validEnv)) {
    vi.stubEnv(key, value);
  }

  ({ libsqlClient, storage } = await import('../../src/mastra/storage/libsql'));
  ({ runMigrations } = await import('../../src/mastra/storage/migrations'));
  await runMigrations();

  ({ mastraJwtAuth, requireAuthenticatedUser, assertQuoteOwnership } = await import(
    '../../src/mastra/security/auth'
  ));
  ({ DeterministicPiiScrubber, tripInputProcessors } = await import(
    '../../src/mastra/security/input-processors'
  ));
  ({ LinkGroundingOutputProcessor } = await import('../../src/mastra/security/output-processors'));
  ({ consumeChatBurst, consumeDailySearchBudget } = await import(
    '../../src/mastra/security/rate-limiter'
  ));
  ({ assertSafeOutboundUrl } = await import('../../src/mastra/security/ssrf-guard'));
  ({ writeAuditEvent } = await import('../../src/mastra/security/audit-logger'));
  ({ selectFreeModelId, selectFreeModelChain, markProviderCooldown, getCooledDownProviders } = await import(
    '../../src/mastra/llm/free-model-router'
  ));
});

beforeEach(async () => {
  await libsqlClient.execute('DELETE FROM rate_limit_buckets');
  await libsqlClient.execute('DELETE FROM security_audit_logs');
  await libsqlClient.execute('DELETE FROM provider_quota_state');
  dnsState.addresses = [{ address: '93.184.216.34', family: 4 }];
  dnsState.fail = false;
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await storage.close();
  vi.unstubAllEnvs();
});

describe('Phase 2 auth', () => {
  it('requires a verified JWT user and enforces quote ownership', () => {
    const requestContext = new RequestContext();

    expect(() => requireAuthenticatedUser(requestContext)).toThrow(/Unauthenticated/);

    requestContext.setRaw(MASTRA_NORMALIZED_USER_KEY, { id: 'user-1' });
    expect(requireAuthenticatedUser(requestContext)).toEqual({ id: 'user-1' });
    expect(() => assertQuoteOwnership('user-1', 'user-1')).not.toThrow();
    expect(() => assertQuoteOwnership('user-1', 'user-2')).toThrow(/Forbidden/);
    expect(mastraJwtAuth.toMastraUser({ sub: 'user-9' }).id).toBe('user-9');
  });
});

describe('Phase 2 input processors', () => {
  it('scrubs email, card, phone, passport and SSN patterns', async () => {
    const scrubber = new DeterministicPiiScrubber();
    const [result] = await scrubber.processInput({
      messages: [
        message(
          'Email jane.doe@example.com, card 4111 1111 1111 1111, phone +1 555 123 4567, passport: AB1234567, ssn 123-45-6789',
        ),
      ],
    });

    const text = textOf(result!);
    expect(text).toContain('[REDACTED_EMAIL]');
    expect(text).toContain('[REDACTED_CARD]');
    expect(text).toContain('[REDACTED_PHONE]');
    expect(text).toContain('[REDACTED_PASSPORT_OR_ID]');
    expect(text).not.toContain('jane.doe@example.com');
    expect(text).not.toContain('4111 1111 1111 1111');
    expect(text).not.toContain('555 123 4567');
    expect(text).not.toContain('AB1234567');
    expect(text).not.toContain('123-45-6789');
  });

  it('does not touch trip dates or prices', async () => {
    const scrubber = new DeterministicPiiScrubber();
    const input = 'Trip 2026-05-10 to 2026-05-14, price 1234.56 for 2 adults';
    const [result] = await scrubber.processInput({ messages: [message(input)] });

    expect(textOf(result!)).toBe(input);
  });

  it('writes a hashed PII_SCRUBBED audit event when a user is present', async () => {
    const requestContext = new RequestContext();
    requestContext.setRaw(MASTRA_NORMALIZED_USER_KEY, { id: 'user-1' });
    const scrubber = new DeterministicPiiScrubber();

    await scrubber.processInput({
      messages: [message('email me at jane@example.com')],
      requestContext,
    });

    const result = await libsqlClient.execute(
      "SELECT user_hash, event_type FROM security_audit_logs WHERE event_type = 'PII_SCRUBBED'",
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.user_hash).not.toContain('user-1');
  });

  it('keeps the mandatory input processor order (PII scrubbed before any LLM guard)', () => {
    expect(tripInputProcessors.map((processor) => processor.id)).toEqual([
      'unicode-normalizer',
      'deterministic-pii-scrubber',
      'prompt-injection-detector',
      'moderation',
    ]);
  });

  it('runs LLM guards fail-closed on the last message with a fallback model chain', () => {
    for (const id of ['prompt-injection-detector', 'moderation']) {
      const guard = tripInputProcessors.find((processor) => processor.id === id) as unknown as {
        errorStrategy: string;
        lastMessageOnly: boolean;
      };
      expect(guard.errorStrategy).toBe('strict');
      expect(guard.lastMessageOnly).toBe(true);
    }
  });

  it('rejects the 13th chat turn in a minute and audits RATE_LIMITED', async () => {
    const { ChatBurstLimiter } = await import('../../src/mastra/security/input-processors');
    const limiter = new ChatBurstLimiter();
    const requestContext = new RequestContext();
    requestContext.setRaw(MASTRA_NORMALIZED_USER_KEY, { id: 'burst-user' });
    const abort = (reason?: string): never => {
      throw new Error(reason);
    };
    const messages = [message('hi')];

    for (let i = 0; i < 12; i += 1) {
      await expect(limiter.processInput({ messages, abort, requestContext })).resolves.toBe(messages);
    }
    await expect(limiter.processInput({ messages, abort, requestContext })).rejects.toThrow(
      /Rate limit exceeded/,
    );
    const audit = await libsqlClient.execute(
      "SELECT event_type FROM security_audit_logs WHERE event_type = 'RATE_LIMITED'",
    );
    expect(audit.rows).toHaveLength(1);
  });
});

describe('Phase 2 SSRF guard', () => {
  it.each([
    'http://www.google.com/',
    'ftp://example.com/file',
    'https://user:pass@example.com/',
    'https://example.com:8443/',
    'https://xn--bcher-kva.example/',
    'https://bit.ly/abc',
    'https://www.tinyurl.com/abc',
    'https://t.co/abc',
    'https://goo.gl/abc',
    'https://printer.local/',
    'https://metadata.internal/',
    'https://localhost/',
    'https://127.0.0.1/',
    'https://10.1.2.3/',
    'https://172.16.5.4/',
    'https://192.168.1.1/',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/',
    'https://[fc00::1]/',
    'https://[fe80::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://0x7f.0.0.1/',
  ])('rejects unsafe URL %s', async (url) => {
    await expect(assertSafeOutboundUrl(url)).rejects.toThrow(/Blocked unsafe outbound URL/);
  });

  it('accepts public HTTPS hosts and public IP literals', async () => {
    await expect(assertSafeOutboundUrl('https://www.google.com/travel/flights')).resolves.toBeInstanceOf(
      URL,
    );
    await expect(assertSafeOutboundUrl('https://93.184.216.34/')).resolves.toBeInstanceOf(URL);
  });

  it('rejects hostnames that resolve to private addresses', async () => {
    dnsState.addresses = [{ address: '10.0.0.5', family: 4 }];
    await expect(assertSafeOutboundUrl('https://evil.example/')).rejects.toThrow(
      /private or reserved/,
    );
  });

  it('fails closed when DNS resolution fails', async () => {
    dnsState.fail = true;
    await expect(assertSafeOutboundUrl('https://unknown.example/')).rejects.toThrow(
      /DNS lookup failed/,
    );
  });
});

describe('Phase 2 link grounding output processor', () => {
  it('keeps grounded links and strips ungrounded ones', async () => {
    const processor = new LinkGroundingOutputProcessor(
      () => new Set(['https://www.google.com/travel/flights?q=WAW']),
    );
    const abort = (reason?: string): never => {
      throw new Error(reason);
    };

    const [result] = await processor.processOutputResult({
      messages: [
        message(
          'Use [flight](https://www.google.com/travel/flights?q=WAW) and [fake](https://evil.example/book).',
        ),
      ],
      abort,
    });

    expect(textOf(result!)).toBe(
      'Use [flight](https://www.google.com/travel/flights?q=WAW) and fake [unverified link removed].',
    );
  });

  it('strips both Markdown links and bare URLs when allowlist is empty (recommender mode)', async () => {
    const processor = new LinkGroundingOutputProcessor(() => new Set());
    const abort = (reason?: string): never => {
      throw new Error(reason);
    };

    const [result] = await processor.processOutputResult({
      messages: [
        message(
          'Try Porto! Check https://www.booking.com/city/pt/porto.html. Or [Google Flights](https://www.google.com/travel/flights).',
        ),
      ],
      abort,
    });

    const scrubbed = textOf(result!);
    expect(scrubbed).not.toContain('https://');
    expect(scrubbed).toContain('[unverified link removed]');
  });

  it('aborts on leaked secrets', async () => {
    const processor = new LinkGroundingOutputProcessor(() => new Set());
    const abort = (reason?: string): never => {
      throw new Error(reason);
    };

    await expect(
      processor.processOutputResult({
        messages: [message('Here is the token: TURSO_AUTH_TOKEN=abc123')],
        abort,
      }),
    ).rejects.toThrow(/secret/);
  });
});

describe('Phase 2 rate limiter', () => {
  it('exhausts the 12/min chat burst and refills over time', async () => {
    for (let request = 0; request < 12; request += 1) {
      await expect(consumeChatBurst('user-1')).resolves.toMatchObject({ allowed: true });
    }

    const denied = await consumeChatBurst('user-1');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(5_000);

    now += 5_000;
    await expect(consumeChatBurst('user-1')).resolves.toMatchObject({ allowed: true });
  });

  it('caps uncached fan-outs at 15/day per user and resets after a day', async () => {
    for (let request = 0; request < 15; request += 1) {
      await expect(consumeDailySearchBudget('user-1')).resolves.toMatchObject({ allowed: true });
    }
    await expect(consumeDailySearchBudget('user-1')).resolves.toMatchObject({ allowed: false });

    now += 86_400_000;
    await expect(consumeDailySearchBudget('user-1')).resolves.toMatchObject({ allowed: true });
  });

  it('tracks users independently', async () => {
    for (let request = 0; request < 12; request += 1) {
      await consumeChatBurst('user-1');
    }

    await expect(consumeChatBurst('user-1')).resolves.toMatchObject({ allowed: false });
    await expect(consumeChatBurst('user-2')).resolves.toMatchObject({ allowed: true });
  });
});

describe('Phase 2 audit logger', () => {
  it('stores only a salted user hash', async () => {
    await writeAuditEvent({
      userId: 'user-1',
      runId: 'run-1',
      eventType: 'HITL_SUSPENDED',
      details: { quoteId: 'quote-1' },
    });

    const result = await libsqlClient.execute('SELECT * FROM security_audit_logs');
    const row = result.rows[0]!;
    const expectedHash = createHash('sha256')
      .update(`user-1${validEnv.AUDIT_LOG_SALT}`)
      .digest('hex');

    expect(row.user_hash).toBe(expectedHash);
    expect(row.run_id).toBe('run-1');
    expect(row.event_type).toBe('HITL_SUSPENDED');
    expect(JSON.parse(String(row.details_json))).toEqual({ quoteId: 'quote-1' });
    expect(JSON.stringify(row)).not.toContain('user-1');
  });
});

describe('Phase 2 free model router', () => {
  it('waterfalls past cooled-down providers', () => {
    expect(selectFreeModelId('intake', new Set())).toBe('google/gemini-3.8-flash');
    expect(selectFreeModelId('intake', new Set(['google']), false)).toBe('groq/openai/gpt-oss-120b');
    expect(selectFreeModelId('recommender', new Set())).toBe('google/gemini-3.8-flash');
    expect(selectFreeModelId('recommender', new Set(['google']), false)).toBe(
      'groq/openai/gpt-oss-120b',
    );
    expect(selectFreeModelId('intake', new Set(['google', 'groq']), false)).toBe(
      'cerebras/gpt-oss-120b',
    );
    expect(selectFreeModelId('intake', new Set(['google', 'groq', 'cerebras']), false)).toBe(
      'openrouter/openrouter/free',
    );
    expect(selectFreeModelId('intake', new Set(['google', 'groq', 'cerebras']), true)).toBe(
      'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    );
    expect(selectFreeModelId('security_guard', new Set(['groq', 'cerebras']), false)).toBe(
      'google/gemini-3.5-flash-lite',
    );
    expect(
      selectFreeModelId(
        'narrator',
        new Set(['google', 'nvidia', 'openrouter', 'cerebras', 'groq']),
        true,
      ),
    ).toBe('google/gemini-3.5-flash-lite');
  });

  it('builds an ordered fallback chain ending in the fallback model', () => {
    expect(selectFreeModelChain('intake', new Set(['google']), false).map((entry) => entry.model)).toEqual([
      'groq/openai/gpt-oss-120b',
      'cerebras/gpt-oss-120b',
      'openrouter/openrouter/free',
      'google/gemini-3.5-flash-lite',
    ]);
    expect(
      selectFreeModelChain('narrator', new Set(['google', 'nvidia', 'openrouter', 'cerebras', 'groq']), true),
    ).toEqual([{ model: 'google/gemini-3.5-flash-lite', maxRetries: 0 }]);
  });

  it('only uses model IDs present in the Mastra provider registry', async () => {
    const { PROVIDER_REGISTRY } = await import('@mastra/core/llm');
    const roles = ['orchestrator', 'intake', 'recommender', 'quarantine_extract', 'security_guard', 'narrator'] as const;
    for (const role of roles) {
      for (const { model } of selectFreeModelChain(role, new Set(), true)) {
        const [provider, ...rest] = String(model).split('/');
        const models = (PROVIDER_REGISTRY as Record<string, { models: readonly string[] }>)[provider!]?.models;
        expect(models, `${model}`).toContain(rest.join('/'));
      }
    }
  });

  it('drops keyless providers from agent chains (Mastra throws instead of falling back)', async () => {
    const { providersWithoutKey, modelChainFor } = await import('../../src/mastra/llm/free-model-router');
    expect(providersWithoutKey()).toEqual(
      new Set(['google', 'groq', 'cerebras', 'nvidia', 'openrouter']),
    );
    const chain = await modelChainFor('intake')();
    expect(chain.map((entry) => (entry.model as { modelId: string }).modelId)).toEqual([
      'gemini-3.5-flash-lite',
    ]);
  });

  it('records a cooldown from a 429 provider error, honouring retry-after', async () => {
    const { recordCooldownFromError } = await import('../../src/mastra/llm/free-model-router');
    await recordCooldownFromError('groq', { statusCode: 500 });
    expect(await getCooledDownProviders()).toEqual(new Set());

    await recordCooldownFromError('groq', { statusCode: 429, responseHeaders: { 'retry-after': '30' } });
    expect(await getCooledDownProviders()).toEqual(new Set(['groq']));
    now += 30_001;
    expect(await getCooledDownProviders()).toEqual(new Set());
  });

  it('persists cooldowns without shortening a longer one', async () => {
    await markProviderCooldown('google', 60_000);
    expect(await getCooledDownProviders()).toEqual(new Set(['google']));

    await markProviderCooldown('google', 1_000);
    now += 30_000;
    expect(await getCooledDownProviders()).toEqual(new Set(['google']));

    now += 30_001;
    expect(await getCooledDownProviders()).toEqual(new Set());
  });
});
