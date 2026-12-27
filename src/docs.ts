import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { FastifyInstance } from "fastify";

// One line of explanation per route. The inputs come from each route's own schema.
const SUMMARY: Record<string, string> = {
  "POST /api/auth/register": "Create an account and get a token",
  "POST /api/auth/login": "Log in and get a token",
  "GET /api/auth/me": "Who am I?",
  "POST /api/eval/actors":
    "Test hook: create test users with tokens (only when EVAL_HOOKS=true)",
  "POST /api/orders": "Place an order. Header Idempotency-Key is required",
  "GET /api/orders/:id": "Read an order you are part of",
  "POST /api/orders/:id/status":
    "PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, or CANCELLED",
  "GET /api/orders/:id/track":
    "Live updates (SSE). Events: snapshot, status, location. Browsers can send ?token=",
  "POST /api/payments/webhook":
    'Signed event. Header X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "t.body")>',
  "POST /api/riders/:id/location": "Location ping, every 5 seconds",
  "GET /api/riders/nearby": "Online riders around a point, nearest first",
  "GET /api/riders/:id/offers": "My open offers",
  "POST /api/riders/:id/offers/:offerId/accept": "Accept within 30 seconds",
  "POST /api/riders/:id/offers/:offerId/decline":
    "Decline. The next rider is asked at once",
  "POST /api/support/ask": '"Where is my order?" or "Why is it late?"',
  "GET /api/ops/delays": "Live orders with a delay reason, latest first",
  "GET /api/ops/orders/:id/trace":
    "Full history: every offer and every rider considered",
  "GET /api/ops/metrics":
    "Dispatch speed, and a live check of the two hard rules",
};

/** Must run before the routes are registered, so it can see them */
export async function installDocs(app: FastifyInstance) {
  await app.register(swagger, {
    openapi: {
      info: { title: "Saarthi: food delivery dispatch", version: "1.0.0" },
      components: {
        securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      },
      security: [{ bearer: [] }],
    },
    transform: ({ schema, url, route }) => ({
      url,
      schema: {
        ...schema,
        tags: [url.split("/")[2] ?? "health"], // /api/orders/... goes under "orders"
        summary: SUMMARY[`${route.method} ${url}`],
      },
    }),
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
}
