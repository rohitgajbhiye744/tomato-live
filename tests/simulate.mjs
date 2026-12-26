import assert from "node:assert/strict";
import {
  api,
  actors,
  ping,
  ready,
  offers,
  accept,
  status,
  sleep,
} from "./client.mjs";
const n = Number(process.argv[2] || 200);
const start = Date.now();
const near = { lat: 25 + Math.random() * 5, lng: 77 };
const {
  riders,
  restaurants: [k],
  customers: [c],
} = await actors(100, near);
async function parallel(list, fn) {
  for (let i = 0; i < list.length; i += 30)
    await Promise.all(list.slice(i, i + 30).map(fn));
}
async function move() {
  await parallel(riders, (r) =>
    ping(r, {
      lat: near.lat + Math.random() * 0.01,
      lng: near.lng + Math.random() * 0.01,
    }),
  );
}
await move();
const timer = setInterval(() => void move(), 5000);
const assigned = new Set();
try {
  const orders = [];
  await parallel(Array.from({ length: n }), async () =>
    orders.push(await ready(c, k)),
  );
  const ids = new Set(orders.map((o) => o.id));
  while (assigned.size < n) {
    assert.ok(Date.now() - start < 120000, "two minute deadline");
    const batch = [];
    await parallel(riders, async (r) => {
      const list = await offers(r);
      assert.ok(list.length <= r.capacity);
      for (const f of list) {
        assert.ok(ids.has(f.order_id));
        assert.ok(!assigned.has(f.order_id));
        assigned.add(f.order_id);
        batch.push({ r, f });
      }
    });
    await parallel(batch, async ({ r, f }) => {
      await accept(r, f);
      const o = await api("orders/" + f.order_id, c);
      assert.equal(o.rider_id, r.id);
    });
    // All accepted orders still occupy capacity until this phase.
    await parallel(batch, async ({ r, f }) => {
      const o = { id: f.order_id };
      await status(o, r, "PICKED_UP");
      await status(o, r, "DELIVERED");
    });
    console.log(
      assigned.size,
      "unique assignments after",
      Date.now() - start,
      "ms",
    );
    await sleep(350);
  }
  assert.ok(Date.now() - start < 120000);
} finally {
  clearInterval(timer);
}
