import * as z from "zod";

/** Thrown when the environment is invalid. The message lists every problem at once. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

const integer = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const EnvSchema = z
  .object({
    PARCEL_API_BASE_URL: z
      .url({ protocol: /^https?$/, error: "must be an http(s) URL, for example https://api.example.com/v1" })
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !url.search && !url.hash;
      }, "must not contain credentials, a query string or a fragment"),
    // Header values must be printable ASCII, and fetch would fail obscurely otherwise.
    PARCEL_API_KEY: z.string().regex(/^[\x21-\x7e]+$/, "must be printable ASCII without spaces"),
    PARCEL_API_TIMEOUT_MS: integer(10_000, 100, 60_000),
    PARCEL_API_MAX_RETRIES: integer(2, 0, 5),
    MCP_TRANSPORT: z.enum(["stdio", "http"]).default("stdio"),
    MCP_HTTP_HOST: z.string().default("127.0.0.1"),
    MCP_HTTP_PORT: integer(3000, 0, 65_535),
    MCP_HTTP_BEARER_TOKEN: z.string().min(32, "must be at least 32 characters").optional(),
    MCP_ALLOWED_ORIGINS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    MCP_READ_ONLY: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  })
  .superRefine((env, ctx) => {
    if (env.MCP_TRANSPORT === "http" && !env.MCP_HTTP_BEARER_TOKEN) {
      ctx.addIssue({
        code: "custom",
        path: ["MCP_HTTP_BEARER_TOKEN"],
        message: "is required when MCP_TRANSPORT=http",
      });
    }
  });

export interface Config {
  api: { baseUrl: string; apiKey: string; timeoutMs: number; maxRetries: number };
  transport:
    | { type: "stdio" }
    | { type: "http"; host: string; port: number; bearerToken: string; allowedOrigins: string[] };
  readOnly: boolean;
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // `FOO=` in an env file means "not set", not "set to an empty string".
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value?.trim()));
  const parsed = EnvSchema.safeParse(present);

  if (!parsed.success) {
    // Report names and rules only. Values may be secrets.
    const problems = parsed.error.issues.map((issue) => {
      const name = String(issue.path[0]);
      return `  - ${name}: ${name in present || issue.code === "custom" ? issue.message : "is required"}`;
    });
    throw new ConfigError(
      `Invalid configuration:\n${problems.join("\n")}\nSee .env.example for every variable and a working local setup.`,
    );
  }

  const e = parsed.data;
  return {
    api: {
      baseUrl: e.PARCEL_API_BASE_URL.replace(/\/+$/, ""),
      apiKey: e.PARCEL_API_KEY,
      timeoutMs: e.PARCEL_API_TIMEOUT_MS,
      maxRetries: e.PARCEL_API_MAX_RETRIES,
    },
    transport:
      e.MCP_TRANSPORT === "http"
        ? {
            type: "http",
            host: e.MCP_HTTP_HOST,
            port: e.MCP_HTTP_PORT,
            bearerToken: e.MCP_HTTP_BEARER_TOKEN!, // guaranteed by superRefine
            allowedOrigins: e.MCP_ALLOWED_ORIGINS,
          }
        : { type: "stdio" },
    readOnly: e.MCP_READ_ONLY,
    logLevel: e.LOG_LEVEL,
  };
}
