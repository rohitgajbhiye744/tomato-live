import { Pool, PoolClient } from "pg";
import Redis from "ioredis";
import { z } from "zod";
export const env = z
  .object({
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    JWT_SECRET: z.string().min(32),
    WEBHOOK_SECRET: z.string().min(1),
    RADIUS_KM: z.coerce.number().positive().default(5),
    ENABLE_EVAL: z.enum(["true", "false"]).default("false"),
  })
  .parse(process.env);
export const db = new Pool({ connectionString: env.DATABASE_URL, max: 30 });
export const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
export type Client = PoolClient;
export async function tx<T>(fn: (c: Client) => Promise<T>) {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
export class Failure extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function check(
  ok: unknown,
  status = 409,
  message = "conflict",
): asserts ok {
  if (!ok) throw new Failure(status, message);
}
export const uuid = z.string().uuid();
export const point = z.object({
  lat: z.number().min(-85).max(85),
  lng: z.number().min(-180).max(180),
});
export type Point = z.infer<typeof point>;
export async function ping(id: string, p: Point) {
  const result = await redis
    .multi()
    .geoadd("geo", p.lng, p.lat, id)
    .set("pos:" + id, JSON.stringify({ ...p, at: Date.now() }), "EX", 60)
    .publish("updates", id)
    .exec();
  if (!result || result.some(([error]) => error)) throw Error("ping failed");
}
export async function locked(c: Client, id: string) {
  const o = (await c.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [id]))
    .rows[0];
  check(o, 404, "order_missing");
  return o;
}
export function notify(id: string) {
  void redis.publish("updates", id).catch(console.error);
}
export async function release(c: Client, id: string, expired = false) {
  const { rows } = await c.query(
    `UPDATE offers SET state=$2 WHERE order_id=$1 AND state IN ('pending','accepted')
 AND ($2='closed' OR (state='pending' AND expires_at<=clock_timestamp())) RETURNING rider_id`,
    [id, expired ? "expired" : "closed"],
  );
  if (rows.length)
    await c.query("UPDATE actors SET busy=busy-1 WHERE id=$1", [
      rows[0].rider_id,
    ]);
}
