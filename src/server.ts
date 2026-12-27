import Fastify from "fastify";
import { migrate, pool, redis } from "./db.js";

const app = Fastify({ logger: true });

app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { ok: true, redis: await redis.ping() };
});

await migrate();

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
