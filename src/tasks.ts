/**
 * 派活: work the WeChat bot hands to a DSH conversation of its own, and follows.
 *
 * The owner says (on WeChat or at the desktop pet) 「开个会话把…做了，做完告诉我」.
 * The bot calls `dispatch_task`: a new conversation starts in the folder named,
 * gets the instructions and a footer with the task's number, and works in the
 * web UI. When it is done, stuck, or needs the owner to decide, it calls
 * `report_task`: the owner gets that on WeChat and on the desktop pet (ledger
 * origin `task`), the bot gets a copy in its own conversation, and the task
 * table is updated. A turn that ends without a report is reported anyway, from
 * its last reply, so a task never goes quiet.
 *
 * Built on what is already here, nothing made twice: the new
 * conversation is started like /mcp/create's (startDshSession), messages go
 * in through sendToDshSession, its tail is read with readDshSession, and a
 * report reaches the owner through notifyOwner (WeChat, the backlog when WeChat
 * refuses, the desktop pet, the copy into the bot's conversation).
 *
 * ## The table
 *
 * `<state>/tasks.jsonl` (0600): one line per change, the whole record; on load
 * the last line of each id wins. Numbers count up from 1 and are never reused,
 * so 「任务 3」 means one task for good. One table per process (globalThis): DSH
 * reloads this plugin without disposing the old instance.
 *
 * Tasks run on this computer only for now.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";

import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { logger } from "./ilink/util/logger.js";
import { zonedStamp } from "./localtime.js";
import { FileMark } from "./file-mark.js";
import { readDshSession, sendToDshSession, startDshSession } from "./dsh-sessions.js";
import { NOTIFY_TOOL, notifyOwner, type OwnerNotifyDeps } from "./owner-notify.js";
import { failureLabel } from "./backlog.js";
import { SUBAGENT_HIDDEN_TOOLS, TASK_HIDDEN_TOOLS, fenceAgent, fenceLabel, fencedPreset, parentSessionOf } from "./tool-fence.js";
import {
  activeRun, checkRun, codexFooter, pidExists, readRunEvents, runFiles, runOutcome, startCodexRun, startedHere,
  stopRunChecked, type CodexTaskState, type RunCheck,
} from "./codex-tasks.js";

export const TASKS_FILE = "tasks.jsonl";
/** The worker's tool, global like notify_wechat; the WeChat conversation hides it. */
export const REPORT_TOOL = "report_task";
/** What the messages the bot puts into a task's conversation are tagged with. */
export const TASK_SOURCE = "plugin:clawbot-task";

export type TaskStatus = "running" | "question" | "done" | "failed" | "cancelled" | "stopped";
const STATUSES = new Set<string>(["running", "question", "done", "failed", "cancelled", "stopped"]);
/** How much of a dispatched task's instructions its record keeps (TaskRecord.ask). */
const ASK_MAX = 2000;

/** The instructions as a record keeps them: trimmed, at most ASK_MAX characters (whole code points). */
function askOf(body: string): string {
  const chars = [...body.trim()];
  return chars.length > ASK_MAX ? `${chars.slice(0, ASK_MAX).join("")}…` : chars.join("");
}

export type TaskRecord = {
  id: number;
  title: string;
  /** Which computer it runs on. */
  computer: "mac";
  /** Who works on it: a DSH conversation (the default, also when absent) or Codex (codex-tasks.ts). */
  agent?: "dsh" | "codex";
  cwd: string;
  /** The DSH conversation; a Codex task has `codex:<id>` here (no DSH conversation). */
  sessionId: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  /** The last report (or what the fallback saw): its kind (a status, or `progress`), text and time. */
  last?: { kind: string; text: string; at: number };
  /** A Codex task's thread and runs. */
  codex?: CodexTaskState;
  /** The model its DSH conversation runs on, as the host had it right after the start (12-04: the bot guessed one). */
  model?: TaskModel;
  /**
   * What dispatch_task asked for (its instructions, the first ASK_MAX characters), for the board's task history.
   * Absent on tasks from before, and on the inbox's own tasks: their items keep what was asked.
   */
  ask?: string;
  /**
   * Where the request the bot dispatched it for was written (the bridge's turnPlace): 微信, 定时任务,
   * 网页, 桌宠 · Mac … The board and the task history say so; absent on tasks from before (all WeChat's)
   * and on the inbox's own.
   */
  from?: string;
  /**
   * Where the task came from when it was not the bot's dispatch_task: the
   * inbox (inbox.ts), one task per group of items. Its reports go back the way
   * the items asked (a comment thread, or the owner), through the hook below.
   */
  source?: { kind: "inbox"; group: string };
};

/** How a status reads to the owner. */
export const STATUS_LABEL: Record<string, string> = {
  running: "进行中",
  question: "等你决定",
  done: "做完了",
  failed: "没做成",
  cancelled: "已取消",
  stopped: "停了，没回报",
  progress: "进度",
  waiting: "等子代理",
};

// ------------------------------------------------------------------ the table

export class TaskTable {
  readonly file: string;
  private tasks = new Map<number, TaskRecord>();
  /** The conversations of every task: a cheap test for each of the host's session events. */
  private sessions = new Set<string>();
  /** Read again whenever another DSH on this computer has written to the file since (file-mark.ts). */
  private readonly mark: FileMark;
  /** Told after every put (the inbox's board shows the tasks). */
  private listeners = new Set<() => void>();

  constructor(file: string) {
    this.file = file;
    this.mark = new FileMark(file);
  }

  private load(): void {
    if (!this.mark.changed()) return;
    this.tasks = new Map();
    this.sessions = new Set();
    const text = this.mark.read();
    if (text === null) return; // none yet
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const r = JSON.parse(line) as Partial<TaskRecord>;
        if (!Number.isSafeInteger(r.id) || (r.id as number) <= 0 || typeof r.title !== "string" || typeof r.sessionId !== "string"
          || typeof r.cwd !== "string" || !STATUSES.has(r.status as string)) continue;
        this.tasks.set(r.id as number, r as TaskRecord);
        this.sessions.add(r.sessionId as string);
      } catch {
        // a torn line
      }
    }
  }

  /** Whether `sessionId` is a task's conversation. */
  isTaskSession(sessionId: string): boolean {
    this.load();
    return this.sessions.has(sessionId);
  }

  /** Newest first. */
  list(): TaskRecord[] {
    this.load();
    return [...this.tasks.values()].sort((a, b) => b.id - a.id);
  }

  get(id: number): TaskRecord | undefined {
    this.load();
    return this.tasks.get(id);
  }

  /** The (newest) task whose conversation is `sessionId`. */
  bySession(sessionId: string): TaskRecord | undefined {
    return this.list().find((t) => t.sessionId === sessionId);
  }

  nextId(): number {
    this.load();
    let max = 0;
    for (const id of this.tasks.keys()) if (id > max) max = id;
    return max + 1;
  }

  /** Called after every change; returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Keep `record` (a new task or a change), in memory and on disk. */
  put(record: TaskRecord): TaskRecord {
    this.load();
    this.tasks.set(record.id, record);
    this.sessions.add(record.sessionId);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const created = !fs.existsSync(this.file);
      const line = `${JSON.stringify(record)}\n`;
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      this.mark.appended(Buffer.byteLength(line));
      if (created) {
        try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
      }
    } catch (err) {
      logger.warn(`tasks: could not write ${this.file} (kept in memory): ${String(err).slice(0, 160)}`);
    }
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* a watcher's problem */ }
    }
    return record;
  }
}

const TABLES = Symbol.for("clawbot.task-tables");

/** The process's table for `<state>/tasks.jsonl` (or for `file`). */
export function taskTable(file: string = path.join(resolveStateDir(), TASKS_FILE)): TaskTable {
  const g = globalThis as unknown as Record<symbol, Map<string, TaskTable> | undefined>;
  const tables = (g[TABLES] ??= new Map<string, TaskTable>());
  let table = tables.get(file);
  if (table === undefined) {
    table = new TaskTable(file);
    tables.set(file, table);
  }
  return table;
}

/** Conversations whose current turn has already reported (the fallback leaves those alone). Process-wide. */
const REPORTED = Symbol.for("clawbot.task-reported");
function reportedTurns(): Set<string> {
  const g = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  return (g[REPORTED] ??= new Set<string>());
}

/** Where each task conversation's current turn started (its turn/start event): the fallback quotes only what that turn said. */
type TurnStart = { seq?: number; at: number };
const TURN_STARTS = Symbol.for("clawbot.task-turn-starts");
function turnStarts(): Map<string, TurnStart> {
  const g = globalThis as unknown as Record<symbol, Map<string, TurnStart> | undefined>;
  return (g[TURN_STARTS] ??= new Map<string, TurnStart>());
}

/** A message of this turn: after its turn/start in the log (by sequence number; by time where a number is missing). */
function saidInTurn(start: TurnStart | undefined, m: { seq?: unknown; at?: unknown }): boolean {
  if (start === undefined) return true;
  if (start.seq !== undefined && typeof m.seq === "number") return m.seq > start.seq;
  return typeof m.at === "number" && m.at >= start.at;
}

// ------------------------------------------------------------------ the fence

/**
 * Tools a task's conversation does not get (tool-fence.ts TASK_HIDDEN_TOOLS):
 * the WeChat session's list, minus report_task, plus DSH's ask_user_question.
 * Nobody watches it in the web UI:
 * - `ask_user_question` (the standard preset's, dsh-tool-ask-user in its
 *   default "legacy" mode) shows its card there only and waits for an answer
 *   with no time limit. The task would hang where nobody sees it, and the
 *   fallback would never tell the owner: that turn never ends.
 * - `notify_wechat` reaches the owner past the task table.
 * - the rest for the WeChat session's reasons (plugin_manager, cordis_inspect,
 *   computer use, present, goals, restart_harness, ...): a task reads web pages
 *   and AlphainO comments with nobody watching, so a planted line matters more.
 * report_task does both jobs: a question goes to the owner (status
 * `question`) and the turn ends; the answer comes back as a new message
 * (message_task). Its subagents get SUBAGENT_HIDDEN_TOOLS.
 */
export { TASK_HIDDEN_TOOLS };

/** Agents already fenced. Process-wide: DSH reloads this plugin without disposing the old instance. */
const FENCED = Symbol.for("clawbot.task-fenced");
function fencedAgents(): WeakSet<object> {
  const g = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
  return (g[FENCED] ??= new WeakSet<object>());
}

/**
 * The subagents a task's conversation started, and theirs: child session id →
 * its parent's. A subagent gets a tool set of its own (dsh-subagent composes
 * the child's scope from the preset, not from the parent's scope), so the
 * task's fence does not reach it: it would have ask_user_question again, in a
 * conversation nobody watches either. And while one is still working, the task
 * has not stopped: the runtime wakes the parent when it finishes. Filled from
 * the session events (a child's header names its parent, whose events come
 * first). Process-wide, like the rest.
 */
const FAMILY = Symbol.for("clawbot.task-family");
function taskFamily(): Map<string, string> {
  const g = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
  return (g[FAMILY] ??= new Map<string, string>());
}

/**
 * Subagent runs still open, by the task conversation they work for (task
 * session id → run ids). Counted from the host's own lifecycle edges,
 * `subagent/start` and `subagent/end` (dsh-subagent), which cover in-process
 * children and out-of-process ones alike (claude_code over ACP,
 * subagent_codex): looking at child agents missed the latter, and took a child
 * that was idle but not yet settled for a finished one. The host ends a run
 * right after it wakes the parent with the result (notifySettlement, then the
 * end edge, in one synchronous step), so the parent's next turn sees it closed.
 * Process-wide; a DSH restart starts it empty, as the runs themselves are gone.
 */
const RUNS = Symbol.for("clawbot.task-runs");
function openRuns(): Map<string, Set<string>> {
  const g = globalThis as unknown as Record<symbol, Map<string, Set<string>> | undefined>;
  return (g[RUNS] ??= new Map<string, Set<string>>());
}

/** The subagent runs open for task conversation `sessionId` (its own and its subagents'). */
export function openSubagentRuns(sessionId: string): number {
  return openRuns().get(sessionId)?.size ?? 0;
}

type LifecycleInfo = { runId?: unknown };
type FenceableAgent = {
  ctx?: {
    tools?: { restrict?: (filter: { deny?: readonly string[] }) => unknown };
    on?: (name: string, cb: (info: LifecycleInfo) => void) => unknown;
  };
};

/**
 * Count the subagent runs started from this agent's scope (and, the host
 * dispatching each edge to the parent's scope chain, from its subagents' too)
 * under task conversation `root`. The listeners go when the agent does.
 */
function watchRuns(agent: FenceableAgent, root: string): void {
  const on = agent.ctx?.on;
  if (typeof on !== "function") return;
  const runs = (): Set<string> => {
    const all = openRuns();
    let set = all.get(root);
    if (set === undefined) {
      set = new Set<string>();
      all.set(root, set);
    }
    return set;
  };
  try {
    on.call(agent.ctx, "subagent/start", (info) => {
      if (info?.runId !== undefined) runs().add(String(info.runId));
    });
    on.call(agent.ctx, "subagent/end", (info) => {
      if (info?.runId !== undefined) runs().delete(String(info.runId));
    });
  } catch (err) {
    logger.warn(`tasks: cannot follow ${root}'s subagents: ${String(err).slice(0, 160)}`);
  }
}

/**
 * Fence the live agent of task conversation `sessionId` (tool-fence.ts): a
 * conversation woken again (DSH restarted, the web UI opened it, message_task)
 * runs on a new agent, which `agent/created` or the first of its session
 * events fences before its first model request (the host dispatches them as
 * they are written). Returns false when there is no live agent (nothing to
 * fence yet). `root` is the task conversation it works for (itself, for the
 * task's own agent; a subagent gets SUBAGENT_HIDDEN_TOOLS): its subagent runs
 * are counted under it (watchRuns).
 */
export function fenceTaskAgent(ctx: Context, sessionId: string, root: string = sessionId): boolean {
  let agent: FenceableAgent | undefined;
  try {
    agent = ctx.agents.get(SessionId(sessionId)) as unknown as FenceableAgent | undefined;
  } catch {
    agent = undefined;
  }
  if (agent === undefined || agent === null || typeof agent !== "object") return false;
  const fenced = fencedAgents();
  if (!fenced.has(agent)) {
    fenced.add(agent);
    watchRuns(agent, root);
  }
  // The task's own list, or a subagent's (tool-fence.ts): restrictions, DSH 0.3's own root that leaves
  // the names out of the model's tool list, and a guard that refuses a call. Again on a known agent:
  // a newer instance of this plugin brings the list up to date.
  return fenceAgent(
    agent,
    sessionId === root ? TASK_HIDDEN_TOOLS : SUBAGENT_HIDDEN_TOOLS,
    fenceLabel(sessionId === root ? "task" : "subagent", sessionId, root),
    root,
  );
}

// ------------------------------------------------------------------ helpers

/** The footer every task's first message ends with. */
export function taskFooter(id: number): string {
  return [
    "",
    "——",
    `这是小bot 替机主派的活，任务编号 #${id}。这个会话没人在网页上看着。`,
    `做完、做不下去、或者需要机主决定的时候，调用 ${REPORT_TOOL}（task_id 填 ${id}），用一两句话说清结果、卡在哪、或者要他选什么；`
      + "有产出的文件，把完整路径写进 files。中间进展不用每步都报，跑得很久时才报一次进度（status 填 progress）。",
    "要他拿主意时（status 填 question），把选项写清楚，问完就停下等，不要替他决定：他的回复会由小bot 作为新消息转进这个对话。",
    `不要用 notify_wechat 或者别的办法自己发微信，${REPORT_TOOL} 会替你转给他。`,
  ].join("\n");
}

/** `3`, `#3`, `任务3`, 3 → 3. */
export function taskNumber(raw: unknown): number | undefined {
  const m = /(\d+)/.exec(String(raw ?? ""));
  if (m === null) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** The folder a task works in: an absolute path, or `~` / `~/…`; empty is the home folder. */
export function taskFolder(raw: unknown): string {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (t === "" || t === "~") return os.homedir();
  if (t.startsWith("~/")) return path.join(os.homedir(), t.slice(2));
  return t;
}

/** `~/Claude/x` for a folder under home, for the owner's eyes. */
function shortPath(p: string): string {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p;
}

function stamp(ms: number): string {
  return zonedStamp(new Date(ms));
}

function line(t: TaskRecord, live: { running?: boolean; archived?: boolean } = {}): string {
  const running = t.agent === "codex" ? activeRun(t.codex) !== undefined : live.running === true;
  const state = live.archived === true ? "会话已归档" : running && t.status === "running" ? "正在跑" : STATUS_LABEL[t.status] ?? t.status;
  const model = t.model === undefined ? "" : `，${t.model.model}${t.model.effort === undefined ? "" : ` ${t.model.effort}`}`;
  const last = t.last === undefined ? "" : ` · 最后（${STATUS_LABEL[t.last.kind] ?? t.last.kind}，${stamp(t.last.at)}）：${[...t.last.text].slice(0, 60).join("")}`;
  return `#${t.id} ${t.title}（${t.agent === "codex" ? "Codex，" : ""}${state}，${shortPath(t.cwd)}${model}）${last}`;
}

/**
 * Whether the owner archived this conversation in the web UI. The host's
 * archived-session gate then refuses every step it would take (the turn ends
 * `blocked`, the message it was woken with is dropped), and archiving stops a
 * running turn (`aborted`). Unknown (an old host) reads as not archived.
 */
export function taskArchived(ctx: Context, sessionId: string): boolean {
  try {
    const registry = ctx.get("workspaceRegistry") as { archivedSessionIds?: readonly unknown[] } | undefined;
    const ids = registry?.archivedSessionIds;
    return Array.isArray(ids) && ids.some((id) => String(id) === sessionId);
  } catch {
    return false;
  }
}

/** What relayToTask says when the conversation is archived. */
const ARCHIVED_RELAY = "它的会话被机主在网页里归档了，DSH 不会再让归档的会话跑，转进去的话也会被丢掉。要接着做，请机主先在网页里取消归档；或者重新派一个";

/**
 * How a follow-up reads in a task's conversation: the owner's own words and
 * the bot's additions are marked apart (12-04: the bot's own plan went in as
 * 「[小bot 转达机主的话]」 and the task took it for the owner's).
 */
export function relayText(ownerWords: string, note: string): string {
  const owner = ownerWords.trim();
  const mine = note.trim();
  if (owner !== "" && mine !== "") return `[小bot 转来]\n机主的原话：「${owner}」\n小bot 的补充（小bot 自己的安排，不是机主的原话）：${mine}`;
  if (owner !== "") return `[小bot 转来机主的原话] 「${owner}」`;
  return `[小bot 的安排，不是机主的原话] ${mine}`;
}

// ------------------------------------------------------------------ task models

/** The model a task's conversation runs on. */
export type TaskModel = { provider: string; model: string; effort?: string };

/** The parts of the host's `llm` service read here; old hosts lack some. */
type TaskLlm = {
  listProviders?: () => readonly { id: string; name?: string }[];
  listModels?: (provider: string) => Promise<readonly { id: string; name?: string }[]>;
  resolveModelInfo?: (provider: string, model: string) => Promise<{
    reasoning?: { efforts?: readonly { id: string }[]; defaultEffort?: string };
  } | undefined>;
  resolveCallConfig?: (config: { provider: string; model: string; reasoningEffort?: string }, signal?: AbortSignal) => Promise<unknown>;
};

function hostService<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx.get(name) as T | null | undefined) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The settings' task model, when both halves are set. */
function configModel(config: TaskModelConfig): TaskModel | undefined {
  const provider = config.taskProvider.trim();
  const model = config.taskModel.trim();
  const effort = config.taskEffort.trim();
  if (provider === "" || model === "") return undefined;
  return { provider, model, ...(effort === "" ? {} : { effort }) };
}

/** Low to high; an id not listed here ranks below every listed one. */
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** The deepest thinking a model offers (「最高的思考深度」); off and none never count. */
export function highestEffort(ids: readonly string[]): string | undefined {
  const usable = ids.filter((id) => id !== "off" && id !== "none");
  let best = usable.at(-1);
  for (const id of usable) {
    if (EFFORT_ORDER.indexOf(id) > EFFORT_ORDER.indexOf(best ?? "")) best = id;
  }
  return best;
}

/** One provider's models, or none when it will not list them in time. */
async function modelsOf(llm: TaskLlm, provider: string): Promise<readonly { id: string; name?: string }[]> {
  if (typeof llm.listModels !== "function") return [];
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      llm.listModels(provider),
      new Promise<readonly { id: string; name?: string }[]>((resolve) => { timer = setTimeout(() => resolve([]), 8000); }),
    ]);
  } catch {
    return [];
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The model the owner named (`provider/model`, a model id, or a unique part of
 * one): exact ids first, then a unique match by id or name. When two providers
 * carry the same id, the one the settings use for tasks wins; otherwise ask.
 */
async function findModel(llm: TaskLlm, wanted: string, config: TaskModelConfig): Promise<{ ok: true; route: TaskModel } | { ok: false; message: string }> {
  let providers: readonly { id: string }[];
  try {
    providers = llm.listProviders?.() ?? [];
  } catch (err) {
    return { ok: false, message: `查不了模型：DSH 列 provider 时出错（${String(err).slice(0, 80)}）` };
  }
  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const named = wanted.slice(0, slash).toLowerCase();
    const provider = providers.find((p) => p.id.toLowerCase() === named);
    if (provider !== undefined) {
      const rest = wanted.slice(slash + 1);
      const models = await modelsOf(llm, provider.id);
      const model = models.find((m) => m.id === rest) ?? models.find((m) => m.id.toLowerCase() === rest.toLowerCase());
      // Not in its list: the host may still know it; resolveModelInfo decides.
      return { ok: true, route: { provider: provider.id, model: model?.id ?? rest } };
    }
  }
  const rows = (await Promise.all(providers.map(async (p) => (await modelsOf(llm, p.id)).map((m) => ({ provider: p.id, model: m.id, name: m.name ?? m.id }))))).flat();
  const lower = wanted.toLowerCase();
  const show = (list: readonly { provider: string; model: string; name: string }[]): string =>
    list.slice(0, 30).map((r) => `${r.provider}/${r.model}${r.name === r.model ? "" : `（${r.name}）`}`).join("、")
      + (list.length > 30 ? ` 等 ${list.length} 个` : "");
  const choose = (list: readonly { provider: string; model: string; name: string }[]): TaskModel | undefined => {
    const one = list.length === 1 ? list[0] : list.find((r) => r.provider === config.taskProvider.trim());
    return one === undefined ? undefined : { provider: one.provider, model: one.model };
  };
  const exact = rows.filter((r) => r.model.toLowerCase() === lower || `${r.provider}/${r.model}`.toLowerCase() === lower);
  if (exact.length > 0) {
    const picked = choose(exact);
    return picked !== undefined ? { ok: true, route: picked } : { ok: false, message: `「${wanted}」有好几个：${show(exact)}，写成 provider/model 再派` };
  }
  const near = rows.filter((r) => r.model.toLowerCase().includes(lower) || r.name.toLowerCase().includes(lower));
  if (near.length === 1) return { ok: true, route: { provider: near[0]!.provider, model: near[0]!.model } };
  if (near.length > 1) return { ok: false, message: `「${wanted}」对得上好几个：${show(near)}，写成 provider/model 再派` };
  return { ok: false, message: rows.length === 0 ? `找不到「${wanted}」：这个 DSH 列不出模型` : `没有叫「${wanted}」的模型。能用的有：${show(rows)}` };
}

/**
 * The model and thinking depth for one task, when the owner named them
 * (dispatch_task's model / effort). Nothing named: undefined, the settings'
 * task model applies. Checked with the host before anything is started, so a
 * wrong name costs no conversation and no task number.
 */
export async function pickTaskModel(
  ctx: Context,
  config: TaskModelConfig,
  rawModel: unknown,
  rawEffort: unknown,
): Promise<{ ok: true; pick?: TaskModel } | { ok: false; message: string }> {
  const wanted = typeof rawModel === "string" ? rawModel.trim() : "";
  const depth = typeof rawEffort === "string" ? rawEffort.trim() : "";
  if (wanted === "" && depth === "") return { ok: true };
  const llm = hostService<TaskLlm>(ctx, "llm");
  if (typeof llm?.resolveModelInfo !== "function") return { ok: false, message: "这个 DSH 查不了模型，不能按名字挑；model 和 effort 留空就用设置里的派活模型" };
  let route: TaskModel | undefined;
  if (wanted === "") {
    // Only the depth: the model the task would get anyway.
    const set = configModel(config);
    const fallback = hostService<{ currentSelection?: () => { provider?: string; model?: string } | undefined }>(ctx, "agentDefaultModel")?.currentSelection?.();
    route = set !== undefined ? { provider: set.provider, model: set.model }
      : typeof fallback?.provider === "string" && typeof fallback.model === "string" ? { provider: fallback.provider, model: fallback.model } : undefined;
    if (route === undefined) return { ok: false, message: "不知道这个任务会用哪个模型，只给思考档位换不了；把 model 也写上" };
  } else {
    const found = await findModel(llm, wanted, config);
    if (!found.ok) return found;
    route = found.route;
  }
  let efforts: string[];
  try {
    const info = await llm.resolveModelInfo(route.provider, route.model);
    efforts = (info?.reasoning?.efforts ?? []).map((e) => e.id);
  } catch (err) {
    return { ok: false, message: `${route.provider}/${route.model} 用不了：${String(err).slice(0, 160)}` };
  }
  let effort: string | undefined;
  if (depth !== "") {
    if (efforts.length === 0) return { ok: false, message: `${route.provider}/${route.model} 没有思考档位，effort 留空` };
    effort = /^(highest|最高|最深|最大)$/i.test(depth) ? highestEffort(efforts) : efforts.find((id) => id.toLowerCase() === depth.toLowerCase());
    if (effort === undefined) {
      return { ok: false, message: `${route.provider}/${route.model} 的思考档位只有 ${efforts.join("、")}（最高是 ${highestEffort(efforts) ?? efforts.at(-1)}）` };
    }
  } else {
    // The settings' own model keeps the settings' depth.
    const set = configModel(config);
    if (set !== undefined && set.provider === route.provider && set.model === route.model) effort = set.effort;
  }
  // The host's own check where it has one: a provider default this model refuses shows up here, not mid-task.
  if (typeof llm.resolveCallConfig === "function") {
    try {
      await llm.resolveCallConfig({ provider: route.provider, model: route.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }, AbortSignal.timeout(15_000));
    } catch (err) {
      return { ok: false, message: `${route.provider}/${route.model}${effort === undefined ? "" : `（${effort}）`} 用不了：${String(err).slice(0, 160)}` };
    }
  }
  return { ok: true, pick: { provider: route.provider, model: route.model, ...(effort === undefined ? {} : { effort }) } };
}

/** The model a conversation is on, read back from its agent (what it really runs, not what was asked). */
function sessionModel(ctx: Context, sessionId: string): TaskModel | undefined {
  try {
    const agent = ctx.agents.get(SessionId(sessionId)) as unknown as
      { model?: { current?: () => { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined } } | undefined;
    const now = agent?.model?.current?.();
    if (typeof now?.provider !== "string" || typeof now.model !== "string") return undefined;
    return { provider: now.provider, model: now.model, ...(typeof now.reasoningEffort === "string" ? { effort: now.reasoningEffort } : {}) };
  } catch {
    return undefined;
  }
}

/** For the bot and the owner: `minimax-cn/MiniMax-M4（思考 max）`. */
export function modelLabel(model: TaskModel | undefined): string {
  if (model === undefined) return "网页的默认模型";
  return `${model.provider}/${model.model}${model.effort === undefined ? "（思考档位没指定，用默认）" : `（思考 ${model.effort}）`}`;
}

/** An existing absolute folder. */
function isFolder(p: string): boolean {
  try {
    return path.isAbsolute(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Who may give out work: the owner (or a turn with no WeChat sender: the desktop pet, a reminder). */
function refusal(deps: { getAccount: () => ResolvedWeixinAccount | null; activeSender: () => string | undefined }): string | undefined {
  const owner = deps.getAccount()?.userId;
  const sender = deps.activeSender();
  if (sender === undefined) return undefined;
  if (owner === undefined || owner === "") return "不知道机主是谁（登录信息里没有用户 id），派活不开放。";
  return sender.toLowerCase() === owner.toLowerCase() ? undefined : "派活只对机主开放。";
}

const RENDERED_TEXT = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean", required: true },
    summary: { type: "string", required: true },
  },
} as const;

type LiveTaskAgent = {
  status?: string;
  cancel?: (reason: unknown, opts?: unknown) => void;
};

// ------------------------------------------------ starting, relaying, stopping

/** The model settings a new task's conversation reads (hot fields, read per call). */
export type TaskModelConfig = { taskProvider: string; taskModel: string; taskEffort: string };

/**
 * A new DSH task: a conversation in `cwd`, fenced, on the table, then `body`
 * with the footer as its first message. dispatch_task and the inbox both start
 * tasks here. `stage` says how far it got when it fails.
 */
export async function startDshTask(
  ctx: Context,
  config: TaskModelConfig,
  table: TaskTable,
  opts: { name: string; body: string; cwd: string; source?: TaskRecord["source"]; model?: TaskModel; ask?: string; from?: string },
): Promise<{ ok: true; task: TaskRecord } | { ok: false; stage: "start" | "send"; message: string }> {
  const id = table.nextId();
  const fullTitle = `任务 #${id}：${[...opts.name].slice(0, 40).join("")}`;
  // The model the owner named for this one (pickTaskModel), else the settings' task model, else the web UI's default.
  const chosen = opts.model ?? configModel(config);
  let started;
  try {
    // A default preset that runs code (PTC) is swapped for the standard one (tool-fence.ts).
    const agentPreset = await fencedPreset(ctx, `task #${id}`);
    started = await startDshSession(ctx, {
      cwd: opts.cwd,
      title: fullTitle,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(chosen === undefined ? {} : {
        provider: chosen.provider, model: chosen.model, ...(chosen.effort === undefined ? {} : { reasoningEffort: chosen.effort }),
      }),
      kind: TASK_SOURCE,
    });
  } catch (err) {
    return { ok: false, stage: "start", message: String(err).slice(0, 160) };
  }
  if (!started.ok) return { ok: false, stage: "start", message: started.message };
  // Before its first message: no question card nobody sees, no WeChat past the table.
  fenceTaskAgent(ctx, started.sessionId);
  // What it really runs on, read back from its agent (the receipt and list_tasks say this one).
  const runsOn = sessionModel(ctx, started.sessionId) ?? chosen;
  // On the table before the first message: a quick report must find its task.
  const now = Date.now();
  const task = table.put({
    id, title: fullTitle, computer: "mac", cwd: opts.cwd, sessionId: started.sessionId, status: "running", createdAt: now, updatedAt: now,
    ...(runsOn === undefined ? {} : { model: runsOn }),
    ...(opts.ask === undefined ? {} : { ask: askOf(opts.ask) }),
    ...(opts.from === undefined ? {} : { from: opts.from }),
    ...(opts.source === undefined ? {} : { source: opts.source }),
  });
  let sent;
  try {
    sent = await sendToDshSession(ctx, started.sessionId, `${opts.body}\n${taskFooter(id)}`, { kind: TASK_SOURCE, wake: true });
  } catch (err) {
    sent = { ok: false as const, message: String(err).slice(0, 160) };
  }
  if (!sent.ok) {
    table.put({ ...task, status: "failed", updatedAt: Date.now(), last: { kind: "failed", text: `要求没送进去：${sent.message}`, at: Date.now() } });
    return { ok: false, stage: "send", message: sent.message };
  }
  logger.info(`tasks: #${id} dispatched to ${started.sessionId} in ${opts.cwd}${opts.source === undefined ? "" : ` (from the ${opts.source.kind})`}`);
  return { ok: true, task };
}

/** Pass `text` into a DSH task's conversation (woken if closed); a finished task is running again. */
export async function relayToTask(
  ctx: Context,
  table: TaskTable,
  task: TaskRecord,
  text: string,
): Promise<{ ok: true; steered: boolean } | { ok: false; message: string }> {
  // The host would take it out of the queue and then refuse the turn: the words would just vanish (12-04).
  if (taskArchived(ctx, task.sessionId)) return { ok: false, message: ARCHIVED_RELAY };
  let sent;
  try {
    sent = await sendToDshSession(ctx, task.sessionId, text, { kind: TASK_SOURCE, wake: true });
  } catch (err) {
    return { ok: false, message: String(err).slice(0, 160) };
  }
  if (!sent.ok) return { ok: false, message: sent.message };
  const now = table.get(task.id) ?? task;
  if (now.status !== "running") table.put({ ...now, status: "running", updatedAt: Date.now() });
  return { ok: true, steered: sent.delivered === "steered" };
}

/**
 * Stop a task: marked cancelled first (the turn that ends because of this is
 * not "stopped without a report"), then its running turn and its in-process
 * subagents (out-of-process ones, Claude Code or Codex, run to their end; their
 * result can wake it, but a cancelled task does not report). A Codex task's
 * running process group, once its pid is known to still be that run
 * (`unsure`: that could not be told, so nothing was stopped).
 */
export async function cancelTaskRun(
  ctx: Context, table: TaskTable, task: TaskRecord, reason: string,
): Promise<{ stopped: boolean; helpers: number; unsure?: boolean }> {
  table.put({ ...task, status: "cancelled", updatedAt: Date.now() });
  if (task.agent === "codex") {
    const run = activeRun(task.codex);
    if (run === undefined || task.codex === undefined) return { stopped: false, helpers: 0 };
    const outcome = await stopRunChecked(run.pid, runFiles(task.codex.dir, run.n).last);
    if (outcome === "unsure") {
      logger.warn(`tasks: #${task.id}: could not tell whether pid ${String(run.pid)} is still its Codex run; left it running (${reason})`);
    }
    return { stopped: outcome === "stopped", helpers: 0, unsure: outcome === "unsure" };
  }
  const live = (sessionId: string): LiveTaskAgent | undefined => {
    try {
      return ctx.agents.get(SessionId(sessionId)) as unknown as LiveTaskAgent | undefined;
    } catch {
      return undefined;
    }
  };
  const agent = live(task.sessionId);
  let stopped = false;
  if (agent?.status === "running" && typeof agent.cancel === "function") {
    try {
      agent.cancel({ kind: "hook", reason });
      stopped = true;
    } catch (err) {
      logger.warn(`tasks: cancelling #${task.id} failed: ${String(err).slice(0, 160)}`);
    }
  }
  let helpers = 0;
  for (const [child] of taskFamily()) {
    let root = taskFamily().get(child);
    for (let hops = 0; root !== undefined && root !== task.sessionId && hops < 8; hops += 1) root = taskFamily().get(root);
    if (root !== task.sessionId) continue;
    const sub = live(child);
    if (sub?.status === "running" && typeof sub.cancel === "function") {
      try {
        sub.cancel({ kind: "hook", reason });
        helpers += 1;
      } catch (err) {
        logger.warn(`tasks: cancelling #${task.id}'s subagent ${child} failed: ${String(err).slice(0, 160)}`);
      }
    }
  }
  return { stopped, helpers };
}

// ------------------------------------------------------------- the bot's tools

export type TaskToolDeps = {
  /** The plugin's root context: agents, sessionController, sessionQuery. */
  ctx: Context;
  /** Read per call (hot fields). */
  config: { taskProvider: string; taskModel: string; taskEffort: string; taskCodexModel?: string; taskCodexEffort?: string; codexBinary?: string };
  getAccount: () => ResolvedWeixinAccount | null;
  activeSender: () => string | undefined;
  /** Where the running turn's request was written (TaskRecord.from); absent: not said. */
  place?: () => string | undefined;
  table: () => TaskTable;
};

/** What dispatch_task answers in a round that was stopped before it started anything. */
const STOPPED_BEFORE_DISPATCH = "这一轮已经停止，没有派出去。";

/** Register dispatch_task, list_tasks, task_status, message_task and cancel_task on the WeChat bot's agent. */
export function registerTaskTools(agentCtx: Context, deps: TaskToolDeps): void {
  const { ctx } = deps;
  const live = (sessionId: string): LiveTaskAgent | undefined => ctx.agents.get(SessionId(sessionId)) as unknown as LiveTaskAgent | undefined;
  const liveState = (t: TaskRecord): { running: boolean; archived: boolean } => ({
    running: t.agent !== "codex" && live(t.sessionId)?.status === "running",
    archived: t.agent !== "codex" && taskArchived(ctx, t.sessionId),
  });

  agentCtx.tools.register(
    defineTool({
      name: "dispatch_task",
      description:
        "派活. When the owner says 派活 / 派个活 / 开个会话去做 / 交给另一个会话 / 让别的会话做 / 放到后台做, ALWAYS call "
        + "this — even for a job you could finish yourself in seconds: they want it done in a separate conversation "
        + "(and may be trying this out), so never do that job yourself in this chat. It starts a NEW DSH conversation "
        + "on this computer in the folder given, sends your instructions with a footer that numbers the task and tells "
        + "it to report back, and returns at once; the work happens in the web UI. When it finishes, gets stuck or "
        + "needs the owner to decide, its report reaches the owner on WeChat and you get a copy here "
        + "([DSH 会话「任务 #N…」发给用户的]). Reply with the task number only; do not do or predict the result. "
        + "For a conversation that already exists use send_to_dsh_session instead. Only for the owner. "
        + "agent=codex gives it to Codex instead (OpenAI's coding agent, in a Codex conversation of its own, on the "
        + "owner's ChatGPT plan: slower and costlier) — only when the owner asks for Codex (让 Codex 做 / 派给 Codex). "
        + "It runs on the task model from the plugin settings unless the owner names a model or a thinking depth for "
        + "this task (用 M4 / 用 MiniMax / 最高的思考深度…): then pass model and/or effort. The result names the model it "
        + "really runs on: tell the owner that one, never guess or name another.",
      parameters: {
        title: { type: "string", required: true, description: "A short name for the task, in the owner's words (it becomes the conversation's title)." },
        instructions: {
          type: "string",
          required: true,
          description: "What to do, complete and self-contained: the new conversation has none of this chat. "
            + "Relay the owner's words (用户在微信里说:…) and add the paths and facts it needs.",
        },
        folder: { type: "string", description: "The folder to work in: an absolute path, or one starting with ~/. Empty means the home folder." },
        agent: {
          type: "string",
          enum: ["dsh", "codex"],
          description: "Who does it: dsh (the default) = a new DSH conversation here; codex = Codex, only when the owner asks for Codex.",
        },
        model: {
          type: "string",
          description: "Only when the owner names a model for this task: provider/model as the web UI lists it "
            + "(e.g. minimax-cn/MiniMax-M4), or just the model's name (MiniMax-M4, M4). Empty = the settings' task model. Not for Codex.",
        },
        effort: {
          type: "string",
          description: "Only when the owner asks for a thinking depth for this task: one of the model's efforts (low, high, max…), "
            + "or highest for 最高 / 最深. Empty = the settings' depth for the settings' model, else the model's default. Not for Codex.",
        },
      },
      output: { schema: RENDERED_TEXT, render: (_args, value) => [{ type: "text", text: value.summary }] },
      async execute(args, exec) {
        const { title, instructions, folder, agent, model, effort } = args as {
          title?: string; instructions?: string; folder?: string; agent?: string; model?: string; effort?: string;
        };
        const why = refusal(deps);
        if (why !== undefined) return { ok: false, summary: why };
        // The round was stopped (「停」 on WeChat, the stop button): nothing is dispatched (G3 review).
        const stopped = (): boolean => (exec as { signal?: AbortSignal } | undefined)?.signal?.aborted === true;
        if (stopped()) return { ok: false, summary: STOPPED_BEFORE_DISPATCH };
        const name = (title ?? "").trim();
        const body = (instructions ?? "").trim();
        if (name === "" || body === "") return { ok: false, summary: "标题和要求都要写，没有派出去。" };
        const cwd = taskFolder(folder);
        const table = deps.table();
        const id = table.nextId();
        const fullTitle = `任务 #${id}：${[...name].slice(0, 40).join("")}`;
        let from: string | undefined;
        try {
          from = deps.place?.();
        } catch {
          from = undefined;
        }
        if (agent === "codex") {
          const sent = dispatchToCodex({ deps, table, id, name, fullTitle, cwd, body, ...(from === undefined ? {} : { from }) });
          const named = `${model ?? ""}${effort ?? ""}`.trim() !== "";
          return sent.ok && named ? { ...sent, summary: `${sent.summary}（Codex 用它自己的模型设置，model 和 effort 没用上。）` } : sent;
        }
        // Checked before anything starts: a wrong name costs no conversation and no number.
        const picked = await pickTaskModel(ctx, deps.config, model, effort);
        if (!picked.ok) return { ok: false, summary: `没派出去：${picked.message}。` };
        if (stopped()) return { ok: false, summary: STOPPED_BEFORE_DISPATCH };
        const started = await startDshTask(ctx, deps.config, table, {
          name, body, cwd, ask: body, ...(picked.pick === undefined ? {} : { model: picked.pick }), ...(from === undefined ? {} : { from }),
        });
        if (!started.ok) {
          return { ok: false, summary: started.stage === "start" ? `没派出去：${started.message}` : `会话开好了，但要求没送进去：${started.message}` };
        }
        // Stopped while it started: what they stopped includes it, and no line of the stop could name it yet.
        if (stopped()) {
          await cancelTaskRun(ctx, table, started.task, `wechat: the round that dispatched task #${started.task.id} was stopped`).catch(() => undefined);
          return { ok: false, summary: `这一轮已经停止；刚派出的 #${started.task.id} 已经取消。` };
        }
        return {
          ok: true,
          summary: `已派出 #${started.task.id}「${name}」：新会话「${started.task.title}」在 ${shortPath(cwd)}，`
            + `用 ${modelLabel(started.task.model)}，在网页里做。`
            + "做完、卡住或要机主决定时它会回报，机主微信上会收到，你这里也会收到一份。",
        };
      },
    }),
  );

  agentCtx.tools.register(
    defineTool({
      name: "list_tasks",
      description: "The tasks you gave out with dispatch_task, newest first: number, title, state (正在跑 / 等你决定 / 做完了 / 会话已归档…), "
        + "folder, the model it runs on, and the last report.",
      parameters: {},
      output: { schema: RENDERED_TEXT, render: (_args, value) => [{ type: "text", text: value.summary }] },
      async execute() {
        const tasks = deps.table().list().slice(0, 12);
        if (tasks.length === 0) return { ok: true, summary: "还没有派过活。" };
        return { ok: true, summary: tasks.map((t) => line(t, liveState(t))).join("\n") };
      },
    }),
  );

  agentCtx.tools.register(
    defineTool({
      name: "task_status",
      description: "One task in detail: its state and the last few messages of its conversation.",
      parameters: { task_id: { type: "string", required: true, description: "The task number, e.g. 3." } },
      output: { schema: RENDERED_TEXT, render: (_args, value) => [{ type: "text", text: value.summary }] },
      async execute(args) {
        const id = taskNumber((args as { task_id?: unknown }).task_id);
        const task = id === undefined ? undefined : deps.table().get(id);
        if (task === undefined) return { ok: false, summary: "没有这个任务编号，用 list_tasks 看看有哪些。" };
        if (task.agent === "codex") return { ok: true, summary: codexStatus(task) };
        let tail = "";
        try {
          const messages = await readDshSession(ctx, task.sessionId);
          tail = (messages ?? []).slice(-6)
            .map((m) => `${m.role === "user" ? "→" : "←"} ${stamp(m.at)} ${[...m.text.replace(/\s+/g, " ")].slice(0, 300).join("")}`)
            .join("\n");
        } catch (err) {
          tail = `（读不到会话：${String(err).slice(0, 100)}）`;
        }
        return { ok: true, summary: `${line(task, liveState(task))}\n${tail}`.trim() };
      },
    }),
  );

  agentCtx.tools.register(
    defineTool({
      name: "message_task",
      description: "Pass a follow-up into a task's conversation. owner_words = what the owner said for it, copied exactly "
        + "(their answer to a 〔任务 #N 等你决定〕 question, an instruction they gave); note = anything you add or decided "
        + "yourself (context, a change of plan), which reaches it marked as yours, not the owner's. Give either or both; "
        + "never put your own words in owner_words. It is woken if it is not open; a finished task starts working again. "
        + "A task whose conversation the owner archived cannot run: it is refused, say so.",
      parameters: {
        task_id: { type: "string", required: true, description: "The task number, e.g. 3." },
        owner_words: { type: "string", description: "The owner's own words for this task, copied exactly. Empty when they said nothing for it." },
        note: { type: "string", description: "Your own addition or arrangement; marked as yours." },
      },
      output: { schema: RENDERED_TEXT, render: (_args, value) => [{ type: "text", text: value.summary }] },
      async execute(args) {
        const why = refusal(deps);
        if (why !== undefined) return { ok: false, summary: why };
        // `text` was this tool's one field before 12-04: whose words it held was never said, so it counts as the bot's.
        const { task_id, owner_words, note, text } = args as { task_id?: unknown; owner_words?: string; note?: string; text?: string };
        const id = taskNumber(task_id);
        const table = deps.table();
        const task = id === undefined ? undefined : table.get(id);
        if (task === undefined) return { ok: false, summary: "没有这个任务编号，用 list_tasks 看看有哪些。" };
        const owner = (owner_words ?? "").trim();
        const mine = [note, text].map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => s !== "").join("\n");
        if (owner === "" && mine === "") return { ok: false, summary: "owner_words 和 note 都是空的，没有转。" };
        const relay = relayText(owner, mine);
        if (task.agent === "codex") return messageCodex({ deps, table, task, relay });
        const sent = await relayToTask(ctx, table, task, relay);
        if (!sent.ok) return { ok: false, summary: `没转进去：${sent.message}。` };
        return { ok: true, summary: `已转给 #${task.id}${sent.steered ? "（它正在跑，下一步就会看到）" : ""}。` };
      },
    }),
  );

  agentCtx.tools.register(
    defineTool({
      name: "cancel_task",
      description: "Stop a task: its conversation's current turn is cancelled and the task is marked cancelled. Only when the owner asks.",
      parameters: { task_id: { type: "string", required: true, description: "The task number, e.g. 3." } },
      output: { schema: RENDERED_TEXT, render: (_args, value) => [{ type: "text", text: value.summary }] },
      async execute(args) {
        const why = refusal(deps);
        if (why !== undefined) return { ok: false, summary: why };
        const id = taskNumber((args as { task_id?: unknown }).task_id);
        const table = deps.table();
        const task = id === undefined ? undefined : table.get(id);
        if (task === undefined) return { ok: false, summary: "没有这个任务编号，用 list_tasks 看看有哪些。" };
        const { stopped, helpers, unsure } = await cancelTaskRun(ctx, table, task, `wechat: the owner cancelled task #${task.id}`);
        if (task.agent === "codex") {
          if (unsure) {
            return {
              ok: true,
              summary: `#${task.id} 已取消，但 Codex 那一轮没去停：DSH 重启过，没能确认原来的进程号还是它，怕停错别的程序。它要是还在跑，跑完也不会回报。`,
            };
          }
          return { ok: true, summary: `#${task.id} 已取消${stopped ? "，Codex 正在跑的那一轮停了" : "（Codex 这会儿没在跑）"}。` };
        }
        return {
          ok: true,
          summary: `#${task.id} 已取消${stopped ? "，正在跑的那一轮停了" : "（它这会儿没在跑）"}${helpers > 0 ? `，它的 ${helpers} 个子代理也停了` : ""}。`,
        };
      },
    }),
  );
}

// ------------------------------------------------------- the worker's tool

export type ReportDeps = OwnerNotifyDeps & { table: () => TaskTable };

type ReportSlot = { ctx: Context; deps: ReportDeps; registered: boolean };
const SLOT = Symbol.for("clawbot.report-task");
const slots = globalThis as unknown as Record<symbol, ReportSlot | undefined>;

/**
 * Who hears about a task that has a `source` (the inbox's, inbox.ts): it
 * writes the report where the items asked and answers for the tool. Undefined
 * from it, or no hook, and the report goes to the owner as for any task.
 */
export type TaskReportHook = (
  ctx: Context, deps: ReportDeps, task: TaskRecord, kind: string, text: string,
) => Promise<{ ok: boolean; summary: string } | undefined>;
const REPORT_HOOK = Symbol.for("clawbot.task-report-hook");

export function setTaskReportHook(hook: TaskReportHook | undefined): void {
  (globalThis as unknown as Record<symbol, TaskReportHook | undefined>)[REPORT_HOOK] = hook;
}

/** Tell the owner about a task (report or fallback): WeChat, the desktop pet, the bot's copy; ledger origin `task`. */
export async function tellOwner(
  ctx: Context, deps: ReportDeps, task: TaskRecord, kind: string, text: string, heading?: string, detail?: string,
): Promise<{ ok: boolean; summary: string }> {
  if (task.source !== undefined) {
    const hook = (globalThis as unknown as Record<symbol, TaskReportHook | undefined>)[REPORT_HOOK];
    if (hook !== undefined) {
      const handled = await hook(ctx, deps, task, kind, text);
      if (handled !== undefined) return handled;
    }
  }
  // `heading` says what happened when the kind's own label would not (an archived conversation is "stopped", not "finished").
  const label = heading ?? STATUS_LABEL[kind] ?? kind;
  // A question waits on the owner: say how to answer (the bot sees this too, in its copy, and relays with message_task).
  const how = kind === "question" ? "（直接回我就行，我转给它）" : "";
  const outcome = await notifyOwner(ctx, deps, {
    text: `〔任务 #${task.id} ${label}〕${task.title.replace(/^任务 #\d+：/, "")}：${text}${how}`,
    summary: `任务 #${task.id} ${label}：${[...text].slice(0, 60).join("")}`,
    source: "DSH",
    origin: task.title,
    ledgerOrigin: "task",
    // The error as the host gave it: only in the bot's copy (the owner reads failureLabel's words).
    ...(detail === undefined ? {} : { detail }),
  });
  if (!outcome.ok) return { ok: false, summary: `没发出去：${outcome.message}` };
  if (outcome.deferred === true) return { ok: true, summary: outcome.message };
  return { ok: true, summary: "已转给机主（微信和桌宠上都有）。" };
}

/**
 * Register `report_task` for every DSH conversation (the plugin's root
 * context, like notify_wechat): it refuses in any conversation that is not
 * the task's own.
 */
export function registerReportTaskTool(ctx: Context, deps: ReportDeps): void {
  const existing = slots[SLOT];
  if (existing?.registered === true) {
    existing.ctx = ctx;
    existing.deps = deps;
    return;
  }
  const slot: ReportSlot = { ctx, deps, registered: false };
  slots[SLOT] = slot;
  const serving = (): ReportSlot => slots[SLOT] ?? slot;
  const tool = defineTool({
    name: REPORT_TOOL,
    description:
      "Report on a task the WeChat bot handed to this conversation (its first message ends with 「任务编号 #N」): "
      + "when it is done, when it cannot go on, when the owner has to decide something, or (rarely) progress on a "
      + "long one. The owner gets it on WeChat and the desktop pet; do not also send it with notify_wechat. "
      + "Only for the task this conversation was given.",
    parameters: {
      task_id: { type: "string", required: true, description: "The task number from the first message, e.g. 3." },
      status: {
        type: "string",
        required: true,
        enum: ["done", "failed", "question", "progress"],
        description: "done = finished; failed = cannot be done, or stuck; question = the owner must decide (say the options), "
          + "then stop and wait: the answer comes in as a new message (nobody watches this conversation in the web UI); "
          + "progress = a long task's interim state.",
      },
      text: { type: "string", required: true, description: "One or two sentences the owner reads on the phone: the result, where it is stuck, or what to choose." },
      files: { type: "string", description: "Optional: full paths of the files it produced, one per line." },
    },
    output: { schema: RENDERED_TEXT, render: (_args, value) => [{ type: "text", text: value.summary }] },
    async execute(args, exec) {
      const { ctx: c, deps: d } = serving();
      const { task_id, status, text, files } = args as { task_id?: unknown; status?: string; text?: string; files?: string };
      const id = taskNumber(task_id);
      const table = d.table();
      const task = id === undefined ? undefined : table.get(id);
      if (task === undefined) return { ok: false, summary: "没有这个任务编号：只有小bot 派来的会话才用这个工具。" };
      const caller = String((exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id ?? "");
      if (caller !== task.sessionId) return { ok: false, summary: `任务 #${task.id} 不是这个会话的，没有回报。` };
      // Cancelled: whatever woke it (a subagent's result) does not reopen it; message_task does.
      if (task.status === "cancelled") return { ok: false, summary: `任务 #${task.id} 机主已经取消了，这条没有转给他，不用再做了。` };
      const kind = status === "done" || status === "failed" || status === "question" || status === "progress" ? status : undefined;
      if (kind === undefined) return { ok: false, summary: "status 只能是 done、failed、question 或 progress。" };
      const body = (text ?? "").trim();
      if (body === "") return { ok: false, summary: "回报是空的，没有发。" };
      const paths = (files ?? "").split("\n").map((p) => p.trim()).filter((p) => p !== "");
      const full = paths.length === 0 ? body : `${body}\n文件：${paths.join("\n")}`;
      try {
        const told = await tellOwner(c, d, task, kind, full);
        // Reported once it went out or was kept for later (audit A6): a report that was lost leaves the
        // turn's end to say it did not report (watchTurnEnd), instead of nobody hearing anything.
        if (told.ok) {
          reportedTurns().add(task.sessionId);
          const now = Date.now();
          table.put({ ...(table.get(task.id) ?? task), status: kind === "progress" ? "running" : kind, updatedAt: now, last: { kind, text: full, at: now } });
        }
        return told;
      } catch (err) {
        logger.warn(`${REPORT_TOOL}: ${String(err).slice(0, 200)}`);
        return { ok: false, summary: `没发出去：${String(err).slice(0, 200)}` };
      }
    },
  });
  const register = (): (() => void) => {
    const off = ctx.tools.register(tool);
    slot.registered = true;
    return () => {
      off();
      if (slots[SLOT] === slot) slot.registered = false;
    };
  };
  const scoped = ctx as unknown as { effect?: (fn: () => () => void, label?: string) => void };
  if (typeof scoped.effect === "function") scoped.effect(register, `clawbot: ${REPORT_TOOL}`);
  else register();
  logger.info(`${REPORT_TOOL}: registered for every DSH conversation (it answers only in a task's own)`);
}

// ---------------------------------------------------------------- the fallback

const FAILED = new Set(["error", "max-tokens", "blocked"]);

/** What a task's fallback offers when running it again may help: a missing report, a timeout, a busy server, no network. */
const AGAIN = "回我一句，我让它接着做。";
/** A turn one of DSH's checks would not let run (`blocked`): run again, it most likely meets the same check. */
const BLOCKED_NEXT = "再让它做多半还是一样；可以在网页里打开它的会话看看原因，或者让我重新派一个。";

/**
 * What the owner can do about a task's failed turn: 「回我一句」 only where running it again may help.
 * A used-up quota or a key that does not work fails the same way until the owner changes something.
 */
export function failedTaskNext(reason: unknown): string {
  const code = (reason as { error?: { code?: unknown } } | undefined)?.error?.code;
  if (code === "QUOTA" || code === "ACCOUNT_QUOTA") return "要接着做，先给这个模型充值，或者让我换个模型重新派。";
  if (code === "INVALID_CREDENTIAL") return "要接着做，先在 DSH 里换一个能用的 key，或者让我换个模型重新派。";
  return AGAIN;
}

/**
 * A task's turn that ends without a report is reported anyway: its last reply
 * (or the error) goes to the owner, so a task never goes quiet. Feed this the
 * host's session events; it runs only for conversations on the table, and
 * leaves the event before it writes anything (the host refuses an append to a
 * session while it is publishing one of its events).
 */
export function onTaskSessionEvent(
  ctx: Context,
  deps: ReportDeps,
  session: { id: unknown },
  event: { type: string; data?: unknown; seq?: unknown; time?: unknown },
): void {
  const sessionId = String(session.id);
  const table = deps.table();
  if (!table.isTaskSession(sessionId)) {
    // A subagent of a task's conversation (or of one of its subagents) is just as unwatched: fence it too.
    const family = taskFamily();
    if (!family.has(sessionId)) {
      const parent = parentSessionOf(ctx, sessionId);
      if (parent === undefined || !(table.isTaskSession(parent) || family.has(parent))) return;
      family.set(sessionId, parent);
      logger.info(`tasks: ${sessionId} is a subagent of ${parent}, in a task`);
    }
    let root = family.get(sessionId);
    for (let hops = 0; root !== undefined && !table.isTaskSession(root) && hops < 8; hops += 1) root = family.get(root);
    fenceTaskAgent(ctx, sessionId, root !== undefined && table.isTaskSession(root) ? root : sessionId);
    return;
  }
  // Any event of a task's conversation: a newly woken agent is fenced here, before its first request.
  fenceTaskAgent(ctx, sessionId);
  if (event.type !== "turn/start" && event.type !== "turn/end") return;
  const task = table.bySession(sessionId);
  if (task === undefined) return;
  const reported = reportedTurns();
  if (event.type === "turn/start") {
    reported.delete(sessionId);
    turnStarts().set(sessionId, {
      ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
      at: typeof event.time === "number" ? event.time : Date.now(),
    });
    return;
  }
  if (reported.delete(sessionId)) return;
  // Only while it is working on the task: once it reported done (or a question,
  // or was cancelled), turns the owner has with it in the web UI are theirs.
  if (task.status !== "running") return;
  const reason = (event.data as { reason?: { kind?: unknown; error?: { message?: unknown } } } | undefined)?.reason;
  const startedAt = turnStarts().get(sessionId);
  setTimeout(() => {
    void (async () => {
      const now = deps.table().get(task.id);
      if (now === undefined || now.status !== "running") return;
      const ended = typeof reason?.kind === "string" ? reason.kind : "";
      // Archived by the owner: the host stopped the turn (aborted) or refused it (blocked), and will not run it again.
      const archived = taskArchived(ctx, sessionId);
      const failed = !archived && FAILED.has(ended);
      // A message was waiting (the owner's, a subagent's result): it is on its next turn, whose end decides.
      let live: { status?: string } | undefined;
      try {
        live = ctx.agents.get(SessionId(sessionId)) as unknown as { status?: string } | undefined;
      } catch {
        live = undefined;
      }
      if (live?.status === "running") return;
      // It handed work to a subagent (in-process, Claude Code, Codex) and is waiting for it: not stopped.
      // The host wakes it with the result, and that turn reports (or falls back) again. Kept on the
      // table, so a DSH restart in between is noticed (resumeDshTasks).
      const runs = failed || archived ? 0 : openSubagentRuns(sessionId);
      if (runs > 0) {
        const at = Date.now();
        deps.table().put({ ...now, updatedAt: at, last: { kind: "waiting", text: `在等它派出去的 ${runs} 个子代理`, at } });
        logger.info(`tasks: #${now.id}'s turn ended while ${runs} subagent run(s) still go; waiting for them`);
        return;
      }
      let lastReply = "";
      try {
        const messages = await readDshSession(ctx, sessionId);
        // Only what it said in this turn: a turn refused before its first step said nothing (it used to quote an older one).
        lastReply = [...(messages ?? [])].reverse().find((m) => m.role === "assistant" && saidInTurn(startedAt, m))?.text ?? "";
      } catch {
        lastReply = "";
      }
      const said = [...lastReply.replace(/\s+/g, " ").trim()].slice(0, 300).join("");
      const kind = failed ? "failed" : "stopped";
      let heading: string | undefined;
      let why: string;
      let detail: string | undefined;
      // What the owner can do next. A missing report, or an error that may pass: one message to the bot
      // (message_task) and it goes on.
      let again = AGAIN;
      if (archived) {
        heading = "停了：会话被归档";
        why = "它的会话被归档了，DSH 停下了这一轮，也不会再让它跑。要接着做，先在网页里取消归档，再跟我说一声；或者我重新派一个";
        again = "";
      } else if (ended === "aborted") {
        heading = "被停下了";
        why = "这一轮被停下了（网页里点了停止，或者别的东西停了它），它还没回报";
        again = "";
      } else if (ended === "blocked") {
        // Blocked at its first step (the usual case) it did nothing; blocked later, it did say something.
        why = said === "" ? "DSH 没让它开始，什么都没做" : "DSH 中途没让它继续";
        again = BLOCKED_NEXT;
      } else if (failed) {
        why = `出错了，${failureLabel(reason)}`;
        detail = `出错原文：${String(reason?.error?.message ?? ended).slice(0, 200)}`;
        again = failedTaskNext(reason);
        logger.info(`tasks: #${now.id}'s turn failed: ${String(reason?.error?.message ?? ended).slice(0, 160)}`);
      } else {
        why = "这一轮做完了，但它没给我回话";
      }
      const text = `${why}。${again}${said === "" ? "" : `它最后说：${said}`}`;
      const at = Date.now();
      deps.table().put({ ...now, status: kind, updatedAt: at, last: { kind, text, at } });
      if (archived || ended === "aborted") logger.info(`tasks: #${now.id}'s turn ended ${archived ? "in an archived conversation" : "aborted"}; telling the owner`);
      try {
        await tellOwner(ctx, deps, now, kind, text, heading, detail);
      } catch (err) {
        logger.warn(`tasks: telling the owner about #${now.id} failed: ${String(err).slice(0, 160)}`);
      }
    })();
  }, fallbackDelayMs);
}

/** How long the fallback waits after a turn ends: time for a waiting message to start the next turn. Tests shorten it. */
let fallbackDelayMs = 1500;
export function setFallbackDelay(ms: number): void {
  fallbackDelayMs = ms;
}

/**
 * At start, after a DSH restart: the tasks that were still working when it
 * stopped. Their turn was cut off (the host closes it in the log without a
 * turn/end event) and their subagents are gone, so nothing would ever report
 * them; they are reported now, the owner told one message starts them again.
 * Only right after the process started: a plugin reload in a running DSH (the
 * host reloads this plugin in place) leaves its tasks alone.
 */
export function resumeDshTasks(
  ctx: Context,
  deps: ReportDeps,
  opts: { afterMs?: number; uptimeLimitS?: number; botElsewhere?: () => string | undefined; retryMs?: number; giveUpMs?: number } = {},
): void {
  if (process.uptime() > (opts.uptimeLimitS ?? 180)) return;
  const retryMs = opts.retryMs ?? 15_000;
  // Long enough for a lock left by the DSH before this one to be taken over (monitor-lock.ts: 90 s at most).
  const giveUpAt = Date.now() + (opts.afterMs ?? 30_000) + (opts.giveUpMs ?? 300_000);
  let saidElsewhere: string | undefined;
  const look = (): void => {
    void (async () => {
      // Another DSH on this computer runs the WeChat bot (monitor-lock.ts): the tasks' conversations
      // are that DSH's, so none of them is running here and every one would read as cut off. Looked at
      // again until the lock is settled: a lock the DSH before this one left behind is taken over soon.
      const elsewhere = opts.botElsewhere?.();
      if (elsewhere !== undefined) {
        if (Date.now() >= giveUpAt) {
          logger.info(`tasks: ${elsewhere} runs the WeChat bot and its tasks; not checking them from this DSH`);
          return;
        }
        if (saidElsewhere !== elsewhere) logger.info(`tasks: ${elsewhere} runs the WeChat bot for now; checking the tasks again in ${Math.round(retryMs / 1000)} s`);
        saidElsewhere = elsewhere;
        setTimeout(look, retryMs).unref?.();
        return;
      }
      for (const task of deps.table().list()) {
        if (task.agent === "codex" || task.status !== "running") continue;
        let live: { status?: string } | undefined;
        try {
          live = ctx.agents.get(SessionId(task.sessionId)) as unknown as { status?: string } | undefined;
        } catch {
          live = undefined;
        }
        if (live?.status === "running" || openSubagentRuns(task.sessionId) > 0) continue;
        const waited = task.last?.kind === "waiting";
        const text = waited
          ? "DSH 重启的时候它正在等它派出去的子代理，那部分活没了。回我一句，我让它接着做。"
          : "DSH 重启的时候它正在做，那一轮被打断了。回我一句，我让它接着做。";
        const at = Date.now();
        const now = deps.table().put({ ...task, status: "stopped", updatedAt: at, last: { kind: "stopped", text, at } });
        logger.info(`tasks: #${task.id} was cut off by a DSH restart${waited ? " while it waited for subagents" : ""}; telling the owner`);
        try {
          await tellOwner(ctx, deps, now, "stopped", text);
        } catch (err) {
          logger.warn(`tasks: telling the owner about #${task.id} failed: ${String(err).slice(0, 160)}`);
        }
      }
    })().catch((err: unknown) => logger.warn(`tasks: checking the tasks after a restart failed: ${String(err).slice(0, 160)}`));
  };
  setTimeout(look, opts.afterMs ?? 30_000).unref?.();
}

// ---------------------------------------------------------------- Codex tasks

/** What the owner reads of a long answer: the start, and where the rest is. */
const OWNER_TEXT_MAX = 1200;
function forOwner(text: string, file: string): string {
  const chars = [...text];
  return chars.length <= OWNER_TEXT_MAX ? text : `${chars.slice(0, OWNER_TEXT_MAX).join("")}…（全文在 ${shortPath(file)}）`;
}

/** The Codex settings of the moment (hot fields), plain. */
function codexSettings(config: TaskToolDeps["config"]): { model?: string; effort?: string; binary?: string } {
  const model = (config.taskCodexModel ?? "").trim();
  const effort = (config.taskCodexEffort ?? "").trim();
  const binary = (config.codexBinary ?? "").trim();
  return { ...(model === "" ? {} : { model }), ...(effort === "" ? {} : { effort }), ...(binary === "" ? {} : { binary }) };
}

/** dispatch_task(agent: codex): the first run of a new Codex thread in `cwd`. */
function dispatchToCodex(opts: {
  deps: TaskToolDeps; table: TaskTable; id: number; name: string; fullTitle: string; cwd: string; body: string; from?: string;
}): { ok: boolean; summary: string } {
  const { deps, table, id, name, fullTitle, cwd, body } = opts;
  if (!isFolder(cwd)) return { ok: false, summary: `没派出去：「${cwd}」不是一个已有的文件夹（要绝对路径）` };
  const dir = path.join(path.dirname(table.file), "tasks", String(id));
  const started = startCodexRun({ dir, n: 1, cwd, prompt: `${body}\n${codexFooter(id)}`, ...codexSettings(deps.config) });
  if (!started.ok) return { ok: false, summary: `没派出去：${started.message}` };
  const now = Date.now();
  table.put({
    id, title: fullTitle, computer: "mac", agent: "codex", cwd, sessionId: `codex:${id}`,
    status: "running", createdAt: now, updatedAt: now, codex: { dir, runs: [started.run] }, ask: askOf(body),
    ...(opts.from === undefined ? {} : { from: opts.from }),
  });
  started.onExit((exit) => { void finishCodexRun(id, 1, exit); });
  logger.info(`tasks: #${id} dispatched to Codex in ${cwd}`);
  return {
    ok: true,
    summary: `已派给 Codex #${id}「${name}」：在 ${shortPath(cwd)} 里做（Codex 自己的对话，权限是 approve for me：只改这个文件夹，要权限时 Codex 自动审核）。`
      + "做完、卡住或要机主决定时会回报，机主微信上会收到，你这里也会收到一份。",
  };
}

/** message_task on a Codex task: the next run, resuming its thread (or, with no thread yet, starting over with the words added). */
function messageCodex(opts: { deps: TaskToolDeps; table: TaskTable; task: TaskRecord; relay: string }): { ok: boolean; summary: string } {
  const { deps, table, task, relay } = opts;
  const state = task.codex;
  if (state === undefined) return { ok: false, summary: `#${task.id} 没有 Codex 的记录，转不了。` };
  if (activeRun(state) !== undefined) return { ok: false, summary: `#${task.id} 的 Codex 还在做上一轮，等它回报了再转。` };
  const n = (state.runs.at(-1)?.n ?? 0) + 1;
  let prompt = relay;
  if (state.threadId === undefined) {
    // The first run never got as far as a thread: start over with the original request and the new words.
    let original = "";
    try {
      original = fs.readFileSync(runFiles(state.dir, 1).prompt, "utf-8");
    } catch {
      original = "";
    }
    prompt = original === "" ? `${relay}\n${codexFooter(task.id)}` : `${original}\n\n${relay}`;
  }
  const started = startCodexRun({ dir: state.dir, n, cwd: task.cwd, prompt, threadId: state.threadId, ...codexSettings(deps.config) });
  if (!started.ok) return { ok: false, summary: `没转进去：${started.message}` };
  table.put({ ...task, status: "running", updatedAt: Date.now(), codex: { ...state, runs: [...state.runs, started.run] } });
  started.onExit((exit) => { void finishCodexRun(task.id, n, exit); });
  return { ok: true, summary: `已转给 #${task.id}（Codex 接着${state.threadId === undefined ? "从头" : "原来的对话"}做，做完会回报）。` };
}

/** task_status for a Codex task: its line, what the latest run did, and where its record is. */
function codexStatus(task: TaskRecord): string {
  const state = task.codex;
  const run = state?.runs.at(-1);
  if (state === undefined || run === undefined) return line(task);
  const files = runFiles(state.dir, run.n);
  const sum = readRunEvents(files.events);
  const steps = sum.steps.map((s) => `· ${s}`).join("\n");
  const where = `（第 ${run.n} 轮，${run.endedAt === undefined ? `${stamp(run.startedAt)} 开始，还在跑` : `${stamp(run.endedAt)} 结束`}；`
    + `完整记录 ${shortPath(files.events)}${state.threadId === undefined ? "" : `；Codex 对话 ${state.threadId}`}）`;
  return [line(task), steps, where].filter((s) => s !== "").join("\n");
}

/** Runs being finished right now (an exit event and a poll can both fire). Process-wide. */
const FINISHING = Symbol.for("clawbot.codex-finishing");
function finishing(): Set<string> {
  const g = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  return (g[FINISHING] ??= new Set<string>());
}

/**
 * Run `n` of Codex task `id` ended: read what it did, update the task, and
 * tell the owner (report_task's path: WeChat, the desktop pet, the bot's copy).
 * Once per run. A cancelled task is only updated. `exit` is undefined when the
 * run ended while nobody watched (DSH was down).
 */
export async function finishCodexRun(id: number, n: number, exit: number | null | undefined): Promise<void> {
  const key = `${id}:${n}`;
  const busy = finishing();
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const slot = slots[SLOT];
    if (slot === undefined) {
      logger.warn(`tasks: Codex run ${key} ended, but report_task is not set up; the owner was not told`);
      return;
    }
    const { ctx, deps } = slot;
    // Another DSH on this computer runs the bot (monitor-lock.ts): it watches this run too and
    // reports it; from here the owner could not be told, and the table would get the end twice.
    const elsewhere = deps.unavailable?.();
    if (elsewhere !== undefined) {
      logger.info(`tasks: Codex run ${key} ended; left to the DSH that runs the bot`);
      return;
    }
    const table = deps.table();
    const task = table.get(id);
    const state = task?.codex;
    if (task === undefined || state === undefined) return;
    const i = state.runs.findIndex((r) => r.n === n);
    if (i < 0 || state.runs[i].endedAt !== undefined) return;
    const files = runFiles(state.dir, n);
    const summary = readRunEvents(files.events);
    const at = Date.now();
    const codex: CodexTaskState = {
      ...state,
      threadId: summary.threadId ?? state.threadId,
      runs: state.runs.map((r, k) => (k === i ? { ...r, endedAt: at, exit: exit ?? null } : r)),
    };
    if (task.status === "cancelled") {
      table.put({ ...task, codex, updatedAt: at });
      return;
    }
    const outcome = runOutcome(summary, files.last, exit);
    const text = forOwner(outcome.text, files.last);
    const updated = table.put({ ...task, codex, status: outcome.kind, updatedAt: at, last: { kind: outcome.kind, text, at } });
    logger.info(`tasks: #${id} Codex run ${n} ended (${exit === undefined ? "while DSH was down" : `exit ${String(exit)}`}): ${outcome.kind}`);
    try {
      await tellOwner(ctx, deps, updated, outcome.kind, text);
    } catch (err) {
      logger.warn(`tasks: telling the owner about #${id} failed: ${String(err).slice(0, 160)}`);
    }
  } finally {
    busy.delete(key);
  }
}

/** Runs already watched by a poll. Process-wide. */
const POLLING = Symbol.for("clawbot.codex-polling");
function polling(): Set<string> {
  const g = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  return (g[POLLING] ??= new Set<string>());
}

/**
 * At start, or when this DSH takes the bot over: Codex runs that were going
 * when DSH stopped (or in the other DSH). One still running is watched (its
 * pid, every few seconds) until it ends; one that ended meanwhile is finished
 * now. The runs keep going through a restart: they are detached. Runs this
 * process started itself are left to their exit (startedHere). A pid counts as the run only while its command line names the
 * run's output file (proc-info.ts): after the restart it may belong to another
 * program. Windows answers that in about a second, so between those checks
 * (every `fullEvery`th poll) the watch looks at the pid alone. `here`: whether
 * this DSH still does the bot's work; once another one does, it watches instead.
 */
export function resumeCodexTasks(
  table: TaskTable,
  everyMs = 5000,
  opts: { here?: () => boolean; platform?: NodeJS.Platform; fullEvery?: number } = {},
): void {
  const platform = opts.platform ?? process.platform;
  const fullEvery = Math.max(1, opts.fullEvery ?? (platform === "win32" ? 12 : 1));
  for (const task of table.list()) {
    if (task.agent !== "codex" || task.codex === undefined) continue;
    const run = activeRun(task.codex);
    if (run === undefined) continue;
    const key = `${task.id}:${run.n}`;
    const watched = polling();
    if (watched.has(key)) continue;
    watched.add(key);
    const last = runFiles(task.codex.dir, run.n).last;
    // Started by this process (a plugin reload since, or this DSH running the bot again): its exit reports it.
    if (startedHere(run.pid, last)) continue;
    const id = task.id;
    const ended = (): void => {
      watched.delete(key);
      void finishCodexRun(id, run.n, undefined);
    };
    void (async () => {
      const first = await checkRun(run.pid, last, platform);
      if (first === "gone" || first === "other") {
        ended();
        return;
      }
      logger.info(`tasks: #${id}'s Codex run ${run.n} ${first === "same" ? "is still going" : "may still be going (its command line could not be read)"} (pid ${String(run.pid)}); watching it`);
      let polls = 0;
      let busy = false;
      const timer = setInterval(() => {
        if (busy) return;
        if (opts.here !== undefined && !opts.here()) {
          clearInterval(timer);
          watched.delete(key);
          return;
        }
        busy = true;
        polls += 1;
        const look: Promise<RunCheck> = polls % fullEvery === 0
          ? checkRun(run.pid, last, platform)
          : Promise.resolve(pidExists(run.pid) ? "same" : "gone");
        void look.then((now) => {
          if (now === "same" || now === "unknown") return;
          clearInterval(timer);
          ended();
        }).finally(() => {
          busy = false;
        });
      }, everyMs);
      timer.unref?.();
    })().catch((err: unknown) => {
      watched.delete(key);
      logger.warn(`tasks: watching #${id}'s Codex run failed: ${String(err).slice(0, 160)}`);
    });
  }
}
