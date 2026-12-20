import fs from "node:fs";
import path from "node:path";
import type { Logger } from "./types.js";

const LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY_RE = /token|cookie|authorization|password|secret|passwd|api[_-]?key/i;

export interface LoggerOptions {
  level?: "debug" | "info" | "warn" | "error";
  logsDir?: string;
  echo?: boolean;
  logMessageText?: boolean;
  redactSecrets?: boolean;
}

export function truncateText(text: string, max = 200): string {
  const one = String(text ?? "").replace(/\r?\n/g, " ⏎ ");
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

function redactValue(value: unknown, keyHint = ""): unknown {
  if (SECRET_KEY_RE.test(keyHint)) return "[REDACTED]";
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, k);
    }
    return out;
  }
  return value;
}

export class FileLogger implements Logger {
  private level: number;
  private logsDir?: string;
  private echo: boolean;
  private logMessageText: boolean;
  private redactSecrets: boolean;

  constructor(opts: LoggerOptions = {}) {
    this.level = LEVELS[opts.level ?? "info"] ?? 20;
    this.logsDir = opts.logsDir;
    this.echo = opts.echo ?? true;
    this.logMessageText = opts.logMessageText ?? true;
    this.redactSecrets = opts.redactSecrets ?? true;
    if (this.logsDir) fs.mkdirSync(this.logsDir, { recursive: true });
  }

  private sanitize(data?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!data) return undefined;
    const copy: Record<string, unknown> = { ...data };
    if (!this.logMessageText && typeof copy.text === "string") copy.text = truncateText(copy.text, 30);
    if (this.redactSecrets) return redactValue(copy) as Record<string, unknown>;
    return copy;
  }

  private write(
    level: "debug" | "info" | "warn" | "error",
    event: string,
    data?: Record<string, unknown>,
    err?: unknown,
  ) {
    if (LEVELS[level] < this.level) return;
    const ts = new Date().toISOString();
    const safe = this.sanitize(data);
    const errMsg = err instanceof Error ? err.message : err !== undefined ? String(err) : undefined;
    const json = JSON.stringify({ ts, level, event, ...(errMsg ? { error: errMsg } : {}), ...(safe ?? {}) });
    const human = `[${ts}] ${level.toUpperCase()} ${event}${errMsg ? ` error=${errMsg}` : ""}${
      safe ? ` ${JSON.stringify(safe)}` : ""
    }`;
    if (this.logsDir) {
      try {
        fs.appendFileSync(path.join(this.logsDir, "daemon.jsonl"), `${json}\n`);
        fs.appendFileSync(path.join(this.logsDir, "daemon.log"), `${human}\n`);
      } catch {
        // logging must never crash the daemon
      }
    }
    if (this.echo) {
      const stream = level === "warn" || level === "error" ? process.stderr : process.stdout;
      stream.write(`${human}\n`);
    }
  }

  debug(event: string, data?: Record<string, unknown>) {
    this.write("debug", event, data);
  }
  info(event: string, data?: Record<string, unknown>) {
    this.write("info", event, data);
  }
  warn(event: string, data?: Record<string, unknown>) {
    this.write("warn", event, data);
  }
  error(event: string, err?: unknown, data?: Record<string, unknown>) {
    this.write("error", event, data, err);
  }
}

export function createNullLogger(): Logger {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}
