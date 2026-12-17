/**
 * What another process on this computer is: when it started, and whether its
 * command line names a given file. Both tell a live process from a pid that
 * was handed to another program after the first one ended — after a restart,
 * or on Windows, which hands pids out again quickly.
 *
 * macOS and Linux ask ps (milliseconds). Windows has no ps: Windows PowerShell
 * 5.1 asks WMI (about a second), always by its full path, the pid and the file
 * name passed in the environment (no quoting, and a non-ASCII path survives the
 * console's code page). Whatever cannot be told reads as unknown: callers then
 * act as if the process may still be the one they look for.
 */
import { execFile, execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

/** When this computer booted, in ms since the epoch. */
export function bootTime(): number {
  return Date.now() - os.uptime() * 1000;
}

/** Windows PowerShell 5.1 by its full path (never whatever `powershell` comes first on PATH). */
export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const PS_ARGS = ["-NoProfile", "-NonInteractive", "-Command"];

/** The process's creation time in ms since the epoch, from WMI; nothing when it is gone or cannot be read. */
const START_SCRIPT = "$ErrorActionPreference = 'Stop'; try { "
  + "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$env:CLAWBOT_PID); "
  + "if ($p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } } catch { }";

/** same / other / gone / unknown: whether the process's command line contains CLAWBOT_NEEDLE. */
const COMMAND_SCRIPT = "$ErrorActionPreference = 'Stop'; try { "
  + "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$env:CLAWBOT_PID); "
  + "if ($null -eq $p) { 'gone' } elseif ([string]::IsNullOrEmpty($p.CommandLine)) { 'unknown' } "
  + "elseif ($p.CommandLine.Contains($env:CLAWBOT_NEEDLE)) { 'same' } else { 'other' } } catch { 'unknown' }";

/** `[[dd-]hh:]mm:ss`, as ps prints a process's elapsed time; seconds. */
export function parseElapsed(text: string): number | undefined {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (m === null) return undefined;
  const [, days, hours, minutes, seconds] = m;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/**
 * When process `pid` started, in ms since the epoch (to the second on macOS and
 * Linux), or undefined when that cannot be told (gone, no ps, PowerShell
 * refused). Synchronous: a caller asks once per process it meets.
 */
export function processStartedAt(pid: number, platform: NodeJS.Platform = process.platform): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try {
    if (platform === "win32") {
      const out = execFileSync(windowsPowerShell(), [...PS_ARGS, START_SCRIPT], {
        env: { ...process.env, CLAWBOT_PID: String(pid) },
        encoding: "utf-8",
        timeout: 8000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const ms = Number(out.trim().split(/\r?\n/).pop());
      return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
    }
    const out = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const seconds = parseElapsed(out);
    return seconds === undefined ? undefined : Date.now() - seconds * 1000;
  } catch {
    return undefined;
  }
}

/** What a process is, against a file its command line should name. */
export type CommandLineMatch = "same" | "other" | "gone" | "unknown";

/**
 * Whether process `pid`'s command line names `needle` (a file only the process
 * looked for has in its arguments): same, other (another program has the pid),
 * gone, or unknown (it could not be read).
 */
export function commandLineNames(pid: number, needle: string, platform: NodeJS.Platform = process.platform): Promise<CommandLineMatch> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve("gone");
  return new Promise((resolve) => {
    if (platform === "win32") {
      execFile(windowsPowerShell(), [...PS_ARGS, COMMAND_SCRIPT], {
        env: { ...process.env, CLAWBOT_PID: String(pid), CLAWBOT_NEEDLE: needle },
        encoding: "utf-8",
        timeout: 15_000,
        windowsHide: true,
      }, (err, stdout) => {
        const said = String(stdout ?? "").trim().split(/\r?\n/).pop()?.trim();
        resolve(err === null && (said === "same" || said === "other" || said === "gone") ? said : "unknown");
      });
      return;
    }
    // A UTF-8 locale: under C, ps prints a non-ASCII path in escapes and the file would never match.
    execFile("ps", ["-o", "args=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "en_US.UTF-8" },
      encoding: "utf-8",
      timeout: 3000,
    }, (err, stdout) => {
      const args = String(stdout ?? "");
      if (err === null) {
        resolve(args.includes(needle) ? "same" : "other");
        return;
      }
      // ps exits 1 when no process has the pid.
      resolve((err as { code?: unknown }).code === 1 && args.trim() === "" ? "gone" : "unknown");
    });
  });
}
