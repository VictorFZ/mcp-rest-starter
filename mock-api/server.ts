import { DEFAULT_API_KEY, startMockApi } from "./app.js";

const { MOCK_API_KEY, MOCK_API_HOST, MOCK_API_PORT, MOCK_RATE_LIMIT_MAX, MOCK_RATE_LIMIT_WINDOW_MS } = process.env;

const api = await startMockApi({
  apiKey: MOCK_API_KEY || DEFAULT_API_KEY,
  host: MOCK_API_HOST || "127.0.0.1",
  port: Number(MOCK_API_PORT || 4010),
  rateLimit: { max: Number(MOCK_RATE_LIMIT_MAX || 100), windowMs: Number(MOCK_RATE_LIMIT_WINDOW_MS || 10_000) },
});
console.log(`Mock Parcel API listening on ${api.url}`);

const shutdown = () => void api.close().then(() => process.exit(0));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
