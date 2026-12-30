#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ParcelApiClient } from "./api/client.js";
import { ConfigError, loadConfig } from "./config.js";
import { startHttpServer } from "./http.js";
import { createLogger } from "./logger.js";
import { createMcpServer } from "./server.js";

const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const api = new ParcelApiClient({ ...config.api, logger });
  const createMcp = () => createMcpServer({ api, logger }, { readOnly: config.readOnly });

  if (config.transport.type === "stdio") {
    serveStdio(createMcp, { onerror: (error) => logger.error("stdio transport error", { error: error.message }) });
    logger.info("MCP server ready", { transport: "stdio", readOnly: config.readOnly });
    return;
  }

  const { host, port } = config.transport;
  const server = await startHttpServer(config.transport, createMcp, logger);
  logger.info("MCP server ready", { transport: "http", host, port, readOnly: config.readOnly });

  // Finish requests in progress, then exit. A client that keeps a stream open must not block that.
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  // A bad setting deserves a readable message, not a stack trace.
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
});
