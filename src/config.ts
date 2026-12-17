/**
 * ClawBot plugin configuration.
 *
 * Values come from the `clawbot` row in the profile's composed cordis tree
 * (see `cordis.patch.yml` and the profile's own patch layer). Every field has
 * a safe default, so the row can be as small as `{ autoStart: true }`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Schema from "@deepseek-ai/schemastery";

import { resolveDshHome } from "./ilink/storage/state-dir.js";
import type { LogLevel } from "./ilink/util/logger.js";

/**
 * Permission modes `claude -p` accepts, verbatim from its `--permission-mode`
 * choices. Named here so the settings union and the spawn cannot drift.
 */
export const CLAUDE_PERMISSION_MODES = [
  "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan",
] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

/**
 * What the setting may hold: any real mode, or `inherit` — "run it the way that
 * workspace was already running", read off the session's own transcript.
 */
export const CLAUDE_RESUME_MODES = ["inherit", ...CLAUDE_PERMISSION_MODES] as const;

/**
 * Modes a TRANSCRIPT may record, which is not the same list as the CLI's flag
 * choices: a session sitting in the ordinary ask-me-each-time mode records
 * `default`, and `--permission-mode default` is not accepted. Reading has to
 * recognise it anyway, or `inherit` reports "no mode recorded" about a session
 * that recorded one — the fallback would still be right and the explanation
 * would be a lie.
 */
export const CLAUDE_RECORDED_MODES = [...CLAUDE_PERMISSION_MODES, "default"] as const;
export type ClaudeResumeMode = (typeof CLAUDE_RESUME_MODES)[number];

export interface ClawbotConfig {
  /**
   * Start the WeChat monitor automatically when a bound account exists.
   * Set to `false` to only run after the user logs in manually via the
   * `clawbot` CLI while the profile is running.
   */
  autoStart: boolean;

  /**
   * Sender allowlist (WeChat user ids). When empty, only the user who scanned
   * the QR code at login (`account.userId`) may send messages; every other
   * sender is ignored. A round answering anyone on it other than the owner is
   * chat only (no commands, files, file sending or relays), and permission
   * requests always go to the owner (audit C5).
   */
  allowFrom: string[];

  /**
   * The single fixed DSH session id all WeChat messages are routed to.
   * Persisted history is resumed under this id across restarts.
   */
  sessionId: string;

  /** Working directory for a freshly created session (defaults to `defaultSessionCwd()`). */
  cwd?: string;

  /**
   * Register a `userQuestions` provider that forwards `ask_user_question` /
   * plan-review prompts to WeChat. Only one provider may exist per context —
   * if the Web UI already registered one (browser attached), registration is
   * skipped with a warning. Defaults to `false`.
   */
  forwardQuestions: boolean;

  /**
   * How long (ms) an approval question waits for the owner's answer; when it
   * runs out the request counts as rejected (audit C7). Default 10 minutes;
   * `0` waits indefinitely. A round nobody is chatting in (a reminder, a
   * 「任务」) never waits: the owner is told it waits for them.
   */
  approvalTimeoutMs: number;

  /** `bot_agent` string reported to the iLink server. */
  botAgent: string;

  /** Long-edge pixel cap for compressed outbound images. */
  maxImageEdge: number;

  /** Primary JPEG quality for compressed outbound images. */
  imageQuality: number;

  /** Only compress outbound images larger than this many bytes. */
  compressThresholdBytes: number;

  /** Deterministically strip Unicode emojis from all outbound WeChat text. */
  stripEmoji: boolean;

  /**
   * Whether the auto-memory classifier may run.
   *
   * **On by default (since 0.9.4).** A message that looks like a durable
   * personal fact ("我住在…", "我不吃香菜") is sent VERBATIM to a model to be
   * judged worth remembering.
   *
   * Since 0.9.3 that model is **the one this session already routes to**: the
   * classifier goes through the host `llm` service with `currentRoute()`, so
   * it inherits the owner's provider, model and credentials.
   *
   * Up to 0.9.2 it POSTed to `api.deepseek.com` with a hardcoded
   * `deepseek-chat` and the `DEEPSEEK_API_KEY` read out of
   * `~/.dsh/.credentials.yaml` — a second destination beyond whatever model
   * the harness was configured to use. Worse, moving the bot to another
   * provider did not move the classifier, so switching *widened* the split
   * instead of closing it. That hop is gone; do not reintroduce it (the
   * regression suite fails on any vendor URL or key name in memory-auto).
   *
   * Default flipped to ON in 0.9.4, at the owner's call. The reason it was off
   * — a second vendor seeing the most personal slice of a chat — is gone since
   * 0.9.3: the judge is the model the conversation already goes to. What is
   * left is one extra call on text that model has just been sent anyway.
   * Set `autoMemory: false` in the `clawbot` entry of cordis.patch.yml to opt out
   * (there is no toggle on the settings card).
   *
   * Turning it off does not disable memory: `remember_user_info` still works,
   * the agent just has to decide for itself rather than asking a cheap model.
   */
  autoMemory: boolean;

  /**
   * Compact the session in the quiet time after a reply instead of right
   * before the next one (see `src/idle-compact.ts`). On by default: the host's
   * own compaction runs at the start of a step, so without this the owner's
   * message is what triggers it and the reply waits behind it (17 s on
   * 2026-10-04). Ten minutes after the last turn, if the last request was
   * within 85% of the host's threshold, the host's `/compact` runs on the
   * session. The host's pre-step compaction stays as the fallback.
   */
  idleCompaction: boolean;

  /**
   * The size (tokens of the last request) at which the quiet-time compaction
   * runs, instead of 85% of the host's threshold. The host's threshold comes
   * from the model's window, and that window is shared with the web UI:
   * shrinking it to keep the bot lean would make every web session on the same
   * model compact early too. Unset = 85% of the host's threshold.
   */
  idleCompactionTokens?: number;

  /**
   * Whether DSH may splice workspace instruction files (AGENTS.md / CLAUDE.md)
   * into the WeChat session (see `src/workspace-instructions.ts`). On by
   * default — the host's own behaviour, and for some owners an AGENTS.md in
   * the bot's working directory is how they instruct it. Off keeps them out of
   * this session only: the host re-sends the WHOLE file on every edit, so a
   * developer notebook in a project the bot once touched keeps growing the
   * chat. Web sessions and subagents are never affected.
   */
  workspaceInstructions: boolean;

  /**
   * Transcribe a voice message on this machine when WeChat sends it without
   * its transcript (see `src/voice.ts`). WeChat usually sends the text along
   * and nothing here runs. When it does not, the audio is turned into text by
   * DSH's own speech recognition when the owner has it switched on (any
   * platform; a recognizer on this machine unless the owner picked a cloud one
   * in DSH themselves), else by the system's on-device speech models on a Mac
   * with macOS 26 or later: the audio stays on the machine and macOS asks for
   * no permission. On by default — off, such a message gets a one-line reply
   * saying the bot cannot hear it. Hot: read per message.
   */
  voiceTranscribe: boolean;
  /** BCP 47 tag of the language people speak to the bot in (zh-CN, en-US, …), for the Mac's own models. Hot. */
  voiceLanguage: string;

  /**
   * Whether the `/plugins/clawbot/mcp/*` bridge answers requests — the surface
   * an MCP client (the bundled clawbot-mcp, or a Claude Code MCP server) calls. Off makes every route
   * return 403 while leaving them registered, so this is a live kill switch
   * rather than something needing a restart.
   */
  mcpBridge: boolean;

  /**
   * 「桌宠连接」: whether desktop pet apps may connect (pet-route.ts), off by
   * default. On, `<state>/pet-token` is made and a pet that shows it reads the
   * owner's chat with the bot and talks to it; off, the pet apps get 403 and
   * their open streams end. Nothing else follows it: the 微信 Bot page, the chat
   * ledger it reads, send_desktop_text and its prompt rule are built in. Hot,
   * and no listener restart: no tool or rule changes with it.
   */
  petBridge: boolean;

  /**
   * The desktop pet's search by meaning (pet-search.ts): an OpenAI-compatible
   * embeddings model, the endpoint's base URL (`<base>/embeddings`), and the
   * NAME of its key in the host's credential store (`~/.dsh/.credentials.yaml`
   * refs) — never the key itself. Off unless all three are set; the search by
   * words needs none of them. Hot: read on every search.
   */
  petSearchModel: string;
  petSearchBaseURL: string;
  petSearchKeyRef: string;
  /** Which API that endpoint speaks: OpenAI-compatible `/embeddings`, or Gemini's own (which also embeds photos). */
  petSearchApi: "openai" | "gemini";

  /**
   * The model a task's conversation runs on (dispatch_task, tasks.ts): a
   * provider and model id as the web UI lists them, and an optional reasoning
   * effort. Set on that conversation only. Both empty: the web UI's default
   * model. Hot: read at each dispatch.
   */
  taskProvider: string;
  taskModel: string;
  taskEffort: string;
  /** dispatch_task(agent: codex): the Codex model and effort; empty = Codex's own settings (~/.codex/config.toml). */
  taskCodexModel: string;
  /** What the 微信 Bot page's chat view calls the bot (empty: 小bot). */
  chatName: string;
  taskCodexEffort: string;

  /**
   * The inbox (inbox.ts, inbox-route.ts): other apps hand the bot jobs —
   * AlphainO when a comment @-mentions it — at `/plugins/clawbot/inbox`
   * (Bearer `<state>/inbox-token`); they are worked on at the next round, one
   * task per group, and the results go back where each job asked. Off by
   * default: the route answers 403, no token is made, no timer runs. Hot: read
   * per request and per round.
   */
  inbox: boolean;
  /** The name the inbox answers to (`agent` in a job) and signs its comment replies with (Orbit's login rule). */
  inboxName: string;
  /** Vaults (absolute folders on this computer) the inbox may write comment replies into; others are refused. */
  inboxVaults: string[];
  /** Minutes between rounds (on the clock: 60 = on the hour). */
  inboxEvery: number;
  /** Groups worked on at once. */
  inboxParallel: number;
  /** Groups started per round at most; the rest wait for the next. */
  inboxPerRound: number;

  /**
   * Codex peer tools for the WeChat bot (list/read/relay/progress). Off by
   * default: while off, neither the five tools nor any Codex guidance reaches
   * the model, so the feature costs nothing per request. Cold on purpose —
   * flipping it restarts the WeChat listener, which rebuilds the tool list,
   * so the tools and prompt stay byte-stable between flips (prompt cache).
   * The connection itself is lazy: socket shares a running App Server, stdio
   * (opt-in) starts a private one.
   */
  codexPeer: boolean;
  codexTransport: "socket" | "stdio";
  /**
   * Register the Claude Code peer tools (list / read / relay). On by default,
   * but the tools are registered only when Claude Code is on this computer
   * (`claudeCodePresent()`): every registered tool rides along on every request
   * (about 3,500 characters for these three), so a deployment without Claude
   * Code no longer pays for them, while one that has it keeps them without
   * touching a setting. `false` never registers them. Flipping it restarts the
   * WeChat listener, which rebuilds the tool list, so the tools and prompt stay
   * byte-stable between flips (prompt cache).
   */
  claudePeer: boolean;

  /**
   * 全天候秘书, the all-day secretary: the macOS Calendar (mac-calendar.ts: read
   * every calendar, plan in one dedicated calendar) and alarms (mac-alarms.ts:
   * urgent reminders that ring like an alarm). Off by default; while off the
   * tools are not registered, so it costs nothing. The settings card's one
   * switch sets this and `secretary` together.
   */
  macCalendar: boolean;
  /**
   * The dedicated calendar's name, chosen by the owner (created on first use). Hot.
   * The alarm list takes it the first time and is then kept by id through renames.
   */
  macCalendarName: string;
  /**
   * Whether events the bot adds get a calendar alert by default, and how many
   * minutes before. Hot. Calendar alerts ring on the phone through iCloud; they
   * do not replace the bot's WeChat reminders (duplicates are fine).
   */
  macCalendarAlert: boolean;
  macCalendarAlertMinutes: number;
  /**
   * Ask the owner on WeChat before adding to, changing or deleting from any
   * calendar but the dedicated one. Hot. Off: the owner's writable calendars
   * are changed directly; a change other attendees would be told about still asks.
   */
  macCalendarAsk: boolean;
  /**
   * The rules of 全天候秘书 (secretary.ts): planning rules written into
   * memory.md while this and macCalendar are both on, moved out (and kept)
   * when either goes off. Hot; index.ts edits the memory file on the flip.
   */
  secretary: boolean;
  codexBinary?: string;
  codexSocket?: string;

  /**
   * Only announce an outbound file before uploading it when it is at least
   * this many bytes. Below it the upload finishes fast enough that the typing
   * indicator is the only heads-up needed. `0` announces every file.
   */
  noticeMinBytes: number;

  /**
   * Attach images directly to the model's message when the route accepts them.
   * Turning this off forces the old behaviour — the model gets a path and has
   * to read it with a vision tool — which is the only way to compare the two
   * without editing code.
   */
  attachImages: boolean;


  /**
   * Pin the WeChat session to one model, independent of the deployment default.
   *
   * Empty means "follow the deployment default" — which is what this plugin has
   * always done, and why picking a model in the web UI silently moved the bot
   * too: that picker writes through to the global `agent-default-model`, and
   * this session installs whatever it finds there.
   */
  provider?: string;
  model?: string;
  reasoningEffort?: string;

  /** iLink API base URL (override only for testing/mirrors). */
  apiBaseUrl: string;

  /** Log level for the vendored protocol layer. */
  logLevel: LogLevel;

  /**
   * Approval mode used when a message is delivered into a Claude Code session
   * that is CLOSED, via `claude -p --resume`.
   *
   * A headless run has nobody to answer a permission prompt, so passing no mode
   * is not "inherit my policy" — measured, the run replies "Please approve the
   * permission prompt to proceed" and does nothing at all. A mode has to be
   * named; this is which one.
   */
  claudeResumePermissionMode: ClaudeResumeMode;
}

/**
 * Where a session starts when `cwd` is not configured: the host's working
 * directory, unless that lies inside the DSH home. DSH Desktop runs the host
 * from its profile folder, and a session there would work among DSH's own
 * files, so it starts in the user's home folder instead.
 */
export function defaultSessionCwd(): string {
  const cwd = process.cwd();
  // Compared as real paths, so a link on either side (macOS /var, a Windows
  // junction) cannot hide that one is inside the other.
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const rel = path.relative(real(resolveDshHome()), real(cwd));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)) ? os.homedir() : cwd;
}

/**
 * Codex's control socket is an AF_UNIX socket, which Node can only open off
 * Windows (there `net` reaches named pipes alone), so Windows starts its own.
 */
const DEFAULT_CODEX_TRANSPORT: ClawbotConfig["codexTransport"] = process.platform === "win32" ? "stdio" : "socket";

export const DEFAULT_CONFIG: ClawbotConfig = {
  autoStart: true,
  allowFrom: [],
  sessionId: "wechat-main",
  cwd: undefined,
  forwardQuestions: false,
  approvalTimeoutMs: 600_000,
  botAgent: "DSH-ClawBot/0.1.0 (wechat-clawbot)",
  apiBaseUrl: "https://ilinkai.weixin.qq.com",
  logLevel: "info",
  // Follow the session's own recorded mode. Asked for explicitly: a revived
  // session should behave like the workspace it belongs to, not like a policy
  // this plugin invented. The two cases that cannot be honoured (a mode that
  // needs a human, or none recorded) fall back to acceptEdits and say so.
  claudeResumePermissionMode: "inherit",
  maxImageEdge: 2048,
  stripEmoji: true,
  autoMemory: true,
  idleCompaction: true,
  workspaceInstructions: true,
  voiceTranscribe: true,
  voiceLanguage: "zh-CN",
  mcpBridge: true,
  petBridge: false,
  petSearchModel: "",
  petSearchBaseURL: "",
  petSearchKeyRef: "",
  petSearchApi: "openai",
  taskProvider: "",
  taskModel: "",
  taskEffort: "",
  taskCodexModel: "",
  chatName: "",
  taskCodexEffort: "",
  inbox: false,
  inboxName: "clawbot",
  inboxVaults: [],
  inboxEvery: 60,
  inboxParallel: 2,
  inboxPerRound: 10,
  codexPeer: false,
  codexTransport: DEFAULT_CODEX_TRANSPORT,
  claudePeer: true,
  macCalendar: false,
  macCalendarName: "",
  macCalendarAlert: true,
  macCalendarAlertMinutes: 10,
  macCalendarAsk: true,
  secretary: false,
  imageQuality: 80,
  compressThresholdBytes: 1024 * 1024,
  noticeMinBytes: 2 * 1024 * 1024,
  attachImages: true,
};

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

/** A whole number within [min, max]; anything else falls back. */
function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Merge a raw (possibly partial) row config over the defaults. */
/** A language tag as typed (zh-CN, zh_CN, en-us); anything that is not one falls back to the default. */
function normalizeVoiceLanguage(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_CONFIG.voiceLanguage;
  const tag = value.trim().replace(/_/g, "-");
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag) ? tag : DEFAULT_CONFIG.voiceLanguage;
}

export function normalizeConfig(raw?: Partial<ClawbotConfig> | Record<string, unknown>): ClawbotConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    autoStart: typeof r.autoStart === "boolean" ? r.autoStart : DEFAULT_CONFIG.autoStart,
    allowFrom: asStringArray(r.allowFrom),
    sessionId:
      typeof r.sessionId === "string" && r.sessionId.trim()
        ? r.sessionId.trim()
        : DEFAULT_CONFIG.sessionId,
    // Resolve once, here: the value is used as `meta.cwd` when the session is
    // created and as the base for relative tool paths, so a relative path would
    // otherwise be read against whatever directory the host happens to have.
    cwd: typeof r.cwd === "string" && r.cwd.trim() ? path.resolve(r.cwd.trim()) : undefined,
    forwardQuestions:
      typeof r.forwardQuestions === "boolean"
        ? r.forwardQuestions
        : DEFAULT_CONFIG.forwardQuestions,
    approvalTimeoutMs:
      typeof r.approvalTimeoutMs === "number" && Number.isFinite(r.approvalTimeoutMs)
        ? Math.max(0, r.approvalTimeoutMs)
        : DEFAULT_CONFIG.approvalTimeoutMs,
    botAgent:
      typeof r.botAgent === "string" && r.botAgent.trim()
        ? r.botAgent.trim()
        : DEFAULT_CONFIG.botAgent,
    apiBaseUrl:
      typeof r.apiBaseUrl === "string" && r.apiBaseUrl.trim()
        ? r.apiBaseUrl.trim()
        : DEFAULT_CONFIG.apiBaseUrl,
    logLevel:
      typeof r.logLevel === "string" &&
      ["debug", "info", "warn", "error"].includes(r.logLevel)
        ? (r.logLevel as LogLevel)
        : DEFAULT_CONFIG.logLevel,
    claudeResumePermissionMode:
      typeof r.claudeResumePermissionMode === "string" &&
      (CLAUDE_RESUME_MODES as readonly string[]).includes(r.claudeResumePermissionMode)
        ? (r.claudeResumePermissionMode as ClaudeResumeMode)
        : DEFAULT_CONFIG.claudeResumePermissionMode,
    maxImageEdge:
      typeof r.maxImageEdge === "number" && Number.isFinite(r.maxImageEdge)
        ? Math.max(64, Math.min(8192, r.maxImageEdge))
        : DEFAULT_CONFIG.maxImageEdge,
    imageQuality:
      typeof r.imageQuality === "number" && Number.isFinite(r.imageQuality)
        ? Math.max(10, Math.min(100, r.imageQuality))
        : DEFAULT_CONFIG.imageQuality,
    compressThresholdBytes:
      typeof r.compressThresholdBytes === "number" && Number.isFinite(r.compressThresholdBytes)
        ? Math.max(0, r.compressThresholdBytes)
        : DEFAULT_CONFIG.compressThresholdBytes,
    stripEmoji:
      typeof r.stripEmoji === "boolean" ? r.stripEmoji : DEFAULT_CONFIG.stripEmoji,
    autoMemory:
      typeof r.autoMemory === "boolean" ? r.autoMemory : DEFAULT_CONFIG.autoMemory,
    idleCompaction:
      typeof r.idleCompaction === "boolean" ? r.idleCompaction : DEFAULT_CONFIG.idleCompaction,
    idleCompactionTokens:
      typeof r.idleCompactionTokens === "number" && Number.isFinite(r.idleCompactionTokens) && r.idleCompactionTokens > 0
        ? Math.round(r.idleCompactionTokens)
        : undefined,
    workspaceInstructions:
      typeof r.workspaceInstructions === "boolean" ? r.workspaceInstructions : DEFAULT_CONFIG.workspaceInstructions,
    voiceTranscribe:
      typeof r.voiceTranscribe === "boolean" ? r.voiceTranscribe : DEFAULT_CONFIG.voiceTranscribe,
    voiceLanguage: normalizeVoiceLanguage(r.voiceLanguage),
    mcpBridge:
      typeof r.mcpBridge === "boolean" ? r.mcpBridge : DEFAULT_CONFIG.mcpBridge,
    petBridge:
      typeof r.petBridge === "boolean" ? r.petBridge : DEFAULT_CONFIG.petBridge,
    petSearchModel: typeof r.petSearchModel === "string" ? r.petSearchModel.trim() : DEFAULT_CONFIG.petSearchModel,
    petSearchBaseURL: typeof r.petSearchBaseURL === "string" ? r.petSearchBaseURL.trim() : DEFAULT_CONFIG.petSearchBaseURL,
    petSearchKeyRef: typeof r.petSearchKeyRef === "string" ? r.petSearchKeyRef.trim() : DEFAULT_CONFIG.petSearchKeyRef,
    petSearchApi: r.petSearchApi === "gemini" ? "gemini" : "openai",
    taskProvider: typeof r.taskProvider === "string" ? r.taskProvider.trim() : DEFAULT_CONFIG.taskProvider,
    taskModel: typeof r.taskModel === "string" ? r.taskModel.trim() : DEFAULT_CONFIG.taskModel,
    taskEffort: typeof r.taskEffort === "string" ? r.taskEffort.trim() : DEFAULT_CONFIG.taskEffort,
    taskCodexModel: typeof r.taskCodexModel === "string" ? r.taskCodexModel.trim() : DEFAULT_CONFIG.taskCodexModel,
    chatName: typeof r.chatName === "string" ? r.chatName.trim() : DEFAULT_CONFIG.chatName,
    taskCodexEffort: typeof r.taskCodexEffort === "string" ? r.taskCodexEffort.trim() : DEFAULT_CONFIG.taskCodexEffort,
    inbox: typeof r.inbox === "boolean" ? r.inbox : DEFAULT_CONFIG.inbox,
    inboxName: typeof r.inboxName === "string" && r.inboxName.trim() !== "" ? r.inboxName.trim() : DEFAULT_CONFIG.inboxName,
    inboxVaults: asStringArray(r.inboxVaults),
    inboxEvery: boundedInt(r.inboxEvery, 5, 1440, DEFAULT_CONFIG.inboxEvery),
    inboxParallel: boundedInt(r.inboxParallel, 1, 5, DEFAULT_CONFIG.inboxParallel),
    inboxPerRound: boundedInt(r.inboxPerRound, 1, 50, DEFAULT_CONFIG.inboxPerRound),
    codexPeer:
      typeof r.codexPeer === "boolean" ? r.codexPeer : DEFAULT_CONFIG.codexPeer,
    codexTransport: r.codexTransport === "stdio" || r.codexTransport === "socket" ? r.codexTransport : DEFAULT_CONFIG.codexTransport,
    claudePeer:
      typeof r.claudePeer === "boolean" ? r.claudePeer : DEFAULT_CONFIG.claudePeer,
    macCalendar:
      typeof r.macCalendar === "boolean" ? r.macCalendar : DEFAULT_CONFIG.macCalendar,
    macCalendarName: typeof r.macCalendarName === "string" ? r.macCalendarName.trim().slice(0, 60) : DEFAULT_CONFIG.macCalendarName,
    macCalendarAlert:
      typeof r.macCalendarAlert === "boolean" ? r.macCalendarAlert : DEFAULT_CONFIG.macCalendarAlert,
    macCalendarAlertMinutes:
      typeof r.macCalendarAlertMinutes === "number" && Number.isFinite(r.macCalendarAlertMinutes)
        ? Math.min(10_080, Math.max(0, Math.round(r.macCalendarAlertMinutes)))
        : DEFAULT_CONFIG.macCalendarAlertMinutes,
    macCalendarAsk:
      typeof r.macCalendarAsk === "boolean" ? r.macCalendarAsk : DEFAULT_CONFIG.macCalendarAsk,
    secretary:
      typeof r.secretary === "boolean" ? r.secretary : DEFAULT_CONFIG.secretary,
    codexBinary: typeof r.codexBinary === "string" && r.codexBinary.trim() ? r.codexBinary.trim() : undefined,
    codexSocket: typeof r.codexSocket === "string" && r.codexSocket.trim() ? r.codexSocket.trim() : undefined,
    noticeMinBytes:
      typeof r.noticeMinBytes === "number" && Number.isFinite(r.noticeMinBytes)
        ? Math.max(0, r.noticeMinBytes)
        : DEFAULT_CONFIG.noticeMinBytes,
    attachImages:
      typeof r.attachImages === "boolean" ? r.attachImages : DEFAULT_CONFIG.attachImages,
    provider: typeof r.provider === "string" && r.provider.trim() ? r.provider.trim() : undefined,
    model: typeof r.model === "string" && r.model.trim() ? r.model.trim() : undefined,
    reasoningEffort:
      typeof r.reasoningEffort === "string" && r.reasoningEffort.trim()
        ? r.reasoningEffort.trim()
        : undefined,
  };
}

/**
 * The plugin's configuration schema, and with it its form in DSH's settings UI:
 * a plugin without a schema has no fields for that page to draw.
 *
 * EVERY field must appear here. `Schema.object()` drops what it does not
 * declare, so an omitted field would be silently deleted from the composed
 * cordis row the first time the settings page writes this section back.
 *
 * Field order is form order, so the values worth touching sit at the top and
 * the identity/endpoint plumbing sits at the bottom. Descriptions carry the one
 * thing a form cannot infer: whether a change lands immediately or restarts the
 * WeChat monitor (see HOT_FIELDS below).
 */
/**
 * Every field, as plain values. `normalizeConfig`, the tests and anything that
 * wants a value (not a live reference) use this.
 */
export const BaseConfig = Schema.object({
  provider: Schema.string()
    .description("固定这个 bot 用的 provider(如 deepseek-official)。留空 = 跟随全局默认模型"),
  model: Schema.string()
    .description("固定模型 id(如 deepseek-flash)。留空 = 跟随全局默认 —— 也就是说你在网页里换模型时,bot 会跟着换"),
  reasoningEffort: Schema.string()
    .description("思考等级(部分网关带工具时只接受 off;DeepSeek 可用 high 等)。留空 = 用该模型的默认"),
  allowFrom: Schema.array(Schema.string())
    .default([])
    .description("允许给 bot 发消息的微信用户 id。留空 = 只有扫码登录的本人能用。白名单里的人和你共用同一个对话：模型看得到这个对话里你之前的聊天，已经叫它别说出去，但不能保证。"
      + "他们那一轮只能聊天：不能跑命令、读写文件、发文件、转给别的会话，看不到你的长期记忆，说的话也不会记进去；要权限的事只问你本人"),
  attachImages: Schema.boolean()
    .default(true)
    .description("模型支持时,把图片直接附给它看(快)。关掉则退回让它用视觉工具读路径(慢,约多 40 秒),仅用于对比排查"),
  stripEmoji: Schema.boolean()
    .default(true)
    .description("发出去的文字里去掉 Unicode emoji(改用微信原生表情代码)"),
  autoMemory: Schema.boolean()
    .default(true)
    .description(
      "自动记忆(默认开):像个人信息的消息会被**原文发给模型**判断值不值得记住。"
      + "用的就是**这个会话正在用的模型**(走宿主 llm 服务),"
      + "跟对话去的是同一个地方,不是额外的厂商。"
      + "不想要就在 cordis.patch.yml 的 clawbot 块里写 autoMemory: false。"
      + "关掉不影响 remember_user_info。",
    ),
  idleCompaction: Schema.boolean()
    .default(true)
    .description(
      "空闲时整理对话(默认开):回复结束、安静 10 分钟后,如果上一次请求已接近宿主的压缩阈值,"
      + "就趁空闲把旧对话整理成摘要。下一条消息来时不用再等压缩。关掉则只剩宿主在回复前压缩。",
    ),
  idleCompactionTokens: Schema.number()
    .min(0)
    .description(
      "空闲整理阈值(token):上一次请求超过这个数,空闲时就整理。留空 = 宿主压缩阈值的 85%。"
      + "只管 bot:宿主阈值跟着模型窗口走、网页会话也用同一个窗口,改窗口会让网页一起提前压缩,改这里不会。",
    ),
  workspaceInstructions: Schema.boolean()
    .default(true)
    .description(
      "把工作目录的说明文件(AGENTS.md / CLAUDE.md)交给 bot(默认开,DSH 原样)。"
      + "关掉则微信会话里不再自动塞这些文件——DSH 每次文件改动都会重发整份,"
      + "bot 只在某个项目里干过一次活,那份文件也会一直跟着涨。网页会话和子代理不受影响。",
    ),
  voiceTranscribe: Schema.boolean()
    .default(true)
    .description(
      "语音没带文字时在本机转写(默认开):微信一般会把语音转成文字一起发来,这时什么都不做。"
      + "哪次没带文字,就在这台电脑上转成文字:先用 DSH 自带的「语音输入」(在「插件」里打开,各平台都能用),"
      + "它没开时 Mac(macOS 26 及以上)用系统自带的听写模型。"
      + "只用这台电脑上的识别,语音不出这台电脑,也不用授权;你在 DSH 的「语音输入」里自己选了云端识别的,照你的选:"
      + "语音会上传到那边转文字,要花钱,费用记在你自己的账上。关掉则这种语音只回一句「听不了」。",
    ),
  voiceLanguage: Schema.string()
    .default("zh-CN")
    .description("对 bot 说话用的语言,只给 Mac 自带的转写用(DSH 的「语音输入」自己认语言),写语言代码:zh-CN、zh-TW、yue-CN、en-US、ja-JP……系统里要有这种语言的听写"),
  mcpBridge: Schema.boolean()
    .default(true)
    .description("开放 MCP 桥(/plugins/clawbot/mcp/*):让 Claude Code / Codex 列出/读取/驱动 DSH 会话,并通过 bot 给你发微信。只监听本机,而且每个请求都要 token"),
  petBridge: Schema.boolean()
    .default(false)
    .description("桌宠连接:让电脑上的桌宠 App 连上小bot(默认关)。打开后桌宠能读你和 bot 的聊天记录、看 bot 是不是在想、直接给 bot 发消息(/plugins/clawbot/pet/*,每个请求都要 pet-token)。「微信 Bot」页是内置的,不用开它;它用的那份聊天记录存在这台电脑上,不管这里开没开"),
  petSearchModel: Schema.string()
    .default("")
    .description("按意思搜聊天记录用的嵌入模型(OpenAI 兼容的 /embeddings,比如 OpenAI 的 text-embedding-3-large、阿里云百炼的 text-embedding-v4)。和下面两项都填了才开;按字搜不需要"),
  petSearchBaseURL: Schema.string()
    .default("")
    .description("那个嵌入接口的地址(请求发到 <地址>/embeddings;阿里云百炼是 https://dashscope.aliyuncs.com/compatible-mode/v1)"),
  petSearchKeyRef: Schema.string()
    .default("")
    .description("那个接口的 key 在 ~/.dsh/.credentials.yaml 里的名字(refs 下面的键名,比如 OPENAI_API_KEY);只填名字,不填 key 本身"),
  petSearchApi: Schema.union(["openai", "gemini"] as const)
    .default("openai")
    .description("那个接口的格式:openai = OpenAI 兼容的 /embeddings;gemini = Gemini 自己的 batchEmbedContents(多模态模型还能按意思搜照片)"),
  taskProvider: Schema.string()
    .default("")
    .description("派活(dispatch_task)开出来的会话用哪个模型:provider(网页模型列表里的那个名字)。和 taskModel 都空着就用网页的默认模型;只给那个会话选,不改默认"),
  taskModel: Schema.string()
    .default("")
    .description("派活的会话用的模型 id(和 taskProvider 一起填)"),
  taskEffort: Schema.string()
    .default("")
    .description("派活的会话的思考档位(可空,空着用模型自己的默认)"),
  chatName: Schema.string()
    .default("")
    .description("网页左边「微信 Bot」的纯聊天里怎么称呼 bot(比如它的名字)。空着叫「小bot」"),
  taskCodexModel: Schema.string()
    .default("")
    .description("派给 Codex 的活(dispatch_task 选 codex)用哪个模型。空着用 Codex 自己的设置(~/.codex/config.toml)"),
  taskCodexEffort: Schema.string()
    .default("")
    .description("派给 Codex 的活的思考档位(low / medium / high / xhigh)。空着用 Codex 自己的设置"),
  inbox: Schema.boolean()
    .default(false)
    .description("收件箱:让别的 app 给 bot 投活(/plugins/clawbot/inbox,每个请求都要 inbox-token),比如 AlphainO 的评论里 @ 了 bot。投进来的排队,每一轮开会话去做,结果写回评论或者发给你。默认关;关着时接口回 403、不生成令牌、不跑定时"),
  inboxName: Schema.string()
    .default("clawbot")
    .description("收件箱认的名字:投活时写的 agent 要和它一样;写回评论时也用它署名(小写字母、数字和 -)"),
  inboxVaults: Schema.array(Schema.string())
    .default([])
    .description("允许写回评论的 Obsidian 库(这台电脑上的文件夹,绝对路径)。不在这里的库,投进来的活会被拒"),
  inboxEvery: Schema.number()
    .default(60)
    .description("收件箱隔多少分钟处理一轮(按整点算,60 = 每小时整点);队列空就什么都不做"),
  inboxParallel: Schema.number()
    .default(2)
    .description("收件箱同时最多做几组"),
  inboxPerRound: Schema.number()
    .default(10)
    .description("收件箱每一轮最多开几组,多的留到下一轮"),
  codexPeer: Schema.boolean()
    .default(false)
    .description("【改动会重启微信监听】让微信 bot 查看 Codex 项目/会话、转发消息和查询进度(默认关)。关着时这几个工具不发给模型,不占 token"),
  claudePeer: Schema.boolean()
    .default(true)
    .description("【改动会重启微信监听】让微信 bot 查看 Claude Code 会话、读取与转发消息。开着时,这台电脑上有 Claude Code 才注册这三个工具(没有就不发给模型、不占 token);关掉就一直不注册"),
  codexTransport: Schema.union(["socket", "stdio"] as const)
    .default(DEFAULT_CODEX_TRANSPORT)
    .description("【改动会重启微信监听】socket 通过 WebSocket 连接共享 Codex App Server;stdio 启动独立后台服务,只能在明确允许续聊后执行历史任务。Windows 上默认 stdio(那边 Codex 的 socket 从 DSH 里连不上)"),
  codexBinary: Schema.string()
    .description("【改动会重启微信监听】Codex CLI 路径,留空自动查找"),
  macCalendar: Schema.boolean()
    .default(false)
    .description("【全天候秘书】【改动会重启微信监听】让 bot 读取 Mac「日历」里所有账户的日程(含备注)、在专用日历里自主安排,并能设闹钟(紧急提醒,到点在「查找」里设为「我的位置」的设备上像闹钟一样响,一般是 iPhone)。排日程要 macOS 14 或更新,闹钟要 macOS 26.2 和 iOS 26.2 或更新。仅 macOS,默认关;关着时不占 token。打开时 Mac 上会弹出「日历」和「提醒事项」的授权,要在 Mac 前点「允许」;没弹出或之后要补,点设置卡片上的「一键授权」。设置卡片上的开关会连同 secretary 一起拨"),
  macCalendarName: Schema.string()
    .default("")
    .description("bot 专用日历的名字(例如「规划」)。bot 在这个日历里自主加、改、删;动别的日历前问不问你,看「改别的日历前先问我」。第一次用到时自动创建。闹钟清单第一次设闹钟时按它起名(「规划 闹钟」),之后改名字也继续用那个清单(已经设的闹钟不会丢)"),
  macCalendarAlert: Schema.boolean()
    .default(true)
    .description("bot 往日历里加日程时,默认带一个日历提醒(会在手机上响)。和 bot 的微信提醒重复没关系;全天日程不加"),
  macCalendarAlertMinutes: Schema.number()
    .default(10)
    .min(0)
    .max(10080)
    .description("日历提醒提前几分钟(0 = 开始时)"),
  macCalendarAsk: Schema.boolean()
    .default(true)
    .description("bot 往专用日历以外的日历里加、改、删日程前,先在微信里问你,回「好」才动(默认开)。关掉就直接改;只读和订阅的日历本来就改不了,会通知其他参与者的改动和发邀请仍会先问,要回「同意」才算"),
  secretary: Schema.boolean()
    .default(false)
    .description("全天候秘书的规则(要 macCalendar 也开着):打开时把一套排日程、定闹钟的规则写进长期记忆 memory.md 的「## 全天候秘书」一节,可以自己改;关掉时移出记忆并留一份副本,再打开原样放回。设置卡片上和 macCalendar 是同一个开关"),
  codexSocket: Schema.string()
    .description("【改动会重启微信监听】共享 App Server 的 socket 路径,留空使用 Codex 默认路径"),
  maxImageEdge: Schema.number()
    .default(2048)
    .min(64)
    .max(8192)
    .description("发出/附上的图片长边像素上限。相机原图几千万像素,必须缩"),
  imageQuality: Schema.number()
    .default(80)
    .min(10)
    .max(100)
    .description("压缩图片时的 JPEG 质量"),
  compressThresholdBytes: Schema.number()
    .default(1024 * 1024)
    .min(0)
    .description("超过这个字节数才压缩图片,以下的原样发"),
  noticeMinBytes: Schema.number()
    .default(2 * 1024 * 1024)
    .min(0)
    .description("发文件超过这个字节数才先发一条「正在发送」预告。0 = 每个文件都预告"),
  approvalTimeoutMs: Schema.number()
    .default(600_000)
    .min(0)
    .description("权限请求等你回答多久(毫秒),到点按拒绝处理。默认 10 分钟;0 = 一直等。提醒和「任务」那一轮没人在聊,不等,直接告诉你回来再说"),
  logLevel: Schema.union(["debug", "info", "warn", "error"] as const)
    .default("info")
    .description("协议层日志级别"),
  // The mode handed to `claude -p --resume` when a message is delivered into a
  // Claude Code session that is CLOSED. Not a free-form string: these are
  // exactly the CLI's own choices, so a typo is caught here instead of at the
  // spawn.
  //
  // Why it has to be set at all: with no mode, a headless run asks for
  // permission and there is nobody to answer — measured, it replies "I've
  // requested permission to write the file. Please approve the permission
  // prompt to proceed" and does nothing. So "inherit whatever my policy is" is
  // not an option that exists headless; a mode must be named.
  claudeResumePermissionMode: Schema.union(CLAUDE_RESUME_MODES)
    .default("inherit")
    .description(
      "没开着的 Claude 会话在后台打开时用哪种审批模式。"
      + "inherit（默认）= 沿用那个会话自己记录过的模式（即原来那个文件夹的权限）；"
      + "要人盯着批的几种（default、manual、plan）在后台没人批，会改成 acceptEdits，并在回复里说明。"
      + "也可以直接定一个：acceptEdits = 改文件直接过、跑命令仍要批；bypassPermissions = 全部放行、不问；"
      + "dontAsk = 要问的一律拒绝；auto = 另一个模型把关",
    ),

  autoStart: Schema.boolean()
    .default(true)
    .description("【改动会重启微信监听】DSH 启动时自动开始监听微信"),
  sessionId: Schema.string()
    .default("wechat-main")
    .description("【改动会重启微信监听】微信消息统一进入的会话 id。改这个等于换一个记忆完全独立的 bot"),
  forwardQuestions: Schema.boolean()
    .default(false)
    .description("【改动会重启微信监听】把 ask_user_question / 计划确认转发到微信"),
  botAgent: Schema.string()
    .default("DSH-ClawBot/0.1.0 (wechat-clawbot)")
    .description("【改动会重启微信监听】上报给 iLink 服务器的 bot_agent 标识"),
  apiBaseUrl: Schema.string()
    .default("https://ilinkai.weixin.qq.com")
    .description("【改动会重启微信监听】iLink 接口地址,只在测试/镜像时改"),
  cwd: Schema.string()
    .description("【改动会重启微信监听】新建会话时的工作目录。留空 = DSH 的启动目录"),
});

/**
 * Fields a running plugin can adopt in place, without tearing anything down.
 *
 * The test for membership is not "is it small" but "is it read at the moment it
 * is used". Everything here is looked up per message, per photo, or per
 * approval, so overwriting the live config object is enough — `logLevel` is the
 * one member needing a side effect (see the update hook in index.ts), and it
 * earns its place because flipping to debug while chasing something is exactly
 * when you least want to drop the WeChat connection.
 *
 * Anything absent is COLD by default: the update hook lets cordis validate and
 * restart the fiber, which reconnects the monitor in a second or two. New
 * fields therefore default to the safe behaviour rather than the fast one.
 */
export const HOT_FIELDS = new Set<keyof ClawbotConfig>([
  // The selection ref handed to installModelSelection is mutable by design —
  // prompt assembly snapshots it per step — so switching model needs no
  // reinstall and no restart, just a new value in the ref.
  "provider",
  "model",
  "reasoningEffort",
  "allowFrom",
  "attachImages",
  // 纯读取的开关,下一条消息生效即可,不需要重启。
  "autoMemory",
  "idleCompaction",
  "idleCompactionTokens",
  "workspaceInstructions",
  // Read per voice message (voice.ts).
  "voiceTranscribe",
  "voiceLanguage",
  "stripEmoji",
  "mcpBridge",
  // Read per request by the desktop pet's routes (pet-route.ts).
  "petBridge",
  // Read on every search (pet-search.ts).
  "petSearchModel",
  "petSearchBaseURL",
  "petSearchKeyRef",
  "petSearchApi",
  // Read at each dispatch (tasks.ts).
  "taskProvider",
  "taskModel",
  "taskEffort",
  "taskCodexModel",
  // Read by the web page (client.js) when it opens the chat view.
  "chatName",
  "taskCodexEffort",
  // Read per request and per round (inbox.ts, inbox-route.ts); the timer follows a flip of `inbox` (index.ts).
  "inbox",
  "inboxName",
  "inboxVaults",
  "inboxEvery",
  "inboxParallel",
  "inboxPerRound",
  "maxImageEdge",
  "imageQuality",
  "compressThresholdBytes",
  "noticeMinBytes",
  "approvalTimeoutMs",
  "logLevel",
  // Read fresh on each send, so changing it takes effect on the next message.
  "claudeResumePermissionMode",
  // Switches that change which tools the bot has. Hot so the settings card can
  // write them at all (the host's form edits volatile fields only; as cold
  // fields both switches silently did nothing), and index.ts restarts the
  // WeChat listener when one flips, so the tool list is rebuilt.
  "macCalendar",
  "codexPeer",
  "claudePeer",
  // Read on each calendar call.
  "macCalendarName",
  "macCalendarAlert",
  "macCalendarAlertMinutes",
  "macCalendarAsk",
  // index.ts adds or removes the rules in memory.md when it flips.
  "secretary",
]);

/**
 * What the host reads. Same fields as `BaseConfig`, with every HOT field marked
 * `.volatile()` — derived from `HOT_FIELDS` so "is this field live?" has exactly
 * one answer in this codebase.
 *
 * DSH 0.1.7 replaced `installSettingsSection` with this: the settings service
 * edits only volatile fields (the Plugins page shows nothing else), and the
 * Loader commits a volatile-only change straight into the running fiber's
 * references WITHOUT restarting it, then emits `loader/volatile-update` to this
 * fiber alone. A change to any other field restarts the fiber. That is the old
 * hot/cold split, now enforced by the host instead of by this plugin.
 *
 * A volatile field does NOT resolve to its value: `Config(raw).provider` is a
 * `{ get() }` reference. `index.ts` unwraps the whole row with `liveValue()`
 * before normalising, so the rest of the plugin still sees plain values.
 */
export const Config = Schema.object(
  Object.fromEntries(
    Object.entries(BaseConfig.dict ?? {}).map(([key, field]) => [
      key,
      HOT_FIELDS.has(key as keyof ClawbotConfig) ? (field as Schema).volatile() : field,
    ]),
  ) as NonNullable<typeof BaseConfig.dict>,
) as unknown as typeof BaseConfig;

/**
 * A volatile field's live value; plain values pass through. Reading through
 * this at the moment of use is how a committed edit shows up with no restart.
 */
export function liveValue<T>(v: T | { get(): T } | undefined): T | undefined {
  return v !== null && typeof v === "object" && typeof (v as { get?: unknown }).get === "function"
    ? (v as { get(): T }).get()
    : (v as T | undefined);
}

/** Snapshot a resolved cordis row whose hot fields are live references. */
export function snapshotConfig(raw: unknown): Partial<ClawbotConfig> | undefined {
  if (raw === null || typeof raw !== "object") return raw as undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) out[key] = liveValue(value);
  return out as Partial<ClawbotConfig>;
}
