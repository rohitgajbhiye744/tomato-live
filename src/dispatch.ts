import { Queue, Worker } from "bullmq";
import { db, env, redis, tx, locked, check, notify, release } from "./core";

async function dispatch(id: string) {
  // Commit releases separately to avoid holding two different rider locks.
  await tx(async (c) => {
    const o = await locked(c, id);
    if (o.status === "READY" && !o.rider_id) await release(c, id, true);
  });
  await tx(async (c) => {
    const o = await locked(c, id);
    if (o.status !== "READY" || o.rider_id) return;
    if (
      (
        await c.query(
          "SELECT 1 FROM offers WHERE order_id=$1 AND state='pending'",
          [id],
        )
      ).rowCount
    )
      return;
    const r = (
      await c.query("SELECT * FROM actors WHERE id=$1", [o.restaurant_id])
    ).rows[0];
    const ids = (await redis.georadius(
      "geo",
      r.lng,
      r.lat,
      env.RADIUS_KM,
      "km",
      "ASC",
    )) as string[];
    if (ids.length) {
      const positions = await redis.mget(...ids.map((i) => "pos:" + i));
      const online = ids.filter((_, i) => positions[i]);
      const candidates = await c.query(
        `SELECT a.id FROM unnest($1::uuid[]) WITH ORDINALITY n(id,rank)
 JOIN actors a USING(id)
 WHERE busy<capacity AND role='rider'
 AND NOT EXISTS(SELECT FROM offers WHERE order_id=$2 AND rider_id=a.id AND expires_at>now()-interval '30 seconds')
 ORDER BY (SELECT max(expires_at) FROM offers WHERE order_id=$2 AND rider_id=a.id) NULLS FIRST,n.rank`,
        [online, id],
      );
      for (const { id: rider } of candidates.rows) {
        if (!(await redis.exists("pos:" + rider))) continue;
        // Postgres rechecks busy after waiting for any concurrent update.
        if (
          !(
            await c.query(
              "UPDATE actors SET busy=busy+1 WHERE id=$1 AND busy<capacity",
              [rider],
            )
          ).rowCount
        )
          continue;
        await c.query("INSERT INTO offers(order_id,rider_id) VALUES($1,$2)", [
          id,
          rider,
        ]);
        await c.query(
          `UPDATE orders SET due=(SELECT expires_at FROM offers WHERE order_id=$1 AND state='pending') WHERE id=$1`,
          [id],
        );
        return;
      }
    }
    await c.query(
      "UPDATE orders SET due=now()+interval '2 seconds' WHERE id=$1",
      [id],
    );
  });
}
export async function accept(rider: string, offer: string) {
  const result = await tx(async (c) => {
    const f = (
      await c.query("SELECT * FROM offers WHERE id=$1 AND rider_id=$2", [
        offer,
        rider,
      ])
    ).rows[0];
    check(f, 404, "offer_missing");
    const o = await locked(c, f.order_id);
    check(
      o.status === "READY" &&
        !o.rider_id &&
        (await redis.exists("pos:" + rider)),
      409,
      "unavailable",
    );
    check(
      (
        await c.query(
          "UPDATE offers SET state='accepted' WHERE id=$1 AND state='pending' AND expires_at>clock_timestamp()",
          [offer],
        )
      ).rowCount,
      409,
      "offer_inactive",
    );
    await c.query(
      "UPDATE orders SET rider_id=$2,updated_at=now() WHERE id=$1",
      [o.id, rider],
    );
    return { order_id: o.id, rider_id: rider };
  });
  notify(result.order_id);
  return result;
}
export function startDispatch() {
  const connection = { url: env.REDIS_URL };
  const q = new Queue("dispatch", { connection });
  const w = new Worker("dispatch", (job) => dispatch(job.data.id), {
    connection,
    concurrency: 10,
  });
  w.on("failed", (_, e) => console.error(e));
  w.on("error", console.error);
  q.on("error", console.error);
  // READY rows are a durable work list. Lost jobs become eligible again.
  async function scan() {
    try {
      const { rows } =
        await db.query(`UPDATE orders SET due=now()+interval '5 seconds' WHERE id IN
 (SELECT id FROM orders WHERE status='READY' AND rider_id IS NULL AND due<=now() ORDER BY due LIMIT 250 FOR UPDATE SKIP LOCKED) RETURNING id`);
      if (rows.length)
        await q.addBulk(
          rows.map((data) => ({
            name: "offer",
            data,
            opts: { removeOnComplete: true, removeOnFail: 100 },
          })),
        );
    } catch (e) {
      console.error(e);
    } finally {
      setTimeout(scan, 300);
    }
  }
  void scan();
}
