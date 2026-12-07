import { libsqlClient } from './libsql';

export const getCachedJson = async <T>(key: string): Promise<T | null> => {
  const result = await libsqlClient.execute({
    sql: 'SELECT payload_json, expires_at_ms FROM trip_search_cache WHERE cache_key = ?',
    args: [key],
  });
  const row = result.rows[0];

  if (!row || Number(row.expires_at_ms) <= Date.now()) {
    return null;
  }

  return JSON.parse(String(row.payload_json)) as T;
};

export const setCachedJson = async (
  key: string,
  provider: string,
  value: unknown,
  ttlMs: number,
): Promise<void> => {
  const payloadJson = JSON.stringify(value);
  if (payloadJson === undefined) {
    throw new TypeError('Cache value must be JSON-serializable');
  }

  const now = Date.now();
  await libsqlClient.execute({
    sql: `INSERT INTO trip_search_cache (
      cache_key, provider, payload_json, expires_at_ms, created_at_ms
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      provider = excluded.provider,
      payload_json = excluded.payload_json,
      expires_at_ms = excluded.expires_at_ms,
      created_at_ms = excluded.created_at_ms`,
    args: [key, provider, payloadJson, now + ttlMs, now],
  });
};
