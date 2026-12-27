import type { Point } from "./riders.js";

/** Straight-line distance in metres (haversine formula) */
export function distance(a: Point, b: Point) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Seconds to ride from a to b: roads are about 1.35 times longer than a straight line, at 22 km/h */
export const rideTime = (a: Point, b: Point) =>
  (distance(a, b) * 1.35) / (22 / 3.6);

export const PREP_SEC = 15 * 60; // cooking
const FIND_RIDER_SEC = 5 * 60; // before we know who the rider is
const HANDOVER_SEC = 60; // collecting the bag

type Trip = {
  status: string;
  rider_id: string | null;
  accepted_at: Date | null;
  pickup_lat: number;
  pickup_lng: number;
  drop_lat: number;
  drop_lng: number;
};

/** ETA = the sum of the legs still ahead. No database, so it can run on every ping */
export function etaSeconds(o: Trip, rider: Point | null): number | null {
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng },
    drop = { lat: o.drop_lat, lng: o.drop_lng };
  const lastLeg = rideTime(pickup, drop);
  switch (o.status) {
    case "PLACED":
      return Math.round(PREP_SEC + FIND_RIDER_SEC + lastLeg);
    case "ACCEPTED": {
      const cooked = (Date.now() - +o.accepted_at!) / 1000;
      return Math.round(
        Math.max(60, PREP_SEC - cooked) + FIND_RIDER_SEC + lastLeg,
      );
    }
    case "READY":
      return Math.round(
        (o.rider_id && rider
          ? rideTime(rider, pickup) + HANDOVER_SEC
          : FIND_RIDER_SEC) + lastLeg,
      );
    case "PICKED_UP":
      return Math.round(rider ? rideTime(rider, drop) : lastLeg);
    default:
      return null; // delivered or cancelled
  }
}
