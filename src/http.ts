import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "./logger.js";

const MAX_BODY_BYTES = 256 * 1024;

export interface HttpOptions {
  host: string;
  port: number;
  bearerToken: string;
  allowedOrigins: string[];
}

/**
 * Serves MCP over Streamable HTTP at POST /mcp, plus an open GET /healthz.
 *
 * Stateless: each request gets its own server instance, so replicas can sit
 * behind a load balancer without affinity. The SDK handler serves the
 * 2026-07-28 protocol revision and falls back to 2025 clients.
 */
export async function startHttpServer(
  options: HttpOptions,
  createMcp: () => McpServer,
  logger: Logger,
): Promise<Server> {
  const expectedToken = sha256(options.bearerToken);
  const onerror = (error: Error) => logger.error("MCP request failed", { error: error.message });
  const limits = { onerror, maxRequestBodySize: MAX_BODY_BYTES };
  const serveMcp = toNodeHandler(createMcpHandler(createMcp, limits), limits);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = req.url?.split("?")[0];
    if (path === "/healthz") return sendJson(res, 200, { status: "ok" });
    if (path !== "/mcp") return sendError(res, 404, "Not found. The MCP endpoint is /mcp.");

    // Browsers always send Origin on cross-site requests. Checking it stops a
    // web page from reaching a local server through DNS rebinding.
    const { origin } = req.headers;
    if (origin && !options.allowedOrigins.includes(origin)) return sendError(res, 403, "Origin not allowed.");

    // Before the body is read, so anonymous callers cannot make the server parse anything.
    if (!isAuthorized(req.headers.authorization, expectedToken)) {
      res.setHeader("www-authenticate", "Bearer");
      return sendError(res, 401, "Missing or invalid bearer token.");
    }
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return sendError(res, 405, "Method not allowed. This server is stateless and accepts only POST.");
    }

    // Node types these as optional, but they are always set on a server request.
    await serveMcp(req as IncomingMessage & { method: string; url: string }, res);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      logger.error("HTTP request failed", { error: error instanceof Error ? error.message : "unknown" });
      if (res.headersSent) res.destroy();
      else sendError(res, 500, "Internal server error.");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  return server;
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
  const token = /^Bearer (\S+)$/i.exec(header ?? "")?.[1];
  // Hashing gives equal lengths, which timingSafeEqual requires.
  return token !== undefined && timingSafeEqual(sha256(token), expected);
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}
