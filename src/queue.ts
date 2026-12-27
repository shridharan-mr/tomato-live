import { Queue } from 'bullmq';
import { redis } from './redis';

export const queue = new Queue('dispatch', {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});
export const enqueueDispatch = (orderId: string) => queue.add('dispatch', { orderId }, { jobId: `d-${orderId}` });
export const enqueueExpiry = (orderId: string, offerId: string, delay: number) =>
  queue.add('expiry', { orderId }, { jobId: `x-${offerId}`, delay });
