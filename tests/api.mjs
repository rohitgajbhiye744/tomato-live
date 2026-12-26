import assert from "node:assert/strict";
import {
  api,
  base,
  actors,
  pay,
  status,
  accept,
  ping,
  ready,
  sleep,
  waitOffer,
  offers,
} from "./client.mjs";
assert.ok((await (await fetch(base + "/docs/")).text()).includes("Swagger UI"));
assert.equal(
  Object.keys((await (await fetch(base + "/openapi.json")).json()).paths)
    .length,
  10,
);
const silent = await actors(1, { lat: 40, lng: 70 }, 1);
const near = { lat: 15 + Math.random() * 5, lng: 72 };
const {
  riders: [a, b],
  restaurants: [k],
  customers: [c, x],
} = await actors(2, near, 1);
await ping(b, { ...near, lng: 72.01 });
const body = {
  restaurant_id: k.id,
  total: 100,
  dropoff: { ...near, lng: 72.02 },
};
const key = { "Idempotency-Key": "demo" };
await api("orders", null, body, 401);
await api("orders", c, body, 400);
const rows = await Promise.all(
  Array.from({ length: 10 }, () => api("orders", c, body, null, key)),
);
assert.equal(rows.filter((n) => n === 201).length, 1);
assert.equal(rows.filter((n) => n === 200).length, 9);
const o = await api("orders", c, body, 200, key);
await api("orders", c, { ...body, total: 300 }, 409, key);
const path = "orders/" + o.id;
await api(path, x, undefined, 403);
await api(path + "/track", x, undefined, 403);
await status(o, k, "ACCEPTED", 409);
await api("payments/webhook", null, {}, 401);
await pay(o, "wrong-" + o.id, 409, 10);
await Promise.all([pay(o, o.id), pay(o, o.id)]);
await status(o, c, "ACCEPTED", 403);
await status(o, k, "READY", 409);
await status(o, k, "ACCEPTED");
await status(o, k, "READY");
const f = await waitOffer(a);
assert.equal(f.order_id, o.id);
assert.equal((await offers(b)).length, 0);
console.log(
  "auth, idempotency, payments, transitions and nearest rider passed. Waiting for expiry",
);
await sleep(30500);
await accept(a, f, 409);
const second = await waitOffer(b);
assert.equal(second.order_id, o.id);
const results = await Promise.all(
  Array.from({ length: 20 }, () => accept(b, second, null)),
);
assert.equal(results.filter((n) => n === 200).length, 1);
assert.equal(results.filter((n) => n === 409).length, 19);
const stream = await fetch(base + "/api/" + path + "/track", {
  headers: { Authorization: "Bearer " + c.token },
  signal: AbortSignal.timeout(10000),
});
const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
assert.match((await reader.read()).value, /READY/);
await ping(b, { ...near, lng: 72.015 });
assert.match((await reader.read()).value, /72.015/);
await status(o, b, "PICKED_UP");
assert.match((await reader.read()).value, /PICKED_UP/);
const support = await api("support/ask", c, {
  question: "Why is it late?",
  order_id: o.id,
});
assert.equal(support.delay_reason, "in_transit");
assert.ok(support.eta_seconds > 0);
await status(o, b, "DELIVERED");
assert.match((await reader.read()).value, /DELIVERED/);
await reader.cancel();
const next = await ready(c, k);
await waitOffer(a);
await status(next, k, "CANCELLED");
assert.equal((await offers(a)).length, 0);
console.log(
  "expiry, reassignment, accept race, SSE, support and cancellation passed",
);
assert.equal(support.intent, "delay");
assert.equal(
  (
    await api("support/ask", c, {
      question: "where is my order?",
      order_id: o.id,
    })
  ).intent,
  "location",
);
await sleep(31000);
const sr = silent.riders[0],
  sk = silent.restaurants[0],
  sc = silent.customers[0];
const offlineOrder = await ready(sc, sk);
await sleep(3000);
assert.equal((await offers(sr)).length, 0);
await ping(sr, { lat: 40, lng: 70 });
assert.equal((await waitOffer(sr)).order_id, offlineOrder.id);
await status(offlineOrder, sk, "CANCELLED");
console.log("offline exclusion and redispatch after ping passed");
