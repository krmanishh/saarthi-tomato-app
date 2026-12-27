import { readFile } from "node:fs/promises";
import pg from "pg";
import { Redis } from "ioredis";

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number); // prices arrive as numbers, not text

// Postgres = the truth (orders, payments, riders)
export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/saarthi",
  max: 20,
});
pool.on("error", (err) => console.error("postgres:", err.message));

// Redis = speed (rider locations, job queue, live updates)
// If Redis is down, a request gives up after 2 tries instead of hanging. The worker (null) keeps waiting
export function connectRedis(retries: number | null = 2) {
  const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: retries,
  });
  client.on("error", (err) => console.error("redis:", err.message));
  return client;
}
export const redis = connectRedis();

export type Db = Pick<pg.PoolClient, "query">;

/** Transaction: everything inside is saved together, or nothing is */
export async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch((e) => {
      broken = e;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

/** Add one line to an order's history, in the same transaction as the change */
export const logEvent = (
  db: Db,
  orderId: string,
  type: string,
  data: object = {},
) =>
  db.query(
    "INSERT INTO order_events (order_id, type, data) VALUES ($1,$2,$3)",
    [orderId, type, data],
  );

/** Create the tables when the app starts */
export async function migrate() {
  const sql = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  // The lock makes two servers that start together take turns
  await pool.query(`SELECT pg_advisory_xact_lock(1); ${sql}`);
}
