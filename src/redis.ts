import Redis from 'ioredis';
import { EventEmitter } from 'events';
import { config } from './config';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const sub = redis.duplicate();
const bus = new EventEmitter().setMaxListeners(0);
sub.on('message', (ch, msg) => bus.emit(ch, JSON.parse(msg)));

export const publish = (orderId: string, event: string, data: object) =>
  redis.publish(`order:${orderId}`, JSON.stringify({ event, data }));

export async function subscribe(orderId: string, fn: (m: { event: string; data: any }) => void) {
  const ch = `order:${orderId}`;
  bus.on(ch, fn);
  await sub.subscribe(ch);
  return () => {
    bus.off(ch, fn);
    if (!bus.listenerCount(ch)) sub.unsubscribe(ch).catch(() => {});
  };
}
export const closeRedis = () => { sub.disconnect(); redis.disconnect(); };
