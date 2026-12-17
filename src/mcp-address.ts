/**
 * `<state>/mcp-url`: where clawbot-mcp finds the DSH that runs the WeChat bot.
 * `dsh web` serves on 3080 unless started with another `--port`; DSH Desktop
 * runs the same web server on 127.0.0.1 with a port the system picks at every
 * launch (19387 in Desktop 0.1.7-0.2.0). Line 1 is the address, line 2 the
 * plugin instance that wrote it (its pid first): only that instance removes the
 * file, and clawbot-mcp ignores an address whose writer has exited.
 *
 * Only the instance running the bot writes it (index.ts): a second DSH waiting
 * beside it (monitor-lock.ts) cannot send WeChat messages, so clawbot-mcp must
 * not be pointed there.
 */
import fs from "node:fs";
import path from "node:path";

import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { logger } from "./ilink/util/logger.js";

export function mcpAddressPath(): string {
  return path.join(resolveStateDir(), "mcp-url");
}

export function writeMcpAddress(origin: string, instance: string): void {
  try {
    fs.mkdirSync(path.dirname(mcpAddressPath()), { recursive: true });
    fs.writeFileSync(mcpAddressPath(), `${origin}\n${instance}\n`, { mode: 0o600 });
  } catch (err) {
    logger.warn(`mcp: cannot record the address ${origin}: ${String(err)}`);
  }
}

/** Remove the file if `instance` wrote it. */
export function removeMcpAddress(instance: string): void {
  try {
    if (fs.readFileSync(mcpAddressPath(), "utf-8").split(/\r?\n/)[1] === instance) fs.rmSync(mcpAddressPath(), { force: true });
  } catch {
    // already gone
  }
}
