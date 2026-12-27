import { createHmac, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { config } from './config';
import { tx } from './db';
import { AppError, parse } from './http';
import { publish } from './redis';

const event = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.number() }),
});

export function verify(header: string | undefined, raw: Buffer) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header ?? '');
  const bad = new AppError(401, 'INVALID_SIGNATURE', 'signature verification failed');
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > 300) throw bad;
  const expected = createHmac('sha256', config.webhookSecret).update(`${m[1]}.`).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(m[2], 'hex'))) throw bad;
}

export async function handleWebhook(header: string | undefined, raw: Buffer) {
  verify(header, raw);
  let json: unknown;
  try { json = JSON.parse(raw.toString()); } catch { throw new AppError(400, 'INVALID_JSON', 'malformed JSON body'); }
  const e = parse(event, json);
  if (e.type !== 'payment.succeeded') return { received: true, ignored: true };
  const res = await tx(async (c) => {
    const ins = await c.query('INSERT INTO webhook_events(id) VALUES($1) ON CONFLICT DO NOTHING', [e.id]);
    if (!ins.rowCount) return { duplicate: true };
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [e.data.order_id])).rows[0];
    if (!o) throw new AppError(404, 'NOT_FOUND', 'order not found');
    if (Math.round(Number(o.total) * 100) !== Math.round(e.data.amount * 100))
      throw new AppError(400, 'AMOUNT_MISMATCH', 'amount does not match order total');
    await c.query(
      `UPDATE orders SET paid_at=coalesce(paid_at, now()), refund_due = (status='CANCELLED') WHERE id=$1`, [o.id]);
    return { duplicate: false, status: o.status };
  });
  if (!res.duplicate) await publish(e.data.order_id, 'payment', { paid: true });
  return { received: true, duplicate: res.duplicate };
}
