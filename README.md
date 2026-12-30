# mcp-rest-starter

An MCP (Model Context Protocol) server that lets an AI assistant work with a REST API through eight typed tools: look up orders, track deliveries, create and cancel orders, issue refunds. The API here is a fictional "Parcel API", and a mock of it is included, so you can run and test everything offline. The parts that decide whether such a server is safe to use are implemented and tested: pagination, retries, idempotent writes, error messages the model can act on, and clear marking of tools that cannot be undone.

## Quickstart

Requires Node 20.19 or later.

```bash
npm install
npm test                 # starts its own mock API, no network needed
cp .env.example .env     # fake values that match the mock
```

Start the two processes in separate terminals:

```bash
npm run mock-api         # http://127.0.0.1:4010/v1
npm run dev              # MCP server at http://127.0.0.1:3000/mcp
```

Call a tool (bash syntax):

```bash
curl -s http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer demo-token-not-a-secret-0123456789" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cancel_order","arguments":{"order_id":"ord_1001","reason":"Changed my mind"}}}'
```

That order was already delivered, so the tool fails, and its text tells the model how to continue (shown here without the JSON-RPC wrapping):

```text
Error (conflict, HTTP 409): Order ord_1001 is delivered and cannot be cancelled.
Next step: Do not retry. Shipped and delivered orders cannot be cancelled. Tell the user, and offer create_refund if they want the money returned.
Request id for support: req_1
```

With Docker, `docker compose up --build` starts both processes after you create `.env`.

## Connect a client

The stdio examples need `npm run build` first and a running API (`npm run mock-api`). The HTTP examples need the MCP server running as shown above.

**Claude Desktop** (stdio), in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "parcel": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-rest-starter/dist/src/index.js"],
      "env": {
        "PARCEL_API_BASE_URL": "http://127.0.0.1:4010/v1",
        "PARCEL_API_KEY": "demo-key-not-a-secret"
      }
    }
  }
}
```

**Claude Code** (HTTP):

```bash
claude mcp add --transport http parcel http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer demo-token-not-a-secret-0123456789"
```

**Cursor** (HTTP), in `.cursor/mcp.json`, with the token in your environment:

```json
{
  "mcpServers": {
    "parcel": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer ${env:MCP_HTTP_BEARER_TOKEN}" }
    }
  }
}
```

## Tools

| Tool | What it does | Effect |
| --- | --- | --- |
| `list_orders` | Find orders by status, customer email or date, page by page | Read-only |
| `get_order` | One order with items, total, address and linked ids | Read-only |
| `list_deliveries` | Find deliveries by status or order, page by page | Read-only |
| `get_delivery_tracking` | Status, estimated arrival and event history | Read-only |
| `get_payment` | Payment status, refunds made and refundable balance | Read-only |
| `create_order` | Create an order; repeating the same key and arguments creates only one | Adds data |
| `cancel_order` | Cancel a pending or confirmed order | **Destructive** |
| `create_refund` | Return money to the customer; the amount is always explicit | **Destructive** |

## Configuration

All settings are environment variables, checked at startup. If any are wrong, the process exits and lists every problem by name, without printing values. [.env.example](.env.example) documents each one.

| Variable | Default | Notes |
| --- | --- | --- |
| `PARCEL_API_BASE_URL` | required | |
| `PARCEL_API_KEY` | required | Sent as `X-Api-Key` |
| `PARCEL_API_TIMEOUT_MS` | `10000` | Per attempt |
| `PARCEL_API_MAX_RETRIES` | `2` | `0` turns retries off |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `MCP_HTTP_HOST`, `MCP_HTTP_PORT` | `127.0.0.1`, `3000` | |
| `MCP_HTTP_BEARER_TOKEN` | required for `http` | At least 32 characters |
| `MCP_ALLOWED_ORIGINS` | none | Browser origins, comma-separated |
| `MCP_READ_ONLY` | `false` | `true` registers only the five read tools |
| `LOG_LEVEL` | `info` | JSON lines on stderr |

## Design decisions

**Pagination.** List tools return one page and a `next_cursor`. The server does not fetch all pages on its own, because that could fill the model's context and use up the API's rate limit. The tool description warns the model not to report totals from a single page.

**Error mapping.** Every API failure becomes one error type with a kind, and every kind has a next step: correct these fields, wait 12 seconds, do not retry, look up the id with this other tool. Unknown arguments are rejected rather than ignored. Otherwise `state` typed instead of `status` would return unfiltered results that look right.

**Retries.** 429 responses are retried because the API refused them before doing any work. Server errors, timeouts and dropped connections are retried only when repeating the call is safe. `Retry-After` is respected; if it is longer than 10 seconds, the tool fails at once and tells the model how long to wait.

**Idempotency.** `create_order` and `create_refund` require an `idempotency_key` chosen by the caller. A key generated inside the server would protect only its own retries, not a model that calls the tool again after a timeout. One test loses the API's response after the order was created and checks that the retry does not create a second one.

**One contract.** The same zod schemas validate API responses and describe tool outputs. If the API changes a field, the tool reports it instead of passing on malformed data. Fields missing from the schema never reach the model.

**Security.**
- Least privilege: `MCP_READ_ONLY=true` leaves the write tools out entirely. Pair it with a read-only API key.
- No secrets in logs: the logger accepts only flat values, and the client logs paths without query strings or headers. A test checks that the API key appears in neither logs nor errors.
- The API client does not follow redirects, which could send the key to another host.
- The HTTP endpoint checks the bearer token in constant time, before reading the body, and rejects unknown browser origins.
- Destructive tools carry `destructiveHint` and say so in the first word of their description. These are hints: the client decides whether to ask the user, so limits that matter must also be enforced by the API.

**Known limits.** A single shared bearer token suits an internal service. For many users with separate permissions, use OAuth, which the SDK supports. The server speaks plain HTTP and expects a TLS proxy in front of it.

**Protocol versions.** The server uses version 2 of the official TypeScript SDK (`@modelcontextprotocol/server`). It serves the 2026-07-28 protocol revision and still accepts clients that speak 2025-11-25. The end-to-end tests run once for each. SDK imports are limited to `src/index.ts`, `src/server.ts`, `src/http.ts` and `src/tools/`, so the API client does not depend on MCP.

## Adapting this to your API

1. **Describe the contract.** Replace the schemas in `src/api/schemas.ts` with the resources and fields the assistant needs. Leave out the rest.
2. **Adjust the client.** In `src/api/client.ts`, set the authentication header and add one method per endpoint. Give each write an idempotency key, or mark it `naturallyIdempotent` if repeating it is harmless. In `src/api/errors.ts`, match your API's error format.
3. **Write the tools.** In `src/tools/`, design them around what users ask for, not one per endpoint. State when to use each tool, choose its annotations, and write the next step for each likely failure.
4. **Shape the mock.** Change `mock-api/` to follow your API's rules, above all the ones that reject requests. The tests are only as good as this step.
5. **Rename and test.** Update the variable names in `src/config.ts` and `.env.example`, adapt the tests, then try the server in read-only mode against a staging environment.

## Project layout

```text
src/api/      typed client, response schemas, error mapping
src/tools/    the eight tools and the error text they return
src/          configuration, logging, stdio and HTTP entry points
mock-api/     in-memory Parcel API with seed data
tests/        client, configuration, HTTP end-to-end and stdio tests
```

Checks: `npm test`, `npm run typecheck`, `npm run build`.

## License

MIT. See [LICENSE](LICENSE).
