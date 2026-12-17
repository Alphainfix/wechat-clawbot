/**
 * Starting another program's command-line tool (Claude Code, Codex) portably.
 * Off Windows everything here is the identity, so macOS behaves exactly as before.
 *
 * On Windows npm installs three shims per command: an extension-less POSIX sh
 * script, a .cmd and a .ps1. Node can run none of them directly. libuv only
 * tries .com/.exe on an extension-less name, so the sh shim fails with ENOENT;
 * and since the CVE-2024-27980 fix, .cmd/.bat refuse to start without
 * shell:true (EINVAL). Going through cmd.exe would let WeChat text be re-parsed
 * as a command line, so a shim is resolved to what it runs instead: a native
 * .exe (Claude Code's npm bin since 2.1.113) or a JavaScript entry, run with
 * this process's own Node.
 */
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type LaunchSpec = { command: string; args: string[]; env: NodeJS.ProcessEnv };

const SCRIPT_EXTS = new Set([".js", ".mjs", ".cjs"]);
const SHIM_EXTS = new Set([".cmd", ".bat", ".ps1", ""]);

/**
 * What a package manager's shim runs, or undefined. cmd-shim (npm) writes the target relative to
 * the shim's folder as "%dp0%\…" in the .cmd, "$basedir/…" or "$basedir_win/…" in the others;
 * pnpm uses "%~dp0\…". Yarn's global shim runs another .cmd (its global .bin), which is followed
 * once. The node.exe or cmd.exe they may start the target with is skipped.
 */
export function shimTarget(shim: string, hops = 1): string | undefined {
  let text: string;
  try {
    if (fs.statSync(shim).size > 64 * 1024) return undefined;
    text = fs.readFileSync(shim, "utf8");
  } catch {
    return undefined;
  }
  const relative = /(?:%~?dp0%?|\$basedir(?:_win)?)[\\/]([^"'*\r\n]+?\.(?:exe|js|cjs|mjs|cmd))(?=["'\s]|$)/gi;
  for (const match of text.matchAll(relative)) {
    if (/^(?:node|cmd)\.exe$/i.test(path.basename(match[1]))) continue;
    const target = path.join(path.dirname(shim), match[1].replace(/[\\/]/g, path.sep));
    if (/\.cmd$/i.test(target)) return hops > 0 ? shimTarget(target, hops - 1) : undefined;
    return isUsableTarget(target) ? target : undefined;
  }
  return undefined;
}

/**
 * A target that can actually start. npm's Claude Code package ships bin\claude.exe as a small text
 * placeholder that its postinstall replaces with the real program; when that step did not run
 * (--ignore-scripts, a missing optional dependency), the placeholder must not win over a working
 * install. A real Windows program is larger than 4 KB and starts with "MZ".
 */
function isUsableTarget(file: string): boolean {
  if (path.extname(file).toLowerCase() !== ".exe") return fs.existsSync(file);
  let fd: number | undefined;
  try {
    if (fs.statSync(file).size < 4096) return false;
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(2);
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "MZ";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * How to start `file` with `args`. Throws, with a message for the user, when
 * a Windows shim cannot be resolved to something startable.
 */
export function launchSpec(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): LaunchSpec {
  if (platform !== "win32") return nativeSpec(file, args, env);
  const ext = path.extname(file).toLowerCase();
  if (SCRIPT_EXTS.has(ext)) return scriptSpec(file, args, env);
  if (SHIM_EXTS.has(ext)) {
    const target = shimTarget(file);
    if (target !== undefined) {
      return SCRIPT_EXTS.has(path.extname(target).toLowerCase())
        ? scriptSpec(target, args, env)
        : nativeSpec(target, args, env);
    }
    // A bare name is looked up on PATH by Windows itself, which finds a .exe and never a shim.
    if (ext === "" && !/[\\/]/.test(file)) return nativeSpec(file, args, env);
    throw new Error(`${path.basename(file)} 是 npm 的命令行外壳,没法直接启动;请改填它对应的 .exe,或者包里的 JavaScript 入口`);
  }
  return nativeSpec(file, args, env);
}

// DSH Desktop runs the host as Electron in Node mode: process.execPath is the app binary, which
// only runs a script with ELECTRON_RUN_AS_NODE=1 (the host's own workers start the same way).
// A JS wrapper hands its environment on, so the variable also reaches what it starts (npm's Codex
// wrapper and its codex.exe); a native install does not have that limit.
function scriptSpec(script: string, args: readonly string[], env: NodeJS.ProcessEnv): LaunchSpec {
  if ("pkg" in process) {
    throw new Error("这个 DSH 是打包成单个程序的,没法运行 JavaScript 入口;请改用对应的 .exe");
  }
  return {
    command: process.execPath,
    args: [script, ...args],
    env: process.versions.electron === undefined ? env : { ...env, ELECTRON_RUN_AS_NODE: "1" },
  };
}

// A native program must not inherit ELECTRON_RUN_AS_NODE (DSH Desktop's host runs with it): an
// Electron-based program it starts, now or later, would come up as plain Node.
function nativeSpec(exe: string, args: readonly string[], env: NodeJS.ProcessEnv): LaunchSpec {
  if (env.ELECTRON_RUN_AS_NODE === undefined) return { command: exe, args: [...args], env };
  const { ELECTRON_RUN_AS_NODE: _inherited, ...rest } = env;
  return { command: exe, args: [...args], env: rest };
}

/**
 * Where a command-line tool may be on Windows, in PATH order and then
 * `extraDirs`: per folder the native .exe first, then the npm .cmd resolved to
 * what it runs. npm's extension-less sh shim is never a candidate. Every path
 * returned exists.
 */
export function windowsCandidates(
  tool: string,
  extraDirs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs = [...(env.PATH ?? "").split(path.delimiter), ...extraDirs]
    .map((dir) => dir.trim().replace(/^"|"$/g, ""))
    .filter((dir) => dir !== "");
  const found: string[] = [];
  for (const dir of dirs) {
    const exe = path.join(dir, `${tool}.exe`);
    if (isUsableTarget(exe)) found.push(exe);
    const target = shimTarget(path.join(dir, `${tool}.cmd`));
    if (target !== undefined) found.push(target);
  }
  return [...new Set(found)];
}

/**
 * Stop a child that serves over stdio. On Windows kill() is TerminateProcess:
 * the program gets no chance to shut down, and processes it started itself are
 * outside libuv's kill-on-close job object. Closing stdin lets Codex's app-server
 * shut down on end of input; it is killed after 3 s if it has not.
 */
export function closeChild(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") {
    child.kill();
    return;
  }
  try { child.stdin?.end(); } catch { /* already closed */ }
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 3_000).unref();
}
