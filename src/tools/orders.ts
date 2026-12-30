import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Address, Order, orderStatus } from "../api/schemas.js";
import type { ToolContext } from "./index.js";
import * as input from "./inputs.js";
import { ADDITIVE, DESTRUCTIVE, READ_ONLY, toolResult } from "./result.js";

const notFound = "Check the id. Use list_orders, for example with customer_email, to find the right one.";

export function registerOrderReadTools(server: McpServer, { api, logger }: ToolContext): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Find orders, newest first. Filter by status, customer email or creation date. " +
        "Use this when you do not have an order id; use get_order when you do. " +
        "Results are paginated: while next_cursor is not null there are more orders, so do not report totals from a single page.",
      inputSchema: z.strictObject({
        status: orderStatus.optional(),
        customer_email: z.email().optional().describe("Exact match, case-insensitive"),
        created_after: z.iso.datetime().optional().describe("Inclusive, UTC, for example 2026-01-31T00:00:00Z"),
        created_before: z.iso.datetime().optional().describe("Exclusive, UTC"),
        limit: input.limit,
        cursor: input.cursor,
      }),
      outputSchema: z.object({ orders: z.array(Order), next_cursor: input.nextCursor }),
      annotations: READ_ONLY,
    },
    (args, { mcpReq: { signal } }) =>
      toolResult(logger, {}, async () => {
        const page = await api.listOrders(args, signal);
        return { orders: page.data, next_cursor: page.next_cursor };
      }),
  );

  server.registerTool(
    "get_order",
    {
      title: "Get order",
      description:
        "Get one order by id: status, items, total, address, and the payment_id and delivery_id needed by get_payment and get_delivery_tracking.",
      inputSchema: z.strictObject({ order_id: input.orderId }),
      outputSchema: z.object({ order: Order }),
      annotations: READ_ONLY,
    },
    ({ order_id }, { mcpReq: { signal } }) =>
      toolResult(logger, { notFound }, async () => ({ order: await api.getOrder(order_id, signal) })),
  );
}

export function registerOrderWriteTools(server: McpServer, { api, logger }: ToolContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create order",
      description:
        "Create an order and authorize its payment. Prices come from the catalog, so send only SKUs and quantities. " +
        "Safe to retry: the same idempotency_key with the same arguments returns the original order instead of creating a second one. " +
        "Ask the user for missing details; do not invent an address, an email or a SKU.",
      inputSchema: z.strictObject({
        customer: z.strictObject({ name: z.string().trim().min(1).max(200), email: z.email() }),
        items: z
          .array(
            z.strictObject({
              sku: z.string().min(1).describe("Catalog SKU, for example BOX-M"),
              quantity: z.number().int().min(1).max(100),
            }),
          )
          .min(1)
          .max(50),
        delivery_address: z.strictObject(Address.shape),
        idempotency_key: input.idempotencyKey,
      }),
      outputSchema: z.object({ order: Order }),
      annotations: ADDITIVE,
    },
    ({ idempotency_key, ...order }, { mcpReq: { signal } }) =>
      toolResult(
        logger,
        {
          unknownOutcome:
            "The order may or may not exist. Call create_order again with exactly the same arguments, including idempotency_key; this cannot create a duplicate.",
        },
        async () => ({ order: await api.createOrder(order, idempotency_key, signal) }),
      ),
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order",
      description:
        "DESTRUCTIVE: permanently cancel an order. This cannot be undone. Confirm the order id with the user before calling. " +
        "Works only while the order is pending or confirmed. An authorized payment is voided; a captured payment is not returned, use create_refund for that. " +
        "Cancelling an order that is already cancelled changes nothing.",
      inputSchema: z.strictObject({
        order_id: input.orderId,
        reason: z.string().trim().min(3).max(500).describe("Why the order is cancelled. Stored on the order."),
      }),
      outputSchema: z.object({ order: Order }),
      annotations: DESTRUCTIVE,
    },
    ({ order_id, reason }, { mcpReq: { signal } }) =>
      toolResult(
        logger,
        {
          notFound,
          conflict:
            "Do not retry. Shipped and delivered orders cannot be cancelled. Tell the user, and offer create_refund if they want the money returned.",
          unknownOutcome: "The order may already be cancelled. Call get_order to check its status before trying again.",
        },
        async () => ({ order: await api.cancelOrder(order_id, reason, signal) }),
      ),
  );
}
