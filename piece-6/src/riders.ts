import type { FastifyInstance } from 'fastify';
import { requireRole, type Actor } from './auth.js';
import { redis } from './db.js';
import { forbidden } from './error.js';

export type Point = { lat: number; lng: number };

const GEO = 'riders:geo';   // where is each rider?
const SEEN = 'riders:seen'; // when did each rider last ping?
const OFFLINE_MS = 60_000;

/** Save a ping. It overwrites the old position, so 1000 pings take the space of one */
export async function savePing(riderId: string, p: Point) {
  await redis.multi()
    .geoadd(GEO, p.lng, p.lat, riderId) // Redis wants lng first!
    .zadd(SEEN, Date.now(), riderId)
    .set(`rider:${riderId}`, JSON.stringify(p), 'EX', 3600)   // last known position
    .publish(`rider:${riderId}`, JSON.stringify(p))           // the customer watching this rider hears it now
    .exec();
}

/** Online riders around a point, nearest first */
export async function nearbyRiders(p: Point, radiusM: number) {
  const found = await redis.geosearch(
    GEO, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'WITHDIST') as [string, string][];
  if (!found.length) return [];

  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  const cutoff = Date.now() - OFFLINE_MS;
  return found
    .filter((_, i) => Number(seen[i] ?? 0) > cutoff) // silent for 60 seconds = offline
    .map(([id, distance]) => ({ id, distance_m: Math.round(Number(distance)) }));
}

export async function riderPosition(riderId: string): Promise<Point | null> {
  const saved = await redis.get(`rider:${riderId}`);
  return saved ? JSON.parse(saved) : null;
}

export async function isOnline(riderId: string) {
  return Number(await redis.zscore(SEEN, riderId) ?? 0) > Date.now() - OFFLINE_MS;
}

export const onlineCount = () => redis.zcount(SEEN, Date.now() - OFFLINE_MS, '+inf');

/** A rider may act only as themselves */
export function onlySelf(actor: Actor, id: string) {
  if (actor.id !== id.toLowerCase()) throw forbidden('You can act only as yourself');
  return actor.id;
}

/** Housekeeping: remove silent riders, so the map holds only online ones */
export async function removeSilentRiders() {
  const silent = await redis.zrangebyscore(SEEN, 0, Date.now() - OFFLINE_MS);
  if (silent.length) await redis.multi().zrem(GEO, ...silent).zrem(SEEN, ...silent).exec();
}

const point = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: {
    lat: { type: 'number', minimum: -85, maximum: 85 },
    lng: { type: 'number', minimum: -180, maximum: 180 },
  },
};

export async function riderRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string }; Body: Point }>('/api/riders/:id/location', {
    onRequest: requireRole('rider'),
    schema: { body: point },
  }, async (req) => {
    const { lat, lng } = req.body;
    await savePing(onlySelf(req.actor, req.params.id), { lat, lng });
    return { ok: true };
  });

  app.get<{ Querystring: Point }>('/api/riders/nearby', {
    onRequest: requireRole('restaurant', 'admin'),
    schema: { querystring: point },
  }, async (req) => ({ riders: (await nearbyRiders(req.query, 5000)).slice(0, 25) }));

  const timer = setInterval(() => {
    removeSilentRiders().catch((err) => app.log.error(err));
  }, 10_000);
  app.addHook('onClose', async () => clearInterval(timer));
}
