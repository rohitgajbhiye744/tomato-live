import { intent } from "./intent";
import { Request, Response } from "express";
import { z } from "zod";
import { EventEmitter } from "node:events";
import { db, redis, uuid, Point, check } from "./core";
type User = { role: string; sub: string; exp: number };
export async function lookup(id: string, u: User) {
  const o = (
    await db.query(
      "SELECT o.*,a.lat,a.lng FROM orders o JOIN actors a ON a.id=o.restaurant_id WHERE o.id=$1",
      [id],
    )
  ).rows[0];
  check(o, 404, "order_missing");
  check(u.role === "admin" || o[u.role + "_id"] === u.sub, 403, "forbidden");
  const { idem, lat, lng, due, ...order } = o;
  return { ...order, pickup: { lat, lng } };
}
function km(a: Point, b: Point) {
  const rad = Math.PI / 180;
  return (
    6371 *
    Math.hypot(
      (a.lat - b.lat) * rad,
      (a.lng - b.lng) * rad * Math.cos((rad * (a.lat + b.lat)) / 2),
    )
  );
}
async function locate(o: any) {
  const active = o.rider_id && ["READY", "PICKED_UP"].includes(o.status);
  const location = active
    ? JSON.parse((await redis.get("pos:" + o.rider_id)) ?? "null")
    : null;
  const distance = location
    ? o.status === "READY"
      ? km(location, o.pickup) + km(o.pickup, o.dropoff)
      : km(location, o.dropoff)
    : null;
  return {
    location,
    eta_seconds: distance === null ? null : Math.ceil(distance * 180),
  };
}
const events = new EventEmitter().setMaxListeners(0);
const sub = redis.duplicate();
sub.on("message", (_, key) => events.emit(key));
void sub.subscribe("updates").catch(console.error);
export async function track(req: Request, res: Response) {
  const id = uuid.parse(req.params.id),
    u = res.locals.user;
  check(["customer", "admin"].includes(u.role), 403, "forbidden");
  await lookup(id, u);
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  let rider = "",
    running = false,
    dirty = false;
  async function send() {
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      do {
        dirty = false;
        if (Date.now() >= u.exp * 1000) return res.end();
        const o = await lookup(id, u);
        if (res.destroyed || res.writableEnded) return;
        if (o.rider_id && rider !== o.rider_id) {
          rider = o.rider_id;
          events.on(rider, send);
        }
        const data = {
          id,
          status: o.status,
          rider_id: o.rider_id,
          ...(await locate(o)),
        };
        if (
          !res.write("data: " + JSON.stringify(data) + "\n\n") ||
          ["DELIVERED", "CANCELLED"].includes(o.status)
        )
          return res.end();
      } while (dirty);
    } catch {
      res.end();
    } finally {
      running = false;
    }
  }
  const timer = setInterval(send, 5000);
  events.on(id, send);
  res.once("close", () => {
    clearInterval(timer);
    events.off(id, send);
    events.off(rider, send);
  });
  void send();
}
function classify(o: any, location: Point | null) {
  switch (o.status) {
    case "PLACED":
      return o.paid ? "awaiting_restaurant" : "awaiting_payment";
    case "ACCEPTED":
      return "preparing";
    case "READY":
      if (!o.rider_id) return "awaiting_rider";
    case "PICKED_UP":
      return !location
        ? "rider_offline"
        : o.status === "READY"
          ? "awaiting_pickup"
          : "in_transit";
    default:
      return "closed";
  }
}
const questionSchema = z.strictObject({
  order_id: uuid,
  question: z.string().trim().min(1).max(500),
});
const callSchema = z.strictObject({
  name: z.enum(["get_tracking", "diagnose_delay"]),
  arguments: z.strictObject({ order_id: uuid }),
});

// The classifier selects a read-only capability. Neither user identity nor
// SQL is accepted from the model. Reuse the tracking authorization check.
async function executeTool(raw: unknown, user: User, requestedId: string) {
  const call = callSchema.parse(raw);
  check(call.arguments.order_id === requestedId, 403, "forbidden");
  const order = await lookup(call.arguments.order_id, user);
  const live = await locate(order);
  let reason = classify(order, live.location);
  let evidence = "";
  if (call.name === "diagnose_delay" && reason === "awaiting_rider") {
    const {
      rows: [offers],
    } = await db.query(
      `SELECT count(*) FILTER(WHERE state='expired' OR
      (state='pending' AND expires_at<=clock_timestamp()))::int AS expired,
      bool_or(state='pending' AND expires_at>clock_timestamp()) AS pending
     FROM offers WHERE order_id=$1`,
      [order.id],
    );
    if (offers.pending) reason = "awaiting_offer_response";
    else if (offers.expired > 0) reason = "offer_timeout";
    evidence = ` Expired offers: ${offers.expired}.`;
  }
  return { call, order, live, reason, evidence };
}

// Atomic fixed window scoped to support only. Other endpoints have no quota.
async function limitSupport(user: User, res: Response) {
  const [count, ttl] = (await redis.eval(
    `local n=redis.call('INCR',KEYS[1])
   if n==1 then redis.call('EXPIRE',KEYS[1],60) end
   return {n,redis.call('TTL',KEYS[1])}`,
    1,
    "support-rate:" + user.sub,
  )) as [number, number];
  if (count > 120) res.set("Retry-After", String(Math.max(ttl, 1)));
  check(count <= 120, 429, "rate_limited");
}

export async function ask(req: Request, res: Response) {
  const input = questionSchema.parse(req.body);
  const user: User = res.locals.user;
  await limitSupport(user, res);
  const kind = intent(input.question);
  const plan = {
    name: kind === "delay" ? "diagnose_delay" : "get_tracking",
    arguments: { order_id: input.order_id },
  };
  const { call, order, live, reason, evidence } = await executeTool(
    plan,
    user,
    input.order_id,
  );
  const eta =
    live.eta_seconds === null
      ? ""
      : ` Estimated delivery in ${Math.ceil(live.eta_seconds / 60)} min.`;
  const position = live.location
    ? ` Last rider position: ${live.location.lat}, ${live.location.lng}.`
    : "";
  const caveat =
    kind === "delay"
      ? " No promised delivery time is recorded, so lateness cannot be confirmed."
      : "";
  res.json({
    order_id: order.id,
    status: order.status,
    delay_reason: reason,
    ...live,
    answer: `Order is ${order.status} (${reason.replaceAll("_", " ")}).${position}${eta}${evidence}${caveat}`,
    intent: kind,
    mode: "local-naive-bayes",
    tool_calls: [call],
  });
}
