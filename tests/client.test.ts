import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMockApi, type MockApi, type MockApiOptions } from "../mock-api/app.js";
import { retryDelay } from "../src/api/client.js";
import { ParcelApiError, parseRetryAfter } from "../src/api/errors.js";
import { createTestClient, fakeFetch, json, newOrder } from "./helpers.js";

const emptyPage = { data: [], next_cursor: null };

describe("against the mock API", () => {
  let api: MockApi;
  const start = async (options?: MockApiOptions) => (api = await startMockApi(options));
  beforeEach(() => start());
  afterEach(() => api.close());

  it("walks every page exactly once, newest first", async () => {
    const { client } = createTestClient({ baseUrl: api.url });
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await client.listOrders({ limit: 5, cursor });
      ids.push(...page.data.map((order) => order.id));
      cursor = page.next_cursor ?? undefined;
      pages++;
    } while (cursor);

    expect(pages).toBe(3);
    expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => `ord_${1012 - i}`));
  });

  it("does not repeat or skip items when an order is created between pages", async () => {
    const { client } = createTestClient({ baseUrl: api.url });
    const first = await client.listOrders({ limit: 5 });
    await client.createOrder(newOrder, "between-pages");
    const second = await client.listOrders({ limit: 5, cursor: first.next_cursor! });

    expect(first.data.at(-1)?.id).toBe("ord_1008");
    expect(second.data[0]?.id).toBe("ord_1007");
  });

  it("combines filters", async () => {
    const { client } = createTestClient({ baseUrl: api.url });
    const page = await client.listOrders({
      customer_email: "avery.stone@example.com",
      status: "delivered",
      created_after: "2026-01-10T00:00:00Z",
    });
    expect(page.data.map((order) => order.id)).toEqual(["ord_1004"]);
  });

  it("creates one order when the first response is lost and the call is retried", async () => {
    let calls = 0;
    const { client } = createTestClient({
      baseUrl: api.url,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        await response.clone().text();
        if (++calls === 1) throw new TypeError("connection reset"); // The API already did the work.
        return response;
      },
    });
    const before = api.db.orders.length;
    const order = await client.createOrder(newOrder, "lost-response");

    expect(calls).toBe(2);
    expect(api.db.orders.length).toBe(before + 1);
    expect(order).toMatchObject({ status: "pending", total_cents: 2500 });
  });

  it("rejects an idempotency key reused with different arguments", async () => {
    const { client } = createTestClient({ baseUrl: api.url });
    const refund = { payment_id: "pay_1001", amount_cents: 500, reason: "damaged" as const };
    const first = await client.createRefund(refund, "refund-key-1");
    expect(await client.createRefund(refund, "refund-key-1")).toEqual(first);

    await expect(client.createRefund({ ...refund, amount_cents: 900 }, "refund-key-1")).rejects.toMatchObject({
      kind: "conflict",
      details: { code: "idempotency_key_reused" },
    });
    expect((await client.getPayment("pay_1001")).refundable_cents).toBe(2000);
  });

  it("reports field errors from a 422", async () => {
    const { client } = createTestClient({ baseUrl: api.url });
    const bad = { ...newOrder, items: [{ sku: "NOPE", quantity: 1 }] };
    await expect(client.createOrder(bad, "bad-sku-key")).rejects.toMatchObject({
      kind: "validation",
      details: { status: 422, fieldErrors: [{ field: "items.0.sku", message: expect.stringContaining("BOX-S") }] },
    });
  });

  it("maps a wrong API key to unauthorized, without retrying or leaking the key", async () => {
    const apiKey = "wrong-key-that-must-stay-private";
    const { client, waits, logs } = createTestClient({ baseUrl: api.url, apiKey });
    const error = await client.getOrder("ord_1001").catch((e: unknown) => e as ParcelApiError);
    if (!(error instanceof ParcelApiError)) return expect.fail("expected the call to fail");

    expect(error.kind).toBe("unauthorized");
    expect(waits).toEqual([]);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("") + JSON.stringify(error) + error.stack).not.toContain(apiKey);
  });

  it("waits as long as Retry-After says when the rate limit is hit", async () => {
    await api.close();
    await start({ rateLimit: { max: 1, windowMs: 1_000 } });
    const { client, waits } = createTestClient({
      baseUrl: api.url,
      sleep: async (ms) => {
        waits.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    await client.getOrder("ord_1001");
    const order = await client.getOrder("ord_1002");

    expect(order.id).toBe("ord_1002");
    expect(waits).toEqual([1_000]);
  });
});

describe("retries", () => {
  it("backs off on 5xx and then succeeds", async () => {
    const { fetch, requests } = fakeFetch(json(503, {}), json(500, {}), json(200, emptyPage));
    const { client, waits } = createTestClient({ fetch });

    expect(await client.listOrders()).toEqual(emptyPage);
    expect(requests).toHaveLength(3);
    expect(waits[0]).toBeGreaterThanOrEqual(125);
    expect(waits[0]).toBeLessThanOrEqual(250);
    expect(waits[1]).toBeGreaterThanOrEqual(250);
    expect(waits[1]).toBeLessThanOrEqual(500);
  });

  it("gives up after maxRetries", async () => {
    const { fetch, requests } = fakeFetch(json(500, {}), json(500, {}), json(500, {}));
    await expect(createTestClient({ fetch }).client.listOrders()).rejects.toMatchObject({ kind: "server" });
    expect(requests).toHaveLength(3);
  });

  it("sends the same idempotency key on every attempt", async () => {
    const { fetch, requests } = fakeFetch(new TypeError("reset"), json(502, {}), json(422, {}));
    await createTestClient({ fetch }).client.createOrder(newOrder, "stable-key").catch(() => {});
    expect(requests.map((r) => r.headers.get("idempotency-key"))).toEqual(["stable-key", "stable-key", "stable-key"]);
  });

  it("fails at once when Retry-After is longer than it is willing to wait", async () => {
    const { fetch, requests } = fakeFetch(json(429, {}, { "retry-after": "120" }));
    const { client, waits } = createTestClient({ fetch });
    await expect(client.listOrders()).rejects.toMatchObject({
      kind: "rate_limited",
      details: { retryAfterMs: 120_000 },
    });
    expect(requests).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("does not repeat an unprotected POST unless the API refused it with a 429", () => {
    const post = { method: "POST" } as const;
    expect(retryDelay(new ParcelApiError("server", ""), post, 0)).toBeUndefined();
    expect(retryDelay(new ParcelApiError("timeout", ""), post, 0)).toBeUndefined();
    expect(retryDelay(new ParcelApiError("rate_limited", ""), post, 0)).toBeGreaterThan(0);
  });

  it("reads Retry-After as seconds or as a date", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("3", now)).toBe(3_000);
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:05 GMT", now)).toBe(5_000);
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});

describe("failures below the API", () => {
  it.each([
    [400, "validation"],
    [403, "forbidden"],
    [404, "not_found"],
    [409, "conflict"],
    [418, "unexpected"],
  ])("maps HTTP %i to %s, even without a JSON body", async (status, kind) => {
    const { fetch, requests } = fakeFetch(new Response("<html>", { status }));
    await expect(createTestClient({ fetch }).client.listOrders()).rejects.toMatchObject({ kind });
    expect(requests).toHaveLength(1);
  });

  it("rejects a 200 whose body does not match the contract", async () => {
    const { fetch } = fakeFetch(json(200, { data: [{ id: 1 }], next_cursor: null }));
    await expect(createTestClient({ fetch }).client.listOrders()).rejects.toMatchObject({
      kind: "invalid_response",
      message: expect.stringContaining("data.0.id"),
    });
  });

  describe("with a real socket", () => {
    const servers: ReturnType<typeof createServer>[] = [];
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler);
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    afterEach(() => {
      for (const server of servers.splice(0)) {
        server.close();
        server.closeAllConnections();
      }
    });

    it("times out", async () => {
      const baseUrl = await listen(() => {}); // Never answers.
      const { client } = createTestClient({ baseUrl, timeoutMs: 50, maxRetries: 0 });
      await expect(client.listOrders()).rejects.toMatchObject({ kind: "timeout" });
    });

    it("stops when the caller cancels", async () => {
      const controller = new AbortController();
      const baseUrl = await listen(() => controller.abort());
      const { client, waits } = createTestClient({ baseUrl });
      await expect(client.listOrders({}, controller.signal)).rejects.toMatchObject({ kind: "cancelled" });
      expect(waits).toEqual([]);
    });

    it("does not follow redirects, so the API key stays with the configured host", async () => {
      let reached = false;
      const other = await listen((_req, res) => {
        reached = true;
        res.end("{}");
      });
      const baseUrl = await listen((_req, res) => res.writeHead(302, { location: other }).end());
      await expect(createTestClient({ baseUrl }).client.listOrders()).rejects.toMatchObject({ kind: "unexpected" });
      expect(reached).toBe(false);
    });
  });
});
