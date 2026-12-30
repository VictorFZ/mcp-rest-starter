import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import { ParcelApiError } from "../api/errors.js";
import type { Logger } from "../logger.js";

/**
 * Annotation presets. `openWorldHint` is false throughout: every tool talks to
 * one configured API and nothing else.
 */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
/** Adds data. Repeating the call with the same arguments changes nothing. */
export const ADDITIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
/** Cannot be undone. Clients should ask the user before running it. */
export const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export interface ErrorHints {
  /** What to do when the id does not exist. */
  notFound?: string;
  /** What to do when the resource is in the wrong state. */
  conflict?: string;
  /** For writes: how to continue when it is unknown whether the change was applied. */
  unknownOutcome?: string;
}

/** Runs a tool body and turns its result, or its failure, into an MCP tool result. */
export async function toolResult(
  logger: Logger,
  hints: ErrorHints,
  run: () => Promise<Record<string, unknown>>,
): Promise<CallToolResult> {
  try {
    const structuredContent = await run();
    return {
      structuredContent,
      // Clients that predate structured output read the text block.
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    };
  } catch (error) {
    if (error instanceof ParcelApiError) {
      return { isError: true, content: [{ type: "text", text: describeError(error, hints) }] };
    }
    logger.error("unexpected tool failure", { error: error instanceof Error ? error.message : "unknown" });
    return {
      isError: true,
      content: [{ type: "text", text: "Internal error in the MCP server. Do not retry. Tell the user to check its logs." }],
    };
  }
}

/** Error text for the model: what happened, which fields, what to do next. */
export function describeError(error: ParcelApiError, hints: ErrorHints = {}): string {
  const { status, fieldErrors = [], requestId } = error.details;
  return [
    `Error (${error.kind}${status ? `, HTTP ${status}` : ""}): ${error.message}`,
    ...fieldErrors.map(({ field, message }) => `- ${field}: ${message}`),
    `Next step: ${nextStep(error, hints)}`,
    ...(requestId ? [`Request id for support: ${requestId}`] : []),
  ].join("\n");
}

function nextStep(error: ParcelApiError, hints: ErrorHints): string {
  const { code, retryAfterMs } = error.details;
  const later = "Wait a moment and try once more. If it fails again, tell the user the Parcel API is unavailable.";

  switch (error.kind) {
    case "validation":
      return "Correct the values listed above and call the tool again.";
    case "not_found":
      return hints.notFound ?? "Check the id and call the tool again.";
    case "conflict":
      if (code === "idempotency_key_reused") {
        return "This idempotency_key was already used with different arguments. For a new operation choose a new key. To repeat the earlier one, send exactly the same arguments.";
      }
      return hints.conflict ?? "Read the resource again to see its current state before deciding.";
    case "rate_limited":
      return retryAfterMs === undefined
        ? "Wait about a minute before calling any Parcel tool again."
        : `Wait ${Math.ceil(retryAfterMs / 1000)} seconds before calling any Parcel tool again.`;
    case "unauthorized":
      return "Do not retry. Tell the user that the server's PARCEL_API_KEY is missing, wrong or revoked.";
    case "forbidden":
      return "Do not retry. Tell the user that the server's API key lacks permission for this operation.";
    case "server":
    case "timeout":
    case "network":
      return hints.unknownOutcome ?? later;
    case "invalid_response":
      return hints.unknownOutcome
        ? "Do not retry. The change was probably applied. Tell the user that the API response format changed and the result must be checked by hand."
        : "Do not retry. Tell the user that the API response format changed and this MCP server needs an update.";
    case "cancelled":
      return hints.unknownOutcome ?? "Call the tool again if the result is still needed.";
    case "unexpected":
      return "Do not retry. Report this error to the user.";
  }
}
