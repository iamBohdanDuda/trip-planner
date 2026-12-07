import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const validEnv = {
  MASTRA_JWT_SECRET: 'a'.repeat(32),
  AUDIT_LOG_SALT: 'b'.repeat(32),
  SANDBOX_ONLY: 'true',
  ENABLE_LIVE_BOOKINGS: 'false',
  ALLOW_UNSAFE_LIVE_OVERRIDE: 'false',
  TURSO_DATABASE_URL: ':memory:',
  TURSO_AUTH_TOKEN: 'test-token',
};

const importEnv = () => import('../../src/mastra/config/env');

describe('environment configuration', () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [key, value] of Object.entries(validEnv)) {
      vi.stubEnv(key, value);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('parses a safe sandbox configuration into boolean flags', async () => {
    const { env } = await importEnv();

    expect(env.SANDBOX_ONLY).toBe(true);
    expect(env.ENABLE_LIVE_BOOKINGS).toBe(false);
    expect(env.TURSO_DATABASE_URL).toBe(':memory:');
  });

  it('defaults all safety flags to their v1 values', async () => {
    vi.stubEnv('SANDBOX_ONLY', undefined);
    vi.stubEnv('ENABLE_LIVE_BOOKINGS', undefined);
    vi.stubEnv('ALLOW_UNSAFE_LIVE_OVERRIDE', undefined);
    vi.stubEnv('ALLOW_NVIDIA_EVAL', undefined);

    const { env } = await importEnv();

    expect(env.SANDBOX_ONLY).toBe(true);
    expect(env.ENABLE_LIVE_BOOKINGS).toBe(false);
    expect(env.ALLOW_UNSAFE_LIVE_OVERRIDE).toBe(false);
    expect(env.ALLOW_NVIDIA_EVAL).toBe(false);
  });

  it.each([
    ['SANDBOX_ONLY', 'false'],
    ['ENABLE_LIVE_BOOKINGS', 'true'],
  ])('rejects unsafe startup when %s is %s', async (key, value) => {
    vi.stubEnv(key, value);

    await expect(importEnv()).rejects.toThrow(
      'SANDBOX_ONLY must be true and ENABLE_LIVE_BOOKINGS must be false',
    );
  });

  it('allows unsafe settings only with the intentional override', async () => {
    vi.stubEnv('SANDBOX_ONLY', 'false');
    vi.stubEnv('ENABLE_LIVE_BOOKINGS', 'true');
    vi.stubEnv('ALLOW_UNSAFE_LIVE_OVERRIDE', 'true');

    const { env } = await importEnv();

    expect(env.SANDBOX_ONLY).toBe(false);
    expect(env.ENABLE_LIVE_BOOKINGS).toBe(true);
  });
});
