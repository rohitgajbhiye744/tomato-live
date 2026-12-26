import express, { Request, Response, ErrorRequestHandler } from "express";
import jwt from "jsonwebtoken";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  db,
  env,
  tx,
  locked,
  check,
  notify,
  release,
  Failure,
  point,
  uuid,
  ping,
} from "./core";
import { startDispatch, accept } from "./dispatch";
import { track, lookup, ask } from "./tracking";
import swagger from "swagger-ui-express";
import { spec } from "./docs";
const app = express();
app.set("json replacer", (key: string, value: unknown) =>
  ["idem", "due"].includes(key) ? undefined : value,
);
app.use("/docs", swagger.serve, swagger.setup(spec));
app.get("/openapi.json", (_, res) => res.json(spec));
app.get("/", (_, res) =>
  res.json({
    service: "Tomato Live",
    ok: true,
    health: "/health",
    docs: "/docs/",
    openapi: "/openapi.json",
  }),
);
app.get("/health", (_, res) => res.json({ ok: true }));
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json", inflate: false }),
  async (req, res) => {
    const match = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(
      req.get("X-Signature") || "",
    );
    check(
      match &&
        Buffer.isBuffer(req.body) &&
        Math.abs(Date.now() / 1000 - Number(match[1])) <= 300,
      401,
      "bad_signature",
    );
    const digest = createHmac("sha256", env.WEBHOOK_SECRET)
      .update(match[1] + ".")
      .update(req.body)
      .digest();
    check(
      timingSafeEqual(digest, Buffer.from(match[2], "hex")),
      401,
      "bad_signature",
    );
    const { id, data } = z
      .object({
        id: z.string().min(1).max(200),
        type: z.literal("payment.succeeded"),
        data: z.object({ order_id: uuid, amount: z.number().int().positive() }),
      })
      .parse(JSON.parse(req.body.toString()));
    await tx(async (c) => {
      const o = await locked(c, data.order_id);
      check(o.total === data.amount, 409, "amount_mismatch");
      const inserted = await c.query(
        "INSERT INTO payments VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        [id, o.id, o.total],
      );
      if (!inserted.rowCount) {
        check(
          (
            await c.query(
              "SELECT 1 FROM payments WHERE id=$1 AND order_id=$2",
              [id, o.id],
            )
          ).rowCount,
        );
        return;
      }
      check(o.status !== "CANCELLED");
      await c.query("UPDATE orders SET paid=true WHERE id=$1", [o.id]);
    });
    notify(data.order_id);
    res.json({ received: true });
  },
);
app.use(express.json({ limit: "32kb" }));
const count = z.number().int().min(0).max(500);
if (env.ENABLE_EVAL === "true")
  app.post("/api/eval/actors", async (req, res) => {
    const b = z
      .object({
        riders: count,
        restaurants: count,
        customers: count,
        near: point,
        rider_capacity: z.number().int().min(1).max(10).default(2),
      })
      .parse(req.body);
    const result: Record<
      string,
      { id: string; token: string; capacity?: number }[]
    > = {};
    for (const role of ["rider", "restaurant", "customer"] as const) {
      const key = `${role}s` as const;
      const { rows } = await db.query(
        "INSERT INTO actors(role,lat,lng,capacity) SELECT $1,$2,$3,$4 FROM generate_series(1,$5::int) RETURNING id",
        [role, b.near.lat, b.near.lng, b.rider_capacity, b[key]],
      );
      result[key] = rows.map(({ id }) => ({
        id,
        token: jwt.sign({ role }, env.JWT_SECRET, {
          subject: id,
          expiresIn: "24h",
        }),
        capacity: role === "rider" ? b.rider_capacity : undefined,
      }));
    }
    await Promise.all(result.riders.map((r) => ping(r.id, b.near)));
    res.json(result);
  });
app.use("/api", (req, res, next) => {
  try {
    const payload = jwt.verify(
      (req.get("authorization") || "").match(/^Bearer (.+)$/i)?.[1] || "",
      env.JWT_SECRET,
      { algorithms: ["HS256"] },
    );
    res.locals.user = z
      .object({
        sub: uuid,
        role: z.enum(["customer", "restaurant", "rider", "admin"]),
        exp: z.number(),
      })
      .parse(payload);
  } catch {
    return next(new Failure(401, "unauthorized"));
  }
  next();
});
function rider(req: Request, res: Response) {
  const { sub, role } = res.locals.user;
  check(
    role === "rider" && sub === uuid.parse(req.params.id),
    403,
    "forbidden",
  );
  return sub;
}
app.post("/api/riders/:id/location", async (req, res) => {
  await ping(rider(req, res), point.parse(req.body));
  res.json({ ok: true });
});
app.get("/api/riders/:id/offers", async (req, res) => {
  const { rows } = await db.query(
    "SELECT id AS offer_id,order_id FROM offers WHERE rider_id=$1 AND state='pending' AND expires_at>clock_timestamp() ORDER BY expires_at",
    [rider(req, res)],
  );
  res.json({ offers: rows });
});
app.post("/api/riders/:id/offers/:offerId/accept", async (req, res) => {
  res.json(await accept(rider(req, res), uuid.parse(req.params.offerId)));
});
app.post("/api/orders", async (req, res) => {
  const { sub, role } = res.locals.user;
  check(role === "customer", 403, "forbidden");
  const key = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .parse(req.get("Idempotency-Key"));
  const b = z
    .object({
      restaurant_id: uuid,
      total: z.number().int().positive().max(2147483647),
      dropoff: point.optional(),
    })
    .parse(req.body);
  const customer = (
    await db.query(
      "SELECT lat,lng FROM actors WHERE id=$1 AND role='customer'",
      [sub],
    )
  ).rows[0];
  check(customer, 403, "forbidden");
  const args = [sub, b.restaurant_id, b.total, b.dropoff ?? customer, key];
  const { rows } = await db.query(
    `INSERT INTO orders(customer_id,restaurant_id,total,dropoff,idem)
 SELECT $1,$2,$3,$4,$5 FROM actors WHERE id=$2 AND role='restaurant'
 ON CONFLICT(customer_id,idem) DO NOTHING RETURNING *`,
    args,
  );
  if (rows.length) {
    res.status(201).json(rows[0]);
    return;
  }
  const previous = (
    await db.query(
      "SELECT * FROM orders WHERE customer_id=$1 AND idem=$5 AND restaurant_id=$2 AND total=$3 AND dropoff=$4",
      args,
    )
  ).rows[0];
  if (!previous)
    check(
      (
        await db.query(
          "SELECT 1 FROM actors WHERE id=$1 AND role='restaurant'",
          [b.restaurant_id],
        )
      ).rowCount,
      404,
      "restaurant_missing",
    );
  check(previous, 409, "key_reused");
  res.json(previous);
});
app.post("/api/orders/:id/status", async (req, res) => {
  const { sub, role } = res.locals.user;
  const { status } = z
    .object({
      status: z.enum([
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ]),
    })
    .parse(req.body);
  const order = await tx(async (c) => {
    const o = await locked(c, uuid.parse(req.params.id));
    const cancel = status === "CANCELLED";
    const kitchen = ["ACCEPTED", "READY"].includes(status);
    const restaurant = role === "restaurant" && sub === o.restaurant_id;
    const customer = role === "customer" && sub === o.customer_id;
    const assigned = role === "rider" && sub === o.rider_id;
    check(
      role === "admin" ||
        (cancel ? restaurant || customer : kitchen ? restaurant : assigned),
      403,
      "forbidden",
    );
    if (cancel)
      check(
        (customer ? ["PLACED"] : ["PLACED", "ACCEPTED", "READY"]).includes(
          o.status,
        ),
        409,
        "cannot_cancel",
      );
    else {
      const next: Record<string, string> = {
        PLACED: "ACCEPTED",
        ACCEPTED: "READY",
        READY: "PICKED_UP",
        PICKED_UP: "DELIVERED",
      };
      check(next[o.status] === status, 409, "illegal_transition");
      check(o.paid, 409, "payment_required");
      check(kitchen || o.rider_id, 409, "unassigned");
    }
    if (cancel || status === "DELIVERED") await release(c, o.id);
    return (
      await c.query(
        "UPDATE orders SET status=$2,updated_at=now(),due=now() WHERE id=$1 RETURNING *",
        [o.id, status],
      )
    ).rows[0];
  });
  notify(order.id);
  res.json(order);
});
app.get("/api/orders/:id", async (req, res) => {
  res.json(await lookup(uuid.parse(req.params.id), res.locals.user));
});
app.get("/api/orders/:id/track", track);
app.post("/api/support/ask", ask);
app.use((_, res) => res.status(404).json({ error: { code: "not_found" } }));
const errors: ErrorRequestHandler = (e, _, res, next) => {
  if (res.headersSent) return next(e);
  if (e instanceof Failure)
    res.status(e.status).json({ error: { code: e.message } });
  else if (
    e instanceof z.ZodError ||
    e instanceof SyntaxError ||
    e.status === 413 ||
    e.status === 415
  )
    res.status(400).json({ error: { code: "invalid_input" } });
  else {
    console.error(e);
    res.status(500).json({ error: { code: "internal_error" } });
  }
};
app.use(errors);
startDispatch();
app.listen(Number(process.env.PORT || 3000), () =>
  console.log("Tomato Live listening"),
);
