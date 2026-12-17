/**
 * Minimal leveled logger for the vendored iLink protocol layer.
 *
 * Drop-in replacement for the OpenClaw-bound logger used by
 * `@tencent-weixin/openclaw-weixin`: same surface (`debug/info/warn/error`
 * plus `withAccount`), but writes to stderr with a simple level filter so the
 * protocol code can be vendored verbatim.
 */

import fs from "node:fs";
import path from "node:path";

import { resolveStateDir } from "../storage/state-dir.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

let currentLevel: LogLevel =
  (process.env.CLAWBOT_LOG_LEVEL as LogLevel | undefined) ?? "info";

/** Change the global log level at runtime (e.g. from plugin config). */
export function setLogLevel(level: LogLevel): void {
  if (level in LEVEL_ORDER) currentLevel = level;
}

function enabled(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

function format(level: LogLevel, account: string | undefined, args: unknown[]): string {
  const ts = new Date().toISOString();
  const tag = account ? `[clawbot:${account}]` : "[clawbot]";
  const body = args
    .map((a) => (typeof a === "string" ? a : safeStringify(a)))
    .join(" ");
  return `${ts} ${level.toUpperCase()} ${tag} ${body}`;
}

function safeStringify(value: unknown): string {
  try {
    if (value instanceof Error) return String(value);
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Under DSH Desktop the host is a child of the Electron app, which keeps only
 * the last 64 KB of its stderr in memory and shows it only in the crash report
 * when the host dies, so the log is also kept in `<state>/clawbot.log`: up to
 * 2 MB, then moved to `clawbot.log.1` (one older file).
 */
const LOG_FILE = process.versions.electron === undefined ? undefined : path.join(resolveStateDir(), "clawbot.log");
const LOG_FILE_CAP = 2 * 1024 * 1024;
let logFileBytes: number | undefined;
/** After a failed rotation (a log held open on Windows) the next try waits a minute; lines keep coming. */
let rotateAfter = 0;

function emit(line: string): void {
  process.stderr.write(line + "\n");
  if (LOG_FILE === undefined) return;
  try {
    if (logFileBytes === undefined) {
      fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
      try { logFileBytes = fs.statSync(LOG_FILE).size; } catch { logFileBytes = 0; }
    }
    if (logFileBytes > LOG_FILE_CAP && Date.now() >= rotateAfter) {
      try {
        fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
        logFileBytes = 0;
      } catch {
        rotateAfter = Date.now() + 60_000;
      }
    }
    fs.appendFileSync(LOG_FILE, line + "\n", { mode: 0o600 });
    logFileBytes += Buffer.byteLength(line) + 1;
  } catch {
    // logging never throws; the next line tries again
    logFileBytes = undefined;
  }
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  withAccount(accountId: string): Logger;
}

export const logger: Logger = {
  debug(...args: unknown[]): void {
    if (enabled("debug")) emit(format("debug", undefined, args));
  },
  info(...args: unknown[]): void {
    if (enabled("info")) emit(format("info", undefined, args));
  },
  warn(...args: unknown[]): void {
    if (enabled("warn")) emit(format("warn", undefined, args));
  },
  error(...args: unknown[]): void {
    if (enabled("error")) emit(format("error", undefined, args));
  },
  withAccount(accountId: string): Logger {
    const scoped = (level: LogLevel) => (...args: unknown[]): void => {
      if (enabled(level)) emit(format(level, accountId, args));
    };
    return {
      debug: scoped("debug"),
      info: scoped("info"),
      warn: scoped("warn"),
      error: scoped("error"),
      withAccount: () => logger,
    };
  },
};
