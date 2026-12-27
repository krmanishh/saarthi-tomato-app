import Fastify from "fastify";
import { authRoutes, ensureAdmin } from "./auth.js";
import { migrate, pool, redis } from "./db.js";
import { dispatchRoutes, startWorker } from "./dispatch.js";
import { installDocs } from "./docs.js";
import { AppError, installErrors } from "./error.js";
import { evalRoutes, seedDemoUsers } from "./eval.js";
import { opsRoutes } from "./ops.js";
import { orderRoutes } from "./orders.js";
import { paymentRoutes } from "./payments.js";
import { riderRoutes } from "./riders.js";
import { supportRoutes } from "./support.js";
import { trackingRoutes } from "./tracking.js";

const app = Fastify({
  trustProxy: true, // on a host like Render, the real visitor is behind a proxy
  // Log the path only: a tracking link can carry ?token=, and tokens must not end up in logs
  logger: {
    serializers: {
      req: (req) => ({ method: req.method, url: req.url.split("?")[0] }),
    },
  },
});
installErrors(app); // before the routes
await installDocs(app); // also before the routes, so /docs can see them

// Keep the raw bytes: the payment signature is calculated over them
app.addContentTypeParser(
  "application/json",
  { parseAs: "buffer" },
  (req, body: Buffer, done) => {
    req.rawBody = body;
    try {
      done(null, body.length ? JSON.parse(body.toString()) : undefined);
    } catch {
      done(new AppError(400, "INVALID_JSON", "Body is not valid JSON"));
    }
  },
);

await app.register(authRoutes);
await app.register(evalRoutes);
await app.register(riderRoutes);
await app.register(orderRoutes);
await app.register(paymentRoutes);
await app.register(dispatchRoutes);
await app.register(trackingRoutes);
await app.register(supportRoutes);
await app.register(opsRoutes);

app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { ok: true, redis: await redis.ping() };
});

await migrate(); // create the tables first, then accept requests
await ensureAdmin();
await seedDemoUsers();
startWorker(); // reads the dispatch queue, outside every HTTP request
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });

// The host asks us to stop. Unfinished transactions roll back, and the sweeper picks the orders up again
process.on("SIGTERM", () => process.exit(0));
