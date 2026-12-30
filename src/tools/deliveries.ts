import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { Delivery, deliveryStatus, Tracking } from "../api/schemas.js";
import type { ToolContext } from "./index.js";
import * as input from "./inputs.js";
import { READ_ONLY, toolResult } from "./result.js";

export function registerDeliveryTools(server: McpServer, { api, logger }: ToolContext): void {
  server.registerTool(
    "list_deliveries",
    {
      title: "List deliveries",
      description:
        "Find deliveries, newest first, by status or order. Use status=failed to find deliveries that need attention. " +
        "Results are paginated: while next_cursor is not null there are more. For the event history of one delivery use get_delivery_tracking.",
      inputSchema: z.strictObject({
        status: deliveryStatus.optional(),
        order_id: input.orderId.optional(),
        limit: input.limit,
        cursor: input.cursor,
      }),
      outputSchema: z.object({ deliveries: z.array(Delivery), next_cursor: input.nextCursor }),
      annotations: READ_ONLY,
    },
    (args, { mcpReq: { signal } }) =>
      toolResult(logger, {}, async () => {
        const page = await api.listDeliveries(args, signal);
        return { deliveries: page.data, next_cursor: page.next_cursor };
      }),
  );

  server.registerTool(
    "get_delivery_tracking",
    {
      title: "Get delivery tracking",
      description:
        "Get the current status, estimated arrival and event history of one delivery. " +
        "Needs a delivery id (dlv_...), not an order id: read delivery_id from get_order first.",
      inputSchema: z.strictObject({ delivery_id: input.deliveryId }),
      outputSchema: z.object({ tracking: Tracking }),
      annotations: READ_ONLY,
    },
    ({ delivery_id }, { mcpReq: { signal } }) =>
      toolResult(
        logger,
        { notFound: "Check the id. Use get_order to read delivery_id, or list_deliveries with order_id." },
        async () => ({ tracking: await api.getDeliveryTracking(delivery_id, signal) }),
      ),
  );
}
