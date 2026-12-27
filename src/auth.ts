import type { FastifyInstance, FastifyRequest } from "fastify";
import { SignJWT, jwtVerify } from "jose";
import { pool } from "./db.js";
import { AppError } from "./error.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export type Actor = { id: string; role: Role };

// Tell TypeScript that our requests carry the signed-in person
declare module "fastify" {
  interface FastifyRequest {
    actor: Actor;
  }
}

const key = new TextEncoder().encode(process.env.JWT_SECRET ?? "dev-secret");

/** Make a token: "this is user X, a rider", signed with our secret */
export const signToken = (a: Actor) =>
  new SignJWT({ role: a.role })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(a.id)
    .setExpirationTime("24h")
    .sign(key);

/** Read a token. A changed or expired one fails here */
export async function verifyToken(token = ""): Promise<Actor> {
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    return { id: payload.sub!, role: payload.role as Role };
  } catch {
    throw new AppError(401, "UNAUTHORIZED", "A valid token is required");
  }
}

/** Route guard. requireRole() = anyone signed in, requireRole('rider') = riders only */
export const requireRole =
  (...roles: Role[]) =>
  async (req: FastifyRequest) => {
    req.actor = await verifyToken(
      req.headers.authorization?.replace(/^Bearer /, ""),
    );
    if (roles.length && !roles.includes(req.actor.role)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        `This needs role: ${roles.join(" or ")}`,
      );
    }
  };

type NewUser = {
  role: Role;
  name: string;
  lat?: number;
  lng?: number;
  capacity?: number;
};

/** One SQL statement, so a rider can never exist without seats */
export async function createUser(u: NewUser): Promise<Actor> {
  const { rows } = await pool.query(
    `WITH u AS (
       INSERT INTO users (role, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id
     ), seats AS (
       INSERT INTO rider_slots (rider_id, slot_no) SELECT id, n FROM u, generate_series(1, $5::int) n
     )
     SELECT id FROM u`,
    [u.role, u.name, u.lat, u.lng, u.role === "rider" ? (u.capacity ?? 2) : 0],
  );
  return { id: rows[0].id, role: u.role };
}

export async function authRoutes(app: FastifyInstance) {
  app.get(
    "/api/auth/me",
    { onRequest: requireRole() },
    async (req) => req.actor,
  );
}
