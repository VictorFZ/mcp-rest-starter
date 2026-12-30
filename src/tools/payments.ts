import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Payment, Refund, refundReason } from "../api/schemas.js";
import type { ToolContext } from "./index.js";
import * as input from "./inputs.js";
import { DESTRUCTIVE, READ_ONLY, toolResult } from "./result.js";

const notFound = "Check the id. Use get_order to read the payment_id of an order.";

export function registerPaymentReadTools(server: McpServer, { api, logger }: ToolContext): void {
  server.registerTool(
    "get_payment",
    {
      title: "Get payment",
      description:
        "Get one payment by id: status, amount, refunds already made, and refundable_cents, the most that create_refund will accept. " +
        "Amounts are in minor units (1250 means 12.50).",
      inputSchema: z.strictObject({ payment_id: input.paymentId }),
      outputSchema: z.object({ payment: Payment }),
      annotations: READ_ONLY,
    },
    ({ payment_id }, { mcpReq: { signal } }) =>
      toolResult(logger, { notFound }, async () => ({ payment: await api.getPayment(payment_id, signal) })),
  );
}

export function registerPaymentWriteTools(server: McpServer, { api, logger }: ToolContext): void {
  server.registerTool(
    "create_refund",
    {
      title: "Create refund",
      description:
        "DESTRUCTIVE: return money to the customer. This cannot be undone. " +
        "First call get_payment to read refundable_cents, then confirm the exact amount and currency with the user. " +
        "Safe to retry: the same idempotency_key with the same arguments refunds only once.",
      inputSchema: z.strictObject({
        payment_id: input.paymentId,
        amount_cents: z
          .number()
          .int()
          .positive()
          .describe("Amount to refund in minor units: 1250 means 12.50. There is no default, not even for a full refund."),
        reason: refundReason,
        idempotency_key: input.idempotencyKey,
      }),
      outputSchema: z.object({ refund: Refund }),
      annotations: DESTRUCTIVE,
    },
    ({ idempotency_key, ...refund }, { mcpReq: { signal } }) =>
      toolResult(
        logger,
        {
          notFound,
          conflict: "Do not retry. Call get_payment: only captured payments with a refundable balance can be refunded.",
          unknownOutcome:
            "The refund may or may not have been made. Call create_refund again with exactly the same arguments, including idempotency_key; this cannot refund twice.",
        },
        async () => ({ refund: await api.createRefund(refund, idempotency_key, signal) }),
      ),
  );
}
