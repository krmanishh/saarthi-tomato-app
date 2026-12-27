import Fastify from "fastify";
import { migrate, pool, redis } from "./db.js";
import { authRoutes } from "./auth.js";
import { installErrors } from "./error.js";
import { evalRoutes } from "./eval.js";
import { riderRoutes } from "./riders.js";

const app = Fastify({ logger: true });

installErrors(app);
await app.register(authRoutes);
await app.register(evalRoutes);
await app.register(riderRoutes);

app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { ok: true, redis: await redis.ping() };
});

await migrate();

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
