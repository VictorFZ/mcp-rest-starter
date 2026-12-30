import type { Config } from "./config.js";

export type LogFields = Record<string, string | number | boolean | undefined>;
export type Logger = Record<Config["logLevel"], (message: string, fields?: LogFields) => void>;

const LEVELS = ["debug", "info", "warn", "error"] as const;

/**
 * JSON lines on stderr. stdout must stay untouched: on the stdio transport it
 * carries the protocol itself.
 *
 * `LogFields` accepts only flat primitives, so request objects and headers
 * (which hold credentials) cannot be passed in by accident.
 */
export function createLogger(
  level: Config["logLevel"],
  write: (line: string) => void = (line) => void process.stderr.write(line),
): Logger {
  const threshold = LEVELS.indexOf(level);
  const at = (name: Config["logLevel"]) => (message: string, fields: LogFields = {}) => {
    if (LEVELS.indexOf(name) < threshold) return;
    write(`${JSON.stringify({ time: new Date().toISOString(), level: name, message, ...fields })}\n`);
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
