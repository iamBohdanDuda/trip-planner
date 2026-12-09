import { libsqlClient } from './libsql';

const statements = [
  `CREATE TABLE IF NOT EXISTS trip_search_cache (
    cache_key TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cache_expires ON trip_search_cache(expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS provider_quota_state (
    provider_id TEXT PRIMARY KEY,
    cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
    daily_requests INTEGER NOT NULL DEFAULT 0,
    daily_tokens INTEGER NOT NULL DEFAULT 0,
    window_date TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limit_buckets (
    bucket_key TEXT PRIMARY KEY,
    tokens_remaining REAL NOT NULL,
    last_refill_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS booking_quotes (
    quote_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    item_type TEXT NOT NULL,
    provider TEXT NOT NULL,
    quoted_total_cents INTEGER NOT NULL,
    currency TEXT NOT NULL,
    confirmation_nonce TEXT NOT NULL,
    idempotency_key TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS security_audit_logs (
    event_id TEXT PRIMARY KEY,
    user_hash TEXT NOT NULL,
    run_id TEXT,
    event_type TEXT NOT NULL,
    severity TEXT NOT NULL,
    details_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`,
];

export const runMigrations = async (): Promise<void> => {
  await libsqlClient.batch(statements);
};

let migrationsPromise: Promise<void> | null = null;

/** Runs the idempotent DDL once per process; a failed attempt is retried on the next call. */
export const ensureMigrations = (): Promise<void> => {
  if (!migrationsPromise) {
    migrationsPromise = runMigrations().catch((error) => {
      migrationsPromise = null;
      throw error;
    });
  }
  return migrationsPromise;
};
