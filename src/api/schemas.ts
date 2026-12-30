/**
 * The Parcel API contract. These schemas validate every response and are also
 * the output schemas of the MCP tools, so the two cannot drift apart.
 * Fields the API returns but that are not listed here are dropped.
 */
import * as z from "zod";

const timestamp = z.string().describe("ISO 8601 timestamp, UTC");
const cents = z.number().int().describe("Amount in minor units: 1250 means 12.50");
const currency = z.string().describe("ISO 4217 code, for example USD");

export const orderStatus = z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled"]);
export const deliveryStatus = z.enum([
  "scheduled",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "failed",
  "cancelled",
]);
export const paymentStatus = z.enum(["authorized", "captured", "partially_refunded", "refunded", "voided"]);
export const refundReason = z.enum(["damaged", "not_received", "wrong_item", "customer_request"]);

export const Address = z.object({
  line1: z.string(),
  city: z.string(),
  postal_code: z.string(),
  country: z.string().describe("ISO 3166-1 alpha-2 code, for example US"),
});

export const Order = z.object({
  id: z.string(),
  status: orderStatus,
  customer: z.object({ name: z.string(), email: z.string() }),
  items: z.array(
    z.object({ sku: z.string(), name: z.string(), quantity: z.number().int(), unit_price_cents: cents }),
  ),
  total_cents: cents,
  currency,
  delivery_address: Address,
  payment_id: z.string(),
  delivery_id: z.string().nullable().describe("Null until the order is confirmed"),
  cancellation_reason: z.string().nullable(),
  created_at: timestamp,
});

export const Delivery = z.object({
  id: z.string(),
  order_id: z.string(),
  status: deliveryStatus,
  carrier: z.string(),
  tracking_code: z.string(),
  estimated_delivery_at: timestamp,
  created_at: timestamp,
});

export const Tracking = z.object({
  delivery_id: z.string(),
  tracking_code: z.string(),
  status: deliveryStatus,
  estimated_delivery_at: timestamp,
  events: z
    .array(
      z.object({ status: deliveryStatus, description: z.string(), location: z.string(), occurred_at: timestamp }),
    )
    .describe("Oldest first"),
});

export const Refund = z.object({
  id: z.string(),
  payment_id: z.string(),
  amount_cents: cents,
  reason: refundReason,
  created_at: timestamp,
});

export const Payment = z.object({
  id: z.string(),
  order_id: z.string(),
  status: paymentStatus,
  amount_cents: cents,
  refundable_cents: cents.describe("What can still be refunded, in minor units"),
  currency,
  refunds: z.array(Refund),
  created_at: timestamp,
});

export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), next_cursor: z.string().nullable() });

/** Error envelope used by every non-2xx response. */
export const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    field_errors: z.array(z.object({ field: z.string(), message: z.string() })).default([]),
  }),
});

export type Order = z.infer<typeof Order>;
export type Delivery = z.infer<typeof Delivery>;
export type Tracking = z.infer<typeof Tracking>;
export type Payment = z.infer<typeof Payment>;
export type Refund = z.infer<typeof Refund>;
export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface PageParams {
  limit?: number | undefined;
  cursor?: string | undefined;
}
export interface ListOrdersParams extends PageParams {
  status?: Order["status"] | undefined;
  customer_email?: string | undefined;
  created_after?: string | undefined;
  created_before?: string | undefined;
}
export interface ListDeliveriesParams extends PageParams {
  status?: Delivery["status"] | undefined;
  order_id?: string | undefined;
}
export interface CreateOrderInput {
  customer: Order["customer"];
  items: { sku: string; quantity: number }[];
  delivery_address: z.infer<typeof Address>;
}
export interface CreateRefundInput {
  payment_id: string;
  amount_cents: number;
  reason: Refund["reason"];
}
