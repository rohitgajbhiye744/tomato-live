import { createHmac, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
export const base = process.env.BASE_URL || "http://127.0.0.1:3000";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function api(path, user, body, expected = 200, headers = {}) {
  const response = await fetch(base + "/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(user ? { Authorization: "Bearer " + user.token } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (expected === null) return response.status;
  assert.equal(response.status, expected, path + " " + JSON.stringify(data));
  return data;
}
export function actors(n, near, capacity = 2) {
  return api("eval/actors", null, {
    riders: n,
    restaurants: 1,
    customers: 2,
    near,
    rider_capacity: capacity,
  });
}
export function pay(
  order,
  id = randomUUID(),
  expected = 200,
  amount = order.total,
) {
  const body = {
    id,
    type: "payment.succeeded",
    data: { order_id: order.id, amount },
  };
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", process.env.WEBHOOK_SECRET)
    .update(t + "." + JSON.stringify(body))
    .digest("hex");
  return api("payments/webhook", null, body, expected, {
    "X-Signature": "t=" + t + ",v1=" + sig,
  });
}
export const status = (o, user, status, code) =>
  api("orders/" + o.id + "/status", user, { status }, code);
export const offers = async (r) =>
  (await api("riders/" + r.id + "/offers", r)).offers;
export const accept = (r, f, code) =>
  api("riders/" + r.id + "/offers/" + f.offer_id + "/accept", r, {}, code);
export const ping = (r, p) => api("riders/" + r.id + "/location", r, p);
export async function ready(c, k) {
  const o = await api("orders", c, { restaurant_id: k.id, total: 500 }, 201, {
    "Idempotency-Key": randomUUID(),
  });
  await pay(o);
  await status(o, k, "ACCEPTED");
  return status(o, k, "READY");
}
export async function waitOffer(r, ms = 6000) {
  const end = Date.now() + ms;
  do {
    const [f] = await offers(r);
    if (f) return f;
    await sleep(150);
  } while (Date.now() < end);
  throw Error("No offer for " + r.id);
}
