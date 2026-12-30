import { setTimeout as delay } from "node:timers/promises";
import type * as z from "zod";
import type { Logger } from "../logger.js";
import { errorFromResponse, ParcelApiError } from "./errors.js";
import * as s from "./schemas.js";

const BASE_BACKOFF_MS = 250;
/** Longest single wait. If the API asks for more, fail now and report how long to wait. */
const MAX_WAIT_MS = 10_000;

export interface ParcelApiClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  logger: Logger;
  /** Replaceable in tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

export interface RequestSpec {
  method: "GET" | "POST";
  path: string;
  query?: object;
  body?: unknown;
  idempotencyKey?: string;
  /** Set for a POST that has no extra effect when repeated, even without an idempotency key. */
  naturallyIdempotent?: boolean;
  signal?: AbortSignal | undefined;
}

export class ParcelApiClient {
  readonly #options: ParcelApiClientOptions;
  readonly #fetch: typeof fetch;
  readonly #sleep: NonNullable<ParcelApiClientOptions["sleep"]>;

  constructor(options: ParcelApiClientOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, signal ? { signal } : {}));
  }

  listOrders(query: s.ListOrdersParams = {}, signal?: AbortSignal): Promise<s.Page<s.Order>> {
    return this.#get("/orders", s.pageOf(s.Order), signal, query);
  }

  getOrder(id: string, signal?: AbortSignal): Promise<s.Order> {
    return this.#get(`/orders/${encodeURIComponent(id)}`, s.Order, signal);
  }

  createOrder(input: s.CreateOrderInput, idempotencyKey: string, signal?: AbortSignal): Promise<s.Order> {
    return this.#request(s.Order, {
      method: "POST",
      path: "/orders",
      body: input,
      idempotencyKey,
      signal,
    });
  }

  /** The API treats cancelling a cancelled order as a no-op, so no idempotency key is needed. */
  cancelOrder(id: string, reason: string, signal?: AbortSignal): Promise<s.Order> {
    return this.#request(s.Order, {
      method: "POST",
      path: `/orders/${encodeURIComponent(id)}/cancel`,
      body: { reason },
      naturallyIdempotent: true,
      signal,
    });
  }

  listDeliveries(query: s.ListDeliveriesParams = {}, signal?: AbortSignal): Promise<s.Page<s.Delivery>> {
    return this.#get("/deliveries", s.pageOf(s.Delivery), signal, query);
  }

  getDeliveryTracking(id: string, signal?: AbortSignal): Promise<s.Tracking> {
    return this.#get(`/deliveries/${encodeURIComponent(id)}/tracking`, s.Tracking, signal);
  }

  getPayment(id: string, signal?: AbortSignal): Promise<s.Payment> {
    return this.#get(`/payments/${encodeURIComponent(id)}`, s.Payment, signal);
  }

  createRefund(input: s.CreateRefundInput, idempotencyKey: string, signal?: AbortSignal): Promise<s.Refund> {
    return this.#request(s.Refund, {
      method: "POST",
      path: "/refunds",
      body: input,
      idempotencyKey,
      signal,
    });
  }

  #get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal, query: object = {}): Promise<T> {
    return this.#request(schema, { method: "GET", path, query, signal });
  }

  async #request<T>(schema: z.ZodType<T>, spec: RequestSpec): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#attempt(schema, spec);
      } catch (error) {
        if (!(error instanceof ParcelApiError)) throw error;
        const waitMs = attempt < this.#options.maxRetries ? retryDelay(error, spec, attempt) : undefined;
        if (waitMs === undefined) throw error;

        this.#options.logger.warn("retrying Parcel API request", {
          method: spec.method,
          path: spec.path,
          reason: error.kind,
          attempt: attempt + 1,
          waitMs: Math.round(waitMs),
        });
        try {
          await this.#sleep(waitMs, spec.signal);
        } catch (sleepError) {
          throw spec.signal?.aborted ? cancelled() : sleepError;
        }
      }
    }
  }

  async #attempt<T>(schema: z.ZodType<T>, spec: RequestSpec): Promise<T> {
    const { baseUrl, apiKey, timeoutMs, logger } = this.#options;

    const url = new URL(baseUrl + spec.path);
    for (const [name, value] of Object.entries(spec.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }

    const headers: Record<string, string> = { accept: "application/json", "x-api-key": apiKey };
    if (spec.body !== undefined) headers["content-type"] = "application/json";
    if (spec.idempotencyKey) headers["idempotency-key"] = spec.idempotencyKey;

    const timeout = AbortSignal.timeout(timeoutMs);
    const startedAt = performance.now();
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, {
        method: spec.method,
        headers,
        ...(spec.body !== undefined && { body: JSON.stringify(spec.body) }),
        signal: spec.signal ? AbortSignal.any([timeout, spec.signal]) : timeout,
        // fetch keeps custom headers on cross-origin redirects, which would
        // hand the API key to whatever host the redirect names.
        redirect: "manual",
      });
      text = await response.text();
    } catch {
      if (spec.signal?.aborted) throw cancelled();
      if (timeout.aborted) {
        throw new ParcelApiError("timeout", `The Parcel API did not answer within ${timeoutMs} ms.`);
      }
      throw new ParcelApiError("network", "Could not reach the Parcel API.");
    }

    // The path only: query strings can hold personal data such as an email.
    logger.debug("Parcel API response", {
      method: spec.method,
      path: spec.path,
      status: response.status,
      durationMs: Math.round(performance.now() - startedAt),
    });

    if (!response.ok) throw errorFromResponse(response, text);

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined; // Rejected by the schema below.
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(root)"))];
      throw new ParcelApiError(
        "invalid_response",
        `The Parcel API answered with an unexpected format. Fields: ${fields.slice(0, 5).join(", ")}.`,
        { status: response.status, requestId: response.headers.get("x-request-id") ?? undefined },
      );
    }
    return parsed.data;
  }
}

function cancelled(): ParcelApiError {
  return new ParcelApiError("cancelled", "The request was cancelled by the caller.");
}

/**
 * How long to wait before the next attempt, or undefined when the call must not
 * be repeated. A POST without an idempotency key is not repeated by default.
 */
export function retryDelay(
  error: ParcelApiError,
  spec: Pick<RequestSpec, "method" | "idempotencyKey" | "naturallyIdempotent">,
  attempt: number,
): number | undefined {
  // A 429 was refused before doing any work, so it is always safe to repeat.
  // After a 5xx, timeout or dropped connection the write may have happened.
  const ambiguous = error.kind === "server" || error.kind === "timeout" || error.kind === "network";
  const repeatable = spec.method === "GET" || Boolean(spec.idempotencyKey) || spec.naturallyIdempotent;
  if (error.kind !== "rate_limited" && !(ambiguous && repeatable)) return undefined;

  const { retryAfterMs } = error.details;
  if (retryAfterMs !== undefined) return retryAfterMs <= MAX_WAIT_MS ? retryAfterMs : undefined;

  // Jitter keeps many clients from retrying in step.
  const backoff = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_WAIT_MS);
  return backoff * (0.5 + Math.random() / 2);
}
