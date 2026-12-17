import os from "node:os";
import path from "node:path";

/**
 * Resolve the ClawBot state directory.
 *
 * Priority:
 *   1. `CLAWBOT_STATE_DIR` (explicit override)
 *   2. `$DSH_HOME/clawbot` (DeepSeek Harness home; `DSH_HOME` defaults to
 *      `~/.dsh`)
 *   3. `~/.dsh/clawbot` (fallback when DSH_HOME is unset)
 *
 * Kept as a drop-in replacement for the OpenClaw state-dir helper so the
 * vendored protocol code compiles unchanged.
 */
export function resolveStateDir(): string {
  const explicit = process.env.CLAWBOT_STATE_DIR?.trim();
  if (explicit) return path.resolve(expandHome(explicit));
  return path.join(resolveDshHome(), "clawbot");
}

/**
 * The DSH home, by the host's own rule (resolveDshHome in
 * @deepseek-ai/dsh-home-paths): a leading "~" is expanded, then the path is
 * made absolute. Windows never expands "~" itself.
 */
export function resolveDshHome(): string {
  return path.resolve(expandHome(process.env.DSH_HOME?.trim() || path.join(os.homedir(), ".dsh")));
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}
