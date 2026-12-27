import { redis } from './redis';
import { config } from './config';

export type Point = { lat: number; lng: number };

export function km(a: Point, b: Point) {
  const r = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * r / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lng - a.lng) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export async function savePing(riderId: string, p: Point) {
  await redis.multi()
    .geoadd('riders:geo', p.lng, p.lat, riderId)
    .zadd('riders:seen', Date.now(), riderId)
    .exec();
}

export async function riderPosition(riderId: string): Promise<Point | null> {
  const [seen, pos] = await Promise.all([redis.zscore('riders:seen', riderId), redis.geopos('riders:geo', riderId)]);
  if (!seen || Number(seen) < Date.now() - config.offlineMs || !pos[0]) return null;
  return { lng: Number(pos[0][0]), lat: Number(pos[0][1]) };
}

/** Online riders within radius, nearest first. */
export async function nearby(p: Point, radiusKm: number) {
  const rows = (await redis.call('GEOSEARCH', 'riders:geo', 'FROMLONLAT', p.lng, p.lat,
    'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 500, 'WITHDIST')) as [string, string][];
  if (!rows.length) return [];
  const seen = (await redis.call('ZMSCORE', 'riders:seen', ...rows.map((r) => r[0]))) as (string | null)[];
  const cutoff = Date.now() - config.offlineMs;
  return rows.map(([id, d], i) => ({ id, km: Number(d), seen: Number(seen[i]) }))
    .filter((r) => r.seen >= cutoff);
}

// atomic, so a ping arriving mid-sweep is never removed
export const sweepOffline = () => redis.eval(
  `local ids = redis.call('ZRANGEBYSCORE', KEYS[1], 0, ARGV[1])
   for _, id in ipairs(ids) do redis.call('ZREM', KEYS[1], id) redis.call('ZREM', KEYS[2], id) end
   return #ids`, 2, 'riders:seen', 'riders:geo', Date.now() - config.offlineMs);
