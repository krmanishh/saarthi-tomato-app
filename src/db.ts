import pg from "pg";
import { Redis } from "ioredis";

// Postgres = the truth (orders, payments, riders)
export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/saarthi",
});

// Redis = speed (rider locations, job queue, live updates)
export const redis = new Redis(
  process.env.REDIS_URL ?? "redis://localhost:6379",
);
