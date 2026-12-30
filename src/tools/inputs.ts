/** Input fields shared by several tools. */
import * as z from "zod";

const id = (prefix: string, example: string) =>
  z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9]+$`), `must look like ${example}`);

export const orderId = id("ord", "ord_1001").describe("Order id, for example ord_1001");
export const deliveryId = id("dlv", "dlv_1001").describe("Delivery id, for example dlv_1001");
export const paymentId = id("pay", "pay_1001").describe("Payment id, for example pay_1001");

export const limit = z.number().int().min(1).max(50).default(20).describe("Results per page, 1 to 50");
export const cursor = z
  .string()
  .min(1)
  .optional()
  .describe("next_cursor from the previous page. Omit for the first page. Keep the other filters unchanged.");
export const nextCursor = z
  .string()
  .nullable()
  .describe("Pass as cursor to get the next page. Null means this is the last page.");

export const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,100}$/, "must be 8 to 100 letters, digits, hyphens or underscores")
  .describe(
    "Unique key you choose for this operation, for example a UUID. Reuse the same key only to retry the same operation; use a new key for a new one.",
  );
