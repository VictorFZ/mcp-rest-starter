import { McpServer } from "@modelcontextprotocol/server";
import { registerTools, type ToolContext } from "./tools/index.js";

const INSTRUCTIONS = `Tools for the Parcel API: orders, deliveries, payments and refunds.
Ids are linked: an order holds payment_id and delivery_id. Start from list_orders or get_order.
Money is always an integer in minor units (1250 means 12.50).
Confirm with the user before calling cancel_order or create_refund. Neither can be undone.`;

export function createMcpServer(context: ToolContext, options: { readOnly: boolean }): McpServer {
  const server = new McpServer({ name: "parcel-api", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  registerTools(server, context, options);
  return server;
}
