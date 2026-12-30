/**
 * The real SDK client talks to the real MCP server over Streamable HTTP, which
 * talks to the mock API over HTTP. Everything runs in this process, once for
 * each protocol revision the server supports.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMockApi, type MockApi } from "../mock-api/app.js";
import type { ParcelApiClientOptions } from "../src/api/client.js";
import { startHttpServer } from "../src/http.js";
import { createMcpServer } from "../src/server.js";
import { createLogger } from "../src/logger.js";
import { createTestClient, newOrder } from "./helpers.js";

const TOKEN = "e2e-token-0123456789-0123456789-abc";
const READ_TOOLS = ["get_delivery_tracking", "get_order", "get_payment", "list_deliveries", "list_orders"];
const WRITE_TOOLS = ["cancel_order", "create_order", "create_refund"];

const REVISIONS = [
  { revision: "2026-07-28", mode: "auto" },
  { revision: "2025-11-25", mode: "legacy" },
] as const;

describe.each(REVISIONS)("protocol $revision", ({ revision, mode }) => {
  let api: MockApi;
  let server: Server;
  let endpoint: URL;
  let client: Client;

  async function start(options: { readOnly?: boolean; client?: Partial<ParcelApiClientOptions> } = {}) {
    const context = {
      api: createTestClient({ baseUrl: api.url, ...options.client }).client,
      logger: createLogger("error"),
    };
    server = await startHttpServer(
      { host: "127.0.0.1", port: 0, bearerToken: TOKEN, allowedOrigins: ["https://app.example.com"] },
      () => createMcpServer(context, { readOnly: options.readOnly ?? false }),
      context.logger,
    );
    endpoint = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
    client = await connect(TOKEN);
  }

  async function connect(token: string): Promise<Client> {
    const mcp = new Client({ name: "e2e-test", version: "1.0.0" }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await mcp.connect(transport);
    return mcp;
  }

  async function stop() {
    await client.close();
    server.close();
    server.closeAllConnections();
  }

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const [block] = result.content as { type: string; text: string }[];
    return { isError: result.isError === true, data: result.structuredContent as any, text: block!.text };
  }

  beforeEach(async () => {
    api = await startMockApi();
    await start();
  });
  afterEach(async () => {
    await stop();
    await api.close();
  });

  describe("tool list", () => {
    it("negotiates the expected protocol revision", () => {
      expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    });

    it("offers eight documented tools with input and output schemas", async () => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
      for (const tool of tools) {
        expect(tool.description!.length).toBeGreaterThan(60);
        expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
        expect(tool.outputSchema).toMatchObject({ type: "object" });
      }
    });

    it("annotates read-only, additive and destructive tools", async () => {
      const { tools } = await client.listTools();
      const names = (match: (a: NonNullable<(typeof tools)[number]["annotations"]>) => boolean | undefined) =>
        tools.filter((tool) => match(tool.annotations!)).map((tool) => tool.name).sort();

      expect(names((a) => a.readOnlyHint)).toEqual(READ_TOOLS);
      expect(names((a) => a.destructiveHint)).toEqual(["cancel_order", "create_refund"]);
      for (const tool of tools.filter((t) => t.annotations!.destructiveHint)) {
        expect(tool.description).toMatch(/^DESTRUCTIVE:/);
      }
    });

    it("leaves the write tools out in read-only mode", async () => {
      await stop();
      await start({ readOnly: true });
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(READ_TOOLS);
      await expect(call("cancel_order", { order_id: "ord_1010", reason: "test" })).rejects.toThrow(/not found/);
      expect(api.db.orders.find((order) => order.id === "ord_1010")?.status).toBe("pending");
    });
  });

  describe("tool calls", () => {
    it("pages through orders", async () => {
      const first = await call("list_orders", { limit: 10 });
      expect(first.data.orders).toHaveLength(10);
      const second = await call("list_orders", { limit: 10, cursor: first.data.next_cursor });
      expect(second.data.orders.map((order: { id: string }) => order.id)).toEqual(["ord_1002", "ord_1001"]);
      expect(second.data.next_cursor).toBeNull();
    });

    it("follows a failed delivery from the list to its order and tracking", async () => {
      const { data } = await call("list_deliveries", { status: "failed" });
      expect(data.deliveries).toHaveLength(1);
      const { data: found } = await call("get_order", { order_id: data.deliveries[0].order_id });
      const { data: tracked } = await call("get_delivery_tracking", { delivery_id: found.order.delivery_id });
      expect(tracked.tracking.events.at(-1)).toMatchObject({ status: "failed" });
    });

    it("creates an order once for one idempotency key, then cancels it", async () => {
      const args = { ...newOrder, idempotency_key: "e2e-order-0001" };
      const before = api.db.orders.length;
      const first = await call("create_order", args);
      const repeat = await call("create_order", args);
      expect(repeat.data).toEqual(first.data);
      expect(JSON.parse(first.text)).toEqual(first.data);
      expect(api.db.orders.length).toBe(before + 1);

      const cancelled = await call("cancel_order", { order_id: first.data.order.id, reason: "Ordered by mistake" });
      expect(cancelled.data.order).toMatchObject({ status: "cancelled", cancellation_reason: "Ordered by mistake" });
    });

    it("refunds part of a payment", async () => {
      const refund = await call("create_refund", {
        payment_id: "pay_1002",
        amount_cents: 800,
        reason: "damaged",
        idempotency_key: "e2e-refund-0001",
      });
      expect(refund.data.refund.amount_cents).toBe(800);
      const { data } = await call("get_payment", { payment_id: "pay_1002" });
      expect(data.payment).toMatchObject({ status: "partially_refunded", refundable_cents: 1500 });
    });
  });

  describe("tool errors tell the model what to do next", () => {
    it("unknown id: points to list_orders", async () => {
      const { isError, text } = await call("get_order", { order_id: "ord_9999" });
      expect(isError).toBe(true);
      expect(text).toContain("Order ord_9999 not found");
      expect(text).toMatch(/Next step: .*list_orders/);
    });

    it("wrong state: says not to retry", async () => {
      const { isError, text } = await call("cancel_order", { order_id: "ord_1001", reason: "Too late" });
      expect(isError).toBe(true);
      expect(text).toMatch(/Next step: Do not retry.*create_refund/);
    });

    it("refund above the balance: names the field and the limit", async () => {
      const { isError, text } = await call("create_refund", {
        payment_id: "pay_1002",
        amount_cents: 999_999,
        reason: "damaged",
        idempotency_key: "e2e-refund-0002",
      });
      expect(isError).toBe(true);
      expect(text).toContain("amount_cents: Must be at most 2300");
    });

    it("unknown outcome of a write: says to reuse the key", async () => {
      await stop();
      await start({
        client: {
          fetch: async () => {
            throw new TypeError("connection reset");
          },
        },
      });
      const { isError, text } = await call("create_order", { ...newOrder, idempotency_key: "e2e-order-0002" });
      expect(isError).toBe(true);
      expect(text).toMatch(/exactly the same arguments, including idempotency_key/);
    });

    it("misspelled argument: rejected instead of silently ignored", async () => {
      const { isError, text } = await call("list_orders", { state: "pending" });
      expect(isError).toBe(true);
      expect(text).toContain("state");
    });
  });

  describe("HTTP endpoint", () => {
    const post = (headers: Record<string, string>) =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });

    it("refuses a missing or wrong bearer token", async () => {
      const missing = await post({});
      expect(missing.status).toBe(401);
      expect(missing.headers.get("www-authenticate")).toBe("Bearer");
      await expect(connect("wrong-token")).rejects.toThrow();
    });

    it("refuses unknown browser origins, even with a valid token", async () => {
      const authorization = `Bearer ${TOKEN}`;
      expect((await post({ authorization, origin: "https://evil.example" })).status).toBe(403);
      expect((await post({ authorization, origin: "https://app.example.com" })).status).toBe(200);
    });

    it("aborts the API request when the client disconnects", async () => {
      await stop();
      let apiCallStarted!: () => void;
      let apiCallAborted!: () => void;
      const started = new Promise<void>((resolve) => (apiCallStarted = resolve));
      const aborted = new Promise<void>((resolve) => (apiCallAborted = resolve));
      await start({
        client: {
          timeoutMs: 60_000,
          fetch: (_url, init) =>
            new Promise((_resolve, reject) => {
              init!.signal!.addEventListener("abort", () => {
                apiCallAborted();
                reject(init!.signal!.reason);
              });
              apiCallStarted();
            }),
        },
      });
      const pending = call("list_orders", {}).catch(() => {});
      await started;
      await client.close();
      await aborted; // Times out if the disconnect does not reach the API client.
      await pending;
    });

    it("answers health checks without a token", async () => {
      expect((await fetch(new URL("/healthz", endpoint))).status).toBe(200);
    });
  });
});
