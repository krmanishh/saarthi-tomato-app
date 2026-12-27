import Fastify from "fastify";
import { pool, redis } from "./db.js";

const app = Fastify({ logger: true });

app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { ok: true, redis: await redis.ping() };
});

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
