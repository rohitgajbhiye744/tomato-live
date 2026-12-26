# Tomato Live

A TypeScript backend for a single-city food delivery service. Express handles HTTP and SSE. A BullMQ worker in the same process handles dispatch. PostgreSQL owns orders, payments, offers and rider capacity. Redis holds the queue, nearby rider index, last known positions and live notifications.

## Run locally

Use Docker Compose v2, plus Node 24 and npm on the host for the test clients. From this directory, create a private local configuration once.

```sh
umask 077
sed "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env.example > .env
docker compose up --build -d
docker compose logs -f app
```

After “Tomato Live listening”, stop following logs with Ctrl+C. Open [Swagger UI](http://localhost:3000/docs/) or [OpenAPI JSON](http://localhost:3000/openapi.json). The app applies the migration on startup. Only port 3000 is exposed to localhost. `docker compose down` preserves PostgreSQL data. Redis positions are ephemeral. Riders should keep sending pings.

For a native installation, supply an empty PostgreSQL database and a dedicated Redis 7.2 instance with noeviction. Adjust the two URLs in .env. Compose overrides these URLs internally.

```sh
npm ci
npm run build
npm run migrate
npm start
```

### Exercise the API

Run against an isolated instance with evaluation enabled. The tests create records and use real deadlines. Use a fresh test database and Redis for repeatable proximity results. For a different instance set BASE_URL and the matching WEBHOOK_SECRET. Use only a test environment.

```sh
npm ci
npm test
npm run simulate
npm run simulate -- 300
```

- `tests/api.mjs` tests Swagger, JWT access, customer isolation, ten concurrent creations, amount and signature rejection, duplicate payments, transitions, nearest rider, expiry, twenty competing accepts, live SSE, support, cancellation and offline recovery. Allow about 70 seconds plus startup.
- `tests/simulate.mjs` uses 100 riders with two slots each and 200 orders by default. It sends moving positions every five seconds. The 300-order run must finish within two minutes. Each round checks pending capacity, accepts concurrently, verifies ownership via GET, then picks up and delivers to free slots. A repeated order ID fails the run. This is a burst test with synthetic motion and immediate handoffs. It does not simulate city traffic or prove sustained peak throughput.

## Follow one order

The example uses Bash, jq, curl and OpenSSL. All coordinates use decimal degrees, latitude from -85 to 85 and longitude from -180 to 180. IDs are UUIDs. The evaluator creates accounts at the specified point. Move riders via location pings to distinguish distances.

```bash
api=http://127.0.0.1:3000/api
actors=$(curl -fsS "$api/eval/actors" -H 'Content-Type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":19.076,"lng":72.8777},"rider_capacity":2}')
customer=$(jq -r '.customers[0].token' <<<"$actors")
kitchen=$(jq -r '.restaurants[0].token' <<<"$actors")
restaurant=$(jq -r '.restaurants[0].id' <<<"$actors")
rider=$(jq -r '.riders[0].token' <<<"$actors")
rid=$(jq -r '.riders[0].id' <<<"$actors")
post() {
  curl -fsS "$api/$1" -H "Authorization: Bearer $2" \
    -H 'Content-Type: application/json' -d "$3"
}
order=$(curl -fsS "$api/orders" -H "Authorization: Bearer $customer" \
  -H "Idempotency-Key: $(openssl rand -hex 12)" -H 'Content-Type: application/json' \
  -d "{\"restaurant_id\":\"$restaurant\",\"total\":12500,\"dropoff\":{\"lat\":19.09,\"lng\":72.88}}")
oid=$(jq -r .id <<<"$order")
echo "$order"
```

`POST /api/eval/actors` is available only with `ENABLE_EVAL=true`. Its shape is `{"riders":[{"id":"…","token":"…","capacity":2}],"restaurants":[{"id":"…","token":"…"}],"customers":[{"id":"…","token":"…"}]}`. Counts are 0–500 per role. Capacity is 1–10, default 2. The hook sends an initial ping. Tokens expire in 24 hours.

`POST /api/orders` requires a customer JWT, Idempotency-Key (1–200 characters), restaurant_id and total in positive integer minor units. Optional dropoff defaults to the customer location. The mock accepts the submitted price. A real checkout must price from a trusted menu. Creation returns 201 and includes id, status and total. Reusing the same customer/key and payload returns the current order with 200. Changed payload returns 409 for a conflicting valid order.

### Pay, prepare and dispatch

Sign exactly the bytes sent. The evaluation configuration uses the assignment's public test secret. Signature age must be within 300 seconds. A successful webhook marks paid. The restaurant separately accepts the order. Duplicate event IDs for the same payment are harmless.

```bash
t=$(date +%s)
body="{\"id\":\"evt-$oid\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$oid\",\"amount\":12500}}"
sig=$(printf '%s' "$t.$body" | openssl dgst -sha256 -hmac whsec_aiopen_r2_test -hex | awk '{print $NF}')
curl -fsS "$api/payments/webhook" -H 'Content-Type: application/json' \
  -H "X-Signature: t=$t,v1=$sig" --data-binary "$body"
post "orders/$oid/status" "$kitchen" '{"status":"ACCEPTED"}'
post "riders/$rid/location" "$rider" '{"lat":19.077,"lng":72.877}'
post "orders/$oid/status" "$kitchen" '{"status":"READY"}'
sleep 2
offers=$(curl -fsS "$api/riders/$rid/offers" -H "Authorization: Bearer $rider")
echo "$offers"
offer=$(jq -r '.offers[0].offer_id' <<<"$offers")
post "riders/$rid/offers/$offer/accept" "$rider" '{}'
```

`GET /api/riders/:id/offers` returns `{"offers":[{"offer_id":"…","order_id":"…"}]}` for the authenticated rider. If empty, ping again and poll. Accept within 30 seconds. The assigned order stays READY until pickup.

### Track and deliver

```bash
curl -NsS "$api/orders/$oid/track" -H "Authorization: Bearer $customer" &
sleep 1
post "orders/$oid/status" "$rider" '{"status":"PICKED_UP"}'
post "riders/$rid/location" "$rider" '{"lat":19.083,"lng":72.879}'
post support/ask "$customer" "{\"order_id\":\"$oid\",\"question\":\"Why is it late?\"}"
sleep 1
post "orders/$oid/status" "$rider" '{"status":"DELIVERED"}'
curl -fsS "$api/orders/$oid" -H "Authorization: Bearer $customer"
```

SSE sends `data:` JSON snapshots with id, status, rider_id, location (lat, lng, at in Unix milliseconds) and eta_seconds. Reconnect for the latest state. A browser can use streaming fetch with the Bearer header. Tracking closes on terminal status or token expiry. ETA uses approximate straight-line distance via pickup until collected, then direct to dropoff at 20 km/h. Missing or stale positions yield null location and ETA. No road, traffic or preparation model is implied.

## Roles and failure responses

| Action | Who can do it |
| --- | --- |
| Read or ask about an order | Owning customer, its restaurant, assigned rider, admin |
| Subscribe to tracking | Owning customer or admin |
| PLACED → ACCEPTED → READY | Owning restaurant, payment required |
| READY → PICKED_UP → DELIVERED | Assigned rider |
| Cancel with CANCELLED | Customer while PLACED, restaurant before pickup |
| Override actor for status | Admin, still bound by payment, assignment and transition checks |

Terminal orders cannot advance. Refunds are outside the mock. Only riders may change their own positions or answer their own offers. Use HS256 JWTs signed with JWT_SECRET, UUID sub, role (customer, restaurant, rider or admin) and numeric exp. Evaluation tokens are issued only for the first three roles. Provision admin tokens through a trusted issuer using these claims. No public admin signup.

API errors have the form `{"error":{"code":"payment_required"}}`. Expect 400 for invalid input, 401 for authentication, 403 for permissions, 404 for missing resources and 409 for state or concurrency conflicts.

## Walkthrough for a code review

1. **Start in src/server.ts.** A unique customer/key constraint arbitrates simultaneous creates. Webhook verification runs on the raw buffer before JSON middleware. The order lock, payment event insertion and paid flag share a transaction. Status changes lock the same order. READY commits a due time, so HTTP never waits for a rider search.
2. **Follow src/dispatch.ts.** Every 300 ms a scanner leases up to 250 due READY rows using SKIP LOCKED. A queue write lost after commit becomes eligible again in five seconds. BullMQ runs ten jobs concurrently per process. Duplicate jobs are safe. Workers recheck the locked order and existing pending offer. A partial unique index allows only one pending or accepted offer per order.
3. **Try to overbook.** Redis GEO returns nearby riders sorted by distance within RADIUS_KM (default 5). The database filters full riders. The decisive step is a conditional UPDATE of busy where busy < capacity. Concurrent updates serialize on the rider row and PostgreSQL rechecks the condition. Reservation and pending offer commit together. Acceptance consumes that same slot. Cancellation, expiry and delivery close the active offer and decrement busy in one transaction. A database check enforces the counter bounds.
4. **Accept late.** Both acceptance and expiry lock the order. Acceptance checks the exact offer, rider, pending state and PostgreSQL wall clock after acquiring the lock. Even if the scanner stalls, a late POST returns 409. Expiry commits the release before reserving another rider, avoiding two rider locks at once. Untried riders come first, then least recently tried. The timed-out rider cools down for 30 seconds. If nobody qualifies, retry after two seconds. An already accepted rider going offline requires ops intervention to avoid reassigning food already in transit.
5. **Scale writes.** At one ping every five seconds, 100 riders produce 20 pings/s. A Redis transaction updates GEO, writes a 60-second position and publishes a rider ID. No SQL write per ping. GEO members persist, so the worker checks live position keys before reserving. Tracking uses one Redis subscription per process, local listeners and five-second refreshes to recover missed notifications. For larger fleets, partition the index geographically, prune dormant members and measure SQL reads per subscriber. The current search reads all nearby candidates.
6. **Inspect support.** In src/intent.ts a small local Naive Bayes classifier chooses location or delay wording. In src/tracking.ts the support handler calls lookup (authorized SQL order), locate (fresh Redis point and ETA) and classify (operations stage). The same endpoint accepts `{"order_id":"<uuid>","question":"where is my order?"}` or “why is it late?”. Output includes status, answer, intent and delay_reason such as awaiting_payment, preparing, awaiting_rider or rider_offline. These are observed stages. There is no promised time or evidence of traffic, so support cannot confirm lateness or blame a cause. The classifier has a tiny English training set and no external LLM.

## Before publishing

- Keep the evaluation instance isolated. Set ENABLE_EVAL=true and WEBHOOK_SECRET=whsec_aiopen_r2_test there only. The example is local evaluation configuration. Outside evaluation disable the hook, replace test credentials, use a private JWT secret of at least 32 characters and connect a trusted issuer.
- Configure durable PostgreSQL, Redis with noeviction, TLS, proxy buffering off for SSE, request limits and monitoring for queue lag, unassigned READY age and stale riders. Run migrations once before scaling replicas. Test recovery under process failure and realistic peak traffic.
- The archive contains source only. If unpacking it, initialize Git locally and commit the reviewed files. After the brief unlocks and Rohit approves publication, create a new empty public GitHub repository named tomato-live, add its URL as origin and push main. Verify the public creation timestamp, docs URL and test hooks against the evaluation deployment. Do not publish .env.
