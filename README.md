# Tomato Live

Order dispatch and live tracking backend. Express + TypeScript, Postgres, Redis, BullMQ, SSE.

## Run
    docker compose up --build        # API on :3000, docs at /docs
    npm test                         # needs local Postgres + Redis; WIPES that DB and Redis
    ENABLE_EVAL_HOOKS=true npm run dev
    ORDERS=200 RIDERS=100 npm run simulate

## Env
DATABASE_URL, REDIS_URL, JWT_SECRET (required in production), WEBHOOK_SECRET, ENABLE_EVAL_HOOKS,
ADMIN_EMAIL / ADMIN_PASSWORD (seeds admin), ANTHROPIC_API_KEY (optional), ANTHROPIC_MODEL,
ROLE (all | api | worker), OFFER_TTL_MS, OFFLINE_MS, DISPATCH_RADIUS_KM.

## Flow
PLACED → (signed payment webhook) → restaurant ACCEPTED → READY → dispatch offer → rider accepts → PICKED_UP → DELIVERED.
Payment does not auto-accept; it unlocks acceptance.
Cancel: customer while PLACED; restaurant while PLACED/ACCEPTED; admin until pickup. Paid cancellations set refund_due.

## Live tracking
GET /api/orders/:id/track (SSE). Bearer header, or ?token= for EventSource.
Events: snapshot, status, location (lat, lng, eta_seconds), payment.

## No double assignment
1. Dispatch and accept run in a transaction: lock order row, then rider row (FOR UPDATE).
2. Capacity = assigned undelivered orders + live pending offers, counted under the rider lock.
3. Partial unique index: at most one PENDING/ACCEPTED offer per order.

## Accept after timeout
Accept checks expires_at against the database clock: 409 OFFER_EXPIRED. A delayed job (plus a 2 s sweeper)
expires the offer and offers the next rider, preferring those not yet tried.

## Scaling location writes
A ping is GEOADD + ZADD in Redis, with no Postgres write. 100k riders at one ping per 5 s is 20k pings/s.
Next steps: one GEO key per city, stateless API replicas, Redis Cluster split by city, batched history into a
separate store if history is needed. Pings for riders with active orders also read those orders from Postgres;
cache that in Redis at higher scale.

## Delay classes (GET /api/ops/delays)
AWAITING_PAYMENT, RESTAURANT_NOT_ACCEPTING, KITCHEN_DELAY, NO_RIDER_AVAILABLE, RIDER_SLOW_TO_PICKUP, DELIVERY_DELAY.

## AI support
The model is forced to call a tool that reads the caller's own order. A reply that does not state exactly the
real status is discarded for a data-built answer. Without an API key the data-built answer is used.

## Bonus
Batching preference (close pickup and drop), surge radius widening above 20 waiting orders, per-user rate limits.

## Known limits
No menu service, so item prices come from the client. ETA uses straight-line distance x 1.3 at 20 km/h.

## Live
https://tomato-live-eecp.onrender.com (docs: /docs). Free instance: first request after idle takes about a minute.

## Setup without Docker
Copy `.env.example` values into your shell (the app does not load .env files), start Postgres and Redis,
then `npm ci && npm run dev`.

## Test logins (demo only)
Create once: `BASE_URL=<url> npx tsx scripts/seed-demo.ts`
| Role | Email | Password |
|---|---|---|
| customer | customer@demo.tomato | DemoPass123! |
| restaurant | restaurant@demo.tomato | DemoPass123! |
| rider | rider@demo.tomato | DemoPass123! |

## Feature status
| Item | Status |
|---|---|
| M1 auth, roles, errors | Done |
| M2 state machine, idempotency | Done, tested |
| M3 locations, offline detection | Done, tested |
| M4 dispatch | Done, tested |
| M5 SSE tracking, ETA | Done; straight-line ETA estimate |
| M6 payment webhook | Done, tested |
| M7 AI support | Data-built answers tested; LLM path not tested |
| G1 race tests, G2 simulator | Done |
| Bonus: batching, surge radius, rate limits | Implemented, no dedicated tests |

## AI usage log
| Task | AI (Claude) | Me |
|---|---|---|
| Design and code | Proposed stack, wrote code, tests, simulator, docs | Approved stack |
| Verification | Ran tests and load simulation in its sandbox | Ran Docker and simulator locally |
| Deployment | Wrote render.yaml and steps; diagnosed URL error | Deployed on Render, ran simulator against live URL |
