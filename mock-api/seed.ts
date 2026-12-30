import type { Delivery, Order, Payment, Tracking } from "../src/api/schemas.js";

export type TrackingEvent = Tracking["events"][number];

export interface Database {
  orders: Order[];
  deliveries: (Delivery & { events: TrackingEvent[] })[];
  payments: Payment[];
}

export const CATALOG: Record<string, { name: string; unit_price_cents: number }> = {
  "BOX-S": { name: "Small shipping box, pack of 10", unit_price_cents: 1250 },
  "BOX-M": { name: "Medium shipping box, pack of 10", unit_price_cents: 1890 },
  "TAPE-1": { name: "Packing tape, 50 m", unit_price_cents: 450 },
  "LABEL-R": { name: "Label roll, 500 units", unit_price_cents: 2300 },
};

type SeedRow = [n: number, date: string, order: Order["status"], delivery: Delivery["status"] | null, customer: string, sku: string, quantity: number];

const ROWS: SeedRow[] = [
  [1001, "2026-01-05", "delivered", "delivered", "Avery Stone", "BOX-S", 2],
  [1002, "2026-01-08", "delivered", "delivered", "Blake Rivers", "LABEL-R", 1],
  [1003, "2026-01-12", "cancelled", null, "Casey Lane", "TAPE-1", 4],
  [1004, "2026-01-15", "delivered", "delivered", "Avery Stone", "BOX-M", 3],
  [1005, "2026-01-19", "shipped", "failed", "Drew Fields", "BOX-S", 1],
  [1006, "2026-01-22", "shipped", "out_for_delivery", "Emery Woods", "LABEL-R", 2],
  [1007, "2026-01-26", "shipped", "in_transit", "Blake Rivers", "BOX-M", 5],
  [1008, "2026-01-29", "confirmed", "scheduled", "Finley Brook", "TAPE-1", 10],
  [1009, "2026-02-02", "confirmed", "scheduled", "Avery Stone", "BOX-S", 4],
  [1010, "2026-02-04", "pending", null, "Gray Meadows", "BOX-M", 1],
  [1011, "2026-02-06", "pending", null, "Casey Lane", "LABEL-R", 3],
  [1012, "2026-02-09", "pending", null, "Avery Stone", "TAPE-1", 6],
];

const PAYMENT_STATUS: Record<Order["status"], Payment["status"]> = {
  pending: "authorized",
  confirmed: "captured",
  shipped: "captured",
  delivered: "captured",
  cancelled: "voided",
};

const HISTORY: Record<Delivery["status"], TrackingEvent["status"][]> = {
  scheduled: ["scheduled"],
  in_transit: ["scheduled", "in_transit"],
  out_for_delivery: ["scheduled", "in_transit", "out_for_delivery"],
  delivered: ["scheduled", "in_transit", "out_for_delivery", "delivered"],
  failed: ["scheduled", "in_transit", "out_for_delivery", "failed"],
  cancelled: ["scheduled", "cancelled"],
};

const EVENT_TEXT: Record<Delivery["status"], [description: string, location: string]> = {
  scheduled: ["Label created, waiting for pickup", "Portland, US"],
  in_transit: ["Departed sorting facility", "Seattle, US"],
  out_for_delivery: ["With the courier", "Springfield, US"],
  delivered: ["Handed to recipient", "Springfield, US"],
  failed: ["Delivery attempt failed: nobody at the address", "Springfield, US"],
  cancelled: ["Delivery cancelled", "Portland, US"],
};

const daysAfter = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString();

/** A new, independent copy on every call, so tests cannot affect each other. */
export function createDatabase(): Database {
  const db: Database = { orders: [], deliveries: [], payments: [] };

  for (const [n, date, status, deliveryStatus, name, sku, quantity] of ROWS) {
    const createdAt = `${date}T10:00:00.000Z`;
    const product = CATALOG[sku]!;
    const total = product.unit_price_cents * quantity;
    const paymentStatus = PAYMENT_STATUS[status];

    db.orders.push({
      id: `ord_${n}`,
      status,
      customer: { name, email: `${name.toLowerCase().replace(" ", ".")}@example.com` },
      items: [{ sku, quantity, ...product }],
      total_cents: total,
      currency: "USD",
      delivery_address: { line1: `${n} Example Street`, city: "Springfield", postal_code: "00000", country: "US" },
      payment_id: `pay_${n}`,
      delivery_id: deliveryStatus && `dlv_${n}`,
      cancellation_reason: status === "cancelled" ? "Customer changed their mind" : null,
      created_at: createdAt,
    });
    db.payments.push({
      id: `pay_${n}`,
      order_id: `ord_${n}`,
      status: paymentStatus,
      amount_cents: total,
      refundable_cents: paymentStatus === "captured" ? total : 0,
      currency: "USD",
      refunds: [],
      created_at: createdAt,
    });
    if (deliveryStatus) {
      db.deliveries.push({
        id: `dlv_${n}`,
        order_id: `ord_${n}`,
        status: deliveryStatus,
        carrier: "Example Carrier",
        tracking_code: `EX${n}US`,
        estimated_delivery_at: daysAfter(createdAt, 4),
        created_at: createdAt,
        events: HISTORY[deliveryStatus].map((event, day) => {
          const [description, location] = EVENT_TEXT[event];
          return { status: event, description, location, occurred_at: daysAfter(createdAt, day) };
        }),
      });
    }
  }

  // One payment starts partly refunded: 10.00 of 56.70.
  const partlyRefunded = db.payments.find((payment) => payment.id === "pay_1004")!;
  partlyRefunded.status = "partially_refunded";
  partlyRefunded.refundable_cents -= 1000;
  partlyRefunded.refunds.push({
    id: "ref_1001",
    payment_id: "pay_1004",
    amount_cents: 1000,
    reason: "damaged",
    created_at: "2026-01-20T09:00:00.000Z",
  });
  return db;
}
