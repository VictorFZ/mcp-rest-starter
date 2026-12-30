import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const minimal = { PARCEL_API_BASE_URL: "https://api.example.com/v1/", PARCEL_API_KEY: "k-123" };

describe("loadConfig", () => {
  it("applies defaults and trims the trailing slash", () => {
    expect(loadConfig(minimal)).toEqual({
      api: { baseUrl: "https://api.example.com/v1", apiKey: "k-123", timeoutMs: 10_000, maxRetries: 2 },
      transport: { type: "stdio" },
      readOnly: false,
      logLevel: "info",
    });
  });

  it("lists every problem at once and never prints a value", () => {
    const load = () =>
      loadConfig({ PARCEL_API_KEY: "", PARCEL_API_BASE_URL: "https://user:hunter2@example.com", LOG_LEVEL: "loud" });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/PARCEL_API_BASE_URL: must not contain credentials/);
    expect(load).toThrow(/PARCEL_API_KEY: is required/);
    expect(load).toThrow(/LOG_LEVEL/);
    expect(load).not.toThrow(/hunter2/);
  });

  it("requires a bearer token of at least 32 characters for http", () => {
    expect(() => loadConfig({ ...minimal, MCP_TRANSPORT: "http" })).toThrow(/MCP_HTTP_BEARER_TOKEN: is required when/);
    expect(() => loadConfig({ ...minimal, MCP_TRANSPORT: "http", MCP_HTTP_BEARER_TOKEN: "short" })).toThrow(
      /at least 32/,
    );
  });

  it("accepts .env.example as it is", () => {
    const env = parseEnv(readFileSync(new URL("../.env.example", import.meta.url), "utf8"));
    expect(loadConfig(env as NodeJS.ProcessEnv).transport).toMatchObject({ type: "http", port: 3000 });
  });
});
