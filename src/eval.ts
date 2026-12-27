import type { FastifyInstance } from "fastify";
import { createUser, signToken, type Role } from "./auth.js";
import { savePing } from "./riders.js";

type Body = {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
};

const count = { type: "integer", minimum: 0, maximum: 1000, default: 0 };

/** Test hook from the brief. It gives tokens to anyone, so it exists only when EVAL_HOOKS=true */
export async function evalRoutes(app: FastifyInstance) {
  if (process.env.EVAL_HOOKS !== "true") return;

  app.post<{ Body: Body }>(
    "/api/eval/actors",
    {
      schema: {
        body: {
          type: "object",
          required: ["near"],
          properties: {
            riders: count,
            restaurants: count,
            customers: count,
            near: {
              type: "object",
              required: ["lat", "lng"],
              properties: {
                lat: { type: "number", minimum: -85, maximum: 85 },
                lng: { type: "number", minimum: -180, maximum: 180 },
              },
            },
            rider_capacity: {
              type: "integer",
              minimum: 1,
              maximum: 10,
              default: 2,
            },
          },
        },
      },
    },
    async (req) => {
      const { near, rider_capacity: capacity } = req.body;

      const make = (role: Role, n: number) =>
        Promise.all(
          Array.from({ length: n }, async (_, i) => {
            const lat = near.lat + (Math.random() - 0.5) * 0.015; // spread them around the point
            const lng = near.lng + (Math.random() - 0.5) * 0.015;
            const user = await createUser({
              role,
              name: `${role} ${i + 1}`,
              lat,
              lng,
              capacity,
            });
            if (role === "rider") await savePing(user.id, { lat, lng });
            const token = await signToken(user);
            return role === "rider"
              ? { id: user.id, token, capacity }
              : { id: user.id, token };
          }),
        );

      return {
        riders: await make("rider", req.body.riders),
        restaurants: await make("restaurant", req.body.restaurants),
        customers: await make("customer", req.body.customers),
      };
    },
  );
}
