/**
 * The tools the conversations nobody watches in the web UI do not get: the
 * WeChat session, the conversations dispatch_task starts (tasks.ts), and the
 * subagents either of them starts.
 *
 * Four layers on each such agent:
 * 1. `tools.restrict({ deny: [name] })`, one name per call (an older host
 *    throws for a name it does not know, and that must not take the rest
 *    down). It removes what the agent inherits (global and preset
 *    registrations) together with their guidance in the system prompt, on
 *    DSH 0.2 and 0.3 alike. It never reaches what the agent's own scope
 *    registers or includes: DSH 0.3's computer use puts `cua_run_code` / `cua`
 *    on every agent that way (dsh-cua, per agent scope), so the deny list
 *    alone still sent it to the model while the log said "hidden" (audit A3).
 * 2. DSH 0.3: a root tool registry of our own on the agent's scope
 *    (`tools.setRoot`, the nearest selected root wins). A model step declares
 *    exactly what the agent's root offers, so a name it leaves out is absent
 *    from the model's tool list, and a call to it fails as UNKNOWN_TOOL before
 *    any policy, approval or execution. It offers the scope's registrations as
 *    the host's native root does, minus the hidden names; the execution-host
 *    layer (dsh-tool-exec-host) still sits above it. Not on an agent whose root
 *    is a PTC one (its tool list is `run_code`): that root offers only its
 *    program entry. (An agent switched to a PTC preset after it was fenced
 *    keeps our root and runs on native tools.)
 * 3. A refusal first in `tools/pre-execute` (both hosts): a call to a hidden
 *    name that still gets that far (an older host, a PTC program's binding) is
 *    refused before an approval is asked for it.
 * 4. A guard (`tools.guard`, both hosts): refused before it runs, whatever
 *    still lists it and whatever allowed it.
 * The refusal and the guard also turn down a schedule that would open a
 * session of its own (schedule_create / schedule_edit with target "new" or
 * "new_once"): that session is a root nobody fences, with every tool this one
 * does not get. Only "this_session" is left, all the bot's reminders use.
 * And the scheduled tasks of other conversations stay out of reach (see
 * SCHEDULE_BY_ID): the host lets any conversation read, rewrite or delete any
 * task, and a rewritten prompt runs later in the task's own conversation as the
 * user's words. A fenced conversation views, changes and cancels the tasks
 * that deliver into it; those it created that now deliver elsewhere it may
 * view, pause or delete; schedule_list shows it only those.
 * The prompt sections that only describe hidden tools go too: computer use's,
 * the goals', and any `tool:<name>` section of a hidden tool (ralph's,
 * workflow's); empty text withdraws a section. Runtime contexts cannot be
 * edited that way (DSH 0.3 renders a registered one again from its provider
 * when the request is admitted), but a context registered on the agent's own
 * scope shadows the global one of the same name: on DSH 0.3 the subagent
 * identity note, which tells the model to use send_message and list_agents,
 * gets a copy of its own there that keeps only who the agent is.
 *
 * The state lives per agent and process-wide: DSH reloads this plugin without
 * disposing the old instance, and an agent outlives a bridge. The root, the
 * refusals and the prompt filter read the hidden set as it is now, so a newer
 * instance only updates it. The root is never taken back: a scope whose root
 * unloads has no tools at all until another root is selected.
 *
 * The log names what is really gone from the agent's tool list, what nothing
 * offers there yet (kept out if it comes), and what is still listed (refused
 * when called). On a PTC agent the tools its programs can call count as
 * listed. A name an older host did not know when the agent was fenced is
 * restricted when the host's tools change or the agent is fenced again, and
 * the log says so then.
 */

import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";

import { logger } from "./ilink/util/logger.js";

// The names these tools go by elsewhere (owner-notify.ts NOTIFY_TOOL, tasks.ts REPORT_TOOL); written
// out here so this module imports neither (tasks.ts imports this one). test/tasks.mjs checks they match.
const NOTIFY = "notify_wechat";
const REPORT = "report_task";

/**
 * Hidden from the WeChat session. A deny list, not an allow list: everything
 * the bot uses (bash, read/glob/grep, web_search, the vision tools, schedule_*,
 * memory, image_generate / video_generate / x_search) keeps working.
 */
export const WECHAT_HIDDEN_TOOLS: readonly string[] = [
  // Global, for the OTHER conversations (owner-notify.ts); this one has
  // send_wechat_text, and two ways to reach the owner would double-send.
  NOTIFY,
  // Global too, for the conversations dispatch_task starts (tasks.ts).
  REPORT,
  // Multi-agent orchestration. Observed failure: the agent called
  // `send_message` with `{subagent_id: "schedule-9", message: "ignore"}`, got
  // `subagent "schedule-9" is unavailable`, then retried with -10, -11, ...
  // past -103: 158 steps and 4.5M input tokens in about three minutes before
  // it was stopped by hand. `send_message` sits next to send_wechat_text and
  // the two are easy to conflate; none of these has a role in a WeChat chat.
  // ("subagent" was renamed subagent_fork in DSH 0.1.5; 0.3 has `subagent`
  // again, which stays: its subagents get SUBAGENT_HIDDEN_TOOLS.)
  "send_message",
  "subagent_fork",
  "list_agents",
  "ralph",
  "workflow",
  // A dsh-tool-subagent instance bound to an out-of-process Claude Code
  // (dsh-subagent-acp), if the profile mounts one under this name: it is for
  // the web UI; the WeChat session keeps its own Claude bridge.
  "claude_code",
  // Same for the out-of-process Codex (dsh-subagent-codex). The WeChat
  // session has its own Codex bridge.
  "subagent_codex",
  // The native Claude Code subagent (dsh-subagent-claude-code's own tool).
  "subagent_claude_code",
  // DSH 0.3: reads the host's own wiring and settings (dsh-tool-cordis).
  // Nothing a chat needs, and one planted line could have it read them out.
  "cordis_inspect",
  // DSH 0.2.2: lists, enables, disables, installs and removes plugins and
  // grants version exemptions, under full access. One planted line in a web
  // page could switch off this very plugin. The web UI keeps it.
  "plugin_manager",
  // DSH 0.3's computer use (the 自动电脑操作 switch, dsh-cua): while it is on,
  // every agent gets cua_run_code (agents on its PTC preset get the raw `cua`
  // instead), on the agent's own scope. Kept from the bot for now: on a shut
  // or locked computer it can do nothing, and its 「allow this app?」 question
  // goes through the host's question service, which only the web page
  // answers, with no time limit.
  "cua_run_code",
  "cua",
  // DSH 0.3: hands a file to the user as a deliverable, shown in the web UI
  // only; WeChat never gets it (the same trap as send_message above).
  "present",
  // DSH 0.3's goals: the session goes on by itself for round after round, and
  // the tool's own text invites creating one unasked (the owner's choice).
  "create_goal",
  "update_goal",
  "get_goal",
  // dsh-restart: restarts the whole DSH without asking, cutting off whatever
  // runs in the web UI. Nothing a chat should do on a planted line.
  "restart_harness",
  // dsh-tool-jobs: stops a background job by its id, the web UI's jobs too.
  // job_list and job_output only look, and stay (the owner's choice).
  "job_kill",
  // dsh-tool-fs: a multi-file patch whose approval card the owner cannot read
  // in WeChat; write and edit do the same work one file at a time and stay.
  "apply_patch",
  // dsh-experimental-tool-worktree: moves the session into a git worktree and
  // back. A chat, a task and their subagents keep the folder they were given.
  "enter_worktree",
  "exit_worktree",
];

/**
 * Hidden from a task's conversation: the WeChat list, but it keeps report_task
 * (its way to the owner), and DSH's own ask_user_question goes too: its card
 * shows in the web UI only and waits with no time limit, where nobody looks.
 * report_task does that job (status `question`).
 */
export const TASK_HIDDEN_TOOLS: readonly string[] = [
  ...WECHAT_HIDDEN_TOOLS.filter((name) => name !== REPORT),
  "ask_user_question",
];

/**
 * Hidden from a subagent of the WeChat session or of a task (and theirs): the
 * WeChat list, and ask_user_question as for a task. The WeChat session answers
 * questions through WeChat; a subagent's would go to the web UI and wait there.
 */
export const SUBAGENT_HIDDEN_TOOLS: readonly string[] = [...WECHAT_HIDDEN_TOOLS, "ask_user_question"];

/**
 * All a round answering someone other than the owner keeps (audit C5): chat only. An allow list, unlike
 * the lists above: every other tool, whatever registers it and whenever, stays out of such a round, so
 * no shell or command tool, no file reading or writing, no send_wechat_file, no relay to another
 * conversation (send_to_dsh_session, send_to_claude_session, dispatch_task, message_task …), no memory,
 * no schedule (a reminder runs later as one of the owner's rounds) and no subagent. web_fetch stays out
 * too: it would reach services on this computer (127.0.0.1) as well as the web. ask_user_question asks
 * the person being answered (chat); a permission request never goes to them (approvals.ts asks the owner).
 */
export const GUEST_TOOLS: readonly string[] = ["send_wechat_text", "ask_user_question", "web_search", "todo_write"];

/** DSH 0.3's PTC program entry: a root that lists it offers nothing else to the model. */
const RUN_CODE = "run_code";

/**
 * The preset the bot's conversations use when the deployment's default runs on
 * a PTC root (the owner's choice): the WeChat session, the conversations
 * dispatch_task starts, and so their subagents, which compose from them. On a
 * PTC agent every tool is reached through run_code's programs, where a hidden
 * tool is only refused when called instead of gone from the list.
 */
export const PINNED_PRESET = "standard";
/** A PTC root's package: DSH 0.3's tool registry, DSH 0.2.2's executor. */
const PTC_ROOT = /(^|\/)dsh-tool-(registry|executor)-ptc$/;

/** The part of the host's `agentPresets` service read here (DSH 0.2.2 and 0.3). */
type PresetInventoryLike = {
  compositionInventory?: () => Promise<readonly {
    id: string;
    isDefault?: boolean;
    broken?: string;
    rows?: readonly { moduleName?: string; enabled?: boolean | "conditional" }[];
  }[]>;
};

/**
 * The preset to start one of the bot's conversations under: undefined (the
 * default, as before) unless the default preset mounts a PTC root, then
 * PINNED_PRESET when the host has it and it works. A row whose enablement
 * depends on a condition counts as mounted. Never throws.
 */
export async function fencedPreset(ctx: Context, conversation: string): Promise<string | undefined> {
  try {
    const presets = (ctx.get as (name: string) => unknown)("agentPresets") as PresetInventoryLike | undefined;
    if (typeof presets?.compositionInventory !== "function") return undefined;
    const roster = await presets.compositionInventory();
    const standing = roster.find((preset) => preset.isDefault === true);
    if (standing === undefined || standing.id === PINNED_PRESET) return undefined;
    const ptc = (standing.rows ?? []).some((row) => row.enabled !== false && PTC_ROOT.test(String(row.moduleName ?? "")));
    if (!ptc) return undefined;
    const pinned = roster.find((preset) => preset.id === PINNED_PRESET);
    if (pinned === undefined || pinned.broken !== undefined) {
      logger.warn(`tool fence: the default agent preset "${standing.id}" runs code (PTC) and "${PINNED_PRESET}" is ${pinned === undefined ? "missing" : `broken (${pinned.broken})`}; ${conversation} uses the default`);
      return undefined;
    }
    logger.info(`tool fence: the default agent preset "${standing.id}" runs code (PTC); ${conversation} uses "${PINNED_PRESET}"`);
    return PINNED_PRESET;
  } catch (err) {
    logger.warn(`tool fence: could not read the agent presets (${String(err)}); ${conversation} uses the default`);
    return undefined;
  }
}

/** Prompt sections that only describe tools on the lists: withdrawn (empty text) once every one of them is hidden. */
const SECTIONS: readonly { name: string; tools: readonly string[] }[] = [
  // dsh-cua's own section, on the agent's own scope like its tools (DSH 0.3).
  { name: "computer-use:dsh-cua", tools: ["cua_run_code", "cua"] },
  // dsh-tool-goal's policy section, registered beside its three tools (DSH 0.3).
  { name: "tool:goal", tools: ["create_goal", "update_goal", "get_goal"] },
];
/**
 * A section a tool's package registers beside the tool and names after it (dsh-tool-ralph's
 * `tool:ralph`, dsh-tool-workflow's `tool:workflow`, on DSH 0.2.2 and 0.3): withdrawn while that tool
 * is hidden. Its guidance otherwise stays in the prompt, the tool is gone, and the model tries it.
 */
const TOOL_SECTION = /^tool:([A-Za-z0-9_.-]+)$/;
/**
 * Prompt sections that carry the owner's own things: withdrawn (empty text) while a round answers someone
 * else (setGuestRound), whose words must not draw them out. The bot's long-term memory of the owner
 * (prompt.ts registers it, the same name).
 */
export const GUEST_WITHDRAWN_SECTIONS: readonly string[] = ["wechat-memory"];
/** What a refused call answers. */
const refusal = (name: string): string => `The tool "${name}" is not available in this conversation.`;
/** What a refused call answers in a round for someone other than the owner (GUEST_TOOLS). */
const guestRefusal = (name: string): string =>
  `The tool "${name}" is not available in this round: it answers someone other than the owner, so it is chat only `
  + "(no commands, files, file sending or relays to other conversations). Tell them plainly what you cannot do for them.";

/** The tools whose `target` can start a session of its own (dsh-tool-schedule, DSH 0.2.2 and 0.3). */
const SCHEDULE_TOOLS: ReadonlySet<string> = new Set(["schedule_create", "schedule_edit"]);
/**
 * Schedule targets that open a new session at each delivery (or the first): a root session with this
 * one's folder and preset, which nobody fences (no parentSession, not on the task table), so it would
 * have every tool kept from here, computer use and plugin_manager included. Every reminder the bot
 * sets goes to "this_session" (prompt.ts), so nothing is lost by turning these down.
 */
const NEW_SESSION_TARGETS: ReadonlySet<string> = new Set(["new", "new_once"]);

/**
 * The schedule tools that name an existing task by id (dsh-tool-schedule, DSH 0.2.2 and 0.3). Tasks belong
 * to the host, not to a session: these read, rewrite or delete any task whoever made it, and schedule_list
 * lists them all. A task's prompt is delivered as the user's words into its target, so a fenced conversation
 * that rewrote the prompt of a task delivering into another conversation (a new one, or one the owner runs on
 * a schedule) would run its words there, with every tool it does not get here. In a fenced conversation the
 * refusal looks the task up first (the host's own schedule service, as the agent's scope resolves it) and
 * lets through only what scheduleRefusal allows; the guard refuses such a call the refusal did not look at.
 * DSH 0.2.1 and older have schedule_update / schedule_delete instead, which only ever saw the session's own.
 */
const SCHEDULE_BY_ID: ReadonlySet<string> = new Set(["schedule_view", "schedule_edit"]);
/** Lists the host's tasks: in a fenced conversation its result keeps the conversation's own (scheduleFilter). */
const SCHEDULE_LIST = "schedule_list";
/** The fields of a schedule_edit update that change what a task delivers, when, or where. */
const SCHEDULE_CHANGES: readonly string[] = ["title", "prompt", "rrule", "target"];

/** What the host's schedule service answers for one task (a catalog entry) or for a miss. */
type ScheduleEntry = { id?: unknown; code?: unknown; status?: unknown; target?: { kind?: unknown; sessionId?: unknown }; involvedSessionIds?: unknown };
type ScheduleService = { view?: (request: { id: string }) => Promise<unknown>; catalog?: () => Promise<unknown> };

/**
 * How a fenced conversation stands to one task: it delivers here (into the conversation or the session that
 * asks), it was made here and now delivers elsewhere (the first session the host recorded on it: the one
 * that made it, or for a task made in the web UI the one it first delivered to), or neither.
 */
function standingOf(state: FenceState, entry: ScheduleEntry): "here" | "made-here" | "elsewhere" {
  const own = state.own;
  if (own === undefined || own.size === 0) return "elsewhere";
  const target = entry.target;
  if (target?.kind === "session" && typeof target.sessionId === "string" && own.has(target.sessionId)) return "here";
  const involved = entry.involvedSessionIds;
  return Array.isArray(involved) && typeof involved[0] === "string" && own.has(involved[0]) ? "made-here" : "elsewhere";
}

/** The host's schedule service, as the agent's scope resolves it (dsh-tool-schedule acts through the same). */
function scheduleServiceOf(agent: FenceableAgent): ScheduleService | undefined {
  try {
    const service = agent.ctx?.get?.call(agent.ctx, "schedule") as ScheduleService | undefined;
    return service !== null && typeof service === "object" ? service : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why a fenced conversation may not go on with this schedule_view / schedule_edit call, or undefined to let
 * it: a task that delivers into the conversation is its own; one it made that now delivers elsewhere it may
 * view, pause (active false and nothing else) or delete, never rewrite or resume; any other is refused, and
 * so is a call whose task cannot be looked up. A task that does not exist goes on (the host answers that).
 */
async function scheduleRefusal(agent: FenceableAgent, state: FenceState, name: string, args: unknown): Promise<string | undefined> {
  const id = argumentOf(args, "id");
  if (typeof id !== "string" || id.trim() === "") return `${name} needs the id of one of this conversation's scheduled tasks.`;
  const service = scheduleServiceOf(agent);
  let entry: ScheduleEntry;
  try {
    if (typeof service?.view !== "function") throw new Error("no schedule service on this agent");
    entry = (await service.view({ id })) as ScheduleEntry;
  } catch (err) {
    logger.warn(`tool fence: ${state.label}: ${name} of ${id.slice(0, 80)}: could not look the task up (${String(err).slice(0, 120)}); refused`);
    return `Could not check which conversation the scheduled task "${id}" belongs to, so it was left alone. Try again later.`;
  }
  if (entry === null || typeof entry !== "object" || entry.code === "schedule_not_found") return undefined;
  const standing = standingOf(state, entry);
  if (standing === "here") return undefined;
  const action = argumentOf(args, "action");
  if (standing === "made-here") {
    if (name === "schedule_view" || action === "delete") return undefined;
    const changes = SCHEDULE_CHANGES.filter((key) => argumentOf(args, key) !== undefined && argumentOf(args, key) !== null);
    if (action === "update" && argumentOf(args, "active") === false && changes.length === 0) return undefined;
    logger.info(`tool fence: ${state.label}: ${name} of ${id.slice(0, 80)} refused: made here, delivers to another conversation now`);
    return `The scheduled task "${id}" now delivers to another conversation: here it can only be viewed, paused (active false) or deleted, `
      + "not changed. The owner can change it in the DSH web UI.";
  }
  logger.info(`tool fence: ${state.label}: ${name} of ${id.slice(0, 80)} refused: it belongs to another conversation`);
  return `The scheduled task "${id}" belongs to another conversation: this conversation can only view, change or cancel its own `
    + "reminders (the ones that come back here). The owner can change that one in the DSH web UI.";
}

/**
 * A schedule_list result as a fenced conversation sees it (DSH 0.2.2+'s page: items, shown, total, limit,
 * offset): the tasks that deliver into it or that it made, counted again; `total` counts all of those the
 * list's filter takes (from the host's catalog, when it can be read). Undefined for any other shape (an
 * older host's own list, which only ever had this session's; an error value): left as it is.
 */
async function ownSchedulePage(agent: FenceableAgent, state: FenceState, value: unknown, args: unknown): Promise<object | undefined> {
  if (value === null || typeof value !== "object") return undefined;
  const page = value as { items?: unknown; shown?: unknown; total?: unknown };
  if (!Array.isArray(page.items) || typeof page.total !== "number") return undefined;
  let catalog: Map<string, ScheduleEntry> | undefined;
  try {
    const all = await scheduleServiceOf(agent)?.catalog?.();
    if (Array.isArray(all)) catalog = new Map((all as ScheduleEntry[]).map((entry) => [String(entry?.id), entry]));
  } catch { /* the items' own targets still tell what delivers here */ }
  const standing = (item: ScheduleEntry): string => standingOf(state, catalog?.get(String(item?.id)) ?? item);
  const items = (page.items as ScheduleEntry[]).filter((item) => standing(item) !== "elsewhere");
  const active = argumentOf(args, "active");
  const total = catalog === undefined
    ? items.length
    : [...catalog.values()].filter((entry) => standing(entry) !== "elsewhere" && (typeof active !== "boolean" || (entry.status === "active") === active)).length;
  if (items.length === page.items.length && total === page.total) return undefined;
  logger.info(`tool fence: ${state.label}: schedule_list shows its own ${items.length} of ${page.items.length} on this page (${total} in all)`);
  return { ...(value as object), items, shown: items.length, total: Math.max(total, items.length) };
}

/** One argument of a call. The hosts hand them over parsed, but keep text they could not parse as text. */
function argumentOf(args: unknown, key: string): unknown {
  let value = args;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

type Execution = { name?: unknown; arguments?: unknown };

/** Whether `name` is kept away from the agent now: on its list, or outside GUEST_TOOLS while a guest's round runs. */
function hiddenNow(state: FenceState, name: string): boolean {
  return state.hidden.has(name) || (state.guest !== undefined && !state.guest.keep.has(name));
}

/** Why a call is turned down in a fenced conversation, or undefined to let it go on. */
function refusalFor(state: FenceState, exec: Execution | undefined): string | undefined {
  const name = String(exec?.name ?? "");
  if (state.hidden.has(name)) return refusal(name);
  if (hiddenNow(state, name)) return guestRefusal(name);
  if (SCHEDULE_TOOLS.has(name)) {
    const target = argumentOf(exec?.arguments, "target");
    if (typeof target === "string" && NEW_SESSION_TARGETS.has(target)) {
      return `${name} with target "${target}" is not available in this conversation: use target "this_session".`;
    }
  }
  return undefined;
}

/**
 * DSH 0.3's subagent identity note (dsh-tool-subagent-control, a runtime context): who the agent is,
 * then "To message other agents, use send_message(…)", "Use list_agents({}) …" and, for a subagent,
 * "When you finish, use send_message to send a self-contained result …". A fenced agent has neither
 * tool (send_message is the one of the 158-step loop), and a subagent's final answer reaches its parent
 * by itself (dsh-subagent adds that to its task). Its copy on the agent's own scope keeps the first part.
 */
const IDENTITY_CONTEXT = "subagent:identity";
/** The tools the identity note teaches: the copy replaces it while any of them is hidden. */
const IDENTITY_TOOLS: readonly string[] = ["send_message", "list_agents"];

type Definition = { name?: unknown };
type RegistrationsView = { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly Definition[] };
type AgentTools = {
  restrict?: (filter: { deny?: readonly string[] }) => unknown;
  setRoot?: (registry: object) => unknown;
  guard?: (guard: (exec: Execution) => string | undefined) => unknown;
  getAll?: (scope?: unknown) => readonly Definition[];
  definitions?: (scope?: unknown) => readonly Definition[];
  /** DSH 0.3: the registration a scope resolves for a name, whatever its root (a PTC root binds these in programs). */
  registered?: (name: string, scope?: unknown) => unknown;
};
type ContextRegistration = {
  name: string;
  order: number;
  required?: boolean;
  interpolate?: boolean;
  text: string | ((context: { agent?: unknown }) => string);
};
type SystemPromptView = {
  context?: (context: ContextRegistration) => unknown;
  getContextOrder?: (name: string) => unknown;
};
type SubagentNames = { self?: unknown; parent?: unknown };
type FenceableAgent = {
  id?: unknown;
  ctx?: {
    tools?: AgentTools;
    on?: (name: string, listener: (...args: never[]) => unknown) => unknown;
    get?: (name: string) => unknown;
  };
  session?: { id?: unknown; header?: { parentSession?: unknown } };
};

/** One agent's fence. Shared by every instance of this plugin in the process; keep the shape stable. */
type FenceState = {
  label: string;
  /** The names kept away now; the root, the guard and the prompt filter read it live. */
  hidden: Set<string>;
  /** name → the disposer of its restriction. */
  restricted: Map<string, () => void>;
  /** Our root is the agent's: it filters the model's tool list. */
  rooted: boolean;
  /** Our refusal is first in the agent's tools/pre-execute. */
  refusing: boolean;
  guarded: boolean;
  prompted: boolean;
  /** What the root last left out (for its log). */
  lastLeftOut: string;
  /** Set while fenceAgent reads the list for its own report: the root then logs nothing. */
  quiet?: boolean;
  /** The first report is out: until then the root only takes note (the report says it all). */
  reported?: boolean;
  /** Why a host with roots got none of ours (a PTC agent, or the host refused). */
  noRoot?: string;
  /** Hidden names the host did not know when they were restricted (DSH 0.2's restrict throws): tried again later. */
  pending?: Set<string>;
  /** Takes back the agent's own copy of the subagent identity note (DSH 0.3), while one is registered. */
  identityOff?: () => void;
  /**
   * While a round answers someone other than the owner (setGuestRound): only `keep` is left; `restricted`
   * holds the restrictions made for it (lifted when the round is over), `who` names them in the log.
   */
  guest?: { who: string; keep: ReadonlySet<string>; restricted: Map<string, () => void> };
  /** The sessions whose scheduled tasks are this conversation's own: the agent's and the conversation it works for. */
  own?: Set<string>;
  /** schedule_view / schedule_edit calls the refusal looked up and let through; the guard refuses the others. */
  vetted?: WeakSet<object>;
  /** Our refusal looks schedules up (an instance before that had a refusal without it: this one adds its own). */
  scheduleChecked?: boolean;
  /** Our filter is in the agent's tools/execute: schedule_list keeps the conversation's own tasks. */
  scheduleFiltered?: boolean;
  /** Our guard for schedule calls the refusal did not look at, and for schedule_list without the filter. */
  scheduleGuarded?: boolean;
};

const FENCES = Symbol.for("clawbot.tool-fence.v1");
function fences(): WeakMap<object, FenceState> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, FenceState> | undefined>;
  return (g[FENCES] ??= new WeakMap<object, FenceState>());
}

/** The names a hidden list keeps away from `agent` now, if it is fenced. */
export function fencedNames(agent: unknown): readonly string[] | undefined {
  if (agent === null || typeof agent !== "object") return undefined;
  const state = fences().get(agent);
  return state === undefined ? undefined : [...state.hidden];
}

/**
 * Chat only while a round answers someone other than the owner (audit C5): `who` names them in the log,
 * undefined ends it. Everything outside GUEST_TOOLS is kept out, read live by the root (DSH 0.3: gone
 * from the model's list, a call fails as an unknown tool), the refusal and the guard (both hosts), and
 * the prompt filter. The names the agent lists when the round starts are restricted too, which takes
 * their guidance out of the prompt, and on DSH 0.2.2 the inherited ones out of the list (tools on the
 * agent's own scope go by their registration's `when`, see fenceAdmits). Lifted when the round is over.
 * Returns false when the agent is not fenced. Never throws.
 */
export function setGuestRound(agent: unknown, who: string | undefined): boolean {
  if (agent === null || typeof agent !== "object") return false;
  const state = fences().get(agent);
  if (state === undefined) return false;
  try {
    const was = state.guest;
    if (who === undefined) {
      if (was === undefined) return true;
      delete state.guest;
      for (const off of was.restricted.values()) {
        try {
          off();
        } catch { /* the agent may be gone */ }
      }
      logger.info(`tool fence: ${state.label}: the round for ${was.who} is over; the owner's tools are back`);
      return true;
    }
    if (was?.who === who) return true;
    const a = agent as FenceableAgent;
    // Read before the round narrows the list (on DSH 0.3 the list comes through our own root).
    const listed = was === undefined ? listedNames(a) : undefined;
    const restricted = was?.restricted ?? new Map<string, () => void>();
    state.guest = { who, keep: new Set(GUEST_TOOLS), restricted };
    const tools = a.ctx?.tools;
    if (listed !== undefined && typeof tools?.restrict === "function") {
      for (const name of listed) {
        if (!hiddenNow(state, name) || state.restricted.has(name) || restricted.has(name) || name === RUN_CODE) continue;
        try {
          const off = tools.restrict({ deny: [name] });
          restricted.set(name, typeof off === "function" ? (off as () => void) : () => {});
        } catch { /* on its own scope (DSH 0.2.2 restricts only what an agent inherits) or unknown: the root, `when` and the refusal cover it */ }
      }
    }
    logger.info(
      `tool fence: ${state.label}: a round for ${who}, who is not the owner: chat only (${GUEST_TOOLS.join(", ")}); `
      + `everything else is left out and refused when called${restricted.size > 0 ? ` (${restricted.size} restricted)` : ""}`,
    );
    return true;
  } catch (err) {
    logger.warn(`tool fence: ${state.label}: the round for ${who ?? "the owner"}: ${String(err).slice(0, 160)}`);
    return false;
  }
}

/** Whose round (not the owner's) keeps the agent chat only now, if any (setGuestRound). */
export function guestRoundOf(agent: unknown): string | undefined {
  if (agent === null || typeof agent !== "object") return undefined;
  return fences().get(agent)?.guest?.who;
}

/**
 * Whether the fence lets `name` through for `agent` now: false for a hidden name, and for anything outside
 * GUEST_TOOLS during a guest's round. The `when` of the WeChat tools' registrations (bridge.ts) asks this,
 * so DSH 0.2.2, whose restrictions never reach an agent's own scope, leaves them out of such a round's list.
 */
export function fenceAdmits(agent: unknown, name: string): boolean {
  if (agent === null || typeof agent !== "object") return true;
  const state = fences().get(agent);
  return state === undefined || !hiddenNow(state, name);
}

/**
 * What the agent's model steps would list now (DSH 0.3: its root's entries; 0.2: its visible tools).
 * A PTC root lists only `run_code`, and its programs call the scope's registrations (the SDK its prompt
 * declares): of the names in `probe`, those count as listed too (DSH 0.3's `registered`).
 */
function listedNames(agent: FenceableAgent, probe: Iterable<string> = []): Set<string> | undefined {
  const tools = agent.ctx?.tools;
  try {
    const all = typeof tools?.getAll === "function"
      ? tools.getAll(agent)
      : typeof tools?.definitions === "function" ? tools.definitions(agent) : undefined;
    if (!Array.isArray(all)) return undefined;
    const names = new Set(all.map((d) => String((d as Definition)?.name ?? "")));
    if (names.has(RUN_CODE) && typeof tools?.registered === "function") {
      for (const name of probe) {
        try {
          if (tools.registered(name, agent) !== undefined) names.add(name);
        } catch {
          names.add(name); // several definitions: never claim it gone
        }
      }
    }
    return names;
  } catch {
    return undefined;
  }
}

/**
 * A root registry that offers the scope's registrations, as DSH 0.3's native
 * root (NativeToolRegistry over one inclusion) does, minus the hidden names.
 * It must not read ctx.tools (the host refuses that); it reads only the view
 * the host gives it when it is selected.
 */
function fenceRoot(state: FenceState): object {
  let view: RegistrationsView | undefined;
  const root = {
    register(): never {
      throw new Error("clawbot's tool fence offers the scope's registrations only; register through ctx.tools");
    },
    include(registrations: RegistrationsView): () => void {
      if (view !== undefined) throw new Error("clawbot's tool fence includes one registrations view");
      view = registrations;
      return () => {
        if (view === registrations) view = undefined;
      };
    },
    get(name: string, scope?: unknown): unknown {
      return hiddenNow(state, name) ? undefined : view?.get(name, scope);
    },
    getAll(scope?: unknown): readonly Definition[] {
      const all = view?.getAll(scope) ?? [];
      const kept = all.filter((d) => !hiddenNow(state, String(d?.name ?? "")));
      // A guest's round leaves out nearly everything (setGuestRound logs that once): only the fence's own list is reported here.
      const own = all.filter((d) => state.hidden.has(String(d?.name ?? "")));
      if (own.length > 0) {
        const leftOut = own.map((d) => String(d?.name)).sort().join(", ");
        if (leftOut !== state.lastLeftOut) {
          state.lastLeftOut = leftOut;
          if (state.reported === true && state.quiet !== true) logger.info(`tool fence: ${state.label}'s tool list leaves out ${leftOut}`);
        }
      }
      return kept;
    },
  };
  return root;
}

type Listen = (name: string, listener: (...args: never[]) => unknown, prepend?: boolean) => unknown;

/**
 * Withdraw the prompt sections that only describe hidden tools (computer use's, the goals'), and during a
 * round for someone other than the owner the ones about the owner (GUEST_WITHDRAWN_SECTIONS). Reads the
 * hidden set and the round live; leaves the assembly as it is when there is nothing to take out, and
 * whenever its shape is not the one expected.
 */
function installPromptFilter(agent: FenceableAgent, state: FenceState): void {
  const on = agent.ctx?.on as unknown as Listen | undefined;
  if (typeof on !== "function") return;
  on.call(agent.ctx, "system-prompt/assemble", (async (_assembly: unknown, _context: unknown, next: () => Promise<unknown>) => {
    const out = await next();
    try {
      const sections = (out as { sections?: unknown })?.sections;
      if (!Array.isArray(sections)) return out;
      const grouped = new Set(SECTIONS.filter((s) => s.tools.every((t) => hiddenNow(state, t))).map((s) => s.name));
      const withdrawn = (section: unknown): boolean => {
        const name = String((section as { name?: unknown })?.name);
        const own = TOOL_SECTION.exec(name);
        return grouped.has(name) || (own !== null && hiddenNow(state, own[1]!))
          || (state.guest !== undefined && GUEST_WITHDRAWN_SECTIONS.includes(name));
      };
      if (!sections.some((s) => withdrawn(s) && (s as { text?: unknown }).text !== "")) return out;
      // Empty text withdraws a section's instructions; leaving it out would leave them in force.
      return {
        ...(out as object),
        sections: sections.map((s) => (withdrawn(s) ? { ...(s as object), text: "" } : s)),
      };
    } catch {
      return out;
    }
  }) as never);
}

/**
 * Turn a call down first in the agent's `tools/pre-execute` (prepended: before any policy that would
 * ask for an approval): a hidden name (on DSH 0.3 with our root such a call never gets here, UNKNOWN_TOOL
 * comes first; this is for what still lists one, an older host or a PTC program's binding), a
 * schedule that would open a session of its own, and a schedule_view / schedule_edit of a task that is
 * not this conversation's (looked up first; a call let through is marked for the guard).
 * Throws when the agent has no events (the caller counts it as not installed).
 */
function installRefusal(agent: FenceableAgent, state: FenceState): void {
  const on = agent.ctx?.on as unknown as Listen | undefined;
  if (typeof on !== "function") throw new Error("no events on this agent");
  on.call(agent.ctx, "tools/pre-execute", ((exec: Execution | undefined, next: () => unknown) => {
    const reason = refusalFor(state, exec);
    if (reason !== undefined) return Promise.resolve({ kind: "deny", reason });
    const name = String(exec?.name ?? "");
    if (!SCHEDULE_BY_ID.has(name) || exec === null || typeof exec !== "object") return next();
    return scheduleRefusal(agent, state, name, exec.arguments).then((why) => {
      if (why !== undefined) return { kind: "deny", reason: why };
      (state.vetted ??= new WeakSet<object>()).add(exec);
      return next();
    });
  }) as never, true);
}

/**
 * A schedule_list result keeps this conversation's own tasks (ownSchedulePage), in the agent's
 * `tools/execute`, around the call itself (prepended: outside the timeout and the other wrappers, so a
 * result one of them replaced is filtered too). The host checks the filtered value against the tool's
 * output schema and renders the model's text from it there (normalizeDispatchResult, DSH 0.2.2 and 0.3),
 * before tools/post-execute: the host's spill policy shortens a long list and saves the whole text to a
 * file only after it is filtered, and the session log, tools/result and a PTC program's call (which comes
 * through here too) see only the filtered one. (In tools/post-execute, after the spill policy, the
 * replaced value was rendered again in full: a long list reached the model whole, past the host's limit,
 * and the unfiltered one, other conversations' prompts included, was saved for the spill notice.)
 * A failed call is left as it is. Throws when the agent has no events.
 */
function installScheduleFilter(agent: FenceableAgent, state: FenceState): void {
  const on = agent.ctx?.on as unknown as Listen | undefined;
  if (typeof on !== "function") throw new Error("no events on this agent");
  type Result = { isError?: unknown; value?: unknown; additionalContexts?: unknown };
  on.call(agent.ctx, "tools/execute", (async (exec: Execution | undefined, next: () => Promise<Result>) => {
    const result = await next();
    if (String(exec?.name ?? "") !== SCHEDULE_LIST || result === null || typeof result !== "object" || result.isError === true) return result;
    const own = await ownSchedulePage(agent, state, result.value, exec?.arguments);
    if (own === undefined) return result;
    return { isError: false, value: own, ...(result.additionalContexts === undefined ? {} : { additionalContexts: result.additionalContexts }) };
  }) as never, true);
}

/** Why the guard refuses a schedule call now: one the refusal did not look at, or a list that would not be filtered. */
function scheduleGuardFor(state: FenceState, exec: Execution | undefined): string | undefined {
  const name = String(exec?.name ?? "");
  if (SCHEDULE_BY_ID.has(name) && (exec === null || typeof exec !== "object" || state.vetted?.has(exec) !== true)) {
    return `${name} is not available in this conversation right now: which conversation the task belongs to could not be checked.`;
  }
  if (name === SCHEDULE_LIST && state.scheduleFiltered !== true) {
    return `${name} is not available in this conversation: it could not be limited to this conversation's own tasks.`;
  }
  return undefined;
}

/** Who the agent is, as DSH 0.3's identity note says it, without the tools it then names. */
function identityText(names: SubagentNames | undefined): string {
  if (names === undefined || names.self === undefined) return "";
  return names.parent === undefined
    ? `You are the root agent. Your name is ${JSON.stringify(names.self)}.`
    : `You are a subagent delegated by agent ${JSON.stringify(names.parent)}.\nYour name is ${JSON.stringify(names.self)}.`;
}

/**
 * DSH 0.3: register the agent's own copy of the subagent identity note (IDENTITY_CONTEXT): a context on
 * the agent's scope shadows the global one of the same name, also when the request is admitted. Only
 * where the host composes that note (its subagents service has namesOf; DSH 0.2.2 has neither). Returns
 * its disposer, or undefined when there is nothing to replace here.
 */
function overrideIdentity(agent: FenceableAgent): (() => void) | undefined {
  const scope = agent.ctx;
  const get = scope?.get;
  if (typeof get !== "function") return undefined;
  const prompt = get.call(scope, "systemPrompt") as SystemPromptView | undefined;
  const subagents = get.call(scope, "subagents") as { namesOf?: unknown } | undefined;
  if (typeof prompt?.context !== "function" || typeof prompt.getContextOrder !== "function" || typeof subagents?.namesOf !== "function") return undefined;
  const order = prompt.getContextOrder("SUBAGENT_DELEGATION");
  if (typeof order !== "number" || !Number.isFinite(order)) return undefined;
  const off = prompt.context({
    name: IDENTITY_CONTEXT,
    order,
    required: true,
    interpolate: false,
    text: ({ agent: whose }) => {
      if (whose === undefined) return "";
      try {
        // Read at each request: the service may have been reloaded since.
        const live = get.call(scope, "subagents") as { namesOf?: (agent: unknown) => SubagentNames } | undefined;
        return identityText(live?.namesOf?.(whose));
      } catch {
        return ""; // no active root (the host's own note says only that): nothing worth saying
      }
    },
  });
  return typeof off === "function" ? (off as () => void) : () => {};
}

/**
 * Restrict again the hidden names the host did not know when the agent was fenced (DSH 0.2's restrict
 * throws for a name nothing offers yet, such as computer use's before it is switched on). Those that
 * take now are logged as hidden.
 */
function retryPending(agent: FenceableAgent, state: FenceState): void {
  const pending = state.pending;
  const tools = agent.ctx?.tools;
  if (pending === undefined || pending.size === 0 || typeof tools?.restrict !== "function") return;
  const taken: string[] = [];
  for (const name of [...pending]) {
    if (!state.hidden.has(name) || state.restricted.has(name)) {
      pending.delete(name);
      continue;
    }
    try {
      const off = tools.restrict({ deny: [name] });
      state.restricted.set(name, typeof off === "function" ? (off as () => void) : () => {});
      pending.delete(name);
      taken.push(name);
    } catch { /* still unknown to the host */ }
  }
  if (taken.length === 0) return;
  const after = listedNames(agent, taken);
  const gone = after === undefined ? [] : taken.filter((n) => !after.has(n));
  const left = taken.filter((n) => !gone.includes(n));
  logger.info(
    `tool fence: ${state.label} hides -> ${gone.join(", ") || "(nothing it lists)"}; offered only after the fence was set`
    + (left.length === 0 ? "" : after === undefined
      ? `; asked the host to hide ${left.join(", ")} (its tool list cannot be read here to confirm)`
      : `; STILL LISTED -> ${left.join(", ")} (refused when called)`),
  );
}

/** Agents whose fence failed once: warned about once. */
const WARNED = Symbol.for("clawbot.tool-fence.warned");
function warned(): WeakSet<object> {
  const g = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
  return (g[WARNED] ??= new WeakSet<object>());
}

/**
 * Keep `names` away from `agent` (an Agent: `{ id, ctx, session }`). Safe to
 * call again: an agent already fenced only has its list brought up to date.
 * `label` names it in the log (fenceLabel); `conversation` is the session it
 * works for (the WeChat session or the task, for a subagent; itself when left
 * out): with its own, the sessions whose scheduled tasks it may touch. Never
 * throws; returns false when there is no agent to fence (or fencing it failed).
 */
export function fenceAgent(agent: unknown, names: readonly string[], label: string, conversation?: string): boolean {
  if (agent === null || agent === undefined || typeof agent !== "object") return false;
  try {
    return fence(agent as FenceableAgent, names, label, conversation);
  } catch (err) {
    if (!warned().has(agent)) {
      warned().add(agent);
      logger.warn(`tool fence: ${label}: ${String(err).slice(0, 200)}`);
    }
    return false;
  }
}

/** The session an agent runs (its id is the session's). */
function sessionOfAgent(agent: FenceableAgent): string | undefined {
  const id = agent.session?.id ?? agent.id;
  return id === undefined || id === null || String(id) === "" ? undefined : String(id);
}

/**
 * The schedule parts of a fence (SCHEDULE_BY_ID): whose tasks are this conversation's, the refusal that looks
 * them up, the filter on schedule_list, and the guard for what neither saw. Each is installed once per agent
 * and read live; an agent an older instance fenced gets the ones it lacks.
 */
function fenceSchedules(a: FenceableAgent, state: FenceState, conversation: string | undefined): void {
  const self = sessionOfAgent(a);
  state.own = new Set([self, conversation ?? self].filter((id): id is string => id !== undefined && id !== ""));
  if (state.scheduleChecked !== true) {
    try {
      installRefusal(a, state);
      state.refusing = true;
      state.scheduleChecked = true;
    } catch { /* no events on this agent: the guard refuses what it did not look at */ }
  }
  if (state.scheduleFiltered !== true) {
    try {
      installScheduleFilter(a, state);
      state.scheduleFiltered = true;
    } catch { /* no events: the guard refuses schedule_list */ }
  }
  const tools = a.ctx?.tools;
  if (state.scheduleGuarded !== true && typeof tools?.guard === "function") {
    const live = state;
    try {
      tools.guard((exec) => scheduleGuardFor(live, exec));
      state.scheduleGuarded = true;
    } catch (err) {
      logger.warn(`tool fence: ${state.label}: no guard for schedules (${String(err).slice(0, 160)})`);
    }
  }
}

function fence(a: FenceableAgent, names: readonly string[], label: string, conversation?: string): boolean {
  const tools = a.ctx?.tools;
  if (tools === undefined || tools === null) return false;
  const all = fences();
  let state = all.get(a);
  const wanted = new Set(names);
  if (state !== undefined && state.label === label && sameSet(state.hidden, wanted)) {
    // Fenced already (bridge.ts and tasks.ts fence their agent again at each message): what the host
    // did not know then may be offered now.
    retryPending(a, state);
    fenceSchedules(a, state, conversation);
    return true;
  }
  const before = listedNames(a, wanted);
  const fresh = state === undefined;
  if (state === undefined) {
    state = { label, hidden: new Set<string>(), restricted: new Map(), rooted: false, refusing: false, guarded: false, prompted: false, lastLeftOut: "" };
    all.set(a, state);
  }
  state.label = label;
  // Names no longer on the list get their restriction back.
  for (const [name, off] of [...state.restricted]) {
    if (wanted.has(name)) continue;
    try {
      off();
    } catch { /* the agent may be gone */ }
    state.restricted.delete(name);
  }
  const previous = state.hidden;
  state.hidden = wanted;
  const unknown: string[] = [];
  if (typeof tools.restrict === "function") {
    for (const name of wanted) {
      if (state.restricted.has(name)) continue;
      try {
        const off = tools.restrict({ deny: [name] });
        state.restricted.set(name, typeof off === "function" ? (off as () => void) : () => {});
      } catch {
        // An older host does not know this name (nothing offers it there). Only it is skipped, and it
        // is tried again when the host's tools change (installToolFences) or the agent is fenced again.
        unknown.push(name);
      }
    }
  }
  state.pending = new Set(unknown);
  // DSH 0.3's identity note names send_message and list_agents: the agent's own copy goes without them.
  const teaches = IDENTITY_TOOLS.some((t) => wanted.has(t));
  if (teaches && state.identityOff === undefined) {
    try {
      state.identityOff = overrideIdentity(a);
    } catch (err) {
      logger.warn(`tool fence: ${label}: the identity note keeps its tool names (${String(err).slice(0, 160)})`);
    }
  } else if (!teaches && state.identityOff !== undefined) {
    try {
      state.identityOff();
    } catch { /* the agent may be gone */ }
    delete state.identityOff;
  }
  if (!state.rooted && typeof tools.setRoot === "function") {
    // A PTC root lists only its program entry; ours would turn its agent into a native one.
    if (before === undefined) state.noRoot = "its tool list cannot be read";
    else if (before.has(RUN_CODE)) state.noRoot = "it runs on a PTC root";
    else {
      try {
        tools.setRoot(fenceRoot(state));
        state.rooted = true;
        delete state.noRoot;
      } catch (err) {
        state.noRoot = String(err).slice(0, 160);
      }
    }
  }
  if (!state.guarded && typeof tools.guard === "function") {
    const live = state;
    try {
      tools.guard((exec) => refusalFor(live, exec));
      state.guarded = true;
    } catch (err) {
      logger.warn(`tool fence: ${label}: no guard (${String(err).slice(0, 160)})`);
    }
  }
  // The refusal (with the schedule lookup), the schedule_list filter and the schedule guard (after the one
  // above, so a hidden name is refused in its words).
  fenceSchedules(a, state, conversation);
  if (!state.prompted) {
    try {
      installPromptFilter(a, state);
      state.prompted = true;
    } catch { /* an older host without the event: nothing to withdraw there */ }
  }
  // The report below says what this read finds; the root speaks up only when the list changes later.
  state.quiet = true;
  let after: Set<string> | undefined;
  try {
    after = listedNames(a, wanted);
  } finally {
    state.quiet = false;
  }
  report(state, wanted, before, after, unknown, fresh ? undefined : previous);
  state.reported = true;
  return true;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function report(
  state: FenceState,
  wanted: ReadonlySet<string>,
  before: ReadonlySet<string> | undefined,
  after: ReadonlySet<string> | undefined,
  unknown: readonly string[],
  /** The list it had, when this brings an agent's fence up to date. */
  previous: ReadonlySet<string> | undefined,
): void {
  const refuses = state.refusing || state.guarded;
  // A PTC agent: what its programs can call (the SDK in its prompt) counts as listed (listedNames).
  const ptc = after?.has(RUN_CODE) === true;
  const tail = (unknown.length > 0 ? `; the host does not know ${unknown.join(", ")} (tried again when its tools change)` : "")
    + (state.noRoot === undefined ? "" : `; no root of our own (${state.noRoot}): ${ptc
      ? "its programs can still call what its own scope registers"
      : "tools on its own scope stay listed"}`);
  if (before === undefined || after === undefined) {
    // Nothing to read the tool list from: say what was asked, not that it worked.
    logger.info(
      `tool fence: ${state.label}: asked the host to hide ${[...wanted].join(", ")} (its tool list cannot be read here to confirm)`
      + `; refused when called: ${refuses ? "yes" : "no refusal on this host"}${tail}`,
    );
    return;
  }
  const listed = [...wanted].filter((n) => after.has(n));
  const stillListed = listed.length > 0
    ? `; STILL LISTED -> ${listed.join(", ")}${ptc ? " (in run_code's SDK)" : ""}${refuses ? " (refused when called)" : ""}`
    : "";
  const ifTheyCome = state.rooted ? "kept out of the list" : refuses ? "refused when called" : "not covered";
  if (previous !== undefined) {
    // An update: what it had hidden before cannot tell "hidden" from "not offered" any more.
    const lifted = [...previous].filter((n) => !wanted.has(n));
    logger.info(
      `tool fence: ${state.label}: list brought up to date, keeps out -> ${[...wanted].filter((n) => !after.has(n)).join(", ") || "(nothing)"}`
      + stillListed + (lifted.length > 0 ? `; allowed again -> ${lifted.join(", ")}` : "") + ` (${ifTheyCome} if more come)${tail}`,
    );
    return;
  }
  const hidden = [...wanted].filter((n) => before.has(n) && !after.has(n));
  const absent = [...wanted].filter((n) => !before.has(n) && !after.has(n));
  logger.info(
    `tool fence: ${state.label} hides -> ${hidden.join(", ") || "(nothing it lists right now)"}`
    + stillListed
    + (absent.length > 0 ? `; not offered right now -> ${absent.join(", ")} (${ifTheyCome} if they come)` : "")
    + tail,
  );
}

// ------------------------------------------------------- which agents get which list

/** The session that started `sessionId` as a subagent (its live header), if any. */
export function parentSessionOf(ctx: Context, sessionId: string): string | undefined {
  try {
    const agent = ctx.agents.get(SessionId(sessionId)) as unknown as FenceableAgent | undefined;
    const parent = agent?.session?.header?.parentSession;
    return parent === undefined || parent === null || String(parent) === "" ? undefined : String(parent);
  } catch {
    return undefined;
  }
}

/** child session → parent session, for every subagent fenced here (a parent may be gone by the time a grandchild asks). */
const LINEAGE = Symbol.for("clawbot.tool-fence.lineage");
function lineage(): Map<string, string> {
  const g = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
  return (g[LINEAGE] ??= new Map<string, string>());
}

export type FenceKind = { kind: "wechat" | "task" | "subagent"; root: string };
export type FenceDeps = {
  /** The WeChat session's id (config.sessionId). */
  wechatSession: () => string;
  /** A conversation on the task table (tasks.ts). */
  isTaskSession: (sessionId: string) => boolean;
};

/** Which list a session gets: the WeChat session's, a task's, or a subagent's (of either, at any depth). */
export function fenceKindOf(ctx: Context, sessionId: string, deps: FenceDeps): FenceKind | undefined {
  const isRoot = (id: string): "wechat" | "task" | undefined =>
    id === deps.wechatSession() ? "wechat" : deps.isTaskSession(id) ? "task" : undefined;
  const own = isRoot(sessionId);
  if (own !== undefined) return { kind: own, root: sessionId };
  const known = lineage();
  const chain: string[] = [sessionId];
  for (let hops = 0; hops < 8; hops += 1) {
    const cursor = chain[chain.length - 1]!;
    const parent = parentSessionOf(ctx, cursor) ?? known.get(cursor);
    if (parent === undefined || chain.includes(parent)) return undefined;
    if (isRoot(parent) !== undefined) {
      for (let i = 0; i < chain.length; i += 1) known.set(chain[i]!, chain[i + 1] ?? parent);
      // A long-lived DSH starts many subagents: keep the newest few thousand links.
      for (const old of known.keys()) {
        if (known.size <= 4000) break;
        known.delete(old);
      }
      return { kind: "subagent", root: parent };
    }
    chain.push(parent);
  }
  return undefined;
}

/** The list for a kind. */
export function hiddenToolsFor(kind: FenceKind["kind"]): readonly string[] {
  return kind === "wechat" ? WECHAT_HIDDEN_TOOLS : kind === "task" ? TASK_HIDDEN_TOOLS : SUBAGENT_HIDDEN_TOOLS;
}

/** How the log names a fenced conversation; tasks.ts uses it too, so a second fencing finds the same label. */
export function fenceLabel(kind: FenceKind["kind"], sessionId: string, root: string = sessionId): string {
  return kind === "wechat" ? "WeChat session" : kind === "task" ? `task ${sessionId}` : `subagent ${sessionId} (of ${root})`;
}

/**
 * Fence the live agent of `sessionId` if it is one of ours. Returns its kind when it is ours (whether or
 * not it has a live agent to fence right now), undefined when it is not.
 */
export function fenceSession(ctx: Context, sessionId: string, deps: FenceDeps): FenceKind | undefined {
  const kind = fenceKindOf(ctx, sessionId, deps);
  if (kind === undefined) return undefined;
  let agent: unknown;
  try {
    agent = ctx.agents.get(SessionId(sessionId));
  } catch {
    agent = undefined;
  }
  fenceAgent(agent, hiddenToolsFor(kind.kind), fenceLabel(kind.kind, sessionId, kind.root), kind.root);
  return kind;
}

/**
 * Fence every agent of ours as it comes: `agent/created` runs after an agent's
 * setup and before its queued input (fresh, resumed, cleared, compacted), and
 * session events catch one created before this instance loaded or on a host
 * without that event. The agents already live are fenced now. `isCurrent`:
 * only the current instance of this plugin acts (an older one keeps its
 * listeners when DSH reloads it).
 */
export function installToolFences(ctx: Context, deps: FenceDeps & { isCurrent: () => boolean }): void {
  const on = ctx.on as unknown as (name: string, listener: (...args: unknown[]) => unknown) => unknown;
  const consider = (sessionId: string): void => {
    if (!deps.isCurrent()) return;
    try {
      fenceSession(ctx, sessionId, deps);
    } catch (err) {
      logger.warn(`tool fence: ${sessionId}: ${String(err).slice(0, 160)}`);
    }
  };
  try {
    on.call(ctx, "agent/created", (payload: unknown) => {
      const id = (payload as { agent?: { id?: unknown } } | undefined)?.agent?.id;
      if (id !== undefined && id !== null) consider(String(id));
    });
  } catch (err) {
    logger.warn(`tool fence: no agent/created on this host (${String(err).slice(0, 120)}); session events only`);
  }
  // Agents looked at and found not ours: the web UI's conversations write many events. (A task's agent
  // is on the table only after it starts, so it may land here: tasks.ts fences those itself.)
  const notOurs = new WeakSet<object>();
  on.call(ctx, "session/event", (session: unknown) => {
    const id = (session as { id?: unknown } | undefined)?.id;
    if (id === undefined || id === null || !deps.isCurrent()) return;
    const sessionId = String(id);
    let agent: unknown;
    try {
      agent = ctx.agents.get(SessionId(sessionId));
    } catch {
      return;
    }
    if (agent === undefined || agent === null || typeof agent !== "object" || fences().has(agent) || notOurs.has(agent)) return;
    try {
      if (fenceSession(ctx, sessionId, deps) === undefined) notOurs.add(agent);
    } catch (err) {
      logger.warn(`tool fence: ${sessionId}: ${String(err).slice(0, 160)}`);
    }
  });
  // A tool registered after an agent was fenced (DSH 0.2.2 refused to restrict a name it did not know
  // yet): restricted once the host says its tools changed. One pass per burst of changes, after it.
  let retry: ReturnType<typeof setTimeout> | undefined;
  try {
    on.call(ctx, "tools/change", () => {
      if (retry !== undefined || !deps.isCurrent()) return;
      retry = setTimeout(() => {
        retry = undefined;
        if (!deps.isCurrent()) return;
        try {
          const live = (ctx.agents as unknown as { list?: () => Iterable<unknown> }).list?.() ?? [];
          for (const agent of live) {
            if (agent === null || typeof agent !== "object") continue;
            const state = fences().get(agent);
            if (state?.pending !== undefined && state.pending.size > 0) retryPending(agent as FenceableAgent, state);
          }
        } catch (err) {
          // DSH stopped this plugin's context meanwhile (it is shutting down, tools unregistering on the way):
          // nothing left to fence, and no WARN on every exit (client tests B5).
          if (/inactive context/i.test(String(err))) {
            logger.debug(`tool fence: the agents are gone (the plugin is stopping): ${String(err).slice(0, 160)}`);
            return;
          }
          logger.warn(`tool fence: could not look at the agents again: ${String(err).slice(0, 160)}`);
        }
      }, 200);
      (retry as { unref?: () => void }).unref?.();
    });
  } catch { /* no such event on this host: an agent fenced again (each message) still tries */ }
  try {
    const list = (ctx.agents as unknown as { list?: () => Iterable<{ id?: unknown }> }).list?.();
    for (const agent of list ?? []) if (agent?.id !== undefined) consider(String(agent.id));
  } catch { /* no live agents to look at */ }
}
