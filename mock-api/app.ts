/**
 * In-memory stand-in for the Parcel API. It implements the behaviour a client
 * has to cope with (authentication, cursors, field errors, idempotency, rate
 * limits), not a full order system.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import * as z from "zod";
import { Address, deliveryStatus, orderStatus, refundReason, type Order, type Refund } from "../src/api/schemas.js";
import { CATALOG, createDatabase, type Database } from "./seed.js";

export const DEFAULT_API_KEY = "demo-key-not-a-secret";
const MAX_BODY_BYTES = 100_000;

export interface MockApiOptions {
  apiKey?: string;
  host?: string;
  /** 0 picks a free port. */
  port?: number;
  /** Requests allowed per window. */
  rateLimit?: { max: number; windowMs: number };
}

interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fieldErrors: { field: string; message: string }[] = [],
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found.`);
const invalid = (fieldErrors: { field: string; message: string }[]) =>
  new HttpError(422, "validation_failed", "Some fields are invalid.", fieldErrors);

const Paging = { limit: z.coerce.number().int().min(1).max(100).default(20), cursor: z.string().optional() };
const OrdersQuery = z.object({
  ...Paging,
  status: orderStatus.optional(),
  customer_email: z.string().optional(),
  created_after: z.iso.datetime().optional(),
  created_before: z.iso.datetime().optional(),
});
const DeliveriesQuery = z.object({ ...Paging, status: deliveryStatus.optional(), order_id: z.string().optional() });
const NewOrder = z.object({
  customer: z.object({ name: z.string().min(1), email: z.email() }),
  items: z.array(z.object({ sku: z.string(), quantity: z.number().int().min(1) })).min(1),
  delivery_address: Address,
});
const Cancellation = z.object({ reason: z.string().min(1) });
const NewRefund = z.object({
  payment_id: z.string(),
  amount_cents: z.number().int().positive(),
  reason: refundReason,
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw invalid(result.error.issues.map((i) => ({ field: i.path.join(".") || "body", message: i.message })));
}

/**
 * Newest first. The cursor names the last item served, not an offset, so rows
 * inserted between two calls neither repeat nor hide results.
 */
function paginate<T extends { id: string; created_at: string }>(rows: T[], limit: number, cursor?: string) {
  const key = (row: T) => `${row.created_at}|${row.id}`;
  const sorted = [...rows].sort((a, b) => (key(a) < key(b) ? 1 : -1));

  let start = 0;
  if (cursor !== undefined) {
    const last = Buffer.from(cursor, "base64url").toString();
    if (!/^\d{4}-.+\|\w+$/.test(last)) throw invalid([{ field: "cursor", message: "Unknown or malformed cursor" }]);
    start = sorted.findIndex((row) => key(row) < last);
    if (start === -1) start = sorted.length;
  }
  const data = sorted.slice(start, start + limit);
  const lastRow = data.at(-1);
  const hasMore = start + limit < sorted.length;
  return { data, next_cursor: hasMore && lastRow ? Buffer.from(key(lastRow)).toString("base64url") : null };
}

function createHandlers(db: Database) {
  let nextId = 2001;
  const now = () => new Date().toISOString();

  return {
    listOrders(query: unknown) {
      const q = parse(OrdersQuery, query);
      const rows = db.orders.filter(
        (order) =>
          (!q.status || order.status === q.status) &&
          (!q.customer_email || order.customer.email === q.customer_email.toLowerCase()) &&
          (!q.created_after || Date.parse(order.created_at) >= Date.parse(q.created_after)) &&
          (!q.created_before || Date.parse(order.created_at) < Date.parse(q.created_before)),
      );
      return paginate(rows, q.limit, q.cursor);
    },

    getOrder(id: string): Order {
      const order = db.orders.find((row) => row.id === id);
      if (!order) throw notFound(`Order ${id}`);
      return order;
    },

    createOrder(body: unknown): Order {
      const input = parse(NewOrder, body);
      const unknownSkus = input.items.flatMap(({ sku }, index) =>
        Object.hasOwn(CATALOG, sku)
          ? []
          : [{ field: `items.${index}.sku`, message: `Unknown SKU. Available: ${Object.keys(CATALOG).join(", ")}` }],
      );
      if (unknownSkus.length) throw invalid(unknownSkus);

      const n = nextId++;
      const items = input.items.map((item) => ({ ...item, ...CATALOG[item.sku]! }));
      const total = items.reduce((sum, item) => sum + item.unit_price_cents * item.quantity, 0);
      const created_at = now();
      const order: Order = {
        id: `ord_${n}`,
        status: "pending",
        customer: { ...input.customer, email: input.customer.email.toLowerCase() },
        items,
        total_cents: total,
        currency: "USD",
        delivery_address: input.delivery_address,
        payment_id: `pay_${n}`,
        delivery_id: null,
        cancellation_reason: null,
        created_at,
      };
      db.orders.push(order);
      db.payments.push({
        id: order.payment_id,
        order_id: order.id,
        status: "authorized",
        amount_cents: total,
        refundable_cents: 0,
        currency: "USD",
        refunds: [],
        created_at,
      });
      return order;
    },

    cancelOrder(id: string, body: unknown): Order {
      const { reason } = parse(Cancellation, body);
      const order = this.getOrder(id);
      if (order.status === "cancelled") return order;
      if (order.status !== "pending" && order.status !== "confirmed") {
        throw new HttpError(409, "order_not_cancellable", `Order ${id} is ${order.status} and cannot be cancelled.`);
      }
      order.status = "cancelled";
      order.cancellation_reason = reason;
      const payment = this.getPayment(order.payment_id);
      if (payment.status === "authorized") payment.status = "voided";
      const delivery = db.deliveries.find((row) => row.id === order.delivery_id);
      if (delivery) {
        delivery.status = "cancelled";
        delivery.events.push({
          status: "cancelled",
          description: "Delivery cancelled",
          location: "Portland, US",
          occurred_at: now(),
        });
      }
      return order;
    },

    listDeliveries(query: unknown) {
      const q = parse(DeliveriesQuery, query);
      const rows = db.deliveries.filter(
        (delivery) => (!q.status || delivery.status === q.status) && (!q.order_id || delivery.order_id === q.order_id),
      );
      const page = paginate(rows, q.limit, q.cursor);
      return { ...page, data: page.data.map(({ events: _events, ...delivery }) => delivery) };
    },

    getTracking(id: string) {
      const delivery = db.deliveries.find((row) => row.id === id);
      if (!delivery) throw notFound(`Delivery ${id}`);
      const { tracking_code, status, estimated_delivery_at, events } = delivery;
      return { delivery_id: id, tracking_code, status, estimated_delivery_at, events };
    },

    getPayment(id: string) {
      const payment = db.payments.find((row) => row.id === id);
      if (!payment) throw notFound(`Payment ${id}`);
      return payment;
    },

    createRefund(body: unknown): Refund {
      const input = parse(NewRefund, body);
      const payment = this.getPayment(input.payment_id);
      if (payment.status !== "captured" && payment.status !== "partially_refunded") {
        throw new HttpError(409, "payment_not_refundable", `Payment ${payment.id} is ${payment.status}.`);
      }
      if (input.amount_cents > payment.refundable_cents) {
        throw invalid([{ field: "amount_cents", message: `Must be at most ${payment.refundable_cents}` }]);
      }
      const refund: Refund = { id: `ref_${nextId++}`, ...input, created_at: now() };
      payment.refunds.push(refund);
      payment.refundable_cents -= input.amount_cents;
      payment.status = payment.refundable_cents === 0 ? "refunded" : "partially_refunded";
      return refund;
    },
  };
}

function createRateLimiter({ max, windowMs }: { max: number; windowMs: number }) {
  let windowStart = 0;
  let count = 0;
  return () => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      count = 0;
    }
    if (++count > max) {
      const seconds = Math.ceil((windowStart + windowMs - now) / 1000);
      throw new HttpError(429, "rate_limited", "Too many requests.", [], { "retry-after": String(seconds) });
    }
  };
}

async function readJson(req: IncomingMessage): Promise<{ raw: string; json: unknown }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large", "Request body is too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString();
  try {
    return { raw, json: JSON.parse(raw) };
  } catch {
    throw new HttpError(400, "malformed_json", "The request body is not valid JSON.");
  }
}

export interface MockApi {
  /** Base URL to give to the client, including /v1. */
  url: string;
  db: Database;
  close(): Promise<void>;
}

export async function startMockApi(options: MockApiOptions = {}): Promise<MockApi> {
  const { apiKey = DEFAULT_API_KEY, host = "127.0.0.1", port = 0 } = options;
  const db = createDatabase();
  const handlers = createHandlers(db);
  const checkRateLimit = createRateLimiter(options.rateLimit ?? { max: 100, windowMs: 10_000 });
  const completed = new Map<string, { raw: string; reply: Reply }>();
  let requestCount = 0;

  async function route(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") return { status: 200, body: { status: "ok" } };
    if (req.headers["x-api-key"] !== apiKey) {
      throw new HttpError(401, "unauthorized", "Missing or invalid X-Api-Key header.");
    }
    checkRateLimit();

    const [version, resource, id, action, ...rest] = url.pathname.split("/").slice(1);
    if (version !== "v1" || rest.length) throw notFound("Route");
    const endpoint = `${req.method} ${[resource, id && ":id", action].filter(Boolean).join("/")}`;
    const query = Object.fromEntries(url.searchParams);
    const ok = (body: unknown): Reply => ({ status: 200, body });

    switch (endpoint) {
      case "GET orders":
        return ok(handlers.listOrders(query));
      case "GET orders/:id":
        return ok(handlers.getOrder(id!));
      case "GET deliveries":
        return ok(handlers.listDeliveries(query));
      case "GET deliveries/:id/tracking":
        return ok(handlers.getTracking(id!));
      case "GET payments/:id":
        return ok(handlers.getPayment(id!));
      case "POST orders":
        return idempotent(req, url.pathname, (body) => ({ status: 201, body: handlers.createOrder(body) }));
      case "POST orders/:id/cancel":
        return idempotent(req, url.pathname, (body) => ok(handlers.cancelOrder(id!, body)));
      case "POST refunds":
        return idempotent(req, url.pathname, (body) => ({ status: 201, body: handlers.createRefund(body) }));
      default:
        throw notFound("Route");
    }
  }

  /** Runs a write once per Idempotency-Key and replays the stored reply after that. */
  async function idempotent(req: IncomingMessage, path: string, run: (body: unknown) => Reply): Promise<Reply> {
    const { raw, json } = await readJson(req);
    const header = req.headers["idempotency-key"];
    if (typeof header !== "string") return run(json);

    const key = `${path} ${header}`;
    const previous = completed.get(key);
    if (previous) {
      if (previous.raw !== raw) {
        throw new HttpError(409, "idempotency_key_reused", "Idempotency-Key was already used with a different body.");
      }
      return { ...previous.reply, headers: { "idempotency-replayed": "true" } };
    }
    // Failed writes throw here and are not stored, so they can be corrected and sent again.
    const reply = run(json);
    completed.set(key, { raw, reply: structuredClone(reply) });
    return reply;
  }

  const server: Server = createServer(async (req, res) => {
    let reply: Reply;
    try {
      reply = await route(req);
    } catch (error) {
      const e = error instanceof HttpError ? error : new HttpError(500, "internal", "Internal error.");
      reply = {
        status: e.status,
        body: { error: { code: e.code, message: e.message, field_errors: e.fieldErrors } },
        headers: e.headers,
      };
    }
    res.writeHead(reply.status, {
      "content-type": "application/json",
      "x-request-id": `req_${++requestCount}`,
      ...reply.headers,
    });
    res.end(JSON.stringify(reply.body));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    url: `http://${host}:${actualPort}/v1`,
    db,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
