import type { McpServer } from "@modelcontextprotocol/server";
import type { ParcelApiClient } from "../api/client.js";
import type { Logger } from "../logger.js";
import { registerDeliveryTools } from "./deliveries.js";
import { registerOrderReadTools, registerOrderWriteTools } from "./orders.js";
import { registerPaymentReadTools, registerPaymentWriteTools } from "./payments.js";

export interface ToolContext {
  api: ParcelApiClient;
  logger: Logger;
}

export function registerTools(server: McpServer, context: ToolContext, options: { readOnly: boolean }): void {
  registerOrderReadTools(server, context);
  registerDeliveryTools(server, context);
  registerPaymentReadTools(server, context);
  if (options.readOnly) return;

  registerOrderWriteTools(server, context);
  registerPaymentWriteTools(server, context);
}
