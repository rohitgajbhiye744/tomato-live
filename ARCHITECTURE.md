# Tomato Live architecture

One Node.js process includes the HTTP server, dispatcher, BullMQ worker and SSE gateway. HTTP commits READY to PostgreSQL and returns. Dispatch runs asynchronously.

```mermaid
flowchart LR
  C[Customer] -->|JWT| API[Express API]
  K[Restaurant] -->|status| API
  R[Rider] -->|ping, poll, accept| API
  P[Mock provider] -->|signed event| API
  API -->|orders, payment, acceptance| DB[(PostgreSQL)]
  API -->|GEO and expiring point| V[(Redis or Valkey)]
  DB -->|due orders| S[Lease scanner]
  S --> Q[BullMQ on Redis]
  Q --> W[Dispatch worker]
  W -->|nearest online candidates| V
  W -->|reserve or release| DB
  API -->|publish IDs| V
  V -->|Pub/Sub| SSE[Tracking gateway]
  DB -->|status| SSE
  SSE -->|location, ETA, status| C
  API --> L[Per-actor support quota]
  L --> M[Local Naive Bayes classifier]
  M --> A[Validated tool dispatcher]
  A -->|offer history for delays| DB
  A -->|lookup| DB
  A -->|locate| V
```

## Data model

| Store | Records and invariants |
| --- | --- |
| actors | UUID identity, role, seed coordinates, capacity and busy slots. A check bounds busy between zero and capacity. |
| orders | UUID, customer and restaurant references, optional assigned rider, total, dropoff, paid, status, due and timestamps. Unique customer and idempotency key. Partial index on due unassigned READY orders. |
| payments | Provider event ID primary key, order reference and amount. The mock records successful events. Event IDs deduplicate retries. |
| offers | UUID, order and rider references, expiry and state. Many historical offers per order. A partial unique index permits one pending or accepted offer per order. |
| Redis | GEO members keyed by rider ID, pos keys with 60-second TTL, update channel and BullMQ jobs. PostgreSQL remains authoritative for reservations. |

## Why the races are safe

1. Status transitions lock the order. The webhook checks the raw signed body, amount and event ID. A restaurant still needs to mark a paid order ACCEPTED.
2. The scanner runs roughly every 300 ms. It leases up to 250 due orders for five seconds with SKIP LOCKED. Queue loss leaves recoverable work in SQL. Delivery is at least once. Workers recheck order state under lock.
3. Redis ranks positions within five km by default. Missing TTL keys exclude stale GEO members. The worker prefers untried riders. A guarded UPDATE increments busy only below capacity. The reservation and offer commit together. Expiry closes and releases the old slot before the next reservation transaction.
4. Acceptance verifies rider, online signal, pending offer and database wall-clock deadline while holding the order lock. A late caller loses even before the next sweep. The reserved slot stays occupied until cancellation or delivery. If a rider disappears after acceptance, intervention is required.
5. A rider ping writes Redis and publishes the rider ID without a SQL location write. At five-second intervals, 100 riders average 20 pings per second. Tracking subscribes to order and rider IDs, refreshes every five seconds and closes at terminal status or JWT expiry. A reconnect returns current state without replay.

## Support and trade-offs

The support handler calls lookup for authorized order data, locate for position and ETA, and classify for the operational stage. A small local multinomial Naive Bayes classifier selects get_tracking or diagnose_delay. The dispatcher validates the tool name and UUID, binds the call to the authenticated subject and requested order, and executes only fixed read-only functions. The delay tool queries pending and expired offers for unassigned READY orders. The response exposes the executed call plus facts and a templated answer. There is no external LLM. Redis atomically limits support to 120 valid requests per subject per 60-second window without limiting order or rider routes. No promised arrival time is stored, so the answer cannot confirm lateness. Distance uses pickup when needed and assumes 20 km/h.

One deployment simplifies coordination but shares CPU and lifecycle between HTTP and dispatch. Sleep pauses the scanner. SQL polling adds idle cost. A lost Redis instance removes positions and jobs until riders ping and the scanner retries. GEO entries need pruning at scale. Candidate scans cover the full radius and tracking reads SQL per subscriber. The local concurrency test does not establish a production throughput guarantee. Health is a process check. Verify database and queue operation with a synthetic order.
