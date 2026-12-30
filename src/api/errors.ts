import type * as z from "zod";
import { ErrorBody } from "./schemas.js";

export type ApiErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation"
  | "rate_limited"
  | "server"
  | "timeout"
  | "network"
  | "invalid_response"
  | "cancelled"
  | "unexpected";

interface ApiErrorDetails {
  status?: number | undefined;
  /** Machine-readable code from the API's error body. */
  code?: string | undefined;
  fieldErrors?: { field: string; message: string }[] | undefined;
  retryAfterMs?: number | undefined;
  requestId?: string | undefined;
}

/** The only error type `ParcelApiClient` throws. Messages are safe to show and to log. */
export class ParcelApiError extends Error {
  override name = "ParcelApiError";

  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly details: ApiErrorDetails = {},
  ) {
    super(message);
  }
}

function kindOf(status: number): ApiErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "unexpected";
}

/** Retry-After is either a number of seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function errorFromResponse(response: Response, bodyText: string): ParcelApiError {
  let body: z.infer<typeof ErrorBody>["error"] | undefined;
  try {
    body = ErrorBody.safeParse(JSON.parse(bodyText)).data?.error;
  } catch {
    // Not JSON, for example an HTML page from a proxy. The status is enough.
  }
  return new ParcelApiError(kindOf(response.status), body?.message ?? `HTTP ${response.status}`, {
    status: response.status,
    code: body?.code,
    fieldErrors: body?.field_errors,
    retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
    requestId: response.headers.get("x-request-id") ?? undefined,
  });
}
