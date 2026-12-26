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
export async function ask(req: Request, res: Response) {
  const b = z
    .object({ order_id: uuid, question: z.string().trim().min(1).max(500) })
    .parse(req.body);
  const o = await lookup(b.order_id, res.locals.user);
  const live = await locate(o);
  const reason = classify(o, live.location);
  const kind = intent(b.question);
  const late = kind === "delay";
  const eta =
    live.eta_seconds === null
      ? ""
      : ` Estimated delivery in ${Math.ceil(live.eta_seconds / 60)} min.`;
  const position = live.location
    ? ` Last rider position: ${live.location.lat}, ${live.location.lng}.`
    : "";
  res.json({
    order_id: o.id,
    status: o.status,
    delay_reason: reason,
    ...live,
    answer:
      `Order is ${o.status} (${reason.replaceAll("_", " ")}).${position}${eta}` +
      (late
        ? " No promised delivery time is recorded, so lateness cannot be confirmed."
        : ""),
    intent: kind,
    mode: "local-naive-bayes",
  });
}
