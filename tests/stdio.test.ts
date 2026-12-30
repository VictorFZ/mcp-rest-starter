import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, it } from "vitest";
import { DEFAULT_API_KEY, startMockApi } from "../mock-api/app.js";

it.each(["auto", "legacy"] as const)("serves tools over stdio with stdout kept clean (%s negotiation)", async (mode) => {
  const api = await startMockApi();
  const client = new Client({ name: "stdio-test", version: "1.0.0" }, { versionNegotiation: { mode } });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error); // A stray line on stdout would land here.
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))],
        env: { PARCEL_API_BASE_URL: api.url, PARCEL_API_KEY: DEFAULT_API_KEY, LOG_LEVEL: "debug" },
        stderr: "ignore",
      }),
    );
    const result = await client.callTool({ name: "get_order", arguments: { order_id: "ord_1001" } });
    expect(result.structuredContent).toMatchObject({ order: { id: "ord_1001", status: "delivered" } });
    expect(errors).toEqual([]);
  } finally {
    await client.close();
    await api.close();
  }
}, 30_000);
