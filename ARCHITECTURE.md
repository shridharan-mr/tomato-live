# Architecture

One deployable; `ROLE=api|worker|all` allows splitting.

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|REST| API[Express API]
  P[Payment provider] -->|signed webhook| API
  API -->|orders, offers| PG[(Postgres)]
  API -->|pings, pub/sub| R[(Redis)]
  API -->|enqueue| Q[BullMQ on Redis]
  Q --> W[Dispatch worker]
  W --> PG
  W --> R
  R -->|pub/sub| API
  API -->|SSE| C
  API -.->|tool call| LLM[Anthropic API]
```

## Data model
```mermaid
erDiagram
  users ||--o{ orders : "customer, restaurant, rider"
  orders ||--o{ offers : has
  users ||--o{ offers : receives
  users ||--o{ idempotency_keys : owns
  orders ||--o| idempotency_keys : "created by"
  users { uuid id PK
    text role
    int capacity }
  orders { uuid id PK
    text status
    uuid rider_id FK
    numeric total
    timestamptz paid_at }
  offers { uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status
    timestamptz expires_at }
  idempotency_keys { uuid user_id PK
    text key PK
    text request_hash }
  webhook_events { text id PK }
```
Redis: `riders:geo` (GEO), `riders:seen` (last ping), `rider:orders:<id>`, `order:<id>` channels.

## Trade-offs
| Choice | Gain | Cost |
|---|---|---|
| Postgres row locks for assignment | Correct across many workers | Contention on popular riders |
| Positions only in Redis | Cheap writes | No history; lost if Redis restarts, rebuilt by next pings |
| Queue plus 2 s sweeper | Recovers lost jobs | Periodic query |
| SSE | Simple, one-way fits tracking | One open connection per viewer |
| Nearest-first greedy offers | Fast, simple | Not globally optimal |
| Client-supplied prices | No menu service needed | Unsafe for real payments |
| Eval hooks on live | Required by automated tests | Anyone can create test actors; disable after evaluation |
