import { libsqlClient } from '../storage/libsql';

export type RateLimitKind = 'chat_burst' | 'daily_search';

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
};

const LIMITS: Record<RateLimitKind, { capacity: number; refillPerMs: number }> = {
  chat_burst: { capacity: 12, refillPerMs: 12 / 60_000 },
  daily_search: { capacity: 15, refillPerMs: 15 / 86_400_000 },
};

export const consumeRateLimit = async (
  userId: string,
  kind: RateLimitKind,
): Promise<RateLimitResult> => {
  const { capacity, refillPerMs } = LIMITS[kind];
  const bucketKey = `${kind}:${userId}`;
  const now = Date.now();

  await libsqlClient.execute({
    sql: `INSERT INTO rate_limit_buckets (bucket_key, tokens_remaining, last_refill_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(bucket_key) DO UPDATE SET
            tokens_remaining = MIN(?, rate_limit_buckets.tokens_remaining + (? - rate_limit_buckets.last_refill_ms) * ?),
            last_refill_ms = ?`,
    args: [bucketKey, capacity, now, capacity, now, refillPerMs, now],
  });

  const consumed = await libsqlClient.execute({
    sql: `UPDATE rate_limit_buckets
          SET tokens_remaining = tokens_remaining - 1
          WHERE bucket_key = ? AND tokens_remaining >= 1
          RETURNING tokens_remaining`,
    args: [bucketKey],
  });
  const consumedRow = consumed.rows[0];

  if (consumedRow) {
    return {
      allowed: true,
      remaining: Math.max(0, Math.floor(Number(consumedRow.tokens_remaining))),
      retryAfterMs: 0,
    };
  }

  const current = await libsqlClient.execute({
    sql: 'SELECT tokens_remaining FROM rate_limit_buckets WHERE bucket_key = ?',
    args: [bucketKey],
  });
  const tokens = Number(current.rows[0]?.tokens_remaining ?? 0);

  return {
    allowed: false,
    remaining: 0,
    retryAfterMs: Math.max(1, Math.ceil((1 - tokens) / refillPerMs)),
  };
};

export const consumeChatBurst = (userId: string): Promise<RateLimitResult> =>
  consumeRateLimit(userId, 'chat_burst');

export const consumeDailySearchBudget = (userId: string): Promise<RateLimitResult> =>
  consumeRateLimit(userId, 'daily_search');
