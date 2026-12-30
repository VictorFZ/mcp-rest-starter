import { ParcelApiClient, type ParcelApiClientOptions } from "../src/api/client.js";
import { createLogger } from "../src/logger.js";
import { DEFAULT_API_KEY } from "../mock-api/app.js";

export const newOrder = {
  customer: { name: "Test Buyer", email: "test.buyer@example.com" },
  items: [{ sku: "BOX-S", quantity: 2 }],
  delivery_address: { line1: "1 Test Street", city: "Springfield", postal_code: "00000", country: "US" },
};

/** A client that records its waits and log lines instead of sleeping and printing. */
export function createTestClient(options: Partial<ParcelApiClientOptions> = {}) {
  const waits: number[] = [];
  const logs: string[] = [];
  const client = new ParcelApiClient({
    baseUrl: "http://parcel.test/v1",
    apiKey: DEFAULT_API_KEY,
    timeoutMs: 2_000,
    maxRetries: 2,
    logger: createLogger("debug", (line) => logs.push(line)),
    sleep: async (ms) => void waits.push(ms),
    ...options,
  });
  return { client, waits, logs };
}

/** A fetch that serves the given replies in order and records every request. */
export function fakeFetch(...replies: (Response | Error)[]) {
  const requests: Request[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(new Request(input, init));
    const reply = replies.shift();
    if (!reply) throw new Error("fakeFetch: more requests than replies");
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { fetch, requests };
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
