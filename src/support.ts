import { config } from './config';
import { pool } from './db';
import { User } from './http';
import { getOrder, view } from './orders';

export function delayReason(o: any) {
  const mins = (t: any) => (t ? (Date.now() - new Date(t).getTime()) / 60_000 : 0);
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.status === 'DELIVERED') return 'COMPLETED';
  if (o.status === 'PLACED') return !o.paid_at ? 'AWAITING_PAYMENT' : mins(o.paid_at) > 5 ? 'RESTAURANT_NOT_ACCEPTING' : 'ON_TIME';
  if (o.status === 'ACCEPTED') return mins(o.accepted_at) > 20 ? 'KITCHEN_DELAY' : 'ON_TIME';
  if (o.status === 'READY') {
    if (!o.rider_id) return mins(o.ready_at) > 2 ? 'NO_RIDER_AVAILABLE' : 'ON_TIME';
    return mins(o.assigned_at) > 15 ? 'RIDER_SLOW_TO_PICKUP' : 'ON_TIME';
  }
  return mins(o.picked_up_at) > 30 ? 'DELIVERY_DELAY' : 'ON_TIME';
}

async function facts(u: User, orderId?: string) {
  const id = orderId ?? (await pool.query(
    'SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [u.id])).rows[0]?.id;
  if (!id) return null;
  const o = await getOrder(id, u); // enforces ownership
  const v = await view(o);
  return { order_id: v.id, status: v.status, paid: v.paid, rider_assigned: !!v.rider_id, eta_seconds: v.eta_seconds, delay_reason: delayReason(o) };
}

function template(f: NonNullable<Awaited<ReturnType<typeof facts>>>) {
  const eta = f.eta_seconds == null ? '' : ` Estimated time to delivery: ${Math.ceil(f.eta_seconds / 60)} min.`;
  const why = f.delay_reason === 'ON_TIME' || f.delay_reason === 'COMPLETED' ? '' : ` Reason: ${f.delay_reason.replace(/_/g, ' ').toLowerCase()}.`;
  return `Order status: ${f.status}. ${f.rider_assigned ? 'Rider assigned.' : 'No rider assigned yet.'}${eta}${why}`;
}

const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

async function llm(question: string, u: User, orderId?: string) {
  const tools = [{ name: 'get_order_status', description: 'Real status, ETA and delay reason of the current order.', input_schema: { type: 'object', properties: {} } }];
  const messages: any[] = [{ role: 'user', content: question }];
  const call = async (forceTool: boolean) => {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey!, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: config.anthropicModel, max_tokens: 1000, tools, messages,
        tool_choice: forceTool ? { type: 'tool', name: 'get_order_status' } : { type: 'none' },
        system: 'You are food delivery support. Answer only from tool results, in 1-3 sentences. Include the status exactly as written (for example PICKED_UP). Never guess or invent anything.',
      }),
    });
    if (!r.ok) throw new Error(`LLM ${r.status}`);
    return (await r.json()) as any;
  };
  const first = await call(true);
  const use = first.content.find((b: any) => b.type === 'tool_use');
  const f = await facts(u, orderId);
  messages.push({ role: 'assistant', content: first.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify(f) }] });
  const text: string = (await call(false)).content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ');
  // guard: must state the real status and no other
  const said = STATUSES.filter((s) => new RegExp(`\\b${s}\\b`).test(text));
  return said.length === 1 && said[0] === f!.status ? text : null;
}

export async function ask(u: User, question: string, orderId?: string) {
  const f = await facts(u, orderId);
  if (!f) return { answer: 'No order found for this account.', facts: null, source: 'data' };
  if (config.anthropicKey) {
    try {
      const a = await llm(question, u, orderId ?? f.order_id);
      if (a) return { answer: a, facts: f, source: 'llm' };
    } catch (e) { console.error('support', (e as Error).message); }
  }
  return { answer: template(f), facts: f, source: 'data' };
}
