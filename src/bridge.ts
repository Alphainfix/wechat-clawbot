/**
 * DSH integration bridge: maps WeChat messages onto one fixed agent session.
 *
 * Every inbound WeChat message (from any allowed sender) is queued into the
 * SAME persisted session (`config.sessionId`), so the conversation keeps one
 * context and is compacted like any other DSH session. Assistant replies are
 * collected from the durable `session/event` feed and sent back to the WeChat
 * user who triggered the turn.
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { basename } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import {
  installModelSelection,
  type Agent,
  type AgentHandle,
  type ModelSelection,
  type ModelSelectionRef,
} from "@deepseek-ai/dsh-agent";
import { SessionId, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import { createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm";
import { zonedStamp } from "./localtime.js";
import { compressForUpload } from "./image-compress.js";
import { claudeCodePresent, registerClaudePeerTools } from "./claude-peer.js";
import { registerDshSessionTools } from "./dsh-sessions.js";
import { REPORT_TOOL, registerTaskTools, taskTable } from "./tasks.js";
import { NOTIFY_TOOL, notifyOwner } from "./owner-notify.js";
import { Onboarding, registerSetupGuideTool } from "./onboarding.js";
import { registerVoiceSetupTools, type VoiceSetupDeps } from "./voice-setup.js";
import { registerCodexPeerTools, type CodexPeer } from "./codex-peer.js";
import { registerCalendarTools, type CalendarHelper, type OwnerAnswer } from "./mac-calendar.js";
import { registerAlarmTools, type AlarmService } from "./mac-alarms.js";
import { registerClockReadingFilter, registerLateScheduleNotes } from "./time-context.js";
import { setApprovalPolicy } from "@deepseek-ai/dsh-user-approval";
// `@deepseek-ai/dsh-agent-presets` (and its `ctx.agentPresets` type
// augmentation) is gone in DSH 0.1.7; the service keeps its name
// ("agentPresets", now from dsh-agent-preset-registry) and `mount(ctx, id?)`
// keeps its shape, so only the type moved here.
type AgentPresetsService = { mount(ctx: unknown, id?: string): Promise<unknown> };

import type { ClawbotConfig } from "./config.js";
import { markSessionCreated, wasSessionCreated } from "./state.js";
import { PendingRegistry, type PendingAnswer } from "./pending.js";
import { TypingIndicator } from "./typing.js";
import { HOLD_MESSAGE, INCOMING_WAIT_MS, MAX_HOLDS, MAX_RESTARTS, TOGETHER_HINT, mayRestartTurn, shouldHoldReply } from "./coalesce.js";
import { sendFailure, type TextDelivery } from "./send-outcome.js";
import { Backlog, FILE_ATTEMPTS, digestChunks, dueStamp, fileLabel, isSendWindowClosed, occurrenceAt, quietTask, reminderFallbackText, scheduledReminders, type BacklogItem, type NewBacklogItem } from "./backlog.js";
import type { FileUploadResult } from "./tool.js";

/**
 * Tool calls that are the bot talking to the user, not working: they must not
 * bring 「正在输入」 back after a reply (see TypingIndicator.noteWorking).
 */
/**
 * How a turn ends when the model failed it (dsh-agent-loop): an error after
 * the host's retries, output cut off before the reply, or a request a hook
 * blocked. Not "aborted": someone stopped it on purpose. An unknown kind
 * counts as fine, so a renamed reason never makes every reminder go out twice.
 */
const FAILED_TURN = new Set(["error", "max-tokens", "blocked"]);

const REPLY_TOOLS = new Set(["send_wechat_text", "send_wechat_file", "ask_user_question"]);

/** One inbound WeChat message waiting for its turn; `parts` lets several merge into one. */
type QueuedMessage = { sender: string; text: string; message: UserMessage; parts: unknown[] };

/** DSH 0.2.2's per-session model selection (`agent.model`), the parts this file uses. */
type AgentModelLike = {
  current(): { provider: string; model: string; reasoningEffort?: string } | undefined;
  select(selection: { provider: string; model: string; reasoningEffort?: string }): void;
};

/** What the host `llm` service reports about one route's model (the parts this file reads). */
type RouteModelInfo = {
  inputModalities?: readonly string[];
  reasoning?: { efforts?: readonly { id: string }[]; defaultEffort?: string };
  /** The deployment's declared output limit for this model, when it declares one. */
  defaultMaxTokens?: number;
};

/** The text of a session message (its text parts). */
function messageText(data: unknown): string {
  const content = (data as { content?: ReadonlyArray<{ type?: string; text?: string }> } | undefined)?.content ?? [];
  return content.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("\n");
}

/** A user message as the WeChat bridge appends it. */
function wechatUserMessage(parts: unknown[]): UserMessage {
  return createUserMessage({
    content: parts as never,
    // v4 sessions refuse the retired `{ kind: "plugin", plugin }` wrapper
    // outright ("format v4 message requires a producer-owned source kind"),
    // so every inbound WeChat message would fail to append. This is the exact
    // kind the v3→v4 converter gives this plugin's history
    // (`plugin:${name}` for a third-party producer), so old and new agree.
    source: { kind: "plugin:wechat-clawbot" } as never,
  });
}
import { IdleCompactor, IDLE_COMPACT_RATIO, hostCompactionThreshold } from "./idle-compact.js";
import { registerSendFileTool } from "./tool.js";
import { randomUUID } from "node:crypto";
import { captureTurnMemory, judgeCallControls, type MemoryJudge } from "./memory-auto.js";
import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import { logger } from "./ilink/util/logger.js";

export type SendTextFn = (to: string, text: string) => Promise<void>;

export type BridgeDeps = {
  /** Current bound account (API credentials), or null before login. */
  getAccount: () => ResolvedWeixinAccount | null;
  /** Outbound context token for a sender ("" when unknown). */
  getContextToken: (sender: string) => string;
  /** Pending WeChat interactions (approvals + questions). */
  pending: PendingRegistry;
  codexPeer?: CodexPeer;
  /** Messages WeChat would not take yet (see backlog.ts); tests pass a temp one. */
  backlog?: Backlog;
  /** Upload one kept file when its backlog is delivered (index.ts wires uploadFileTo). */
  sendFile?: (to: string, file: { path: string; caption?: string; original?: boolean }) => Promise<FileUploadResult>;
  /** The macOS Calendar helper; the tools are registered only when `macCalendar` is on. */
  calendarHelper?: CalendarHelper;
  /** Alarms (urgent reminders), registered with the calendar tools: both are 全天候秘书. */
  alarms?: AlarmService;
};

/**
 * The durable, serializable reference `attachments.saveImages()` hands back.
 *
 * Mirrored here rather than imported from `@deepseek-ai/dsh-attachment`: this
 * plugin's dev tree carries an older copy of that package than the host runs,
 * and a bare import resolves to the near one (that mismatch is exactly what
 * silently broke attaching once already — see `attachImage`). Six plain fields,
 * all JSON, so mirroring costs nothing and cannot drift into a runtime crash.
 */
export type ImageRef = {
  attachmentId: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  width: number;
  height: number;
  name?: string;
  /**
   * Present from dsh-attachment 0.1.1-rc.2 onward, and only when the store
   * actually resized: it now normalizes EXIF orientation and downscales
   * oversized images, recording what the original was.
   */
  originalDimensions?: { width: number; height: number };
};

export class WechatBridge {
  private readonly ctx: Context;
  private readonly config: ClawbotConfig;
  private readonly sendText: SendTextFn;
  private readonly deps: BridgeDeps;
  private readonly sessionId: SessionId;

  private handle: AgentHandle | null = null;
  private disposed = false;
  /** Agent contexts we already installed the model selection on (avoid duplicates). */
  private selectionInstalled = new WeakSet<object>();

  /** Queued turns waiting for the serialized worker (oldest first). */
  private readonly queue: QueuedMessage[] = [];
  /** Whether the running turn has answered yet (sent, asked, or started a file). */
  private answeredThisTurn = false;
  /** Replies held this turn because the recipient wrote more (capped, see coalesce.ts). */
  private holdsThisTurn = 0;
  /** Texts the current queued turn answers (batch, merges, steered ones), for auto-memory. */
  private chainTexts: string[] = [];
  /** Tool calls in the current turn; 0 means the bot is still on its first thought. */
  private toolCallsThisTurn = 0;
  /** Restarts made while answering the current queued message (capped). */
  private restarts = 0;
  /**
   * The message the worker's running turn answers. A newer one merges into it
   * while the host has not picked it up (a restart settling, maintenance
   * holding the agent); once written into the history (`recordedAt`, the host
   * turn and step that did it), a restart may cancel that step without losing
   * it. A restart's own message is `restarted` and carries TOGETHER_HINT.
   */
  private turnMessage: { id: UserMessage["id"]; parts: unknown[]; restarted: boolean; recordedAt?: { turn: number; step: number } } | undefined;
  /** The host turn and step running now, from turn/start and step/start. */
  private hostTurn = 0;
  private hostStep = 0;
  /** Messages each sender has put into the agent's inbox, by id; unread while still there. */
  private readonly inboxIds = new Map<string, Set<string>>();
  /** What those messages were, to answer them if a turn ends with them still waiting. */
  private readonly inboxTasks = new Map<string, QueuedMessage>();
  /** Messages per sender that reached clawbot but not the bridge yet (an image downloading). */
  private readonly incoming = new Map<string, number>();
  /** Whether the WeChat tools are registered on the current agent scope. */
  private toolsRegistered = false;
  /** Undo functions for every tool this bridge registered or restricted on the agent. */
  private readonly toolDisposers: Array<() => void> = [];
  /** The sender whose turn is currently being driven (approvals go to them). */
  private currentSender: string | undefined;
  /** Messages sent in the current turn (cap enforcement, RULE B). */
  private turnMessageCount = 0;
  /** Per-turn outbound message cap. */
  private static readonly MAX_TURN_MESSAGES = 10;
  /** The serialized turn worker (one followup → idle at a time). */
  private worker: Promise<void> | null = null;
  /** Time index of session message events (for quote backfill). */
  private sessionIndex: {
    seq: number;
    entries: Array<{ time: number; text: string; imagePath?: string }>;
  } | null = null;
  /**
   * Serialized outbound chain: assistant segments, tool acks, and approvals
   * are delivered one at a time so WeChat messages never interleave.
   */
  private sendChain: Promise<void> = Promise.resolve();
  /** 「对方正在输入…」 from the moment a WeChat message is picked up until the turn ends. */
  private readonly typing: TypingIndicator;
  /** Compacts the session in the quiet time after a reply (see idle-compact.ts). */
  private readonly idleCompact: IdleCompactor;
  /** Tokens the last model request on this session carried, as reported by the provider. */
  private lastRequestTokens: number | undefined;
  /** Messages WeChat would not take yet; sent after the user's next message is answered. */
  private readonly backlog: Backlog;
  /** When each sender's latest message reached the bot: that reopens WeChat's window. */
  private readonly lastInbound = new Map<string, number>();
  /** Recipients whose backlog is being delivered right now (one delivery at a time). */
  private readonly delivering = new Set<string>();
  /** Senders whose message was steered into a turn the worker does not drive (a reminder). */
  private readonly steeredIntoOtherTurn = new Set<string>();
  /** When the running reminder turn was due: what a refused reminder is stamped with. */
  private reminderDueAt: string | undefined;
  /**
   * The running turn's scheduled messages (by message id): what each asked for
   * and when it was due. Kept until the bot sends the owner anything; if the turn
   * then fails, they go out as they are (reminderFallback).
   */
  private readonly unansweredReminders = new Map<string, { prompts: string[]; due?: string }>();
  /** Stops listening for the host taking reminders out of the inbox. */
  private offInboxClaimed: (() => void) | undefined;
  /** The first-time setup guide (onboarding.ts). */
  private readonly onboarding: Onboarding;

  constructor(ctx: Context, config: ClawbotConfig, sendText: SendTextFn, deps: BridgeDeps) {
    this.ctx = ctx;
    this.config = config;
    this.sendText = sendText;
    this.deps = deps;
    this.sessionId = SessionId(config.sessionId);
    this.backlog = deps.backlog ?? new Backlog();
    this.onboarding = new Onboarding({
      voice: { ctx: this.ctx, config: this.config },
      config: this.config,
      getAccount: () => deps.getAccount(),
      activeSender: () => this.activeSender,
      tellOwner: (text) => this.tellOwner(text),
    });
    // Stamped now, before any message arrives: a new pairing has no history yet, an existing owner does.
    try {
      this.onboarding.state();
    } catch (err) {
      logger.warn(`setup: could not read the setup state (${String(err).slice(0, 160)})`);
    }
    try {
      const on = (ctx as unknown as { on?: (name: string, listener: (args: unknown) => void) => unknown }).on;
      const off = typeof on === "function" ? on.call(ctx, "agent/inbox/claimed", (args: unknown) => this.onInboxClaimed(args)) : undefined;
      if (typeof off === "function") this.offInboxClaimed = off as () => void;
    } catch (err) {
      logger.warn(`reminder-fallback: not watching the inbox (${String(err)}); reminders are counted when written`);
    }
    this.typing = new TypingIndicator({
      getAccount: () => deps.getAccount(),
      isWaitingFor: (sender) => deps.pending.hasFor(sender),
    });
    this.idleCompact = new IdleCompactor({
      enabled: () => this.config.idleCompaction !== false,
      isBusy: () => this.disposed
        || this.worker !== null
        || this.queue.length > 0
        || deps.pending.size > 0
        || this.ctx.agents.get(this.sessionId)?.status === "running",
      lastRequestTokens: () => this.lastRequestTokens,
      hostThreshold: () => this.hostCompactionThreshold(),
      fixedTrigger: () => this.config.idleCompactionTokens,
      compact: (signal) => this.runHostCompact(signal),
      onCompacted: () => { this.lastRequestTokens = undefined; },
    });
  }

  /**
   * Log once at startup whether idle compaction can work here: the host's
   * command registry must be reachable and carry `/compact` for this session,
   * and the route must declare a window. Without this line a missing piece
   * would only show as "never compacts while idle".
   */
  async reportIdleCompactReadiness(): Promise<void> {
    if (this.config.idleCompaction === false) {
      logger.info("idle-compact: 关闭(配置 idleCompaction: false)");
      return;
    }
    const commands = (this.ctx as unknown as { get?: (name: string) => unknown }).get?.("commands") as {
      find?: (agent: unknown, name: string) => unknown;
    } | undefined;
    const agent = this.ctx.agents.get(this.sessionId);
    const hasCompact = commands?.find !== undefined && agent !== undefined && commands.find(agent, "compact") !== undefined;
    let threshold: number | undefined;
    try { threshold = await this.hostCompactionThreshold(); } catch { threshold = undefined; }
    const fixed = this.config.idleCompactionTokens;
    const trigger = fixed ?? (threshold === undefined ? "?" : Math.floor(threshold * IDLE_COMPACT_RATIO));
    logger.info(
      `idle-compact: /compact ${hasCompact ? "可用" : "不可用(只剩宿主回复前的压缩)"};`
      + ` 宿主阈值 ${threshold ?? "未知"},空闲时超过 ${trigger} token 就整理`
      + `${fixed === undefined ? "" : "(插件设置的阈值)"}(上次请求 ${this.lastRequestTokens ?? "未知"})`,
    );
  }

  /** The host's pre-step compaction threshold for the bot's current route. */
  private async hostCompactionThreshold(): Promise<number | undefined> {
    const route = this.currentRoute();
    const llm = this.service<{
      resolveModelInfo?: (p: string, m: string) => Promise<{ context?: { contextWindow?: number }; defaultMaxTokens?: number }>;
    }>("llm");
    if (route === null || llm?.resolveModelInfo === undefined) return undefined;
    const info = await llm.resolveModelInfo(route.provider, route.model);
    return hostCompactionThreshold(info?.context?.contextWindow, info?.defaultMaxTokens);
  }

  /**
   * Run the host's `/compact` on the WeChat session through the command
   * registry — the same entry the web UI's slash command uses, so the host does
   * the compaction exactly as it would by hand. Undefined when the registry or
   * the command is absent (e.g. a preset without compaction).
   */
  private async runHostCompact(signal: AbortSignal): Promise<{ ok: boolean; text: string } | undefined> {
    const commands = (this.ctx as unknown as { get?: (name: string) => unknown }).get?.("commands") as {
      execute?: (agent: unknown, line: string, attachments: readonly unknown[], signal: AbortSignal) =>
        Promise<{ result: { kind: string; text?: string } } | undefined>;
    } | undefined;
    const agent = this.ctx.agents.get(this.sessionId);
    if (commands?.execute === undefined || agent === undefined) return undefined;
    const out = await commands.execute(agent, "/compact", [], signal);
    if (out === undefined) return undefined;
    return { ok: out.result.kind === "success", text: out.result.text ?? "" };
  }

  /** Keep 「正在输入」 up for this sender (no-op if it already is). */
  showTyping(sender: string): void {
    this.typing.start(sender);
  }

  /** A message or file just reached this sender's phone. */
  noteDelivered(sender: string): void {
    this.typing.noteDelivered(sender);
  }

  /** Outbound context token for a WeChat sender ("" when unknown). */
  contextTokenFor(sender: string): string {
    return this.deps.getContextToken(sender);
  }

  /**
   * Send one text message to a WeChat user, serialized behind every other
   * outbound message so delivery order is preserved.
   */
  sendTextTo(sender: string, text: string, opts?: { uncapped?: boolean; transient?: boolean }): false | Promise<TextDelivery> {
    // Per-turn message cap (mirrors RULE B's "约 10 条"): beyond 10 messages
    // in one turn, drop extras and warn. Resets when a new turn starts
    // (drainQueue for WeChat turns, the schedule branch of onSessionEvent for
    // reminder turns). Returns false when the text was dropped, so a caller
    // never reports a message as sent that never left; otherwise how the send
    // went, once it has (send_wechat_text waits for it, issue #10). Never rejects.
    // `uncapped` is for a question the agent then blocks on: dropping that one
    // would leave the bot waiting for an answer to something nobody saw.
    if (!opts?.uncapped && this.turnMessageCount >= WechatBridge.MAX_TURN_MESSAGES) {
      logger.warn(`sendTextTo: turn message cap (${WechatBridge.MAX_TURN_MESSAGES}) reached for ${sender}; dropping: ${text.slice(0, 40)}…`);
      return false;
    }
    this.turnMessageCount += 1;
    this.answeredThisTurn = true;
    if (sender === this.deps.getAccount()?.userId) this.unansweredReminders.clear();
    const due = this.reminderDueAt ?? new Date().toISOString();
    let settle: (d: TextDelivery) => void = () => {};
    const delivery = new Promise<TextDelivery>((resolve) => { settle = resolve; });
    this.sendChain = this.sendChain.then(async () => {
      try {
        await this.sendText(sender, text);
        settle({ ok: true });
        this.typing.noteDelivered(sender);
      } catch (err) {
        // `transient` lines (a question the bot waits on, an upload notice)
        // mean nothing later; everything else waits for the user's next message.
        if (!opts?.transient && isSendWindowClosed(err)) {
          this.keep(sender, { kind: "text", at: due, text });
          settle({ ok: false, kept: true, reason: "微信现在不让 bot 主动发消息（对方一段时间没说话）" });
        } else {
          logger.error(`sendTextTo: failed to ${sender}: ${String(err)}`);
          settle({ ok: false, kept: false, ...sendFailure(err) });
        }
      }
    });
    return delivery;
  }

  /** send_wechat_file hit WeChat's closed window: keep the file for later. */
  keepFile(to: string, file: { path: string; caption?: string; original?: boolean }): void {
    this.keep(to, { kind: "file", at: this.reminderDueAt ?? new Date().toISOString(), ...file });
  }

  /** A scheduled message of the running turn: remembered once, by message id (claimed, then written). */
  private noteReminder(id: unknown, text: string): void {
    const key = typeof id === "string" ? id : `reminder-${this.unansweredReminders.size}`;
    if (this.unansweredReminders.has(key)) return;
    const prompts = scheduledReminders(text);
    if (prompts.length > 0) this.unansweredReminders.set(key, { prompts, due: occurrenceAt(text) });
  }

  /**
   * The host took a message out of the inbox for a turn. A reminder is counted
   * here, before the model request is even prepared, so a turn that fails that
   * early still counts it: its `user/message` is then never written.
   */
  private onInboxClaimed(args: unknown): void {
    try {
      const { message, agent } = (args ?? {}) as {
        message?: { id?: unknown; source?: { kind?: unknown; plugin?: unknown } };
        agent?: { id?: unknown };
      };
      if (typeof agent?.id !== "string" || !this.isWechatSession(agent.id)) return;
      if (message?.source?.kind !== "schedule" && message?.source?.plugin !== "schedule") return;
      this.noteReminder(message.id, messageText(message));
    } catch (err) {
      logger.warn(`reminder-fallback: could not read a claimed message: ${String(err)}`);
    }
  }

  /**
   * A reminder's turn failed before the bot sent the owner anything: send each
   * reminder as it was set. The host marks a reminder delivered the moment it
   * fires and never retries it, so this is its last chance. On 2026-11-04 and
   * 11-05 a model provider's outage swallowed a reminder this way.
   *
   * Unlike an ordinary reply, the text is kept on ANY failed send, not only
   * when WeChat's window is closed: a model that cannot be reached often means
   * no network either. The note to the bot goes after the send, which is also
   * outside the `turn/end` event: the host refuses an append to the session
   * while it is publishing one, so a note written from the event never landed.
   */
  private reminderFallback(reminders: ReadonlyArray<{ prompts: string[]; due?: string }>, reason: unknown, started: boolean): void {
    const owner = this.deps.getAccount()?.userId;
    if (!owner || this.disposed) return;
    const text = reminderFallbackText(reminders.flatMap((r) => r.prompts), reason, started);
    const due = this.reminderDueAt ?? reminders.find((r) => r.due !== undefined)?.due ?? new Date().toISOString();
    const detail = String((reason as { error?: { message?: unknown } } | undefined)?.error?.message ?? (reason as { kind?: unknown })?.kind ?? "").slice(0, 100);
    logger.warn(`reminder-fallback: a reminder's turn failed before anything reached ${owner}; sending the reminder itself (${detail})`);
    this.sendChain = this.sendChain.then(async () => {
      let sent = false;
      try {
        await this.sendText(owner, text);
        this.typing.noteDelivered(owner);
        sent = true;
      } catch (err) {
        this.keep(owner, { kind: "text", at: due, text },
          isSendWindowClosed(err) ? undefined : `the reminder could not be sent (${String(err).slice(0, 80)})`);
      }
      this.noteSession(sent
        ? `[提醒兜底] 定时提醒那一轮出错了，插件已经把下面这段直接发给了对方，不用再发一遍：\n${text}`
        : `[提醒兜底] 定时提醒那一轮出错了，插件想把下面这段直接发给对方，但微信这会儿发不出去，已经存着，等对方下次发消息后会补发，不用再发一遍：\n${text}`);
    });
  }

  /** Keep what WeChat would not take now (see backlog.ts). */
  private keep(to: string, item: NewBacklogItem, why = "WeChat will not let the bot write first now"): void {
    try {
      this.backlog.add(to, item);
      logger.info(`backlog: ${why}; kept a ${item.kind} for ${to} until they write again`);
    } catch (err) {
      logger.error(`backlog: could not keep a ${item.kind} for ${to}: ${String(err)}`);
    }
  }

  /**
   * Send what WeChat would not take earlier, once `to` has written again and
   * the bot has answered: one digest in time order (on the outbound chain, so
   * it lands after the reply), then any files. One delivery at a time.
   */
  private deliverBacklog(to: string): void {
    if (this.disposed || this.delivering.has(to)) return;
    let items: BacklogItem[];
    try {
      items = this.backlog.peek(to);
    } catch (err) {
      logger.warn(`backlog: unreadable for ${to}: ${String(err)}`);
      return;
    }
    if (items.length === 0) return;
    // Only after they have written since the last failure; before that the
    // window is still shut and the digest would just fail again.
    const newest = Math.max(...items.map((item) => Date.parse(item.at)));
    if ((this.lastInbound.get(to) ?? 0) <= newest) return;
    this.delivering.add(to);
    this.sendChain = this.sendChain.then(async () => {
      try {
        // A superseded instance (instance-guard.ts) leaves this to the new one.
        if (this.disposed) {
          this.delivering.delete(to);
          return;
        }
        const digest = await this.sendDigest(to, items);
        if (digest.delivered.length > 0) this.noteBacklogDelivered(digest.delivered);
        if (!digest.complete) {
          this.delivering.delete(to);
          return;
        }
        // Uploads can take a minute: they run off the outbound chain, so the
        // next replies are not held up behind them.
        void this.sendKeptFiles(to, items)
          .catch((err: unknown) => logger.error(`backlog: kept files for ${to} failed: ${String(err)}`))
          .finally(() => this.delivering.delete(to));
      } catch (err) {
        // Never let the outbound chain reject (DSH exits on an unhandled rejection).
        logger.error(`backlog: delivery for ${to} failed: ${String(err)}`);
        this.delivering.delete(to);
      }
    });
  }

  /** The digest, part by part; each part's items are settled once it is out. */
  private async sendDigest(to: string, items: readonly BacklogItem[]): Promise<{ delivered: BacklogItem[]; complete: boolean }> {
    const byId = new Map(items.map((item) => [item.id, item]));
    const delivered: BacklogItem[] = [];
    for (const chunk of digestChunks(items, { fileExists: (p) => existsSync(p) })) {
      try {
        await this.sendText(to, chunk.text);
      } catch (err) {
        logger.warn(`backlog: digest for ${to} not delivered (${String(err)}); keeping the rest for next time`);
        return { delivered, complete: false };
      }
      const carried = chunk.ids.map((id) => byId.get(id)!);
      // A text or notice is delivered now, and so is a file that is gone (the
      // digest said so). A file that is there has been announced: it follows.
      const settled = carried.filter((item) => item.kind !== "file" || !existsSync(item.path));
      this.forget(to, settled.map((item) => item.id));
      try {
        this.backlog.markAnnounced(to, carried.filter((item) => item.kind === "file" && existsSync(item.path)).map((item) => item.id));
      } catch (err) {
        logger.warn(`backlog: could not mark files as announced for ${to}: ${String(err)}`);
      }
      delivered.push(...settled.filter((item) => item.kind !== "file"));
    }
    return { delivered, complete: true };
  }

  /** Files a digest said would follow; give up with one line after FILE_ATTEMPTS. */
  private async sendKeptFiles(to: string, items: readonly BacklogItem[]): Promise<void> {
    const sentFiles: BacklogItem[] = [];
    for (const item of items) {
      if (this.disposed) break;
      if (item.kind !== "file" || !existsSync(item.path)) continue;
      const sent: FileUploadResult = this.deps.sendFile === undefined
        ? { ok: false, windowClosed: false, permanent: true, message: "no file sender" }
        : await this.deps.sendFile(to, { path: item.path, caption: item.caption, original: item.original })
          .catch((err: unknown): FileUploadResult => ({ ok: false, windowClosed: isSendWindowClosed(err), permanent: false, message: String(err) }));
      if (sent.ok) {
        this.forget(to, [item.id]);
        sentFiles.push(item);
        continue;
      }
      logger.warn(`backlog: kept file ${item.path} not sent: ${sent.message}`);
      // Too big for WeChat never changes. A shut window or a network/CDN
      // failure may: it is retried after their next message, a few times at most.
      let attempts = FILE_ATTEMPTS;
      if (!sent.permanent) {
        try { attempts = this.backlog.bumpAttempts(to, item.id); } catch { /* treated as used up */ }
      }
      if (attempts < FILE_ATTEMPTS) continue;
      this.forget(to, [item.id]);
      // The digest said it would follow: say once that it will not.
      const why = sent.permanent ? "超过了微信能收的大小" : `补发了 ${FILE_ATTEMPTS} 次都没发出去`;
      const line = `〔${dueStamp(new Date(item.at))}〕${fileLabel(item.path)} ${why}，没能补发。`;
      try {
        await this.sendText(to, line);
      } catch (err) {
        logger.warn(`backlog: could not tell ${to} that a file was given up: ${String(err)}`);
      }
      this.noteSession(`[补发] ${line}`);
    }
    logger.info(`backlog: sent ${sentFiles.length} kept file(s) to ${to}`);
    if (sentFiles.length > 0) this.noteBacklogDelivered(sentFiles);
  }

  /**
   * After a turn the worker did not drive (a reminder, a web turn) that
   * someone's WeChat message was steered into: once the agent is idle, a
   * message that turn never read (it failed) is answered first; then what
   * WeChat refused earlier goes out.
   */
  private afterOtherTurn(senders: readonly string[]): void {
    const live = this.ctx.agents.get(this.sessionId);
    if (live === undefined) return;
    void live.whenIdle().then(() => {
      if (this.disposed || this.worker !== null) return; // the worker answers and delivers
      this.requeueUnread(live);
      if (this.queue.length > 0) {
        this.runWorker();
        return;
      }
      for (const sender of senders) this.deliverBacklog(sender);
    }).catch((err: unknown) => logger.warn(`afterOtherTurn: ${String(err)}`));
  }

  /** Drop delivered (or hopeless) items from the backlog. */
  private forget(to: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    try {
      this.backlog.remove(to, ids);
    } catch (err) {
      logger.error(`backlog: could not clear ${ids.length} item(s) for ${to}: ${String(err)}`);
    }
  }

  /**
   * Tell the bot what just went out late, so a reply to one of those messages
   * makes sense to it. Injected, not followed up: it rides along with the next turn.
   */
  private noteBacklogDelivered(items: readonly BacklogItem[]): void {
    const live = this.ctx.agents.get(this.sessionId);
    if (!live) return;
    const times = items.map((item) => Date.parse(item.at)).sort((a, b) => a - b);
    const first = dueStamp(new Date(times[0]));
    const last = dueStamp(new Date(times[times.length - 1]));
    const span = first === last ? first : `${first} 至 ${last}`;
    this.noteSession(`[补发] 刚才把之前没送达的 ${items.length} 条消息（原定 ${span}）补发给了对方。`);
  }

  /** A line for the bot about what was (or was not) delivered late; it rides along with the next turn. */
  private noteSession(text: string): void {
    try {
      this.ctx.agents.get(this.sessionId)?.inject(wechatUserMessage([{ type: "text", text }]));
    } catch (err) {
      logger.warn(`backlog: could not note the delivery in the session: ${String(err)}`);
    }
  }

  get id(): SessionId {
    return this.sessionId;
  }

  /**
   * Ask the user a question THROUGH WeChat and wait for their reply.
   * Used by the WeChat-scoped ask_user_question override so bot questions
   * never pop up in the webapp GUI. Returns the raw reply text, or null on
   * timeout / abort.
   */
  askWechat(question: string, timeoutMs = 300_000, signal?: AbortSignal): Promise<string | null> {
    const sender = this.currentSender ?? this.deps.getAccount()?.userId;
    if (!sender || signal?.aborted) return Promise.resolve(null);
    this.sendTextTo(sender, question, { uncapped: true, transient: true });
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const entry: PendingAnswer = {
        tag: "question",
        sender,
        resolve: (reply) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", withdraw);
          resolve(reply);
        },
      };
      // Timed out or the turn was stopped: withdraw only this question. The
      // entry must not outlive its waiter, or the sender's next message would
      // be taken as its answer and never reach the agent.
      const withdraw = (): void => {
        this.deps.pending.remove(entry);
        entry.resolve(null);
      };
      const timer = setTimeout(withdraw, timeoutMs);
      signal?.addEventListener("abort", withdraw, { once: true });
      this.deps.pending.push(entry);
    });
  }

  /**
   * Tell the owner something outside any turn: the first-time checklist, the
   * end of a download they asked for. Goes out like any notification (kept for
   * the digest when WeChat will not take it now), with a copy in the
   * conversation so the bot knows what they were told.
   */
  private async tellOwner(text: string): Promise<void> {
    const outcome = await notifyOwner(
      this.ctx,
      { config: this.config, sendText: this.sendText, getAccount: () => this.deps.getAccount(), backlog: this.backlog },
      { text, source: "DSH" },
    );
    if (!outcome.ok) throw new Error(outcome.message);
  }

  /** What the tools that set voice up need from here (voice-setup.ts). */
  private voiceSetupDeps(): VoiceSetupDeps {
    return {
      ctx: this.ctx,
      config: this.config,
      getAccount: () => this.deps.getAccount(),
      activeSender: () => this.activeSender,
      askOwner: (question, signal) => this.askOwner(question, 600_000, signal),
      tellOwner: (text) => this.tellOwner(text),
    };
  }

  /**
   * Ask the account OWNER a question on WeChat and wait for the answer — for a
   * decision that must be theirs (a change to their calendar). Unlike
   * askWechat it never goes to whoever happens to be chatting, it waits until
   * the question has actually been delivered before listening (a question that
   * never arrived must not turn the owner's next, unrelated message into a
   * yes), and it says why there is no answer.
   */
  async askOwner(question: string, timeoutMs: number, signal?: AbortSignal): Promise<OwnerAnswer> {
    const owner = this.deps.getAccount()?.userId;
    if (!owner) return { status: "no_owner" };
    if (signal?.aborted) return { status: "stopped" };
    // Delivered in order behind everything already queued for WeChat.
    let failure: unknown;
    const sent = this.sendChain.then(async () => {
      try {
        await this.sendText(owner, question);
        this.typing.noteDelivered(owner);
        return true;
      } catch (err) {
        failure = err;
        return false;
      }
    });
    this.sendChain = sent.then(() => undefined);
    if (!(await sent)) {
      const detail = isSendWindowClosed(failure)
        ? "微信现在不让 bot 主动发消息"
        : String((failure as Error)?.message ?? failure).slice(0, 120);
      logger.warn(`askOwner: question not delivered (${detail})`);
      return { status: "undelivered", detail };
    }
    this.answeredThisTurn = true;
    this.unansweredReminders.clear();
    if (signal?.aborted) return { status: "stopped" };
    return new Promise<OwnerAnswer>((resolve) => {
      let settled = false;
      const finish = (answer: OwnerAnswer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const entry: PendingAnswer = {
        tag: "question",
        sender: owner,
        resolve: (reply) => finish(reply === null ? { status: "timeout" } : { status: "answered", reply }),
      };
      // The entry must not outlive its waiter, or the owner's next message
      // would be taken as its answer and never reach the agent.
      const timer = setTimeout(() => {
        this.deps.pending.remove(entry);
        finish({ status: "timeout" });
      }, timeoutMs);
      const onAbort = (): void => {
        this.deps.pending.remove(entry);
        finish({ status: "stopped" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.deps.pending.push(entry);
    });
  }

  /**
   * Install the deployment default model selection (provider/model/
   * reasoningEffort from settings.yaml) onto an agent context, once per
   * context. Used both by the agent setup and for agents the harness
   * resumed directly without running the bridge setup.
   */
  /**
   * One mutable selection shared by every agent context this bridge installs
   * into. `installModelSelection` is documented to snapshot `current` per step,
   * so writing a new value here switches the model from the next step onward —
   * no reinstall, no restart, no dropped WeChat connection.
   */
  private readonly selectionRef: ModelSelectionRef = { current: undefined, assembled: undefined };

  /**
   * What this session should route to: the plugin's own pin when configured,
   * otherwise the deployment default.
   *
   * The default-following branch is why choosing a model in the web UI used to
   * move the bot as well — that picker writes through to the global
   * `agent-default-model`, and with nothing pinned here the bot simply adopts
   * it. Setting `model` in this plugin's settings breaks that coupling.
   */
  private desiredSelection(): ModelSelection | undefined {
    const pinned = this.config.model;
    if (pinned !== undefined) {
      return {
        provider: this.config.provider ?? "deepseek-official",
        model: pinned,
        ...(this.config.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: this.config.reasoningEffort as ModelSelection["reasoningEffort"] }),
      };
    }
    return this.ctx.get("agentDefaultModel")?.currentSelection();
  }

  /** The WeChat agent's durable model selection (DSH 0.2.2+), or undefined on older hosts. */
  private agentModel(agent?: unknown): AgentModelLike | undefined {
    const target = (agent ?? this.ctx.agents.get(this.sessionId) ?? this.handle?.agent) as { model?: Partial<AgentModelLike> } | undefined;
    const model = target?.model;
    return typeof model?.select === "function" && typeof model?.current === "function" ? model as AgentModelLike : undefined;
  }

  /**
   * Record the plugin's model choice in the WeChat session (DSH 0.2.2+).
   *
   * 0.2.2 routes each step by the session's own selection (`agent.model`: its
   * latest `model/selection`, else the last request header), and the
   * two-argument `installModelSelection` that used to pin the route per request
   * now takes one argument and ignores the selection. On 2026-11-05 the bot ran
   * on whatever the web UI had last picked for its session, without the
   * plugin's `low`, and a model changed in the settings card did nothing. A
   * no-op when the session already has this choice, and on older hosts.
   *
   * Deferred: called from a session-event listener, an append to the session is
   * refused while the host is publishing.
   */
  private recordSelection(why: string, agent?: unknown): void {
    queueMicrotask(() => {
      try {
        if (this.disposed) return;
        const model = this.agentModel(agent);
        const want = this.selectionRef.current;
        if (model === undefined || want === undefined) return;
        const have = model.current();
        if (have !== undefined && have.provider === want.provider && have.model === want.model
          && (have.reasoningEffort ?? undefined) === (want.reasoningEffort ?? undefined)) return;
        model.select({
          provider: want.provider,
          model: want.model,
          ...(want.reasoningEffort === undefined ? {} : { reasoningEffort: want.reasoningEffort }),
        });
        logger.info(`model selection: 微信会话记下 ${want.provider}/${want.model} reasoningEffort=${want.reasoningEffort ?? "(默认)"}（${why}）`);
      } catch (err) {
        logger.warn(`model selection: 没记下（${why}）: ${String(err).slice(0, 120)}`);
      }
    });
  }

  private installSelection(agentCtx: Context): void {
    if (this.selectionInstalled.has(agentCtx)) {
      this.recordSelection("会话被宿主唤醒");
      return;
    }
    const selection = this.desiredSelection();
    if (!selection) return;
    this.selectionRef.current = selection;
    this.recordSelection("装上");
    try {
      // Before DSH 0.2.2 this pins the route per request; from 0.2.2 it takes one
      // argument, ignores the selection and only adds the "model changed" notice
      // (the host adds it for agents it composes; this plugin composes its own).
      installModelSelection(agentCtx, this.selectionRef);
      this.selectionInstalled.add(agentCtx);
      logger.info(
        `ensureAgent: model selection installed (${selection.provider}/${selection.model} reasoningEffort=${selection.reasoningEffort ?? "(default)"}${this.config.model === undefined ? " ,跟随全局默认" : " ,插件自己钉的"})`,
      );
    } catch (err) {
      logger.warn(`ensureAgent: installModelSelection failed: ${String(err)}`);
    }
  }

  /**
   * Re-point the live selection after a settings change.
   *
   * A model id that cannot be resolved is REFUSED rather than applied: a typo
   * in the settings box would otherwise brick the bot on its next message, and
   * the failure would surface as a request error with no obvious cause. When
   * the llm service is unavailable the value is taken on trust — refusing
   * everything would be worse than a possible bad pin.
   */
  async refreshSelection(): Promise<void> {
    const next = this.desiredSelection();
    if (next === undefined) {
      logger.warn("refreshSelection: 既没有插件自己的设置,也读不到全局默认,保持原样");
      return;
    }
    // Nothing installed yet means this ran before the agent was set up — the
    // settings hook fires at attach, which can beat provider registration. There
    // is no good selection to protect here, and installSelection() is about to
    // assign one anyway, so refusing would only print a scary warning about a
    // value that turns out to be fine.
    if (this.selectionRef.current === undefined) {
      this.selectionRef.current = next;
      this.recordSelection("设置变了");
      return;
    }
    const llm = this.llmService();
    if (llm !== undefined) {
      try {
        await llm.resolveModelInfo(next.provider, next.model);
      } catch (err) {
        logger.warn(
          `refreshSelection: 解析不出 ${next.provider}/${next.model}(${String(err).slice(0, 100)}),拒绝换过去,继续用 ${this.selectionRef.current?.provider}/${this.selectionRef.current?.model}`,
        );
        return;
      }
    }
    this.selectionRef.current = next;
      this.recordSelection("设置变了");
    logger.info(
      `refreshSelection: 微信会话现在走 ${next.provider}/${next.model} reasoningEffort=${next.reasoningEffort ?? "(默认)"}`,
    );
    await this.reportVisionReadiness();
  }

  /** Whether the given session id is the WeChat session. */
  isWechatSession(sessionId: string): boolean {
    return sessionId === this.sessionId;
  }

  /** The sender the current activity is attributed to (for approval routing). */
  get activeSender(): string | undefined {
    return this.currentSender;
  }

  /**
   * Get (or create/resume) the WeChat agent. The agent is composed from the
   * deployment's default agent preset (standard coding tools) and its
   * approval policy is forced to `ask`, so remote access requests arrive in
   * WeChat regardless of the deployment-wide policy.
   *
   * Mirrors the headless runner's creation pattern: wait for the loader to
   * finish composing sibling plugins (otherwise the agent's world is
   * half-composed and the driver can stall) and install the deployment's
   * default model selection into the agent scope.
   */
  async ensureAgent(): Promise<Agent> {
    if (this.disposed) throw new Error("clawbot bridge disposed");

    const live = this.ctx.agents.get(this.sessionId);
    if (live) {
      // The harness may have resumed this session directly (e.g. from a GUI
      // message) without running the bridge setup, so the deployment model
      // selection — including reasoningEffort from settings.yaml — was never
      // installed. Install it now on the live agent so per-request config
      // follows settings instead of the session's persisted header.
      this.installSelection(live.ctx);
      // Same for the WeChat tools: re-register them on the live agent scope
      // so send_wechat_file / preview_wechat_image / send_wechat_text are
      // available even when the agent was resumed outside the bridge setup.
      this.ensureTools(live.ctx);
      return live;
    }

    if (!this.handle) {
      // Loader siblings mount concurrently; never create an Agent before the
      // complete application (tools, adapters, services) is composed.
      try {
        await this.ctx.get("loader")?.await?.();
      } catch (err) {
        logger.warn(`ensureAgent: loader await failed (continuing): ${String(err)}`);
      }

      const setup = async (agentCtx: Context): Promise<void> => {
        // Pin the deployment default model for this agent's requests.
        this.installSelection(agentCtx);
        // Join the deployment's default agent preset (standard tools) when a
        // preset roster is composed; degrade gracefully without one. Read via
        // ctx.get() so no inject declaration is needed (works in profiles
        // with and without the agent-presets service).
        try {
          const agentPresets = (agentCtx.get as ((name: string) => unknown) | undefined)?.("agentPresets") as AgentPresetsService | undefined;
          if (agentPresets) {
            await agentPresets.mount(agentCtx);
          } else {
            logger.debug("ensureAgent: no agentPresets service; using global-layer tools");
          }
        } catch (err) {
          logger.warn(`ensureAgent: preset mount failed (agent may have no tools): ${String(err)}`);
        }
        // WeChat conversation norms (concise, split, use the send tool).
        try {
          // WeChat guidance is registered GLOBALLY with a dynamic session
          // filter (see index.ts) so it also covers agents the harness
          // resumes directly from GUI messages.
          logger.info("ensureAgent: wechat guidance section registered");
        } catch (err) {
          logger.warn(`ensureAgent: guidance section registration failed: ${String(err)}`);
        }
        // The WeChat session can deliver files/images/voice straight to WeChat.
        this.ensureTools(agentCtx);
      };

      // Resume the persisted session when it exists; otherwise create fresh.
      if (wasSessionCreated(this.sessionId)) {
        try {
          this.handle = await this.ctx.agents.resume({
            resumeSessionId: this.sessionId,
            setup,
          });
        } catch (err) {
          logger.warn(`ensureAgent: resume failed (${String(err)}); will create a fresh session`);
        }
      }
      if (!this.handle) {
        const defaultModel = this.ctx.get("agentDefaultModel");
        const selection = defaultModel?.currentSelection();
        try {
          this.handle = await this.ctx.agents.create({
            sessionId: this.sessionId,
            meta: { cwd: this.config.cwd ?? process.cwd() },
            agentOptions: selection
              ? { provider: selection.provider, model: selection.model }
              : undefined,
            setup,
          });
        } catch (err) {
          // The session is on disk but our marker is not (state dir reset, or
          // copied without `sessions/`). Creating can never succeed then, and
          // every inbound message would fail the same way — resume it instead.
          const name = (err as { name?: unknown } | null)?.name;
          if (name !== "SessionAlreadyExistsError" && !/already exists/i.test(String(err))) throw err;
          logger.warn(`ensureAgent: ${String(err)}; resuming the existing session instead`);
          this.handle = await this.ctx.agents.resume({
            resumeSessionId: this.sessionId,
            setup,
          });
        }
        markSessionCreated(this.sessionId);
      }
      // DSH 0.2.2+: the route lives in the session (see recordSelection).
      this.recordSelection("建好或恢复了微信会话", this.handle.agent);
      // The WeChat session answers approvals via WeChat: force `ask`.
      try {
        setApprovalPolicy(this.handle.agent.session, "ask");
      } catch (err) {
        logger.warn(`ensureAgent: setApprovalPolicy failed: ${String(err)}`);
      }
    }
    return this.handle.agent;
  }

  /**
   * Deliver one WeChat text message immediately, no waiting window. Normal
   * flow: when the agent is idle the message starts a new turn. Interrupt
   * flow: when the agent is already mid-turn (the user interjects while we
   * are working), the message is STEERED into the running turn (next-step) so
   * the agent absorbs it and rethinks before replying — one reply total.
   * Returns immediately: the monitor loop must NEVER block on an agent turn.
   */
  /**
   * Whether the model this session will actually route to accepts image input.
   *
   * Read from the session's live request header (the route in force), falling
   * back to the agent's options. Any failure to resolve counts as "no": an
   * unproven route must not be handed an image it may reject, which would fail
   * the whole turn instead of just missing a picture.
   *
   * `llm` and `attachments` are deliberately NOT in this plugin's `inject`
   * list — declaring them makes them hard requirements, and a composition
   * without them (headless, say) would fail the entire loader tree. So they
   * are probed defensively and absence simply degrades to the old
   * path-plus-vision-tool behaviour.
   */
  private visionCtx: Context | null = null;

  /**
   * Receive a context scoped by `ctx.inject(["llm","attachments"], …)`.
   *
   * The only safe way to reach an optional service here: bare property access
   * THROWS ("cannot get property \"llm\" without inject") and took down a whole
   * inbound message, while listing them in `export const inject` would make
   * them hard requirements and fail the loader tree wherever they are absent.
   * This callback simply never fires in such a composition.
   */
  useVisionServices(scoped: Context): void {
    this.visionCtx = scoped;
    // 这里**不要**立刻自检:本回调比 installSelection() 早约 80ms 触发,那一刻
    // agentDefaultModel 还没解析出配置里的选择,读到的是 harness 的内置默认
    // (deepseek-official/deepseek-v4-flash),自检会报出一个假的路由。
    // 由 index.ts 在 agent 预热完成后再调 reportVisionReadiness()。
  }

  /** Read a service from the injected context; undefined when unavailable. */
  private service<T>(name: string): T | undefined {
    const from = this.visionCtx;
    if (from === null) return undefined;
    try {
      const direct = (from as unknown as Record<string, unknown>)[name];
      return direct === undefined || direct === null ? undefined : (direct as T);
    } catch {
      return undefined;
    }
  }

  /**
   * Log at startup exactly what the image probe sees. Without it the only way
   * to learn why a photo was not attached was to ask for another photo, and a
   * genuine "not image capable" looks identical to a broken probe.
   */
  async reportVisionReadiness(): Promise<void> {
    const llm = this.llmService();
    const attachments = this.service<unknown>("attachments");
    const route = this.currentRoute();
    if (llm === undefined || attachments === undefined || route === null) {
      logger.info(`vision: 关闭 (llm=${llm !== undefined} attachments=${attachments !== undefined} route=${route === null ? "未知" : `${route.provider}/${route.model}`})`);
      return;
    }
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model);
      const mods = info.inputModalities ?? [];
      logger.info(
        `vision: ${route.provider}/${route.model} (按${route.source}) `
        + `输入模态 = [${mods.join(", ")}] → 附图${mods.includes("image") ? "开启" : "关闭"}`,
      );
    } catch (err) {
      logger.info(
        `vision: 解析 ${route.provider}/${route.model} (按${route.source}) 模态失败 `
        + `(${String(err).slice(0, 120)}) → 附图关闭`,
      );
    }
  }

  private llmService(): { resolveModelInfo: (p: string, m: string) => Promise<RouteModelInfo> } | undefined {
    const llm = this.service<{ resolveModelInfo?: (p: string, m: string) => Promise<RouteModelInfo> }>("llm");
    return llm?.resolveModelInfo === undefined
      ? undefined
      : (llm as { resolveModelInfo: (p: string, m: string) => Promise<RouteModelInfo> });
  }

  /**
   * A `MemoryJudge` bound to **this session's own route**.
   *
   * Auto-memory used to POST straight to `api.deepseek.com` with a hardcoded
   * model and key. That was a second data destination, and switching the bot
   * to another provider made it worse rather than better: the conversation
   * moved, the personal-looking snippets did not. Going through the host
   * `llm` service fixes that for free — the service already owns baseURL,
   * credential lookup, and the wire format (this route speaks
   * `openai-responses`, DeepSeek speaks `openai-completions`; neither shape
   * belongs in this plugin).
   *
   * Returns undefined when the service is absent or the route is unresolved;
   * the caller then skips classification rather than reaching for a fallback
   * vendor.
   */
  private memoryJudge(): MemoryJudge | undefined {
    const llm = this.service<{
      stream?: (options: unknown) => AsyncIterable<{
        type: string;
        text?: string;
        reason?: { kind: string; failure?: { message?: string } };
      }>;
    }>("llm");
    const route = this.currentRoute();
    if (llm?.stream === undefined || route === null) return undefined;
    const stream = llm.stream.bind(llm);
    const info = this.llmService();

    return async (prompt: string): Promise<string | null> => {
      // 分类不需要推敲,而且**思考和回复共用输出预算** —— 留着思考会把
      // maxTokens 吃光、message 全空(deepseek-flash 上踩过)。所以能关就关;
      // 关不掉的路由(OpenCode Go 的 DeepSeek V4.1 Flash、Kimi K3.1、GLM)用它最低的
      // 一档并放宽上限。以前一律写 "off",宿主对不认这一档的模型直接拒绝,
      // bot 2026-10-19 换到 DSF 之后自动记忆一条都没记成。规则见 judgeCallControls()。
      let controls: { reasoningEffort?: string; maxTokens: number };
      try {
        const model = info === undefined ? undefined : await info.resolveModelInfo(route.provider, route.model);
        controls = judgeCallControls(model?.reasoning, model?.defaultMaxTokens);
      } catch (err) {
        // 下面的调用要解析同一个模型,照样会失败:不白发这一次。
        logger.warn(
          `memory-auto: 读不到 ${route.provider}/${route.model} 的思考档位,这条不判定 `
          + `${String(err).slice(0, 100)}`,
        );
        return null;
      }
      logger.info(
        `memory-auto: 判定走 ${route.provider}/${route.model} `
        + `思考=${controls.reasoningEffort ?? "(不指定)"} 输出上限=${controls.maxTokens}`,
      );
      const parts: string[] = [];
      try {
        for await (const chunk of stream({
          provider: route.provider,
          model: route.model,
          ...(controls.reasoningEffort === undefined ? {} : { reasoningEffort: controls.reasoningEffort }),
          system: "你是记忆提取助手,只输出 JSON。",
          messages: [{
            id: randomUUID(),
            role: "user",
            content: [{ type: "text", text: prompt }],
            // 适配器会读 source.kind(assistant 那条分支用得到),给不出就会抛。
            source: { kind: "user" },
          }],
          maxTokens: controls.maxTokens,
        })) {
          if (chunk.type === "text-delta" && chunk.text !== undefined) parts.push(chunk.text);
          if (chunk.type === "finish" && chunk.reason?.kind !== "stop") {
            logger.warn(
              `memory-auto: 判定调用未正常结束(${chunk.reason?.kind}) `
              + `${chunk.reason?.failure?.message?.slice(0, 90) ?? ""}`,
            );
            return null;
          }
        }
      } catch (err) {
        logger.warn(`memory-auto: 判定调用失败 ${String(err).slice(0, 120)}`);
        return null;
      }
      return parts.join("");
    };
  }

  /**
   * The provider/model this session will actually route to.
   *
   * Three sources, in descending authority. The live request header is the
   * truth once a request has been made. A resumed agent has neither — no
   * request yet in this process, and `options` is only populated on the create
   * path — which is why the first probe reported "route unknown" and quietly
   * disabled attachments. The deployment default is the reliable fallback
   * precisely because installSelection() pins it onto this agent, so it IS the
   * route the next turn takes.
   */
  private currentRoute(): { provider: string; model: string; source: string } | null {
    const live = this.ctx.agents.get(this.sessionId);
    const routed = live?.session.requestHeader()?.config as { provider?: string; model?: string } | undefined;
    // 顺序就是权威顺序,排错了会读到别的路由:agent.options 是 harness 的默认
    // (实测是 deepseek-official/deepseek-v4-flash),而 installSelection() 会用
    // 配置/部署默认值把它覆盖掉 —— 所以那两个都比 options 权威。
    //
    // **插件自己钉的模型排在请求头前面。** 设置页里填了 provider+model 时,
    // refreshSelection() 当场把它钉到这个 agent 上,下一轮就走它;而请求头记的
    // 是**上一轮**的模型。两者不一致的时刻正是刚换完模型的时候 —— bot 换成了
    // 模型 A、全局默认还是模型 B,日志就报成了 B。这个函数不只写日志,
    // routeTakesImages() 也用它决定
    // 附不附图:读错模型就可能按错的模态把图挡掉。
    const pinned = this.config.provider !== undefined && this.config.model !== undefined
      ? { provider: this.config.provider, model: this.config.model }
      : undefined;
    const selection = this.ctx.get("agentDefaultModel")?.currentSelection();
    const provider = pinned?.provider ?? routed?.provider ?? selection?.provider ?? live?.options.provider;
    const model = pinned?.model ?? routed?.model ?? selection?.model ?? live?.options.model;
    // 来源要跟着一起报:报一个旧模型会让人白查一轮,宁可啰嗦一点说清数据来自哪。
    const source = pinned !== undefined
      ? "插件配置"
      : routed?.provider !== undefined && routed?.model !== undefined
        ? "上一轮请求头"
        : selection?.provider !== undefined && selection?.model !== undefined
          ? "部署默认"
          : "agent options";
    return provider === undefined || model === undefined ? null : { provider, model, source };
  }

  /**
   * Whether the model this session routes to can take an image in its input.
   * Public: the outbound pre-send check (`look_at_image` in tool.ts) gates on
   * exactly the same answer as the inbound attach.
   */
  async routeTakesImages(): Promise<boolean> {
    // The settings switch comes first: it exists to force the old
    // path-plus-vision-tool behaviour for comparison, so it has to win over a
    // route that would otherwise accept images.
    if (!this.config.attachImages) {
      logger.info("routeTakesImages: 设置里关掉了附图,走视觉工具");
      return false;
    }
    const llm = this.llmService();
    const route = this.currentRoute();
    if (llm === undefined || route === null) {
      logger.warn(`routeTakesImages: 无法判定(llm=${llm !== undefined} route=${route === null ? "未知" : "已知"}),按不支持处理`);
      return false;
    }
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model);
      const ok = info.inputModalities?.includes("image") === true;
      if (!ok) {
        logger.info(
          `routeTakesImages: ${route.provider}/${route.model} (按${route.source}) 不接受图片,走视觉工具`,
        );
      }
      return ok;
    } catch (err) {
      logger.warn(
        `routeTakesImages: 解析 ${route.provider}/${route.model} (按${route.source}) 失败: `
        + `${String(err).slice(0, 120)}`,
      );
      return false;
    }
  }

  /**
   * Commit one local image to the attachment store and hand back its durable
   * reference — downscaled first, because a camera original is tens of
   * megapixels and would blow the store's per-image limits long before it
   * reached the model.
   *
   * Public, and used by BOTH directions: an inbound WeChat photo (via
   * `imageBlock` below) and an outbound photo the agent is about to send (via
   * `look_at_image` in tool.ts). Those used to differ — inbound attached the
   * bytes natively while outbound handed a *path* to qwen and paid a second
   * round trip for it — and there was never a reason for two mechanisms.
   *
   * @param imagePath - the local image to commit.
   * @param tag - log prefix naming the caller, so the two directions stay
   *   distinguishable in the log.
   * @returns the durable reference, or null when anything is missing.
   */
  async attachImage(imagePath: string, tag = "imageBlock"): Promise<ImageRef | null> {
    // Call the injected store's own method rather than importing the
    // `admitEncodedImages` helper. A bare import resolves nearest-first, which
    // means this plugin's own node_modules copy of dsh-attachment (older than
    // the host's, and without that export) shadowed the host's — so the import
    // succeeded, the export was missing, and the attach returned null in
    // silence. The service object is the host's instance, so there is no module
    // resolution to get wrong. Bytes go straight in; no base64 round trip.
    const store = this.service<{ saveImages?: (inputs: readonly { data: Uint8Array; mediaType: string }[]) => Promise<readonly ImageRef[]> }>("attachments");
    if (store?.saveImages === undefined) {
      logger.warn(`${tag}: 附件服务不可用(或没有 saveImages),跳过附图`);
      return null;
    }
    let prep: { path: string; bytes: number; temp: boolean } | undefined;
    try {
      prep = compressForUpload(imagePath, {
        maxImageEdge: this.config.maxImageEdge,
        imageQuality: this.config.imageQuality,
        compressThresholdBytes: this.config.compressThresholdBytes,
      });
      const data = readFileSync(prep.path);
      const mediaType = prep.path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
      const refs = await store.saveImages([{ data, mediaType }]);
      const ref = refs[0];
      if (ref === undefined) {
        logger.warn(`${tag}: 附件库没有返回引用,跳过附图`);
        return null;
      }
      logger.info(`${tag}: 已附上 ${basename(imagePath)} (${Math.round(prep.bytes / 1024)} KB, ${ref.width}x${ref.height})`);
      return ref;
    } catch (err) {
      logger.warn(`${tag}: 附图失败 ${imagePath}: ${String(err)}`);
      return null;
    } finally {
      if (prep?.temp === true) {
        try { unlinkSync(prep.path); } catch { /* best effort */ }
      }
    }
  }

  /** Wrap `attachImage` as the content block an inbound message carries. */
  private async imageBlock(imagePath: string): Promise<{ type: "image"; attachment: ImageRef } | null> {
    const ref = await this.attachImage(imagePath);
    return ref === null ? null : { type: "image", attachment: ref };
  }

  async enqueueMessage(sender: string, text: string, imagePath?: string): Promise<void> {
    this.idleCompact.noteActivity();
    if (this.disposed) return;
    // Prefix every WeChat-originated message with a visible marker so the
    // agent can distinguish it from system-injected content and knows this
    // message REQUIRES a send_wechat_text reply (see RULE A0-WX).
    //
    // The marker carries the local wall-clock time because the history used to
    // carry none, and an undated history is the only other temporal signal the
    // model has. On 2026-08-31 at 22:30 the system prompt said today was 08-31
    // (verified in the session log's request/header) and the agent still filed a
    // reminder for 08-29 — the date of the previous exchange, two days earlier.
    // It had no way to know two days had passed. Now every message says when it
    // was sent, so the nearest date in context is the right one.
    let marked = `[微信消息 ${zonedStamp()}] ${text}`;
    // Attach the picture itself when the route can see one. Before this the
    // model only ever got a filesystem path plus "go call a vision tool",
    // which is why a separate vision provider was needed at all.
    // 附图是增强功能,任何失败都不能挡住消息本身。
    let block: { type: "image"; attachment: unknown } | null = null;
    try {
      if (imagePath !== undefined && await this.routeTakesImages()) {
        block = await this.imageBlock(imagePath);
      }
    } catch (err) {
      logger.warn(`enqueueMessage: 附图跳过: ${String(err)}`);
    }
    // 只说真话。上一版由上游 inbound 无条件断言"图片已附上",而它并不知道附图成没成
    // —— 静默失败那次,模型被告知有图、又被禁止用工具,于是给一盘水果编出了一只小熊猫。
    // 只有执行附图的这段代码有资格描述它。
    if (imagePath !== undefined) {
      marked += block === null
        ? "\n（图片没有附在本条消息里,请用视觉工具读上面那个路径来查看。）"
        : "\n（上面这张图已附在本条消息里,直接看图回应,不用再调视觉工具。）";
    }
    const parts: unknown[] = block === null
      ? [{ type: "text", text: marked }]
      : [{ type: "text", text: marked }, block];
    const message = wechatUserMessage(parts);
    const task: QueuedMessage = { sender, text, message, parts };
    // Now it reaches the bot (an image may have taken a while to download).
    this.lastInbound.set(sender, Date.now());
    const live = this.ctx.agents.get(this.sessionId);
    if (this.worker !== null && sender === this.currentSender && this.mergeIntoWaitingTurn(live, sender, parts, text)) {
      this.typing.start(sender);
      return;
    }
    if (live && live.status === "running" && mayRestartTurn({
      wechatTurn: this.worker !== null && this.turnMessage !== undefined,
      turnSender: this.currentSender,
      sender,
      recorded: this.turnMessage?.recordedAt !== undefined
        && this.turnMessage.recordedAt.turn === this.hostTurn && this.turnMessage.recordedAt.step === this.hostStep,
      toolCalls: this.toolCallsThisTurn,
      restarts: this.restarts,
    })) {
      // Still on its first thought, nothing called or sent: start over with
      // both (Claude Code's "send now"). Cancel first, keeping the inbox, then
      // follow up: the host opens the new turn once the aborted one settles (in
      // the other order the message would sit in the inbox with nothing to wake it).
      const restart = wechatUserMessage([...parts, { type: "text", text: TOGETHER_HINT }]);
      try {
        live.cancel({ kind: "hook", reason: "wechat: newer message from the same sender before any reply" } as never, { keepInbox: true });
        live.followup(restart);
        this.trackInbox({ sender, text, message: restart, parts });
        this.restarts += 1;
        this.chainTexts.push(text);
        this.turnMessage = { id: restart.id, parts: [...parts], restarted: true };
        logger.info(`enqueueMessage: newer message while the bot was still thinking; restarting the turn to answer both together (${this.restarts}/${MAX_RESTARTS})`);
        this.typing.start(sender);
        return;
      } catch (err) {
        logger.warn(`enqueueMessage: restart failed (${String(err)}); steering instead`);
      }
    }
    // Steer only into a turn that answers this sender (or nobody yet, a web
    // turn): steering someone else's message in would re-address the running
    // turn's reply to them. Theirs waits for its own turn in the queue.
    if (live && live.status === "running" && (this.currentSender === undefined || sender === this.currentSender)) {
      // The bot is already working: let the step finish and read it at the
      // next one, as Claude Code does with a message sent by Enter (see
      // coalesce.ts). Before the turn has answered, it is marked to be answered
      // together, and the reply tools hold until it has been read.
      const together = this.worker !== null && sender === this.currentSender && !this.answeredThisTurn;
      const steered = together ? wechatUserMessage([...parts, { type: "text", text: TOGETHER_HINT }]) : message;
      logger.info(`enqueueMessage: steering message (${text.length} chars) into running turn${together ? " (to be answered together)" : ""}`);
      // Attribute the running turn's reply to the WeChat sender so the
      // steered response (which may merge GUI + WeChat context) reaches the
      // phone and is not dropped as "GUI-only".
      this.currentSender = sender;
      try {
        live.steer(steered);
        this.trackInbox({ ...task, message: steered });
        if (this.worker !== null) this.chainTexts.push(text);
        else this.steeredIntoOtherTurn.add(sender);
        this.typing.start(sender);
        return;
      } catch (err) {
        logger.warn(`enqueueMessage: steer failed (${String(err)}); falling back to queue`);
      }
    }
    this.queue.push(task);
    logger.info(`enqueueMessage: queued sender=${sender} msgId=${message.id} queueDepth=${this.queue.length}`);
    void this.runWorker();
  }

  /**
   * Add a newer message to the one the running turn has not picked up yet (a
   * restart settling, or maintenance such as compaction holding the agent).
   * False once the host has taken it; then the usual rules apply.
   */
  private mergeIntoWaitingTurn(live: Agent | undefined, sender: string, parts: unknown[], text: string): boolean {
    const turn = this.turnMessage;
    if (live === undefined || turn === undefined || turn.recordedAt !== undefined) return false;
    const combined = [...turn.parts, ...parts];
    const merged = wechatUserMessage(turn.restarted ? [...combined, { type: "text", text: TOGETHER_HINT }] : combined);
    let replaced = false;
    try {
      replaced = live.inbox.replace(turn.id, merged);
    } catch (err) {
      logger.warn(`enqueueMessage: merging into the waiting message failed (${String(err)})`);
    }
    if (!replaced) return false;
    this.turnMessage = { ...turn, id: merged.id, parts: combined };
    const before = this.inboxTasks.get(turn.id);
    this.inboxTasks.delete(turn.id);
    this.trackInbox({ sender, text: before ? `${before.text}\n${text}` : text, message: merged, parts: combined });
    this.chainTexts.push(text);
    logger.info(`enqueueMessage: the bot had not picked up its message yet; merged this one into it`);
    return true;
  }

  /** Remember a message `task.sender` put into the agent's inbox (unread while it is still there). */
  private trackInbox(task: QueuedMessage): void {
    const ids = this.inboxIds.get(task.sender) ?? new Set<string>();
    ids.add(task.message.id);
    this.inboxIds.set(task.sender, ids);
    this.inboxTasks.set(task.message.id, task);
  }

  /** A message from `sender` reached clawbot (+1) or the bridge (-1); see INCOMING_WAIT_MS. */
  noteIncoming(sender: string, delta: 1 | -1): void {
    const n = (this.incoming.get(sender) ?? 0) + delta;
    if (n > 0) this.incoming.set(sender, n);
    else this.incoming.delete(sender);
  }

  /**
   * After the worker's turn: messages still waiting in the agent's inbox (the
   * turn failed, or ended before reading them) are taken out and answered
   * next, instead of waiting for whatever the user sends after them.
   */
  private requeueUnread(agent: Agent): void {
    const waiting = new Set<string>([...agent.inbox.nextStep, ...agent.inbox.nextTurn].map((m) => m.id));
    for (const [id, task] of this.inboxTasks) {
      if (!waiting.has(id)) {
        this.inboxTasks.delete(id);
        continue;
      }
      try {
        if (!agent.inbox.remove(task.message.id)) continue;
      } catch (err) {
        logger.warn(`drainQueue: could not take back an unread message (${String(err)})`);
        continue;
      }
      this.inboxTasks.delete(id);
      this.inboxIds.get(task.sender)?.delete(id);
      this.queue.push(task);
      logger.info(`drainQueue: a message was still unread after the turn; answering it now`);
    }
  }

  /**
   * Whether `sender` has a message the next step will read: one still waiting
   * in the agent's next-step inbox. One queued for a later turn does not count;
   * holding a reply for it would only make the model wait for nothing.
   */
  private hasUnread(sender: string): boolean {
    const ids = this.inboxIds.get(sender);
    if (ids === undefined || ids.size === 0) return false;
    const inbox = this.ctx.agents.get(this.sessionId)?.inbox;
    const waiting = new Set<string>((inbox?.nextStep ?? []).map((m) => m.id));
    for (const id of ids) if (!waiting.has(id)) ids.delete(id);
    return ids.size > 0;
  }

  /**
   * Read before replying (see coalesce.ts): true when a reply to `sender` has
   * to wait because they wrote more that the model has not read yet. The
   * reply tool then returns HOLD_MESSAGE and the next step reads it.
   */
  async holdReply(sender: string, signal?: AbortSignal): Promise<boolean> {
    // A message from them is still on its way (an image downloading): let it
    // arrive first, unless the turn is stopped meanwhile (the tool then checks
    // its signal and sends nothing).
    for (let waited = 0; (this.incoming.get(sender) ?? 0) > 0 && waited < INCOMING_WAIT_MS && signal?.aborted !== true; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (signal?.aborted === true) return false;
    if (!shouldHoldReply({ unread: this.hasUnread(sender), holds: this.holdsThisTurn })) return false;
    this.holdsThisTurn += 1;
    logger.info(`reply held (${this.holdsThisTurn}/${MAX_HOLDS}): ${sender} wrote more that the bot has not read yet`);
    return true;
  }

  /** The text a held reply tool returns. */
  get holdMessage(): string {
    return HOLD_MESSAGE;
  }

  /** A reply tool went ahead: later messages this turn are follow-ups, not part of the same answer. */
  noteAnswered(): void {
    this.answeredThisTurn = true;
    this.unansweredReminders.clear();
  }

  /** Start the serialized worker if it is not already running. */
  private runWorker(): void {
    if (this.worker) return;
    this.worker = this.drainQueue().finally(() => {
      this.worker = null;
    });
  }

  /** Drive queued turns one at a time; never rejects. */
  private async drainQueue(): Promise<void> {
    while (!this.disposed && this.queue.length > 0) {
      // Messages that piled up from one sender (an image and its text, a quick
      // burst) go in as one message, so they get one answer.
      const first = this.queue.shift()!;
      const batch = [first];
      while (this.queue.length > 0 && this.queue[0].sender === first.sender) batch.push(this.queue.shift()!);
      const parts = batch.flatMap((t) => t.parts);
      const message = batch.length === 1 ? first.message : wechatUserMessage(parts);
      if (batch.length > 1) logger.info(`drainQueue: ${batch.length} messages from the same sender answered together`);
      this.typing.start(first.sender);
      const started = Date.now();
      try {
        const agent = await this.ensureAgent();
        if (agent.status === "running" && this.currentSender !== undefined && this.currentSender !== first.sender) {
          // A turn for someone else (a reminder for the owner, another sender)
          // is running: let it finish rather than re-address its reply.
          logger.info(`drainQueue: waiting for the running turn to finish before answering ${first.sender}`);
          await agent.whenIdle();
        }
        this.currentSender = first.sender;
        this.turnMessageCount = 0; // 新回合重置发送计数
        this.chainTexts = batch.map((t) => t.text);
        this.toolCallsThisTurn = 0;
        this.restarts = 0;
        this.turnMessage = undefined;
        if (agent.status === "running") {
          // Mid-turn steer (unexpected via queue): inject into next-step so
          // the running turn absorbs the message instead of starting a new one.
          logger.info(`drainQueue: steering queued message into running turn`);
          agent.steer(message);
        } else {
          this.turnMessage = { id: message.id, parts, restarted: false };
          agent.followup(message);
        }
        this.trackInbox({ sender: first.sender, text: batch.map((t) => t.text).join("\n"), message, parts });
        await agent.whenIdle();
        this.turnMessage = undefined;
        this.requeueUnread(agent);
        // Automatic memory fallback: capture durable user facts from this
        // turn's message without relying on the model calling
        // remember_user_info (which it often skips).
        //
        // Deliberately fire-and-forget (async): the reply is already sent
        // when whenIdle() resolves, and the memory file is re-read on every
        // prompt assembly, so the NEXT user message already benefits. Doing
        // it off the worker's tail keeps rapid consecutive messages from
        // being delayed by file I/O or the LLM confirm call.
        const turnTexts = [...this.chainTexts];
        // Opt-in (see ClawbotConfig.autoMemory). Since 2026-09-22 the
        // classifier goes through the host `llm` service on **this session's
        // own route**, so it is no longer a second data destination — the text
        // only reaches the model the user is already chatting with.
        if (this.config.autoMemory) {
          void Promise.resolve().then(async () => {
            try {
              await captureTurnMemory(turnTexts, this.memoryJudge());
            } catch (err) {
              logger.warn(`memory-auto: capture failed: ${String(err)}`);
            }
          });
        }
        logger.debug(`drainQueue: idle after ${Date.now() - started}ms`);
      } catch (err) {
        logger.error(`drainQueue: turn failed sender=${first.sender} err=${String(err)}`);
        this.turnMessage = undefined;
      }
      // 后面还有排队的消息就接着显示,否则收起「正在输入」,开始等空闲压缩。
      if (this.queue.length === 0) {
        this.typing.stop();
        this.idleCompact.noteIdle();
        // Answered: now what WeChat would not take before (after the reply on the chain).
        this.deliverBacklog(first.sender);
        // …and, the first time a new owner has been answered, the setup checklist.
        void this.onboarding.afterReply(first.sender).catch(() => undefined);
      }
    }
    this.currentSender = undefined;
  }

  /**
   * Session event feed: track the active WeChat recipient for turns NOT
   * driven by the inbound queue. Assistant text is NEVER forwarded
   * automatically — the agent must call the send_wechat_text / 
   * send_wechat_file tools explicitly to deliver anything to WeChat. This
   * method only:
   * - sets `currentSender` for scheduled-reminder injections (source plugin
   *   "schedule"), so the send tools know whom to deliver to; and
   * - clears the stale sender when a GUI-only turn ends, so GUI messages
   *   never get a WeChat recipient.
   */
  onSessionEvent(session: Session, event: SessionEvent): void {
    if (session.id !== this.sessionId) return;
    logger.debug(`sessionEvent: type=${event.type} seq=${event.seq}`);
    // Follow a model picked in the web UI. `installModelSelection()` snapshots
    // `current` per step, so a ref that is written only at install pins the agent
    // to its creation-time route: the picker appends `model/selection` and the
    // global default, but neither of those writes the ref. Mirroring the session's
    // own choice keeps the ref in step with it, so the next request (and the
    // request header that later readers use) follows the pick.
    // `model/selection` is declared by the agent package rather than by the
    // session's own event union, so compare it as a plain string.
    // Only when the plugin's settings pin no model: a pinned model is the bot's
    // model whatever the web UI picks (the branch further down records it again).
    // On DSH 0.2.2 the ref is also what installSelection() writes back into the
    // session on every WeChat message, so without this the pick lasted only
    // until the next message.
    if ((event.type as string) === "model/selection" && this.config.model === undefined) {
      const chosen = event.data as unknown as Partial<ModelSelection> | undefined;
      const have = this.selectionRef.current;
      if (chosen?.provider && chosen.model && (have?.provider !== chosen.provider || have?.model !== chosen.model
        || (have?.reasoningEffort ?? undefined) !== (chosen.reasoningEffort ?? undefined))) {
        this.selectionRef.current = {
          provider: chosen.provider,
          model: chosen.model,
          ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
        };
        logger.info(`sessionEvent: session picked ${chosen.provider}/${chosen.model} (next request)`);
      }
    }
    // Turns the worker drives stop the indicator themselves; this covers
    // reminder turns and messages steered into a turn someone else started.
    if (event.type === "assistant/message") {
      const tokens = (event.data as { usage?: { totalTokens?: unknown } } | undefined)?.usage?.totalTokens;
      if (typeof tokens === "number" && tokens > 0) this.lastRequestTokens = tokens;
    }
    // Real work after a reply (search, shell, files…): 「正在输入」 comes back now
    // instead of after the quiet window. A reply tool is the answer itself.
    if (event.type === "turn/start") {
      this.answeredThisTurn = false;
      this.holdsThisTurn = 0;
      this.toolCallsThisTurn = 0;
      this.reminderDueAt = undefined;
      this.unansweredReminders.clear();
      const turn = (event.data as { turn?: unknown } | undefined)?.turn;
      this.hostTurn = typeof turn === "number" ? turn : this.hostTurn + 1;
      this.hostStep = 0;
    }
    if (event.type === "step/start") {
      const step = (event.data as { step?: unknown } | undefined)?.step;
      this.hostStep = typeof step === "number" ? step : this.hostStep + 1;
    }
    if (event.type === "tool/call") this.toolCallsThisTurn += 1;
    // DSH 0.2.2+: a model picked in the web UI for this session would now route the
    // bot. The settings card is where the bot's model is chosen (as before 0.2.2,
    // when the web UI never reached it), so a pinned choice is recorded again.
    const loose = event as unknown as { type: string; data?: unknown };
    if (loose.type === "model/selection" && this.config.provider !== undefined && this.config.model !== undefined) {
      const picked = loose.data as { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined;
      const want = this.selectionRef.current;
      if (want !== undefined && (picked?.provider !== want.provider || picked?.model !== want.model
        || (picked?.reasoningEffort ?? undefined) !== (want.reasoningEffort ?? undefined))) {
        this.recordSelection("网页上改了小bot会话的模型；以插件设置为准");
      }
    }
    // The host takes a message out of the inbox before the step and writes it
    // into the history only when the step starts; until this event a restart
    // would cancel the turn and lose the message. Pinned to this turn and
    // step: a reminder the host runs next in the same driver is never cancelled.
    if (event.type === "user/message" && this.turnMessage !== undefined
      && (event.data as { id?: unknown } | undefined)?.id === this.turnMessage.id) {
      this.turnMessage = { ...this.turnMessage, recordedAt: { turn: this.hostTurn, step: this.hostStep } };
    }
    if (event.type === "user/message") {
      const source = event.data?.source as { kind?: unknown; plugin?: unknown } | undefined;
      if (source?.kind === "schedule" || source?.plugin === "schedule") {
        // What a refused reminder is stamped with: when it was due (even if it
        // fired late), not when the bot got round to it.
        this.reminderDueAt = occurrenceAt(messageText(event.data)) ?? new Date().toISOString();
        this.noteReminder((event.data as { id?: unknown } | undefined)?.id, messageText(event.data));
      }
    }
    // A reminder's turn that failed before the bot said anything: the host has
    // already marked the reminder delivered and never retries it.
    if (event.type === "turn/end") {
      const reminders = [...this.unansweredReminders.values()];
      this.unansweredReminders.clear();
      const reason = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason;
      if (reminders.length > 0 && typeof reason?.kind === "string" && FAILED_TURN.has(reason.kind)) {
        this.reminderFallback(reminders, reason, this.toolCallsThisTurn > 0);
      }
    }
    if (event.type === "tool/call" && this.currentSender) {
      const name = (event.data as { name?: unknown } | undefined)?.name;
      if (typeof name === "string" && !REPLY_TOOLS.has(name)) this.typing.noteWorking(this.currentSender);
    }
    if (event.type === "turn/start") this.idleCompact.noteActivity();
    if (event.type === "turn/end" && !this.worker) {
      this.typing.stop();
      this.idleCompact.noteIdle();
      const senders = [...this.steeredIntoOtherTurn];
      this.steeredIntoOtherTurn.clear();
      if (senders.length > 0) this.afterOtherTurn(senders);
    }
    if (event.type === "user/message" && !this.worker) {
      // v4 drops the `plugin` field: dsh-schedule now writes `{ kind: "schedule" }`
      // and the v3→v4 converter maps old reminders to the same. Checking only
      // `source.plugin` would be silently false forever — every reminder would
      // be answered in the web UI and never reach WeChat. The `plugin` arm is
      // kept for a session still read through the v3 shape.
      const source = event.data?.source as { kind?: unknown; plugin?: unknown } | undefined;
      if (source?.kind === "schedule" || source?.plugin === "schedule") {
        // Scheduled-reminder injection: attribute the turn to the WeChat
        // owner so the agent's explicit send tool calls reach the phone.
        const owner = this.deps.getAccount()?.userId;
        if (owner) {
          logger.info(`sessionEvent: schedule turn attributed to owner ${owner}`);
          this.currentSender = owner;
          // A reminder turn is a turn of its own: without this it inherited
          // what the last WeChat turn left of the 10-message budget, and once
          // that ran out every later reminder was dropped (the tool still said
          // 已发送) until the owner happened to message the bot again.
          this.turnMessageCount = 0;
          // A 「任务」 runs quietly: it may well end without a word (「没事就不发」), and
          // 「正在输入」 late at night followed by nothing looks broken. What it sends arrives as usual.
          if (!quietTask(messageText(event.data))) this.typing.start(owner);
        }
        // dsh-schedule 自己就能把会话唤醒来投递提醒,这条路径**不经过**
        // ensureAgent —— 所以那一轮里工具屏蔽、微信发送工具、配置的模型全都还
        // 没装上。2026-08-21 就是这么出事的:模型在提醒那轮拿到了本该被屏蔽的
        // send_message,拿它乱调一把,用户收到的是
        // `subagent "invalid" is unavailable`;而且那轮用的是会话里残留的旧
        // header(上一次的 provider + 模型 + 档位),不是设置里的模型。
        // 这里补上,而且必须在模型发起请求之前 —— 事件是消息入 inbox 时同步派发的。
        const live = this.ctx.agents.get(this.sessionId);
        if (live) {
          this.installSelection(live.ctx);
          this.ensureTools(live.ctx);
        }
      } else {
        // Direct GUI message: leave currentSender unset so send tools have
        // no WeChat recipient (the agent will answer in the GUI only).
        logger.debug(`sessionEvent: external turn from ${String(source?.kind ?? source?.plugin ?? "unknown")}; GUI-only, no wechat recipient`);
      }
    }
  }

  /**
   * Build (or refresh) a time index of all session message events, so quotes
   * of messages that predate the quote-history registry (e.g. before a
   * restart) can still be resolved by timestamp.
   */
  private buildSessionIndex(): void {
    const session = this.handle?.agent.session;
    if (!session) {
      this.sessionIndex = null;
      return;
    }
    if (this.sessionIndex && this.sessionIndex.seq === session.seq) return;
    const entries: Array<{ time: number; text: string; imagePath?: string }> = [];
    // 0.1.7 replaced `session.events` with `snapshotEvents()` (same event shapes).
    for (const event of session.snapshotEvents()) {
      if (event.type === "user/message") {
        const text = (event.data.content ?? [])
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (!text.trim()) continue;
        const pathMatch = /已保存到 ([^\s）]+)/.exec(text);
        entries.push({
          time: event.time,
          text,
          imagePath: pathMatch?.[1] ?? undefined,
        });
      } else if (event.type === "assistant/message") {
        const text = (event.data.message?.content ?? [])
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (!text.trim()) continue;
        entries.push({ time: event.time, text });
      }
    }
    this.sessionIndex = { seq: session.seq, entries };
  }

  /**
   * Resolve a quote by the quoted message's server creation time (used when
   * the msg-id lookup misses, e.g. for messages sent before the quote
   * history started). Returns the nearest session message within tolerance.
   */
  lookupQuoteByTime(createTimeMs?: number): { text: string; imagePath?: string } | null {
    if (createTimeMs === undefined) return null;
    this.buildSessionIndex();
    if (!this.sessionIndex) return null;
    let best: { time: number; text: string; imagePath?: string } | null = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const entry of this.sessionIndex.entries) {
      const diff = Math.abs(entry.time - createTimeMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = entry;
      }
    }
    return best && bestDiff <= 10_000 ? best : null;
  }

  /**
   * Register the WeChat-scoped tools (send_wechat_file, preview_wechat_image,
   * (send_wechat_file, preview_wechat_image) on an agent scope. Idempotent
   * per bridge lifetime; safe
   * to call from both the creation setup and the live-agent path.
   */
  /**
   * The agent's context with every tool registration and restriction recorded,
   * so dispose() can take them back. The agent can outlive this bridge (the web
   * UI may hold it), and the next bridge must find no leftovers: registering a
   * name twice throws, and a tool that was switched off must really go.
   */
  private trackingTools(agentCtx: Context): Context {
    const tools = agentCtx.tools as unknown as {
      register: (definition: unknown) => unknown;
      restrict?: (filter: unknown) => unknown;
    };
    const record = (off: unknown): unknown => {
      if (typeof off === "function") this.toolDisposers.push(off as () => void);
      return off;
    };
    const wrapped = {
      register: (definition: unknown) => record(tools.register(definition)),
      ...(typeof tools.restrict === "function" ? { restrict: (filter: unknown) => record(tools.restrict!(filter)) } : {}),
    };
    return new Proxy(agentCtx as object, {
      get: (target, prop) => {
        if (prop === "tools") return wrapped;
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Context;
  }

  /** Take back every tool this bridge put on the agent (see trackingTools). */
  private releaseTools(): void {
    for (const off of this.toolDisposers.splice(0).reverse()) {
      try {
        off();
      } catch (err) {
        logger.warn(`releaseTools: ${String(err).slice(0, 160)}`);
      }
    }
    this.toolsRegistered = false;
  }

  private ensureTools(target: Context): void {
    if (this.toolsRegistered) return;
    const agentCtx = this.trackingTools(target);
    try {
      registerSendFileTool(agentCtx, {
        getBridge: () => this,
        getAccount: this.deps.getAccount,
        config: this.config,
      });
      // Visibility into the user's Claude Code sessions, so a WeChat message can
      // ask "what is Claude doing" or redirect a coding session the user is not
      // sitting in front of. Only when Claude Code is on this computer (and the
      // switch is not off): every registered tool rides along on every request.
      // restrictTools further down is a DENY list, so these three are visible
      // without being named there.
      const claude = this.config.claudePeer !== false && claudeCodePresent();
      if (claude) registerClaudePeerTools(agentCtx, this.config);
      // The same for the owner's other DSH conversations, in any folder.
      registerDshSessionTools(agentCtx, this.ctx, this.config.sessionId);
      // Getting set up: the first-time checklist, and switching DSH's speech recognition on at the owner's word.
      try {
        registerVoiceSetupTools(agentCtx, this.voiceSetupDeps());
        registerSetupGuideTool(agentCtx, this.onboarding, {
          getAccount: () => this.deps.getAccount(),
          activeSender: () => this.activeSender,
        });
      } catch (err) {
        logger.warn(`ensureTools: the setup tools did not register (the rest did): ${String(err).slice(0, 200)}`);
      }
      // 派活 (tasks.ts): give work to a new DSH conversation of its own and follow it.
      // On its own: a failure here loses only these tools, never the ones that reach WeChat.
      try {
        registerTaskTools(agentCtx, {
          ctx: this.ctx,
          config: this.config,
          getAccount: this.deps.getAccount,
          activeSender: () => this.activeSender,
          table: () => taskTable(),
        });
      } catch (err) {
        logger.warn(`ensureTools: the task tools did not register (the rest did): ${String(err).slice(0, 200)}`);
      }
      // Codex tools only when the owner switched them on: every registered tool
      // rides along on every request. codexPeer is a cold field, so a flip
      // restarts the listener and lands here again with the new value.
      const codex = this.deps.codexPeer !== undefined && this.config.codexPeer === true;
      if (codex) registerCodexPeerTools(agentCtx, this.deps.codexPeer!);
      // The Mac calendar, only when switched on (cold field, like Codex): off costs nothing.
      const calendar = this.deps.calendarHelper !== undefined && this.config.macCalendar === true
        && process.platform === "darwin";
      if (calendar) {
        registerCalendarTools(agentCtx, {
          config: this.config,
          getAccount: this.deps.getAccount,
          activeSender: () => this.activeSender,
          askOwner: (question, signal) => this.askOwner(question, 600_000, signal),
          helper: this.deps.calendarHelper!,
        });
        if (this.deps.alarms !== undefined) {
          registerAlarmTools(agentCtx, {
            config: this.config,
            getAccount: this.deps.getAccount,
            activeSender: () => this.activeSender,
            alarms: this.deps.alarms,
          });
        }
      }
      this.restrictTools(agentCtx);
      // DSH 0.2.1's standard preset adds a clock reading whose browser time
      // zone is always "unavailable" for a WeChat message, telling the model to
      // ask the user (time-context.ts). Registered here, after the preset is
      // mounted, so this listener runs outside the clock's and can drop it.
      const offClock = registerClockReadingFilter(target, (id) => this.isWechatSession(id));
      if (typeof offClock === "function") this.toolDisposers.push(offClock as () => void);
      // A scheduled message delivered on a later day than it was due gets a line saying which day it meant.
      const offLate = registerLateScheduleNotes(target, (id) => this.isWechatSession(id), (text) => wechatUserMessage([{ type: "text", text }]));
      if (typeof offLate === "function") this.toolDisposers.push(offLate as () => void);
      this.toolsRegistered = true;
      logger.info(`ensureTools: WeChat tools registered (Claude tools ${claude ? "on" : this.config.claudePeer === false ? "off" : "off: no Claude Code on this computer"}, Codex tools ${codex ? "on" : "off"}, calendar tools ${calendar ? "on" : "off"})`);
    } catch (err) {
      // Undo the half that did register, so the retry starts clean.
      this.releaseTools();
      logger.warn(`ensureTools: registration failed (will retry): ${String(err)}`);
    }
  }

  /**
   * Hide the multi-agent orchestration tools from the WeChat session.
   *
   * Observed failure: the agent called `send_message` with
   * `{subagent_id: "schedule-9", message: "ignore"}`, got
   * `subagent "schedule-9" is unavailable`, then retried with schedule-10,
   * -11, ... past -103 — 158 steps and 4.5M input tokens in about three
   * minutes (a few cents of API credit) before it was stopped by hand.
   * Running with reasoning off (the only setting that route accepted
   * alongside tools) leaves no self-correction to break such a loop.
   *
   * `send_message` is the likeliest trigger: it sits next to this plugin's own
   * `send_wechat_text` in the same tool list, and the two names are easy to
   * conflate. None of these tools have a role in a one-on-one WeChat chat, so
   * denying them removes the whole failure mode rather than guarding it.
   *
   * A deny list, not an allow list: everything the bot actually uses (bash,
   * read/glob/grep, web_search, the vision tools, schedule_*, memory) keeps
   * working untouched. Per-scope restrictions also leave scoped registrations
   * alone, so the WeChat tools registered just above survive.
   */
  private restrictTools(agentCtx: Context): void {
    // "subagent" 在 DSH 0.1.5 里改名成了 subagent_fork。一个不存在的名字会让
    // tools.restrict() 整个抛异常 —— 于是**整份 deny 一条都没生效**,
    // send_message 又回到了 bot 的工具列表里(就是上面那个烧钱故事的触发器)。
    // 所以:一个名字一次调用,谁不认识就只丢那一个,并把丢掉的名字打出来。
    const deny = [
      // Global, for the OTHER conversations (owner-notify.ts); this one has
      // send_wechat_text, and two ways to reach the owner would double-send.
      NOTIFY_TOOL,
      // Global too, for the conversations dispatch_task starts (tasks.ts).
      REPORT_TOOL,
      "send_message",
      "subagent_fork",
      "list_agents",
      "ralph",
      "workflow",
      // A dsh-tool-subagent instance bound to an out-of-process Claude Code
      // (dsh-subagent-acp), if the profile mounts one under this name: it is
      // for the web UI; the WeChat session keeps its own Claude bridge.
      "claude_code",
      // Same for the out-of-process Codex (dsh-subagent-codex, toolName in its
      // own cordis.patch.yml). The WeChat session has its own Codex bridge.
      "subagent_codex",
      // DSH 0.2.2's standard preset: lists, enables, disables, installs and
      // removes plugins and grants version exemptions, under full access. Not a
      // job for a chat that reads web pages and takes requests over WeChat: one
      // planted line could switch off this very plugin. The web UI keeps it.
      "plugin_manager",
    ];
    try {
      // Direct property access, matching how this plugin already registers its
      // own tools (`agentCtx.tools.register`). cordis isolates services a
      // context has not injected, so `agentCtx.get("tools")` returns nothing
      // here and the restriction would silently never apply.
      const tools = agentCtx.tools as unknown as {
        restrict?: (filter: { deny?: readonly string[] }) => () => void;
      };
      if (typeof tools?.restrict !== "function") {
        logger.warn("restrictTools: tools.restrict unavailable, orchestration tools stay visible");
        return;
      }
      const applied: string[] = [];
      const skipped: string[] = [];
      for (const name of deny) {
        try {
          tools.restrict({ deny: [name] });
          applied.push(name);
        } catch {
          // 宿主不认识这个名字(改名/删掉了)。只丢它,别拖累别的。
          skipped.push(name);
        }
      }
      logger.info(
        `restrictTools: hidden from WeChat session -> ${applied.join(", ") || "(无)"}`
        + (skipped.length > 0 ? `; 宿主不认识、已跳过 -> ${skipped.join(", ")}` : ""),
      );
    } catch (err) {
      logger.warn(`restrictTools: failed (non-fatal): ${String(err)}`);
    }
  }

  /** Tear down the owned agent handle (the persisted session log survives). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.offInboxClaimed?.();
    this.typing.dispose();
    this.idleCompact.dispose();
    // The tools go before the agent: if something else keeps the agent alive,
    // the next bridge must be able to register its own set.
    this.releaseTools();
    // Dispose the agent first: this stops the driver, so a pending whenIdle
    // resolves and the worker can exit instead of hanging forever.
    try {
      await this.handle?.dispose();
    } catch (err) {
      logger.warn(`dispose: ${String(err)}`);
    }
    this.handle = null;
    this.queue.length = 0;
    try {
      await this.worker;
    } catch (err) {
      logger.warn(`dispose: worker error ${String(err)}`);
    }
    this.worker = null;
  }
}
