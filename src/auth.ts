import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { SignJWT, jwtVerify } from "jose";
import { pool, redis } from "./db.js";
import { AppError } from "./error.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export type Actor = { id: string; role: Role };

// Tell TypeScript that our requests carry the signed-in person
declare module "fastify" {
  interface FastifyRequest {
    actor: Actor;
  }
}

if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("Set JWT_SECRET"); // the default below is public, so never use it live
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

/** BONUS: rate limiting. One Redis counter per person per time window, so it works across many servers */
export async function rateLimit(who: string, max: number, windowSec: number) {
  const counter = `rate:${who}:${Math.floor(Date.now() / 1000 / windowSec)}`;
  const result = await redis
    .multi()
    .incr(counter)
    .expire(counter, windowSec)
    .exec()
    .catch(() => null);
  const count = Number(result?.[0]?.[1] ?? 0); // Redis down: let the request through
  if (count > max)
    throw new AppError(
      429,
      "RATE_LIMITED",
      `Too many requests. The limit is ${max} per ${windowSec} seconds`,
    );
}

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
    await rateLimit(req.actor.id, 1000, 10);
  };

type NewUser = {
  role: Role;
  name: string;
  lat?: number;
  lng?: number;
  capacity?: number;
  email?: string;
  password?: string;
};

const MENU = {
  names: ["Paneer Butter Masala", "Veg Biryani", "Masala Dosa", "Butter Naan"],
  prices: [240, 180, 90.5, 45],
};

/** One SQL statement, so a rider can never exist without seats, or a restaurant without a menu */
export async function createUser(u: NewUser): Promise<Actor> {
  const shop = u.role === "restaurant";
  const { rows } = await pool.query(
    `WITH u AS (
       INSERT INTO users (role, name, lat, lng, email, password_hash)
       VALUES ($1, $2, $3, $4, $8, $9) RETURNING id
     ), seats AS (
       INSERT INTO rider_slots (rider_id, slot_no) SELECT id, n FROM u, generate_series(1, $5::int) n
     ), menu AS (
       INSERT INTO menu_items SELECT u.id, m.* FROM u, unnest($6::text[], $7::numeric[]) m
     )
     SELECT id FROM u`,
    [
      u.role,
      u.name,
      u.lat,
      u.lng,
      u.role === "rider" ? (u.capacity ?? 2) : 0,
      shop ? MENU.names : [],
      shop ? MENU.prices : [],
      u.email?.toLowerCase(),
      u.password && (await hash(u.password)),
    ],
  );
  return { id: rows[0].id, role: u.role };
}

/** Passwords are never stored, only a slow one-way hash with a random salt */
const slowHash = promisify(scrypt) as (
  password: string,
  salt: string,
  length: number,
) => Promise<Buffer>;

export async function hash(
  password: string,
  salt = randomBytes(16).toString("hex"),
) {
  return `${salt}:${(await slowHash(password, salt, 32)).toString("hex")}`;
}

async function matches(password: string, stored: string) {
  const again = await hash(password, stored.split(":")[0]);
  return timingSafeEqual(Buffer.from(again), Buffer.from(stored));
}

/** The admin comes from ADMIN_EMAIL and ADMIN_PASSWORD. Nobody can register as one */
export async function ensureAdmin() {
  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
  if (!email || !password) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = $2 WHERE users.role = 'admin'`,
    [email.toLowerCase(), await hash(password)],
  );
}

const registerBody = {
  type: "object",
  required: ["role", "name", "email", "password"],
  properties: {
    role: { enum: ["customer", "restaurant", "rider"] },
    name: { type: "string", minLength: 1, maxLength: 100 },
    email: { type: "string", format: "email", maxLength: 200 },
    password: { type: "string", minLength: 8, maxLength: 100 },
    lat: { type: "number", minimum: -85, maximum: 85 },
    lng: { type: "number", minimum: -180, maximum: 180 },
    capacity: { type: "integer", minimum: 1, maximum: 10 },
  },
};
const loginBody = {
  type: "object",
  required: ["email", "password"],
  properties: {
    email: { type: "string", maxLength: 200 },
    password: { type: "string", maxLength: 100 },
  },
};

export async function authRoutes(app: FastifyInstance) {
  app.post<{ Body: NewUser }>(
    "/api/auth/register",
    { schema: { body: registerBody } },
    async (req, reply) => {
      await rateLimit(`register:${req.ip}`, 60, 60);
      const { role, name, email, password, lat, lng, capacity } = req.body;
      if (role === "restaurant" && (lat == null || lng == null)) {
        throw new AppError(
          400,
          "VALIDATION_ERROR",
          "A restaurant needs lat and lng",
        );
      }
      const user = await createUser({
        role,
        name,
        email,
        password,
        lat,
        lng,
        capacity,
      }).catch((err) => {
        throw err.code === "23505" // Postgres: email is UNIQUE
          ? new AppError(409, "EMAIL_TAKEN", "This email is already registered")
          : err;
      });
      return reply.code(201).send({ ...user, token: await signToken(user) });
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    "/api/auth/login",
    { schema: { body: loginBody } },
    async (req) => {
      const email = req.body.email.toLowerCase();
      await rateLimit(`login:${email}`, 10, 60); // slows down password guessing
      const user = (
        await pool.query(
          "SELECT id, role, password_hash FROM users WHERE email = $1",
          [email],
        )
      ).rows[0];
      if (
        !user?.password_hash ||
        !(await matches(req.body.password, user.password_hash))
      ) {
        throw new AppError(
          401,
          "BAD_CREDENTIALS",
          "Email or password is wrong",
        ); // never say which one
      }
      return { id: user.id, role: user.role, token: await signToken(user) };
    },
  );

  app.get(
    "/api/auth/me",
    { onRequest: requireRole() },
    async (req) => req.actor,
  );
}
