import { km, Point } from './geo';

const PREP_S = 15 * 60;
const travel = (a: Point, b: Point) => (km(a, b) * 1.3 / 20) * 3600; // road factor 1.3, 20 km/h

/** Estimated seconds to delivery; null when the order is finished. */
export function eta(o: any, rider: Point | null): number | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const rest = { lat: o.rest_lat, lng: o.rest_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  if (o.status === 'PICKED_UP') return Math.round(travel(rider ?? rest, drop));
  const since = o.accepted_at ? (Date.now() - new Date(o.accepted_at).getTime()) / 1000 : 0;
  const prep = o.status === 'READY' ? 0 : Math.max(120, PREP_S - since);
  const toRest = rider ? travel(rider, rest) : 300;
  return Math.round(Math.max(prep, toRest) + travel(rest, drop));
}
