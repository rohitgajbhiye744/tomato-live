const id = { type: "string", format: "uuid" },
  str = { type: "string" },
  num = { type: "integer" },
  coord = { type: "number" };
function obj(
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) {
  return {
    type: "object",
    properties,
    required: required.length ? required : undefined,
  };
}
const point = obj({ lat: coord, lng: coord });
const paths: Record<string, unknown> = {};
const order = obj({ id, status: str, total: num, paid: { type: "boolean" } });
const list = (items: unknown) => ({ type: "array", items });
const actor = obj({ id, token: str });
function route(
  path: string,
  summary: string,
  body?: unknown,
  response: unknown = { type: "object" },
  header?: string,
) {
  const method = body !== undefined ? "post" : "get";
  const parameters: unknown[] = Array.from(
    path.matchAll(/\{(\w+)\}/g),
    (m) => ({ name: m[1], in: "path", required: true, schema: id }),
  );
  if (header)
    parameters.push({
      name: header,
      in: "header",
      required: true,
      schema: str,
    });
  const success = {
    description: "Success",
    content: {
      [path.endsWith("/track") ? "text/event-stream" : "application/json"]: {
        schema: response,
      },
    },
  };
  paths["/api/" + path] = {
    [method]: {
      summary,
      parameters,
      security: ["eval/actors", "payments/webhook"].includes(path)
        ? []
        : [{ jwt: [] }],
      requestBody: body
        ? { required: true, content: { "application/json": { schema: body } } }
        : undefined,
      responses: {
        200: success,
        ...(path === "orders" ? { 201: success } : {}),
        default: {
          description: "Invalid input, authorization or conflicting state",
          content: {
            "application/json": { schema: obj({ error: obj({ code: str }) }) },
          },
        },
      },
    },
  };
}
route(
  "eval/actors",
  "Create test identities when enabled",
  obj({
    riders: num,
    restaurants: num,
    customers: num,
    near: point,
    rider_capacity: num,
  }),
  obj({
    riders: list(obj({ id, token: str, capacity: num })),
    restaurants: list(actor),
    customers: list(actor),
  }),
);
route(
  "orders",
  "Customer · positive integer minor units",
  obj({ restaurant_id: id, total: num, dropoff: point }, [
    "restaurant_id",
    "total",
  ]),
  order,
  "Idempotency-Key",
);
route("orders/{id}", "Read own order", undefined, order);
route(
  "orders/{id}/status",
  "Advance or cancel",
  obj({
    status: {
      type: "string",
      enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
    },
  }),
  order,
);
route(
  "orders/{id}/track",
  "Customer · SSE snapshots (use curl -N)",
  undefined,
  str,
);
route("riders/{id}/location", "Rider · refresh for 60s", point);
route(
  "riders/{id}/offers",
  "Rider · pending offers",
  undefined,
  obj({ offers: list(obj({ offer_id: id, order_id: id })) }),
);
route(
  "riders/{id}/offers/{offerId}/accept",
  "Rider · accept before 30s",
  null,
  obj({ order_id: id, rider_id: id }),
);
route(
  "payments/webhook",
  "HMAC over timestamp dot raw JSON",
  obj({
    id: str,
    type: { type: "string", enum: ["payment.succeeded"] },
    data: obj({ order_id: id, amount: num }),
  }),
  obj({ received: { type: "boolean" } }),
  "X-Signature",
);
route(
  "support/ask",
  "Read tracking or diagnose delay. 120 calls per actor per 60 seconds, then 429 with Retry-After.",
  obj({ question: str, order_id: id }),
  obj({
    order_id: id,
    answer: str,
    status: str,
    delay_reason: str,
    intent: str,
    mode: str,
    tool_calls: list(
      obj({
        name: { type: "string", enum: ["get_tracking", "diagnose_delay"] },
        arguments: obj({ order_id: id }),
      }),
    ),
    eta_seconds: { type: "integer", nullable: true },
    location: { ...point, nullable: true },
  }),
);
export const spec = {
  openapi: "3.0.3",
  info: { title: "Tomato Live", version: "1.0.0" },
  paths,
  components: {
    securitySchemes: {
      jwt: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    },
  },
};
