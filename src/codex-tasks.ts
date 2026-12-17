/**
 * 派活给 Codex: a task that runs in a Codex conversation of its own, through
 * the Codex CLI's non-interactive mode (`codex exec`), instead of in a DSH one.
 *
 * Why not DSH's own `subagent_codex` (dsh-subagent-codex): by its own README it
 * runs one turn in a throwaway thread and hands back only the final text — no
 * follow-up, no resume, and the owner can never open that conversation. Here a
 * task is one Codex thread: the first run starts it, each message_task resumes
 * it (`codex exec … resume <thread>`), and it stays in ~/.codex/sessions.
 *
 * Permissions, the owner's choice: 「approve for me」, the CLI's
 * `--approve-for-me` — the workspace-write sandbox (it writes only in the
 * task's folder) and approval requests go to Codex's automatic review instead
 * of a person (nobody is there to answer). A resume gets the same flag: it is
 * an `exec` option, given before `resume`.
 *
 * Each run is detached (a process group of its own, its output in files), so
 * a DSH restart does not stop it, and the plugin picks it up again on start
 * (by pid, checked against its command line: proc-info.ts). A run's end is the report:
 * Codex is asked to end with one line 「状态：完成 / 要你决定 / 没做成」, and
 * its last message (`-o`) is what the owner reads.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { findCodexBinary } from "./codex-rpc.js";
import { logger } from "./ilink/util/logger.js";
import { launchSpec } from "./launch.js";
import { commandLineNames } from "./proc-info.js";

/** One `codex exec` of a task: the first starts its thread, each later one resumes it. */
export type CodexRun = {
  n: number;
  pid?: number;
  startedAt: number;
  endedAt?: number;
  /** Exit code; null when a signal ended it (cancel_task), or when it ended while nobody watched. */
  exit?: number | null;
};

/** What a Codex task keeps on the task table. */
export type CodexTaskState = {
  /** `<state>/tasks/<id>`: each run's prompt, events, stderr and last message. */
  dir: string;
  threadId?: string;
  runs: CodexRun[];
};

/** A run's files. */
export function runFiles(dir: string, n: number): { prompt: string; events: string; err: string; last: string } {
  return {
    prompt: path.join(dir, `run-${n}.prompt.txt`),
    events: path.join(dir, `run-${n}.jsonl`),
    err: path.join(dir, `run-${n}.err.txt`),
    last: path.join(dir, `run-${n}.last.txt`),
  };
}

/** The run still going, if any. */
export function activeRun(state: CodexTaskState | undefined): CodexRun | undefined {
  const run = state?.runs.at(-1);
  return run !== undefined && run.endedAt === undefined ? run : undefined;
}

const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const SAFE_EFFORT = /^[a-z]{1,16}$/;

/**
 * The command line of a run. `exec` options go before `resume` (the CLI takes
 * them there; `resume` itself has no `--approve-for-me`). The instructions come
 * in on stdin (`-`). A model or effort that is not plain is dropped: they end up
 * in TOML (`-c`).
 */
export function codexArgs(opts: {
  cwd: string;
  last: string;
  threadId?: string;
  model?: string;
  effort?: string;
}): string[] {
  const args = ["exec", "--json", "--skip-git-repo-check", "--approve-for-me", "-C", opts.cwd, "-o", opts.last];
  if (opts.model !== undefined && SAFE_MODEL.test(opts.model)) args.push("-m", opts.model);
  if (opts.effort !== undefined && SAFE_EFFORT.test(opts.effort)) args.push("-c", `model_reasoning_effort="${opts.effort}"`);
  if (opts.threadId !== undefined) args.push("resume", opts.threadId);
  args.push("-");
  return args;
}

/** Variables that look like a secret stay out of Codex's environment (it signs in from ~/.codex). */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|COOKIE|AUTH)/i;
export function codexEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || SECRET_NAME.test(name) || name.startsWith("DSH_") || name.startsWith("CLAWBOT_")) continue;
    out[name] = value;
  }
  return out;
}

export type StartedRun = { ok: true; run: CodexRun; onExit: (cb: (exit: number | null) => void) => void } | { ok: false; message: string };

/**
 * Start run `n` of a task: the prompt goes into a file and in on stdin, the
 * events and stderr into files, and the process is detached (its own group,
 * unreferenced) so it outlives a DSH restart.
 */
export function startCodexRun(opts: {
  dir: string;
  n: number;
  cwd: string;
  prompt: string;
  threadId?: string;
  model?: string;
  effort?: string;
  binary?: string;
}): StartedRun {
  const files = runFiles(opts.dir, opts.n);
  let inFd: number | undefined;
  let outFd: number | undefined;
  let errFd: number | undefined;
  try {
    fs.mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(files.prompt, opts.prompt, { mode: 0o600 });
    inFd = fs.openSync(files.prompt, "r");
    outFd = fs.openSync(files.events, "a", 0o600);
    errFd = fs.openSync(files.err, "a", 0o600);
    const bin = findCodexBinary(opts.binary);
    // On Windows npm's codex.cmd, or the bin\codex.js findCodexBinary picks there, cannot be
    // started as it is: launch.ts runs the JS entry with this Node (never through cmd.exe).
    const spec = launchSpec(bin, codexArgs({ cwd: opts.cwd, last: files.last, threadId: opts.threadId, model: opts.model, effort: opts.effort }), codexEnv());
    const child = spawn(spec.command, spec.args, {
      cwd: opts.cwd,
      detached: true,
      stdio: [inFd, outFd, errFd],
      env: spec.env,
      // A dsh web started without a console would otherwise open one per run (ignored off Windows).
      windowsHide: true,
    });
    const listeners: Array<(exit: number | null) => void> = [];
    let ended: number | null | undefined;
    child.on("exit", (code) => {
      ended = code;
      for (const cb of listeners.splice(0)) cb(code);
    });
    child.on("error", (err) => {
      logger.warn(`codex task: run ${opts.n} in ${opts.dir} did not start: ${String(err).slice(0, 160)}`);
      ended = 127;
      for (const cb of listeners.splice(0)) cb(127);
    });
    child.unref();
    if (child.pid === undefined) return { ok: false, message: `Codex 没起来（${bin}）` };
    // Ours until its exit is seen: that pid cannot belong to another program before then.
    const pid = child.pid;
    liveRuns().set(pid, files.last);
    const forget = (): void => {
      if (liveRuns().get(pid) === files.last) liveRuns().delete(pid);
    };
    child.once("exit", forget);
    child.once("error", forget);
    const run: CodexRun = { n: opts.n, pid, startedAt: Date.now() };
    logger.info(`codex task: run ${opts.n} started (pid ${child.pid}) in ${opts.cwd}${opts.threadId === undefined ? "" : `, resuming ${opts.threadId}`}`);
    return {
      ok: true,
      run,
      onExit: (cb) => {
        if (ended !== undefined) cb(ended);
        else listeners.push(cb);
      },
    };
  } catch (err) {
    return { ok: false, message: `Codex 没起来：${String(err).slice(0, 160)}` };
  } finally {
    for (const fd of [inFd, outFd, errFd]) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* already closed */ }
      }
    }
  }
}

/**
 * Runs this process started whose end it has not seen yet, by pid (the value is
 * the run's output file). Such a pid cannot have gone to another program: until
 * Node has seen the exit it still holds the process (Windows does not hand out
 * a pid while a handle to it is open; elsewhere the child is not yet reaped).
 * Process-wide, so a reloaded plugin knows the runs the old one started.
 */
const LIVE_RUNS = Symbol.for("clawbot.codex-live-runs");
function liveRuns(): Map<number, string> {
  const g = globalThis as unknown as Record<symbol, Map<number, string> | undefined>;
  return (g[LIVE_RUNS] ??= new Map<number, string>());
}

/** Whether this process started that run and has not seen it end: its exit reports it (tasks.ts). */
export function startedHere(pid: number | undefined, last: string): boolean {
  return pid !== undefined && liveRuns().get(pid) === last;
}

/** Whether a process with this pid exists (EPERM: it does, it is not ours to signal). */
export function pidExists(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What a run's pid is now: the run itself, another program, gone, or unknown (could not tell). */
export type RunCheck = "same" | "other" | "gone" | "unknown";

/**
 * Whether a run's process is still that run (after a restart the pid may have
 * gone to another program): one this process started and has not seen end, or
 * a live process whose command line names this run's output file. Windows
 * answers in about a second (PowerShell), so the watch asks it only now and then.
 */
export async function checkRun(pid: number | undefined, last: string, platform: NodeJS.Platform = process.platform): Promise<RunCheck> {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return "gone";
  if (liveRuns().get(pid) === last) return "same";
  try {
    process.kill(pid, 0);
  } catch (err) {
    // Not ours to signal: another user's program, never a run this user started.
    return (err as NodeJS.ErrnoException).code === "EPERM" ? "other" : "gone";
  }
  return commandLineNames(pid, last, platform);
}

/** Stop the process at `pid` and what it started: its whole process group, TERM then KILL. Check first (stopRunChecked). */
export function stopRun(pid: number | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (platform === "win32") {
    // No process groups on Windows: taskkill /T ends the run's whole tree (npm's codex.js starts
    // codex.exe, which starts its own helpers); a plain kill would end only the first of them.
    try {
      const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      const child = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      child.on("error", (err) => logger.warn(`codex task: could not stop pid ${pid}: ${String(err).slice(0, 160)}`));
      child.unref();
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try { process.kill(pid, "SIGTERM"); } catch { return false; }
  }
  const timer = setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
  }, 5000);
  timer.unref?.();
  return true;
}

/**
 * Stop a run (cancel_task), only once its pid is known to be that run: after a
 * DSH restart the pid may belong to another program by now, and taskkill /T
 * would end that program and all it started. "ended": it was not running any
 * more; "unsure": that could not be told, so nothing was stopped.
 */
export async function stopRunChecked(pid: number | undefined, last: string, platform: NodeJS.Platform = process.platform): Promise<"stopped" | "ended" | "unsure"> {
  const now = await checkRun(pid, last, platform);
  if (now === "unknown") return "unsure";
  if (now !== "same") return "ended";
  return stopRun(pid, platform) ? "stopped" : "ended";
}

/** What a run's event file says. */
export type RunSummary = {
  threadId?: string;
  /** The last agent message (the CLI also writes it to `-o`). */
  lastMessage?: string;
  /** `turn.failed` / `error`: why it did not finish. */
  failure?: string;
  completed: boolean;
  /** The last few things it did, newest last, for task_status. */
  steps: string[];
  usage?: { input: number; cached: number; output: number };
};

/** Read `codex exec --json` events (one JSON object per line; a torn last line is skipped). */
export function readRunEvents(file: string): RunSummary {
  const out: RunSummary = { completed: false, steps: [] };
  let text = "";
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let event: { type?: unknown; thread_id?: unknown; item?: Record<string, unknown>; message?: unknown; error?: { message?: unknown }; usage?: Record<string, unknown> };
    try {
      event = JSON.parse(trimmed) as typeof event;
    } catch {
      continue;
    }
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string" && event.thread_id !== "") out.threadId = event.thread_id;
        break;
      case "item.completed": {
        const item = event.item ?? {};
        if (item.type === "agent_message" && typeof item.text === "string") {
          out.lastMessage = item.text;
          out.steps.push(`说：${oneLine(item.text, 120)}`);
        } else if (item.type === "command_execution" && typeof item.command === "string") {
          out.steps.push(`跑了：${oneLine(item.command, 100)}${typeof item.exit_code === "number" && item.exit_code !== 0 ? `（退出码 ${item.exit_code}）` : ""}`);
        } else if (item.type === "file_change") {
          out.steps.push("改了文件");
        } else if (typeof item.type === "string" && item.type !== "reasoning") {
          out.steps.push(String(item.type));
        }
        break;
      }
      case "turn.completed": {
        out.completed = true;
        const u = event.usage ?? {};
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
        out.usage = { input: num(u.input_tokens), cached: num(u.cached_input_tokens), output: num(u.output_tokens) };
        break;
      }
      case "turn.failed":
        out.failure = typeof event.error?.message === "string" ? event.error.message : out.failure ?? "这一轮失败了";
        break;
      case "error":
        if (typeof event.message === "string") out.failure = event.message;
        break;
      default:
        break;
    }
  }
  out.steps = out.steps.slice(-8);
  return out;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max).join("")}…` : flat;
}

/** The status line Codex is asked to end with. */
const STATUS_LINE = /^\s*[「“"]?\s*状态\s*[:：]\s*(.+?)\s*[」”"]?\s*$/;

/**
 * How a finished run reads to the owner: its kind (done / question / failed)
 * and the text (the last message without the status line, or why it failed).
 */
export function runOutcome(summary: RunSummary, lastFile: string | undefined, exit: number | null | undefined): { kind: "done" | "question" | "failed"; text: string } {
  let message = summary.lastMessage ?? "";
  if (lastFile !== undefined) {
    try {
      const written = fs.readFileSync(lastFile, "utf-8");
      if (written.trim() !== "") message = written;
    } catch {
      // not written (it failed before answering)
    }
  }
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  let said: string | undefined;
  const status = lines.length > 0 ? STATUS_LINE.exec(lines[lines.length - 1]) : null;
  if (status !== null) {
    said = status[1];
    lines.pop();
  }
  const body = lines.join("\n").trim();
  if (summary.failure !== undefined && !summary.completed) {
    return { kind: "failed", text: body === "" ? `Codex 没做完：${summary.failure}` : `${body}\n（Codex 没做完：${summary.failure}）` };
  }
  if (exit !== undefined && exit !== null && exit !== 0 && !summary.completed) {
    return { kind: "failed", text: body === "" ? `Codex 中途退出了（退出码 ${exit}）` : body };
  }
  if (body === "" && !summary.completed) return { kind: "failed", text: "Codex 停了，没留下回答" };
  const kind = said === undefined ? "done"
    : /要你|决定|选|问/.test(said) ? "question"
    : /没做成|失败|做不了|卡/.test(said) ? "failed"
    : "done";
  return { kind, text: body === "" ? "（Codex 没写说明）" : body };
}

/** The footer every Codex task's first message ends with. */
export function codexFooter(id: number): string {
  return [
    "",
    "——",
    `这是小bot 替机主派的活，任务编号 #${id}。你在一个没人看着的会话里，没人能当场回答你。`,
    "做完以后，最后一条消息就是给机主的回报：用几句话说清结果，有产出的文件写完整路径。",
    "最后一行单独写一个状态：「状态：完成」；做不下去写「状态：没做成」，并说清卡在哪；"
      + "要机主拿主意就停下，把选项写清楚，最后一行写「状态：要你决定」，他的回复会作为下一条消息转给你。",
  ].join("\n");
}
