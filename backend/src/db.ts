import { Pool, type PoolClient } from "pg";
import { Redis } from "ioredis";
import { C, scope, prefix, Problem } from "./config";
export const db = new Pool({
  connectionString: C.DATABASE_URL,
  max: 12,
  connectionTimeoutMillis: 5000,
  statement_timeout: 12000,
  idle_in_transaction_session_timeout: 15000,
});
db.on("error", () => console.error("PostgreSQL connection error"));
export const redis = new Redis(C.REDIS_URL, {
  keyPrefix: prefix,
  maxRetriesPerRequest: 1,
  connectTimeout: 4000,
  commandTimeout: 5000,
});
redis.on("error", () => console.error("Redis connection error"));
export async function tx<T>(fn: (q: PoolClient) => Promise<T>) {
  const q = await db.connect();
  try {
    await q.query("BEGIN");
    const value = await fn(q);
    await q.query("COMMIT");
    return value;
  } catch (e) {
    await q.query("ROLLBACK");
    throw e;
  } finally {
    q.release();
  }
}
export async function check() {
  const r = await db.query("SELECT scope FROM deployment");
  if (r.rows[0]?.scope !== scope)
    throw Error(
      "Wrong bot database. Migrate a dedicated database for this mode and bot.",
    );
  await redis.ping();
}
export async function limit(key: string, max: number, seconds: number) {
  const n = await redis.eval(
    "local v=redis.call('INCR',KEYS[1]); if v==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end;return v",
    1,
    "limit:" + key,
    seconds,
  );
  if (Number(n) > max)
    throw new Problem(
      429,
      "Too many requests. Try again shortly.",
      Math.max(1, await redis.ttl("limit:" + key)),
    );
}
export async function close() {
  redis.disconnect();
  await db.end();
}
