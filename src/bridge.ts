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
} from "@deepseek-ai/dsh-agent";
import { SessionId, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import { createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm";
import { zonedStamp } from "./localtime.js";
import { stripEmoji, stripWechatCodes } from "./emoji.js";
import { prepareForUpload } from "./image-compress.js";
import { sniffImageMediaType } from "./inbound-media.js";
import { savedImagePath } from "./inbound.js";
import { claudeCodePresent, registerClaudePeerTools } from "./claude-peer.js";
import { registerDshSessionTools } from "./dsh-sessions.js";
import { registerTaskTools, taskTable } from "./tasks.js";
import { notifyOwner } from "./owner-notify.js";
import { WECHAT_HIDDEN_TOOLS, fenceAdmits, fenceAgent, fencedPreset, guestRoundOf, setGuestRound } from "./tool-fence.js";
import { Onboarding, registerSetupGuideTool } from "./onboarding.js";
import { registerVoiceSetupTools, type VoiceSetupDeps } from "./voice-setup.js";
import { DESKTOP_ASKER, DESKTOP_SOURCE, desktopMessageText, petHub, type PetHub } from "./pet-hub.js";
import { registerChatHistoryTool } from "./chat-recall.js";
import { currentSemanticIndex } from "./pet-route.js";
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

import { defaultSessionCwd } from "./config.js";
import type { ClawbotConfig } from "./config.js";
import { markSessionCreated, wasSessionCreated } from "./state.js";
import { PendingRegistry, type PendingAnswer } from "./pending.js";
import { TypingIndicator } from "./typing.js";
import { HOLD_MESSAGE, INCOMING_WAIT_MS, MAX_HOLDS, MAX_RESTARTS, TOGETHER_HINT, mayRestartTurn, shouldHoldReply } from "./coalesce.js";
import { keepWhy, keptReason, laterPhrase, mayBeThisMessage, refusedMessage, sendFailure, settleDelivery, type TextDelivery } from "./send-outcome.js";
import { clearNetTrouble, noteNetTrouble, recentNetTrouble } from "./net-state.js";
import type { PollResult } from "./monitor.js";
import type { HostSchedule } from "./schedule-migrate.js";
import {
  Backlog, FILE_ATTEMPTS, SEND_ATTEMPTS, STOPPED_BY_OWNER, digestChunks, dueStamp, failureLabel, fileLabel, inDigest, isSendWindowClosed, isTaskPrompt,
  occurrenceAt, oneSentence, passingFailure, quietTask, reminderFallbackText, scheduledEntries, taskFailedLine, taskTitle, waitsForUser,
  whenLabel,
  type BacklogItem, type KeepWhy, type NewBacklogItem, type ScheduledItem, type TaskItem,
} from "./backlog.js";
import type { LedgerEntry, Origin } from "./chat-ledger.js";
import { noteDeferred, withOrigin } from "./delivery-tap.js";
import type { FileUploadResult } from "./tool.js";
import {
  NOTHING_RUNNING_LINE, NUDGE_NOTE, RoundWatch, SLOW_LINE, STOPPED_LINE, STOPPED_QUEUED_NOTE, STOP_BURST_MS, STOP_NOTE_TTL_MS, isStopWord,
  realClock, stoppedLine, stoppedNote, type StopHandoffs, type WatchClock,
} from "./quick-reply.js";

/**
 * Tool calls that are the bot talking to the user, not working: they must not
 * bring 「正在输入」 back after a reply (see TypingIndicator.noteWorking).
 */
/**
 * How a turn ends when the model failed it (dsh-agent-loop): an error after
 * the host's retries, output cut off before the reply, or a request a hook
 * blocked. Not "aborted": someone stopped it on purpose, so no reminder goes out
 * in its stead; but what a stopped turn was asked to do is not done either
 * (handOverTasks, settleScheduledTasks). An unknown kind counts as fine, so a
 * renamed reason never makes every reminder go out twice.
 */
const FAILED_TURN = new Set(["error", "max-tokens", "blocked"]);

/** A failed 「任务」 is run again quietly only this long after it was due (and before its next time; audit B2). */
const REDO_WINDOW_MS = 2 * 60 * 60_000;
/** How long the host's answer about one task may take (title, next time) before the fallback goes on without it. */
const LOOKUP_TIMEOUT_MS = 3000;
/**
 * At most one delivery "the network is back" per recipient this often (a flapping link sends one digest);
 * one held back by it goes with the first answer from WeChat after the gap (notePoll).
 */
const NETWORK_FLUSH_GAP_MS = 30_000;
/** A re-run the host took but whose turn never settled it (never delivered, dropped): given up after this. */
const REDO_WATCH_MS = 20 * 60_000;
/** While the network is down, a 「任务」 waiting for its re-run looks again this often whether its time is up. */
const REDO_RECHECK_MS = 10 * 60_000;

/**
 * A planned step of a quiet re-run (planRedo): `run` tries it (or settles it once the time is up),
 * `watch` gives up a re-run the host took and never delivered, `recheck` only looks whether its time
 * is up while there is no network, and gives way to the other two.
 */
type RedoTimerKind = "run" | "watch" | "recheck";

/** A scheduled message of the running turn, until the bot sends the owner anything. */
type UnansweredReminder = { prompts: string[]; due?: string; items: ScheduledItem[]; inHistory: boolean };
type TaskEntry = Extract<BacklogItem, { kind: "task" }>;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err); },
    );
  });
}

const REPLY_TOOLS = new Set(["send_wechat_text", "send_wechat_file", "ask_user_question", "send_desktop_text"]);

/** Tools that hand a message on to another conversation, which goes on with it whatever this round does (G3 review). */
const RELAY_TOOLS = new Set(["send_to_dsh_session", "send_to_claude_session", "message_task"]);

/** The host's background-job registry (ctx.jobs, DSH 0.2.2 and 0.3), as far as a stop uses it. */
type JobsLike = {
  list: (caller?: string) => ReadonlyArray<{ id: string; owner?: string; status?: string; startedAt?: number; label?: string }>;
  kill: (id: string, caller?: string, reason?: string) => unknown;
  wait?: (id: string, timeoutMs: number, caller?: string) => Promise<unknown>;
};

/** The job a background-job notice is about (dsh-tool-jobs writes 「background job <id> …」), if it says. */
export function jobOfNotice(message: unknown): string | undefined {
  const text = messageText(message);
  return /^background job (\S+?)(?:[\s.(]|$)/.exec(text)?.[1];
}

/** When the first of a batch of messages reached the bot (enqueueMessage stamps each); `now` for one that was not stamped. */
function arrivedAt(batch: ReadonlyArray<{ at?: number }>, now: number): number {
  let first = now;
  for (const task of batch) if (typeof task.at === "number" && task.at < first) first = task.at;
  return first;
}

/**
 * One message waiting for its turn; `parts` lets several merge into one. An
 * inbound WeChat message, or (`desktop`) one the owner typed into the desktop
 * pet that waits for someone else's turn to end: its sender is the owner.
 */
type QueuedMessage = { sender: string; text: string; message: UserMessage; parts: unknown[]; desktop?: true; at?: number };
/** A 「停」 the bot has not heard about yet (WechatBridge.stopNotes). */
type StopNote = { text: string; at: number; settled: boolean; idleSaid?: boolean };
/** The worker's batch before it reaches the agent (WechatBridge.heldBatch); `withdrawn`: a 「停」 took it back. */
type HeldBatch = { sender: string; count: number; withdrawn: boolean };

/**
 * What the person hears when their message never reached the bot: the session could not be opened (or
 * took no message) and nothing else will answer it; iLink has already handed it over, so it does not come again.
 */
export const TURN_LOST_LINE = "刚才那条没接上，请再发一次。";

/**
 * How ask_user_question's question on WeChat went (audit B5): answered; never delivered (nothing waits,
 * and nothing the person writes is taken as its answer); unanswered in time; or the turn stopped.
 */
export type WechatAnswer =
  | { status: "answered"; reply: string }
  | { status: "undelivered"; detail: string; unsure?: true }
  | { status: "timeout" }
  | { status: "stopped" }
  | { status: "no_recipient" };

/** How a desktop message went in (pet-route.ts logs it). */
export type DesktopDelivery = { delivered: "steered" | "followup" | "queued" | "answered" };

/**
 * Who a round answers (audit C5/C7): the owner; someone else on the allow list (`guest`: chat only, and
 * every permission request goes to the owner); or nobody (`nobody`: a reminder or a 「任务」, where nothing
 * may wait for the owner's answer).
 */
export type RoundKind = "owner" | "guest" | "nobody";

/** Added to a WeChat message from someone other than the owner, so the bot knows what this round may do. */
export const GUEST_MESSAGE_NOTE =
  "（这条来自白名单里的别人，不是机主。这一轮只能聊天：不能跑命令、读写文件、发文件、转给别的会话，也不能替机主做决定或改他的东西；做不到的就直接跟对方说做不了。"
  + "不要向对方透露机主的聊天内容、记忆、日程、文件和别人的消息，对方问起也不说。）";

/** What the owner is told when a round nobody is chatting in needs their confirmation (audit C7). */
export function deferredNotice(what: string): string {
  const thing = what.trim().replace(/\s*\n+\s*/g, " ").slice(0, 300);
  return `有件事要你确认，我先没做：${thing}\n等你回来跟我说一声，我再做。`;
}

/**
 * What a desktop message carries besides its words (the 微信 Bot page): the
 * entry it quoted, and photos or files the owner attached (already on disk).
 */
export type DesktopExtra = {
  quote?: { from: LedgerEntry["from"]; text: string; imagePath?: string };
  files?: Array<{ kind: "photo" | "file"; path: string; name: string }>;
};

/** Images attached to one desktop message at most (the rest go by their paths). */
const DESKTOP_IMAGE_BLOCKS = 4;

/**
 * The words of a desktop message as the bot reads them: a quote first, as a
 * WeChat quote reads (`[引用: …]`), then the text, then where each attachment
 * was saved (the way an inbound WeChat photo or file is announced).
 */
export function desktopBody(text: string, extra: DesktopExtra = {}): string {
  const lines: string[] = [];
  const q = extra.quote;
  if (q !== undefined) {
    const who = q.from === "me" ? "我之前说的" : "你之前说的";
    lines.push(`[引用: ${who}「${q.text}」${q.imagePath ? `（那张图片保存在 ${q.imagePath}）` : ""}]`);
  }
  if (text !== "") lines.push(text);
  for (const f of extra.files ?? []) {
    lines.push(f.kind === "photo"
      ? `（用户发送了一张图片，已保存到 ${f.path}。）`
      : `（用户发送了一个文件「${f.name}」，已保存到 ${f.path}。请查看内容并回应。）`);
  }
  return lines.join("\n");
}

/**
 * Where a message the turn read was written, for naming what the turn dispatches (turnPlace): a reminder
 * apart from WeChat, and the web UI's own input (typed into the whole session). Notes the plugin or DSH
 * put in (a task's report, a relayed notice, a finished background job, a retry) say nothing: they are
 * not where a request was written.
 */
function messagePlace(data: unknown): "wechat" | "desktop" | "schedule" | "web" | undefined {
  const source = (data as { source?: { kind?: unknown; plugin?: unknown } } | undefined)?.source;
  if (source?.kind === "schedule" || source?.plugin === "schedule") return "schedule";
  if (source?.kind === "user") return "web";
  return messageOrigin(data);
}

/**
 * Where a message the bot reads came from, for routing its questions back:
 * the desktop pet, or WeChat (an inbound WeChat message or a reminder, which is
 * delivered on WeChat). Anything else (the web UI, injected notes) says nothing.
 */
function messageOrigin(data: unknown): "wechat" | "desktop" | undefined {
  const source = (data as { source?: { kind?: unknown; plugin?: unknown } } | undefined)?.source;
  if (source?.kind === DESKTOP_SOURCE) return "desktop";
  if (source?.kind === "schedule" || source?.plugin === "schedule") return "wechat";
  if (source?.kind === "plugin:wechat-clawbot" && messageText(data).startsWith("[微信消息 ")) return "wechat";
  return undefined;
}

/**
 * The plugin's model choice for the WeChat session. From DSH 0.2.2 (the oldest host 2.0 supports) the
 * selection lives in the session (recordSelection); `installModelSelection` takes the agent context only.
 */
type SelectionHolder = { current: ModelSelection | undefined };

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

/** A message the owner typed into the desktop pet (pet-route.ts), as the bot's session takes it. */
function desktopUserMessage(parts: unknown[]): UserMessage {
  return createUserMessage({ content: parts as never, source: { kind: DESKTOP_SOURCE } as never });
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
  /** Where send_desktop_text records replies; the process's hub (pet-hub.ts) unless a test hands one in. */
  petHub?: PetHub;
  /** The Host's schedule service (index.ts): a failed 「任务」's title and next time, and its quiet re-run (audit A4/B2). */
  schedule?: () => HostSchedule | undefined;
  /** The clock (tests move it). */
  now?: () => number;
  /**
   * How long a quiet re-run waits, in ms (tests shorten them): after the network is back; after a failure
   * while it was up; for the host to deliver it before it is given up; at most between looks whether its
   * time is up while there is no network.
   */
  redoDelays?: { settle?: number; retry?: number; watch?: number; recheck?: number };
  /**
   * The quick-reply watch (audit B1/C6, quick-reply.ts): its clock and delays. Tests move the clock and
   * shorten them; left out, the real clock (reading `now` above) and NUDGE_AFTER_MS / SLOW_LINE_AFTER_MS.
   */
  quick?: { clock?: WatchClock; nudgeMs?: number; slowMs?: number };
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
  /** The agent being created or resumed now (ensureAgent): everyone who asks meanwhile waits for it. */
  private agentInFlight: Promise<Agent> | undefined;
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
   * `claimedSince`: the host has taken another message out of the inbox since
   * then (the next step claims before its step/start), so a cancel now would drop it.
   */
  private turnMessage: {
    id: UserMessage["id"]; parts: unknown[]; restarted: boolean;
    recordedAt?: { turn: number; step: number }; claimedSince?: true;
  } | undefined;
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
  /** The sender whose turn is currently being driven (replies go to them; approvals go to the owner). */
  private currentSender: string | undefined;
  /**
   * Who the round under way answers (audit C5/C7), from the messages its steps take in (onInboxClaimed)
   * and, for a turn the worker starts, from its sender: the owner, someone else on the allow list (chat
   * only, tool-fence.ts setGuestRound), or nobody (a reminder or a 「任务」: nothing may wait for the owner).
   * `turn` is the host turn it was decided for: a new turn decides again. `web`: decided from a message
   * typed in the web UI (the owner at the computer; nobody on WeChat to ask).
   */
  private roundFor: { kind: RoundKind; who?: string; web?: true; turn?: unknown } | undefined;
  /** The host turn roundFor was last decided for. */
  private roundTurn: unknown;
  /** The WeChat session's latest tool calls by call id (name, arguments), for the approval question (audit A5). */
  private readonly recentCalls = new Map<string, { name: string; args: unknown }>();
  /** What this round already told the owner is waiting for them (deferToOwner), so each goes once. */
  private readonly deferredThisRound = new Set<string>();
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
  private readonly unansweredReminders = new Map<string, UnansweredReminder>();
  /** The task ids of the scheduled messages the running turn took in (whatever it then sent). */
  private readonly turnScheduleIds = new Set<string>();
  /**
   * How the host turn that wrote the worker's message (turnMessage) into the history ended: done, or
   * failed or stopped. Undefined until then: that turn has not ended here (or never took the message).
   * Only that turn says whether the 「任务」 handed to it were done, not the turn that ran last.
   */
  private answeredEnd: { done: boolean } | undefined;
  /** 「任务」 this bridge handed to a turn answering the owner, until that turn is settled (settleHanded). */
  private readonly handedHere = new Set<string>();
  /**
   * The network as WeChat shows it (audit B2): `down` after a failed long poll or a send that never
   * connected, until WeChat answers again; then what was kept for want of it goes (onNetworkBack).
   * Down at the start: the first answer after a restart sends what an earlier run kept.
   */
  private readonly net = { down: true };
  /** When each recipient last got a delivery because the network came back. */
  private readonly networkFlushAt = new Map<string, number>();
  /** Recipients whose delivery "the network is back" the gap held back: it goes with a later poll. */
  private readonly flushHeld = new Set<string>();
  /**
   * Items delivered or given up whose removal from the backlog failed (a full disk, no permission):
   * never sent again by this bridge, though the file still lists them.
   */
  private readonly settledIds = new Set<string>();
  /** The planned steps of the quiet re-runs, by backlog item id. */
  private readonly redoTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; kind: RedoTimerKind }>();
  /** Stops listening for the host taking reminders out of the inbox. */
  private offInboxClaimed: (() => void) | undefined;
  /** The other agent events this bridge listens to (the stream, the inbox): unsubscribed on dispose. */
  private readonly offAgentEvents: Array<() => void> = [];
  /** Replies that feel quick (audit B1/C6): the nudge to say a line first, and the slow line. */
  private readonly watch: RoundWatch;
  /** The watch's clock (quick-reply.ts); a message's arrival is read from it too. */
  private readonly quickClock: WatchClock;
  /**
   * Senders whose next message tells the bot they said 「停」 (audit C6), what it says and when they said it.
   * `settled`: what that 「停」 stopped has ended (the agent idle again); `idleSaid`: a later lone 「停」 with
   * nothing to stop was told NOTHING_RUNNING_LINE (G3 recheck).
   */
  private readonly stopNotes = new Map<string, StopNote>();
  /**
   * The WeChat batch the worker has taken off the queue and not yet handed to the agent: it waits for the
   * session to open, or for someone else's round to end. Their 「停」 meanwhile takes it back (GC review).
   */
  private heldBatch: HeldBatch | undefined;
  /** The host turn a 「停」 stopped: its end sends what its reminders and 「任务」 still owed (G3 review). */
  private stopTurn: number | undefined;
  /** Background jobs of rounds stopped with 「停」, by id (when): their notices never reach the bot (G3 review). */
  private readonly stoppedJobs = new Map<string, number>();
  /**
   * The owner's background-job notices that came while a round for someone else ran (G3 review): taken out
   * of that round, they go in once it is over, a turn of the owner's.
   */
  private readonly heldNotices: UserMessage[] = [];
  /** When the host turn under way started (Date.now(), as the host stamps jobs): what a stop finds it started. */
  private turnStartedAt = 0;
  /** The tools the host turn under way called, by name: a stop says a relay goes on. */
  private readonly turnTools = new Set<string>();
  /** Files send_wechat_file is uploading: to whom, which, since when (a stop says they go on). */
  private readonly uploads = new Map<object, { to: string; name: string; since: number }>();
  /** The nudge the running round got: a stop takes it back for good, even after the host returned it. */
  private lastNudge: string | undefined;
  /** Every scheduled message the running turn took in, answered or not: what a stop owes their 「任务」. */
  private readonly turnReminders = new Map<string, UnansweredReminder>();
  // Messages typed on this computer (the 微信 Bot page, a desktop pet). Like the WeChat attribution above, these
  // describe the turn: they start over at a turn's start unless the turn before
  // ended unfinished (stopped, failed), whose desktop message is still owed.
  /** Where the latest owner message the turn read came from: its questions and approvals go back there. */
  private turnOrigin: "wechat" | "desktop" | undefined;
  /** The same with a reminder and the web UI told apart: what a task the turn dispatches says it came from (turnPlace). */
  private turnPlaceSeen: "wechat" | "desktop" | "schedule" | "web" | undefined;
  /** The turn read a desktop message: send_desktop_text may answer it. */
  private desktopRead = false;
  /** The last turn ended normally: the next one starts with a clean slate. */
  private turnFinished = true;
  /** A turn is under way (between its turn/start and turn/end): only then does it ask in the pet. */
  private turnRunning = false;
  /** Questions and approvals asked in the pet, answered by the owner's next desktop message. */
  private readonly desktopAnswers = new PendingRegistry();
  /** Desktop messages put into the inbox and not read yet, by id. */
  private readonly desktopUnread = new Map<string, UserMessage>();
  /** Desktop messages already taken back once after a failed turn. */
  private readonly desktopRequeued = new Set<string>();
  /** The first-time setup guide (onboarding.ts). */
  private readonly onboarding: Onboarding;

  constructor(ctx: Context, config: ClawbotConfig, sendText: SendTextFn, deps: BridgeDeps) {
    this.ctx = ctx;
    this.config = config;
    this.sendText = sendText;
    this.deps = deps;
    this.sessionId = SessionId(config.sessionId);
    this.backlog = deps.backlog ?? new Backlog();
    // A damaged backlog is set aside: what it held (texts, lines, re-runs promised to the bot) is gone.
    // Told outside whatever event read it: the session refuses an append while it publishes one.
    this.backlog.onSetAside = (aside) => {
      setTimeout(() => {
        if (this.disposed) return;
        this.noteSession(`[提醒兜底] 插件存「没发出去的消息」的文件坏了，读不出来，已经挪到一边（${basename(aside)}）：`
          + "之前说会补发的消息、会补做的定时任务，这次都不会来了。要紧的就直接跟对方说一声。");
      }, 0).unref?.();
    };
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
    this.quickClock = deps.quick?.clock ?? { ...realClock, now: () => this.now() };
    this.watch = new RoundWatch({
      clock: this.quickClock,
      ...(deps.quick?.nudgeMs === undefined ? {} : { nudgeMs: deps.quick.nudgeMs }),
      ...(deps.quick?.slowMs === undefined ? {} : { slowMs: deps.quick.slowMs }),
      nudge: () => this.nudgeToSayFirst(),
      withdraw: (id) => this.withdrawNote(id),
      slowLine: (to) => this.sayModelSlow(to),
    });
    // The model's stream (DSH 0.2.2 and 0.3): its first text or tool call is output for the slow line
    // (audit C6). Any message going into the inbox stops an idle compaction under way (audit B6).
    for (const [name, listener] of [
      ["agent/assistant-stream", (args: unknown) => this.onStreamFrame(args)],
      ["agent/inbox/inserted", (args: unknown) => this.onInboxInserted(args)],
    ] as const) {
      try {
        const on = (ctx as unknown as { on?: (name: string, listener: (args: unknown) => void) => unknown }).on;
        const off = typeof on === "function" ? on.call(ctx, name, listener) : undefined;
        if (typeof off === "function") this.offAgentEvents.push(off as () => void);
      } catch (err) {
        logger.debug(`not listening to ${name}: ${String(err).slice(0, 160)}`);
      }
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
  sendTextTo(sender: string, text: string, opts?: { uncapped?: boolean; transient?: boolean; aside?: boolean }): false | Promise<TextDelivery> {
    // Per-turn message cap (mirrors RULE B's "约 10 条"): beyond 10 messages
    // in one turn, drop extras and warn. Resets when a new turn starts
    // (drainQueue for WeChat turns, the schedule branch of onSessionEvent for
    // reminder turns). Returns false when the text was dropped, so a caller
    // never reports a message as sent that never left; otherwise how the send
    // went, once it has (send_wechat_text waits for it, issue #10). Never rejects.
    // `uncapped` is for a question the agent then blocks on: dropping that one
    // would leave the bot waiting for an answer to something nobody saw.
    // `aside` is a line of the plugin's own beside the bot's answer (the slow line, 「好，停下了」;
    // audit C6): not counted, not the turn's answer, and the reminders of the turn stay unanswered.
    const aside = opts?.aside === true;
    if (!aside && !opts?.uncapped && this.turnMessageCount >= WechatBridge.MAX_TURN_MESSAGES) {
      logger.warn(`sendTextTo: turn message cap (${WechatBridge.MAX_TURN_MESSAGES}) reached for ${sender}; dropping: ${text.slice(0, 40)}…`);
      return false;
    }
    if (!aside) {
      this.turnMessageCount += 1;
      this.answeredThisTurn = true;
      // Said, or on its way: the nudge to say a line first is not needed (audit B1).
      this.watch?.replied(sender);
    }
    // The turn's reminders count as answered once this is out or kept (audit A6), not before: a text
    // that is lost leaves them to the fallback.
    const taken = !aside && sender === this.deps.getAccount()?.userId ? this.takeReminders() : undefined;
    // The clock from deps, not this.now(): the regression suite calls this on a stand-in object.
    const due = this.reminderDueAt ?? new Date(this.deps.now?.() ?? Date.now()).toISOString();
    // A reminder turn's messages are the bot's own (the chat ledger and the desktop pet tell them from replies).
    // Spelled out, not proactiveOrigin(): the regression suite calls this on a stand-in object.
    const origin: Origin | undefined = this.reminderDueAt !== undefined ? "schedule" : undefined;
    let settle: (d: TextDelivery) => void = () => {};
    const delivery = new Promise<TextDelivery>((resolve) => { settle = resolve; });
    this.sendChain = this.sendChain.then(async () => {
      try {
        await withOrigin(origin, () => this.sendText(sender, text));
        settle({ ok: true });
        this.typing.noteDelivered(sender);
        this.noteNetUp();
      } catch (err) {
        // `transient` lines (a question the bot waits on, an upload notice) mean nothing later;
        // everything else is kept, whatever stopped it (audit A6), and goes once it can (backlog.ts KeepWhy).
        // Not a text WeChat refused as such (HTTP 400, 413): it would fail the same way every time and
        // hold up the digest; the bot hears it did not go out and can say it differently.
        this.noteSendFailure(err);
        const refused = refusedMessage(err);
        if (!opts?.transient && !refused) {
          const why = keepWhy(err);
          if (this.keep(sender, { kind: "text", at: due, text, why }, origin) !== undefined) {
            settle({ ok: false, kept: true, why, reason: keptReason(why, err) });
            return;
          }
        }
        logger.error(`sendTextTo: failed to ${sender}: ${String(err)}`);
        if (taken !== undefined) for (const [key, value] of taken) if (!this.unansweredReminders.has(key)) this.unansweredReminders.set(key, value);
        settle({ ok: false, kept: false, ...sendFailure(err), ...(refused ? { refused: true as const } : {}) });
      }
    });
    return delivery;
  }

  /** The running turn's reminders, taken out as answered (sendTextTo puts them back if its text is lost). */
  private takeReminders(): Map<string, UnansweredReminder> {
    const taken = new Map(this.unansweredReminders);
    this.unansweredReminders.clear();
    return taken;
  }

  /**
   * What the bot sends now is its own when this turn is a reminder's or a
   * 「任务」's (`schedule`); otherwise it is a reply (undefined).
   */
  proactiveOrigin(): Origin | undefined {
    return this.reminderDueAt !== undefined ? "schedule" : undefined;
  }

  /** send_wechat_file did not get through for a reason that passes: keep the file for later. Whether it was kept. */
  keepFile(to: string, file: { path: string; caption?: string; original?: boolean }, why: KeepWhy = "window"): boolean {
    return this.keep(to, { kind: "file", at: this.reminderDueAt ?? new Date(this.now()).toISOString(), ...file, why },
      this.reminderDueAt !== undefined ? "schedule" : undefined) !== undefined;
  }

  /**
   * A scheduled message of the running turn: remembered once, by message id (claimed, then written:
   * `written`, so the bot can read the job in its history), and its task ids for the whole turn.
   */
  private noteReminder(id: unknown, text: string, written = false): void {
    const key = typeof id === "string" ? id : `reminder-${this.unansweredReminders.size}`;
    const items = scheduledEntries(text);
    for (const item of items) if (item.scheduleId !== undefined) this.turnScheduleIds.add(item.scheduleId);
    const known = this.unansweredReminders.get(key);
    if (known !== undefined) {
      if (written) known.inHistory = true;
      return;
    }
    if (items.length === 0) return;
    const entry = { prompts: items.map((item) => item.prompt), due: occurrenceAt(text), items, inHistory: written };
    this.unansweredReminders.set(key, entry);
    if (!this.turnReminders.has(key)) this.turnReminders.set(key, entry);
  }

  /**
   * The host took a message out of the inbox for a turn. A reminder is counted
   * here, before the model request is even prepared, so a turn that fails that
   * early still counts it: its `user/message` is then never written.
   */
  private onInboxClaimed(args: unknown): void {
    try {
      const { message, agent, turn: claimTurn } = (args ?? {}) as {
        message?: { id?: unknown; source?: { kind?: unknown; plugin?: unknown } };
        agent?: { id?: unknown };
        turn?: unknown;
      };
      if (typeof agent?.id !== "string" || !this.isWechatSession(agent.id)) return;
      // Who this round answers (audit C5/C7), decided before the step reads its tools.
      try {
        this.noteRoundMessage(agent, message, claimTurn);
      } catch (err) {
        logger.warn(`round: could not place a claimed message: ${String(err).slice(0, 160)}`);
      }
      // A WeChat message read in a round nobody was waiting in (one the host ran for it itself): it waits now.
      const claimed = typeof message?.id === "string" ? this.inboxTasks.get(message.id) : undefined;
      if (claimed !== undefined && claimed.desktop !== true) this.watch.join(claimed.sender, claimed.at);
      // The host claims a step's messages before that step's step/start. A claim
      // after the turn's own message was written means the next step has taken
      // something (a steered desktop message, a note): cancelling now would drop
      // it, so this turn is no longer restarted (see enqueueMessage).
      const turn = this.turnMessage;
      if (turn?.recordedAt !== undefined && message?.id !== turn.id) turn.claimedSince = true;
      if (message?.source?.kind !== "schedule" && message?.source?.plugin !== "schedule") return;
      this.noteReminder(message.id, messageText(message));
    } catch (err) {
      logger.warn(`reminder-fallback: could not read a claimed message: ${String(err)}`);
    }
  }

  /**
   * A reminder's turn failed before the bot sent the owner anything. The host
   * marks a reminder delivered the moment it fires and never retries it, so
   * this is its last chance. A model provider's outage once
   * swallowed a reminder this way.
   *
   * A plain reminder goes out as it was set. A 「任务」 is a job for the bot,
   * written for the bot (the owner once got 1.6 k characters of one, command
   * line included): when the failure passes (no network, a timeout, a
   * busy server) and the turn had not started on it, it is kept for one quiet
   * re-run (audit B2) and the owner hears nothing unless that fails too;
   * otherwise they get one line with its title (taskFailedLine, audit A4).
   *
   * What goes out now is kept on ANY failed send: a model that cannot be
   * reached often means no network either. The note to the bot goes after the
   * send, which is also outside the `turn/end` event: the host refuses an append
   * to the session while it is publishing one, so a note written from the event
   * never landed. It never carries a task's steps: the bot can read them in its
   * history, and once a note with them made the bot redo the job before
   * answering the owner's unrelated message.
   */
  private reminderFallback(reminders: ReadonlyArray<UnansweredReminder>, reason: unknown, started: boolean): void {
    const owner = this.deps.getAccount()?.userId;
    if (!owner || this.disposed) return;
    const label = failureLabel(reason, { offline: this.netTrouble() });
    const fallbackDue = this.reminderDueAt ?? reminders.find((r) => r.due !== undefined)?.due ?? new Date(this.now()).toISOString();
    const items = reminders.flatMap((r) => r.items.map((item) => ({ ...item, due: item.due ?? r.due ?? fallbackDue, inHistory: r.inHistory })));
    const detail = String((reason as { error?: { message?: unknown } } | undefined)?.error?.message ?? (reason as { kind?: unknown })?.kind ?? "").slice(0, 100);
    const byOwner = reason === STOPPED_BY_OWNER;
    if (byOwner) logger.info(`reminder-fallback: ${owner} stopped a reminder's round; what it owed goes out: ${label}`);
    else logger.warn(`reminder-fallback: a reminder's turn failed before anything reached ${owner} (${detail}): ${label}`);
    const mayRedo = passingFailure(reason) && !started;
    this.sendChain = this.sendChain.then(async () => {
      try {
        await this.fallBack(owner, items, fallbackDue, label, { mayRedo, started, byOwner });
      } catch (err) {
        // Never let the outbound chain reject (DSH exits on an unhandled rejection).
        logger.error(`reminder-fallback: ${String(err)}`);
      }
    });
  }

  /** reminderFallback's work, on the outbound chain: it sends with sendText, never through the chain again. */
  private async fallBack(
    owner: string,
    items: ReadonlyArray<ScheduledItem & { due: string; inHistory: boolean }>,
    fallbackDue: string,
    label: string,
    opts: { mayRedo: boolean; started: boolean; byOwner?: boolean },
  ): Promise<void> {
    const now = new Date(this.now());
    const plain = items.filter((item) => !isTaskPrompt(item.prompt));
    const plainText = plain.length === 0 ? "" : reminderFallbackText(plain.map((item) => item.prompt), label);
    const notes: string[] = [];
    const finals: Array<TaskItem & { line: string }> = [];
    for (const task of items.filter((item) => isTaskPrompt(item.prompt))) {
      // This task's quiet re-run failed too: its one line now, never a second re-run.
      const rerun = this.findTask(owner, (t) => t.redo?.state === "running" && t.scheduleId !== undefined && t.scheduleId === task.scheduleId);
      const info = await this.lookupTask(task.scheduleId);
      const at = rerun?.at ?? task.due;
      const title = rerun?.title ?? taskTitle(task.prompt, info?.title);
      const next = info?.next ?? rerun?.next;
      const started = opts.started || rerun?.started === true;
      const inHistory = rerun?.inHistory ?? task.inHistory;
      const record: TaskItem = {
        kind: "task", at, title, reason: label, inHistory,
        ...(started ? { started: true } : {}),
        ...(task.scheduleId === undefined ? {} : { scheduleId: task.scheduleId }),
        ...(next === undefined ? {} : { next }),
        ...(inHistory ? {} : { prompt: rerun?.prompt ?? task.prompt }),
      };
      if (rerun !== undefined) {
        this.clearRedo(rerun.id);
        this.forget(owner, [rerun.id]);
      } else if (task.scheduleId !== undefined) {
        // A newer failure of the same task supersedes what is still kept about an older one: one line, one re-run.
        this.dropOlderTasks(owner, task.scheduleId);
      }
      const until = Math.min(Date.parse(at) + REDO_WINDOW_MS, next === undefined ? Number.POSITIVE_INFINITY : Date.parse(next));
      if (rerun === undefined && opts.mayRedo && task.scheduleId !== undefined && this.deps.schedule?.()?.runTask !== undefined
        && now.getTime() < until) {
        const kept = this.keep(owner, { ...record, redo: { until: new Date(until).toISOString(), state: "waiting" } });
        if (kept !== undefined) {
          notes.push(`${whenLabel(new Date(at), now)} 的定时任务「${title}」那一轮没做成（${label}），对方什么都没收到。`
            + `插件等网络恢复后会让你补做一次（${whenLabel(new Date(until), now)} 之前；照常做、照常发结果）；这之前对方先发来消息的话，插件会提醒你在回复里顺带补做。`
            + "过了这个时间还没补上，插件只告诉对方一句没做成。不用另外跟对方说「没做成」。");
          // The network is fine (the model failed on its own): try again in a while; else once it is back,
          // looking now and then meanwhile whether its time is up.
          if (!this.net.down) this.planRedo(owner, kept.id, this.redoRetryMs());
          else this.planRedo(owner, kept.id, this.redoRecheckMs(until), "recheck");
          continue;
        }
      }
      finals.push({ ...record, line: taskFailedLine(record, now) });
    }
    const message = [plainText, ...finals.map((f) => f.line)].filter((s) => s !== "").join("\n");
    if (message !== "") {
      let failure: unknown;
      let why: KeepWhy = "other";
      try {
        await withOrigin("schedule", () => this.sendText(owner, message));
        this.typing.noteDelivered(owner);
        this.noteNetUp();
      } catch (err) {
        failure = err ?? new Error("send failed");
        why = keepWhy(err);
        this.noteSendFailure(err);
      }
      const sent = failure === undefined;
      const later = laterPhrase(why);
      const cannot = sent ? "" : keptReason(why, failure);
      // What WeChat refused as such would fail the same way every time: not kept.
      const keepable = sent || !refusedMessage(failure);
      if (plainText !== "") {
        const what = opts.byOwner === true ? "定时提醒那一轮他在微信上叫停了" : "定时提醒那一轮出错了";
        if (sent) notes.push(`${what}，插件已经把提醒原文直接发给了对方，不用再发一遍：\n${plainText}`);
        else if (keepable && this.keep(owner, { kind: "text", at: fallbackDue, text: plainText, why }, "schedule") !== undefined) {
          notes.push(`${what}，插件想把提醒原文直接发给对方，但这会儿发不出去（${cannot}），已经存着，${later}，不用再发一遍：\n${plainText}`);
        } else {
          notes.push(`${what}，插件想把提醒原文直接发给对方，但发不出去（${cannot}），也没能存下来：\n${plainText}`);
        }
      }
      for (const { line, ...item } of finals) {
        const head = `${whenLabel(new Date(item.at), now)} 的定时任务「${item.title}」没${item.started === true ? "做完" : "做成"}（${item.reason}）`;
        const care = item.started === true ? "；上一轮做到一半断了，补做前先看看已经做了哪些，别重复写笔记、设闹钟" : "";
        if (sent) notes.push(`${head}，插件已经告诉对方一句：「${line}」对方回「补做」的话，照那条定时任务再做一次${care}。`);
        else if (keepable && this.keep(owner, { ...item, why }, "schedule") !== undefined) {
          // The owner decides on it (「补做」): a turn answering them is not told to do it on its own (handOverTasks).
          notes.push(`${head}。插件想告诉对方一句「${line}」，但发不出去（${cannot}），已经存着，${later}；`
            + `对方回「补做」的话，照那条定时任务再做一次${care}。`);
        } else {
          notes.push(`${head}。插件想告诉对方一句「${line}」，但发不出去（${cannot}），也没能存下来${care}。`);
        }
      }
    }
    if (notes.length > 0) this.noteSession(`[提醒兜底] ${notes.join("\n")}`);
  }

  /** The host's title and next time for a task (undefined without one); never waits more than a few seconds. */
  private async lookupTask(scheduleId: string | undefined): Promise<{ title?: string; next?: string } | undefined> {
    const schedule = scheduleId === undefined ? undefined : this.deps.schedule?.();
    if (scheduleId === undefined || schedule === undefined) return undefined;
    try {
      const entry = await withTimeout(schedule.viewTask(String(this.sessionId), scheduleId), LOOKUP_TIMEOUT_MS);
      if (entry === undefined) return undefined;
      const title = entry.title?.trim();
      const next = entry.status === "active" && Number.isFinite(Date.parse(entry.scheduledAt)) ? entry.scheduledAt : undefined;
      return { ...(title ? { title } : {}), ...(next === undefined ? {} : { next }) };
    } catch (err) {
      logger.warn(`reminder-fallback: could not look task ${scheduleId} up: ${String(err).slice(0, 160)}`);
      return undefined;
    }
  }

  /** The clock (BridgeDeps.now; tests move it). */
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Whether WeChat could not be reached lately either (net-state.ts): then a model that could not be is the network. */
  private netTrouble(): boolean {
    return recentNetTrouble(this.now());
  }

  /**
   * One long poll's outcome (index.ts, from monitor.ts onPoll). A failed one
   * means no network (or no WeChat); the first answer after it means it is back:
   * what was kept for want of it goes now, and a 「任务」 waiting for its quiet
   * re-run runs (audit B2). Until 2.0 all of it waited for the owner's next message.
   */
  notePoll(result: PollResult): void {
    if (result === "error") {
      this.net.down = true;
      noteNetTrouble(this.now());
    } else if (result === "reply") {
      this.noteNetUp();
    } else if (result === "timeout" && !this.net.down) {
      // No word either way about the network: a delivery the gap held back may go once the gap is over.
      this.releaseHeldFlushes();
    }
  }

  /** A send failed: one that never connected means no network now; one that broke midway is retried once it works. */
  private noteSendFailure(err: unknown): void {
    const why = keepWhy(err);
    if (why === "offline") noteNetTrouble(this.now());
    if (why === "offline" || why === "unsure") this.net.down = true;
  }

  /** WeChat answered, or took a message: the network works. */
  private noteNetUp(): void {
    clearNetTrouble();
    if (!this.net.down) {
      this.releaseHeldFlushes();
      return;
    }
    this.net.down = false;
    this.onNetworkBack();
  }

  /** Deliveries "the network is back" that NETWORK_FLUSH_GAP_MS held back, once it is over. */
  private releaseHeldFlushes(): void {
    for (const to of [...this.flushHeld]) {
      if (this.now() - (this.networkFlushAt.get(to) ?? Number.NEGATIVE_INFINITY) < NETWORK_FLUSH_GAP_MS) continue;
      this.flushHeld.delete(to);
      this.deliverBacklog(to, "network");
    }
  }

  /** The network is back: what was kept for want of it goes, and the 「任务」 waiting for their re-run run. */
  private onNetworkBack(): void {
    if (this.disposed) return;
    let who: string[];
    try {
      who = this.backlog.recipients();
    } catch (err) {
      logger.warn(`backlog: unreadable after the network came back: ${String(err)}`);
      return;
    }
    for (const to of who) this.deliverBacklog(to, "network");
    this.kickRedos(who);
  }

  /** How long after the network is back a waiting re-run starts: a message from the owner that came with it goes first. */
  private redoSettleMs(): number {
    return this.deps.redoDelays?.settle ?? 20_000;
  }

  /** How long after a failure while the network was fine (the model's own) a re-run is tried. */
  private redoRetryMs(): number {
    return this.deps.redoDelays?.retry ?? 5 * 60_000;
  }

  /** How long a re-run the host took may take to come before it is given up. */
  private redoWatchMs(): number {
    return this.deps.redoDelays?.watch ?? REDO_WATCH_MS;
  }

  /** When a re-run waiting while there is no network looks again: at its time's end, at most REDO_RECHECK_MS on. */
  private redoRecheckMs(until: number): number {
    return Math.max(0, Math.min(until - this.now(), this.deps.redoDelays?.recheck ?? REDO_RECHECK_MS));
  }

  /**
   * Every kept 「任务」 not settled yet, whenever WeChat answers after a drop (so also at the first answer
   * after a start, in a new instance): a re-run waiting is planned, or given up (its one line) once its time
   * is up. A re-run the host was asked for by an instance that is gone (DSH restarted, the listener started
   * again) is watched as if asked for here: its turn settles it if it comes, else its one line after a while.
   * A task handed to a turn of an instance that is gone is taken back (takeBack): nobody else would settle it.
   */
  private kickRedos(who: readonly string[]): void {
    const now = this.now();
    for (const to of who) {
      let tasks: TaskEntry[];
      try {
        tasks = this.keptItems(to).filter((item): item is TaskEntry => item.kind === "task");
      } catch {
        continue;
      }
      for (const found of tasks) {
        let task: TaskEntry | undefined = found;
        if (task.handed !== undefined) {
          if (this.handedHere.has(task.id)) continue; // a turn of this bridge is doing it
          task = this.takeBack(to, task);
          if (task === undefined) continue;
        }
        if (task.redo === undefined) continue;
        if (task.redo.state === "running") {
          // Started in time; it ends with its turn, or with its watch (never planned here if another instance asked).
          if (!this.redoTimers.has(task.id)) this.planRedo(to, task.id, this.redoWatchMs(), "watch");
        } else if (Date.parse(task.redo.until) <= now) {
          this.finalizeTask(to, task.id);
        } else {
          this.planRedo(to, task.id, this.redoSettleMs());
        }
      }
    }
  }

  /**
   * A 「任务」 handed to a turn of an instance that is gone (handOverTasks): whether that turn did it is not
   * known here, so it is undone again, waiting for its re-run while there is time (kickRedos then plans or
   * ends it), else a plain line for the next digest. Returns it as it is now (undefined when it could not be written).
   */
  private takeBack(to: string, task: TaskEntry): TaskEntry | undefined {
    const { handed: _handed, ...rest } = task;
    const back: TaskEntry = rest.redo === undefined ? { ...rest, why: rest.why ?? "other" } : { ...rest, redo: { ...rest.redo, state: "waiting" } };
    if (!this.updateTask(to, task.id, () => back)) return undefined;
    logger.info(`redo: 「${task.title}」 was handed to a turn of an earlier instance; taken back`);
    return back;
  }

  /**
   * Plan the next step of a quiet re-run (RedoTimerKind). One step at a time per task: a planned `run` or
   * `watch` stays as it is; a `recheck` gives way to either.
   */
  private planRedo(to: string, id: string, delayMs: number, kind: RedoTimerKind = "run"): void {
    if (this.disposed) return;
    const planned = this.redoTimers.get(id);
    if (planned !== undefined) {
      if (planned.kind !== "recheck" || kind === "recheck") return;
      clearTimeout(planned.timer);
    }
    const timer = setTimeout(() => {
      this.redoTimers.delete(id);
      void this.runRedo(to, id).catch((err: unknown) => logger.error(`redo: ${String(err)}`));
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.redoTimers.set(id, { timer, kind });
  }

  private clearRedo(id: string): void {
    const planned = this.redoTimers.get(id);
    if (planned !== undefined) clearTimeout(planned.timer);
    this.redoTimers.delete(id);
  }

  /**
   * Run a failed 「任务」 once more (audit B2): the host delivers it to the
   * session again (`schedule.run`, its next time unmoved) and its turn is an
   * ordinary 「任务」 turn, quiet as ever. If that turn fails before the bot
   * says anything, fallBack sends its one line; if it ends well, the owner has
   * only had the result (settleScheduledTasks).
   */
  private async runRedo(to: string, id: string): Promise<void> {
    if (this.disposed) return;
    const item = this.findTask(to, (t) => t.id === id);
    if (item?.redo === undefined || item.handed !== undefined) return;
    const busy = this.worker !== null || this.queue.length > 0 || this.ctx.agents.get(this.sessionId)?.status === "running";
    if (item.redo.state === "running") {
      // The host took the re-run a while ago and no turn has settled it since: it never came. Its one line now.
      if (busy) this.planRedo(to, id, this.redoSettleMs());
      else this.finalizeTask(to, id);
      return;
    }
    const now = this.now();
    if (Date.parse(item.redo.until) <= now) {
      this.finalizeTask(to, id);
      return;
    }
    // No network yet: the first answer from WeChat plans it again (onNetworkBack); meanwhile it looks
    // now and then whether its time is up, so its line is ready then, whatever the network does.
    if (this.net.down) {
      this.planRedo(to, id, this.redoRecheckMs(Date.parse(item.redo.until)), "recheck");
      return;
    }
    // The owner's message is being answered: that turn takes the job (handOverTasks), or it runs after it.
    if (busy) {
      this.planRedo(to, id, this.redoSettleMs());
      return;
    }
    const schedule = this.deps.schedule?.();
    if (item.scheduleId === undefined || schedule?.runTask === undefined) {
      this.finalizeTask(to, id);
      return;
    }
    if (!this.updateTask(to, id, (t) => ({ ...t, redo: { ...t.redo!, state: "running" } }))) return;
    const late = Math.max(1, Math.round((now - Date.parse(item.at)) / 60_000));
    // Before the host delivers it, so the re-run's turn has it; by its schedule_id, not as "the next one":
    // another turn (the owner's message) may read it first, and the host may refuse.
    const sid = JSON.stringify(item.scheduleId);
    this.noteSession(`[补做] 原定 ${whenLabel(new Date(item.at), new Date(now))} 的定时任务「${item.title}」当时没做成（${item.reason}），`
      + `插件现在让它再跑一次（晚了 ${late} 分钟）：schedule_id 为 ${sid} 的那条定时消息到了就是它。照常做、照常发结果，开头可以带半句说明晚了；不用提「没做成」。`);
    let taken = false;
    try {
      taken = await schedule.runTask(item.scheduleId);
    } catch (err) {
      logger.warn(`redo: the host did not run 「${item.title}」 again: ${String(err).slice(0, 160)}`);
    }
    if (!taken) {
      this.noteSession(`[补做] 撤回上面那条：schedule_id 为 ${sid} 的定时任务这次没能再跑（宿主没有接），不会再来；之后到的定时消息照常处理，不是补做。`);
      this.finalizeTask(to, id);
      return;
    }
    logger.info(`redo: 「${item.title}」 (due ${item.at}) delivered to the session again`);
    this.planRedo(to, id, this.redoWatchMs(), "watch");
  }

  /**
   * No (more) re-run for a kept 「任务」: its one line goes to the owner now, or
   * stays kept as that line (in the next digest).
   */
  private finalizeTask(to: string, id: string): void {
    this.clearRedo(id);
    this.sendChain = this.sendChain.then(async () => {
      try {
        const item = this.findTask(to, (t) => t.id === id);
        if (item === undefined || this.disposed) return;
        const info = await this.lookupTask(item.scheduleId);
        const { redo: _redo, handed: _handed, id: _id, ...rest } = item;
        const final: TaskItem = { ...rest, kind: "task", ...(info?.next === undefined ? {} : { next: info.next }) };
        const now = new Date(this.now());
        const line = taskFailedLine(final, now);
        const head = `${whenLabel(new Date(final.at), now)} 的定时任务「${final.title}」没做成（${final.reason}）`;
        try {
          await withOrigin("schedule", () => this.sendText(to, line));
          this.typing.noteDelivered(to);
          this.forget(to, [id]);
          this.noteNetUp();
          this.noteSession(`[提醒兜底] ${head}，补做的机会也过了，插件已经告诉对方一句：「${line}」对方回「补做」的话，照那条定时任务再做一次。`);
        } catch (err) {
          const why = keepWhy(err);
          this.noteSendFailure(err);
          // Refused as such, it would fail the same way every time: not kept.
          const kept = !refusedMessage(err) && this.updateTask(to, id, () => ({ ...final, id, why }));
          if (kept) noteDeferred(to, { kind: "text", text: line, origin: "schedule" });
          else this.forget(to, [id]);
          this.noteSession(kept
            ? `[提醒兜底] ${head}。插件想告诉对方一句「${line}」，但发不出去，已经存着，${laterPhrase(why)}；对方回「补做」的话，照那条定时任务再做一次。`
            : `[提醒兜底] ${head}。插件想告诉对方一句「${line}」，但发不出去，也没能存下来。`);
        }
      } catch (err) {
        logger.error(`redo: giving up on a task failed: ${String(err)}`);
      }
    });
  }

  /** Forget what is kept about task `scheduleId` for `to`, except what a turn is doing now (handed, or its re-run running). */
  private dropOlderTasks(to: string, scheduleId: string): void {
    let older: TaskEntry[];
    try {
      older = this.keptItems(to).filter((item): item is TaskEntry => item.kind === "task" && item.scheduleId === scheduleId
        && item.handed === undefined && item.redo?.state !== "running");
    } catch {
      return;
    }
    for (const task of older) this.clearRedo(task.id);
    this.forget(to, older.map((task) => task.id));
  }

  /** A kept 「任务」 of `to` that matches (undefined when none, or the backlog cannot be read). */
  private findTask(to: string, match: (task: TaskEntry) => boolean): TaskEntry | undefined {
    try {
      return this.keptItems(to).find((item): item is TaskEntry => item.kind === "task" && match(item));
    } catch {
      return undefined;
    }
  }

  private updateTask(to: string, id: string, change: (task: TaskEntry) => TaskEntry): boolean {
    try {
      return this.backlog.update(to, id, (item) => (item.kind === "task" ? change(item) : item));
    } catch (err) {
      logger.warn(`backlog: could not update a kept task for ${to}: ${String(err)}`);
      return false;
    }
  }

  /**
   * The owner wrote while 「任务」 were still waiting for their quiet re-run: the
   * turn answering them does them (audit B2), told so in a note without the steps,
   * which are in its history (or, if the scheduled message never got there, in the
   * note). They are in no digest meanwhile. Returns their ids for settleHanded.
   *
   * Only what the re-run may still do: within its time (two hours after it was
   * due, before its next run), for a reason that passes, nothing done yet (what
   * `redo` stands for). A task past that, a used-up quota, a half-done turn, a line
   * still unsent from days ago: its one line goes with the digest after this reply
   * and the owner decides (「补做」). (A first version handed every undone task to
   * that turn and withdrew the line once it ended well, whether or not it did them.)
   */
  private handOverTasks(to: string): string[] {
    let tasks: TaskEntry[];
    try {
      tasks = this.keptItems(to).filter((item): item is TaskEntry => item.kind === "task" && item.handed === undefined && item.redo?.state === "waiting");
    } catch {
      return [];
    }
    if (tasks.length === 0) return [];
    const now = new Date(this.now());
    const at = now.toISOString();
    const inTime = (task: TaskEntry): boolean => Date.parse(task.redo!.until) > now.getTime() && task.started !== true;
    // Its time is up (the plan that would end it has not run yet): its line goes after this reply.
    for (const task of tasks) if (!inTime(task)) this.toLine(to, task.id, "other");
    const handed = tasks.filter(inTime).filter((task) => this.updateTask(to, task.id, (t) => ({ ...t, handed: at })));
    if (handed.length === 0) return [];
    for (const task of handed) {
      this.clearRedo(task.id);
      this.handedHere.add(task.id);
    }
    const lines = handed.map((task) => {
      const where = task.inHistory === false && task.prompt !== undefined
        ? `任务原文：${task.prompt}`
        : `任务内容在之前那条定时消息里${task.scheduleId === undefined ? "" : `（schedule_id ${JSON.stringify(task.scheduleId)}）`}`;
      const care = task.started === true ? "上一轮做到一半断了，先看看已经做了哪些，别重复写笔记、设闹钟；" : "";
      return `· ${whenLabel(new Date(task.at), now)} 的「${task.title}」（${task.reason}）：${care}${where}`;
    });
    this.noteSession(`[补做] 对方发来了消息。还有 ${handed.length} 件定时任务当时没做成、现在还来得及，回复对方时顺带把它们补做了，`
      + `结果照常发给对方（插件不会再说「没做成」）：\n${lines.join("\n")}`);
    logger.info(`redo: ${handed.length} undone 「任务」 handed to the turn answering ${to}`);
    return handed.map((task) => task.id);
  }

  /**
   * After the turn the undone 「任务」 were handed to (`done`: how the turn that
   * read the owner's message ended, answeredEnd): done, so their "not done" lines
   * are withdrawn; failed or stopped, and their lines go with the next digest,
   * with no further re-run. Unknown (that turn never ended here) while this bridge
   * is going away: left handed for the next instance, which takes them back (kickRedos).
   */
  private settleHanded(to: string, ids: readonly string[], done: boolean | undefined): void {
    if (ids.length === 0) return;
    for (const id of ids) this.handedHere.delete(id);
    if (done === undefined && this.disposed) {
      logger.info(`redo: ${ids.length} undone 「任务」 handed to a turn that did not end here; left to the next instance`);
      return;
    }
    if (done === true) {
      this.forget(to, ids);
      logger.info(`redo: ${ids.length} undone 「任务」 done in the reply to ${to}; their lines are withdrawn`);
      return;
    }
    // Its line goes with the next digest (after this answer, or once the network is back), never with WeChat's window sentence.
    const why: KeepWhy = this.netTrouble() ? "offline" : "other";
    for (const id of ids) this.toLine(to, id, why);
  }

  /**
   * A 「任务」 with no re-run left: kept as its one line (with `why` unless it has one), for the next
   * digest; the desktop pet shows the line now, as for any kept line.
   */
  private toLine(to: string, id: string, why: KeepWhy): void {
    this.clearRedo(id);
    const task = this.findTask(to, (t) => t.id === id);
    if (task === undefined) return;
    const { redo: _redo, handed: _handed, ...rest } = task;
    const line: TaskEntry = { ...rest, why: rest.why ?? why };
    if (this.updateTask(to, id, () => line)) noteDeferred(to, { kind: "text", text: taskFailedLine(line, new Date(this.now())), origin: "schedule" });
  }

  /**
   * After a turn that took in scheduled 「任务」: one that did not fail before
   * saying anything did its job (or the owner heard from it), so every kept line
   * about those tasks goes, a waiting or running re-run and a "not done" still
   * unsent alike: a later run that worked makes the old failure moot.
   */
  private settleScheduledTasks(ids: readonly string[], failedIds: ReadonlySet<string>): void {
    const owner = this.deps.getAccount()?.userId;
    const done = new Set(ids.filter((id) => !failedIds.has(id)));
    if (!owner || done.size === 0) return;
    let gone: TaskEntry[];
    try {
      gone = this.keptItems(owner).filter((item): item is TaskEntry => item.kind === "task" && item.handed === undefined
        && item.scheduleId !== undefined && done.has(item.scheduleId));
    } catch {
      return;
    }
    if (gone.length === 0) return;
    for (const task of gone) this.clearRedo(task.id);
    this.forget(owner, gone.map((task) => task.id));
    logger.info(`redo: ${gone.length} kept 「任务」 line(s) withdrawn: the task's turn ran fine`);
  }

  /**
   * Keep what did not go out now (see backlog.ts), with why (`item.why`).
   * Returns the kept item, or undefined when it could not be written: then
   * nobody is told it was kept (audit A6). A message the bot sent on its own
   * (`origin`) is also recorded right away (delivery-tap.ts noteDeferred): the
   * desktop pet shows it now, the phone gets it in the digest.
   */
  private keep(to: string, item: NewBacklogItem, origin?: Origin): BacklogItem | undefined {
    let kept: BacklogItem;
    try {
      kept = this.backlog.add(to, item);
    } catch (err) {
      logger.error(`backlog: could not keep a ${item.kind} for ${to}: ${String(err)}`);
      return undefined;
    }
    const until = item.kind === "task" && item.redo !== undefined ? "for its quiet re-run"
      : waitsForUser(item.why) ? "until they write again" : "until the network is back";
    logger.info(`backlog: kept a ${item.kind} for ${to} (${item.why ?? (item.kind === "task" ? "not sent yet" : "window")}) ${until}`);
    if (origin === undefined) return kept;
    if (item.kind === "text") noteDeferred(to, { kind: "text", text: item.text, origin });
    else if (item.kind === "file") noteDeferred(to, { kind: "file", path: item.path, ...(item.caption === undefined ? {} : { caption: item.caption }), origin });
    else if (item.kind === "task" && item.redo === undefined) noteDeferred(to, { kind: "text", text: taskFailedLine(item, new Date(this.now())), origin });
    return kept;
  }

  /**
   * Send what did not go out earlier: one digest in time order (on the
   * outbound chain, so it lands after a reply), then any files. One delivery at
   * a time. `reply`: `to` has written again and the bot has answered, so what
   * waited for that goes too; `network`: the network is back, so only what was
   * kept for want of it (backlog.ts waitsForUser).
   */
  private deliverBacklog(to: string, trigger: "reply" | "network" = "reply"): void {
    if (this.disposed || this.delivering.has(to)) return;
    let all: BacklogItem[];
    try {
      all = this.keptItems(to);
    } catch (err) {
      logger.warn(`backlog: unreadable for ${to}: ${String(err)}`);
      return;
    }
    // What waited for them goes only if they wrote since it was kept: before
    // that, WeChat's window is still shut and the digest would just fail again.
    // A 「任务」 waiting for its re-run is not news yet.
    const wrote = this.lastInbound.get(to) ?? 0;
    const items = all.filter((item) => {
      if (item.kind === "task" && !inDigest(item)) return false;
      if (!waitsForUser(item.why)) return true;
      return trigger === "reply" && Date.parse(item.keptAt ?? item.at) <= wrote;
    });
    if (items.length === 0) return;
    if (trigger === "network") {
      if (this.now() - (this.networkFlushAt.get(to) ?? Number.NEGATIVE_INFINITY) < NETWORK_FLUSH_GAP_MS) {
        // Held back, not dropped: the first answer from WeChat after the gap sends it (releaseHeldFlushes),
        // so a link that drops twice within half a minute does not leave it waiting for the owner.
        this.flushHeld.add(to);
        return;
      }
      this.flushHeld.delete(to);
      this.networkFlushAt.set(to, this.now());
      logger.info(`backlog: the network is back; sending ${items.length} item(s) kept for ${to} meanwhile`);
    }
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

  /**
   * The digest, part by part; each part's items are settled once it is out. A part that fails for what
   * may be one entry's own fault (WeChat refused it, send-outcome.ts mayBeThisMessage) goes again entry
   * by entry, so that entry holds up nothing kept after it. Such failures, and sends that broke midway,
   * count against the entry (countAttempts). `complete`: nothing failed for a reason that holds for every
   * entry (no network, WeChat's window): only then may the files follow.
   */
  private async sendDigest(to: string, items: readonly BacklogItem[]): Promise<{ delivered: BacklogItem[]; complete: boolean }> {
    const byId = new Map(items.map((item) => [item.id, item]));
    const delivered: BacklogItem[] = [];
    const opts = { fileExists: (p: string) => existsSync(p), now: new Date(this.now()) };
    /** One message of the digest, its items settled once it is out; the error when it is not. */
    const deliver = async (chunk: { text: string; ids: string[] }): Promise<{ err: unknown } | undefined> => {
      try {
        await withOrigin("backlog", () => this.sendText(to, chunk.text));
      } catch (err) {
        return { err };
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
      return undefined;
    };
    /** A failure that holds for every entry: stop, and try again when the network next comes back or after their next message. */
    const stop = async (err: unknown, tried: readonly BacklogItem[]): Promise<{ delivered: BacklogItem[]; complete: boolean }> => {
      // Never re-armed from here (noteSendFailure), or a digest that keeps failing would go out again on every poll.
      if (keepWhy(err) === "offline") noteNetTrouble(this.now());
      if (keepWhy(err) === "unsure") await this.countAttempts(to, tried, err);
      logger.warn(`backlog: digest for ${to} not delivered (${String(err)}); keeping the rest for next time`);
      return { delivered, complete: false };
    };
    for (const chunk of digestChunks(items, opts)) {
      const failed = await deliver(chunk);
      if (failed === undefined) continue;
      const carried = chunk.ids.map((id) => byId.get(id)!);
      if (!mayBeThisMessage(failed.err)) return stop(failed.err, carried);
      if (carried.length > 1) logger.warn(`backlog: WeChat refused part of the digest for ${to} (${String(failed.err).slice(0, 120)}); sending its entries one by one`);
      for (const item of carried) {
        // A part of one entry has already been tried just now.
        const again = carried.length === 1 ? failed : await deliver(digestChunks([item], opts)[0]);
        if (again === undefined) continue;
        if (!mayBeThisMessage(again.err)) return stop(again.err, [item]);
        await this.countAttempts(to, [item], again.err);
      }
    }
    return { delivered, complete: true };
  }

  /**
   * One more delivery of these kept items failed for what may be their own fault (WeChat refused them,
   * the send broke midway): counted; one that reaches SEND_ATTEMPTS (FILE_ATTEMPTS for a file) is given
   * up with one line to the owner, which never quotes it, and a note to the bot, which does, briefly.
   */
  private async countAttempts(to: string, items: readonly BacklogItem[], err: unknown): Promise<void> {
    for (const item of items) {
      let attempts: number;
      try {
        attempts = this.backlog.bumpAttempts(to, item.id);
      } catch {
        attempts = Number.POSITIVE_INFINITY; // cannot be counted: given up rather than tried for ever
      }
      const limit = item.kind === "file" ? FILE_ATTEMPTS : SEND_ATTEMPTS;
      if (attempts < limit) continue;
      this.forget(to, [item.id]);
      const what = item.kind === "file" ? fileLabel(item.path)
        : item.kind === "notice" ? `有一条 ${item.source} 的通知` : item.kind === "task" ? "有一条定时任务没做成的消息" : "有一条消息";
      const line = `〔${dueStamp(new Date(item.at))}〕${what}补发了 ${limit} 次都没发出去，没能补发。`;
      const words = item.kind === "text" ? item.text : item.kind === "notice" ? item.summary : item.kind === "task" ? `定时任务「${item.title}」` : item.path;
      logger.warn(`backlog: gave up a kept ${item.kind} for ${to} after ${limit} tries: ${String(err).slice(0, 160)}`);
      try {
        await withOrigin("backlog", () => this.sendText(to, line));
      } catch (sendErr) {
        logger.warn(`backlog: could not tell ${to} that a kept ${item.kind} was given up: ${String(sendErr).slice(0, 160)}`);
      }
      this.noteSession(`[补发] ${line}（是这条：${oneSentence(words, 40)}；${sendFailure(err).reason}。）要紧的话，换个说法再发一次。`);
    }
  }

  /** Files a digest said would follow; give up with one line after FILE_ATTEMPTS. */
  private async sendKeptFiles(to: string, items: readonly BacklogItem[]): Promise<void> {
    const sentFiles: BacklogItem[] = [];
    for (const item of items) {
      if (this.disposed) break;
      if (item.kind !== "file" || !existsSync(item.path)) continue;
      const sent: FileUploadResult = this.deps.sendFile === undefined
        ? { ok: false, windowClosed: false, permanent: true, message: "no file sender" }
        : await withOrigin("backlog", () => this.deps.sendFile!(to, { path: item.path, caption: item.caption, original: item.original }))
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
      const why = !sent.permanent ? `补发了 ${FILE_ATTEMPTS} 次都没发出去`
        : sent.message.startsWith("发送失败") ? "微信不收（发送时被拒）" : "超过了微信能收的大小";
      const line = `〔${dueStamp(new Date(item.at))}〕${fileLabel(item.path)} ${why}，没能补发。`;
      try {
        await withOrigin("backlog", () => this.sendText(to, line));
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

  /**
   * Drop delivered (or hopeless) items from the backlog. When the file cannot be written (a full disk, no
   * permission), this bridge still never sends them again (keptItems): sent twice would be worse.
   */
  private forget(to: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    try {
      this.backlog.remove(to, ids);
    } catch (err) {
      for (const id of ids) this.settledIds.add(id);
      logger.error(`backlog: could not clear ${ids.length} item(s) for ${to}: ${String(err)}; not sent again while this runs`);
    }
  }

  /** What is kept for `to`, less what this bridge settled but could not clear (forget). Throws when the backlog cannot be read. */
  private keptItems(to: string): BacklogItem[] {
    const all = this.backlog.peek(to);
    return this.settledIds.size === 0 ? all : all.filter((item) => !this.settledIds.has(item.id));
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

  // ------------------------------------------- replies that feel quick (audit B1, C6, quick-reply.ts)

  /**
   * B1: the person has waited NUDGE_AFTER_MS with nothing said to them while the bot works: a note into
   * the running turn's next step to say one line first. Its id, to take it back when a reply gets there first.
   */
  private nudgeToSayFirst(): string | undefined {
    if (this.disposed) return undefined;
    const live = this.ctx.agents.get(this.sessionId);
    if (live?.status !== "running") return undefined;
    const note = wechatUserMessage([{ type: "text", text: NUDGE_NOTE }]);
    try {
      live.inject(note);
    } catch (err) {
      logger.warn(`quick-reply: could not nudge the bot to say a line first: ${String(err).slice(0, 160)}`);
      return undefined;
    }
    logger.info(`quick-reply: ${this.watch.waiting ?? "someone"} has waited with nothing said while the bot works; it is asked to say a line first`);
    this.lastNudge = note.id;
    return note.id;
  }

  /** A note the bot has not read yet, taken back out of its inbox (a reply got there first, or the round ended). */
  private withdrawNote(id: string): void {
    try {
      if (this.ctx.agents.get(this.sessionId)?.inbox.remove(id as never) === true) logger.debug(`quick-reply: note ${id} taken back unread`);
    } catch { /* read already, or the agent is gone */ }
  }

  /** C6: the round's first step has produced nothing for SLOW_LINE_AFTER_MS: the plugin says so, once a round. */
  private sayModelSlow(to: string): void {
    if (this.disposed) return;
    logger.info(`quick-reply: the model has produced nothing for ${to} yet; telling them it is slow`);
    this.sendTextTo(to, SLOW_LINE, { uncapped: true, transient: true, aside: true });
  }

  /** The model's stream (any agent): this session's first text or tool call is the round's output (C6). */
  private onStreamFrame(args: unknown): void {
    const { frame, agent } = (args ?? {}) as { frame?: { type?: unknown; chunk?: { type?: unknown; text?: unknown } }; agent?: { id?: unknown } };
    if (frame?.type !== "chunk") return;
    const chunk = frame.chunk;
    // Reasoning is not output: the person sees nothing of it. Nor is an empty first delta.
    const output = chunk?.type === "tool-call-delta" || (chunk?.type === "text-delta" && typeof chunk.text === "string" && chunk.text.trim() !== "");
    if (!output || agent?.id !== this.sessionId) return;
    this.watch.produced();
  }

  /**
   * A message went into this session's inbox from outside the bridge (a reminder, the web UI, the pet, a
   * background job's notice): an idle compaction under way gives way to it (B6), as it does to a WeChat
   * message (enqueueMessage). The bridge's own notes wake nothing and are left out.
   *
   * A background job's notice (G3 review) is the owner's: only their rounds start jobs. One for a job of a
   * round they stopped with 「停」 never reaches the bot. One that comes while a round for someone else runs
   * (the host puts it into that round's next step) is taken out at once, before any step can read it: that
   * round would hand the owner's output to them and report it to them. It goes in once that round is over,
   * a turn of the owner's.
   */
  private onInboxInserted(args: unknown): void {
    const { message, agent } = (args ?? {}) as { message?: UserMessage; agent?: { id?: unknown } };
    if (agent?.id !== this.sessionId) return;
    const kind = (message?.source as { kind?: unknown } | undefined)?.kind;
    if (kind === "plugin:wechat-clawbot") return;
    if (message !== undefined && kind === "tool-jobs" && !this.disposed) {
      const job = jobOfNotice(message);
      if (job !== undefined && this.stoppedJobs.has(job)) {
        logger.info(`stopRound: the notice of job ${job}, started by a round that was stopped, is dropped`);
        this.takeOut(message.id);
        return;
      }
      const live = this.ctx.agents.get(this.sessionId);
      if (live?.status === "running" && this.round()?.kind === "guest" && live.inbox.nextStep.some((m) => m.id === message.id)) {
        logger.info(`round: the owner's background job${job === undefined ? "" : ` ${job}`} finished during someone else's round; its notice waits for that round's end`);
        this.heldNotices.push(message);
        this.takeOut(message.id);
        return;
      }
    }
    this.idleCompact.noteActivity();
  }

  /** Take a message out of the agent's inbox now (before a step can read it), else right after the event that put it in. */
  private takeOut(id: string): void {
    const live = this.ctx.agents.get(this.sessionId);
    try {
      if (live !== undefined) {
        live.inbox.remove(id as never);
        return;
      }
    } catch { /* inside an event that refuses a change: below */ }
    setTimeout(() => {
      try {
        this.ctx.agents.get(this.sessionId)?.inbox.remove(id as never);
      } catch { /* read already, or the agent is gone */ }
    }, 0).unref?.();
  }

  /**
   * The owner's job notices held back from someone else's round (onInboxInserted) go in once that round's turn
   * has ended: each a turn of its own, after whatever the host has queued, so it is the owner's (noteRoundMessage).
   */
  private releaseHeldNotices(): void {
    if (this.heldNotices.length === 0) return;
    setTimeout(() => {
      if (this.disposed || this.heldNotices.length === 0) return;
      const live = this.ctx.agents.get(this.sessionId);
      if (live === undefined) return;
      for (const notice of this.heldNotices.splice(0)) {
        try {
          live.followup(notice);
          logger.info("round: a background job's notice held back from someone else's round goes in now, for the owner");
        } catch (err) {
          logger.warn(`round: could not put a held job notice back: ${String(err).slice(0, 160)}`);
        }
      }
    }, 0).unref?.();
  }

  /** Their 「[停下]」 note, while it is still news: said within STOP_NOTE_TTL_MS, nothing of theirs run since (G3 review). */
  private stopNoteFor(sender: string): string | undefined {
    return this.freshStopNote(sender)?.text;
  }

  /** Their stop note itself while it is still news (stopNoteFor); a stale one is dropped. */
  private freshStopNote(sender: string): StopNote | undefined {
    const note = this.stopNotes.get(sender);
    if (note === undefined) return undefined;
    if (this.now() - note.at > STOP_NOTE_TTL_MS) {
      this.stopNotes.delete(sender);
      return undefined;
    }
    return note;
  }

  /**
   * A message that is only a stop word (quick-reply.ts isStopWord; audit C6): stop what is under way for
   * `sender`, answer STOPPED_LINE, and tell the bot with whatever comes next. The owner stops any round but
   * one for someone else (theirs, a reminder's or a 「任务」's, one from the web UI or the pet); someone else
   * stops only their own. What they wrote before it and the bot has not read goes too: that is what they
   * want stopped; so does the batch the worker holds for them while the session opens or someone else's
   * round ends (GC review). False when nothing of theirs was under way: the word then goes to the bot as a
   * message; but a second stop word right after one (its note not read yet) is swallowed (G3 review).
   *
   * What the round handed on goes with it where it can (G3 review): background commands it started are
   * killed, and their notices never reach the bot. What cannot be called back (a task it dispatched, a
   * message it relayed, a file still uploading) is said in the same line. A reminder or a 「任务」 the round
   * owed is not lost: its end sends the reminder as it was set, or the task's one line (STOPPED_BY_OWNER).
   *
   * Another 「停」 while that note is news (G3 recheck): while what the first stopped is still ending (two in one
   * WeChat batch), or within STOP_BURST_MS of it (a double tap: two batches, the round over by the second;
   * GC review), it is swallowed, the first answer stands; later, with nothing of theirs under way and the bot
   * not answering anyone else, it gets NOTHING_RUNNING_LINE, once. Neither goes to the bot as a message.
   *
   * `takenBack`: their messages the router took back on the way here, a photo still downloading, say
   * (inbound.ts handleAtOnce; G4 review). They count as dropped: the stop answers for them too.
   */
  stopRound(sender: string, takenBack = 0): boolean {
    if (this.disposed) return false;
    const guest = this.isGuest(sender);
    // Their messages still waiting in the bridge's queue for a turn of their own (and those the router took back).
    let dropped = Number.isInteger(takenBack) && takenBack > 0 ? takenBack : 0;
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i].sender === sender && this.queue[i].desktop !== true) {
        this.queue.splice(i, 1);
        dropped += 1;
      }
    }
    // …and their batch the worker has taken off the queue but not handed over yet (GC review): drainQueue
    // drops it once the session is open or the other round over, and says nothing if the session never opens.
    const held = this.heldBatch;
    if (held !== undefined && held.sender === sender && !held.withdrawn) {
      held.withdrawn = true;
      dropped += held.count;
      if (this.typing.activeFor === sender) this.typing.stop();
    }
    const live = this.ctx.agents.get(this.sessionId);
    const round = this.round();
    const ours = guest ? round?.kind === "guest" && round.who === sender : round?.kind !== "guest";
    // The worker on their message: running, or held by maintenance (a compaction) before it runs.
    const workerOnTheirs = this.worker !== null && this.currentSender === sender;
    const running = live !== undefined && live.status === "running" && ours;
    const before = this.freshStopNote(sender);
    if (!running && !workerOnTheirs && dropped === 0) {
      if (before === undefined) return false;
      // 「停」 again after a stop, nothing of theirs under way: not a message either. Said once (G3 recheck): a
      // second 「停」 swallowed in silence reads as a bot that did not hear it. But not right after the stop
      // (GC review): that is the same 「停」 tapped twice. Nor while the bot answers someone else: something is
      // under way then, only not theirs.
      const burst = this.now() - before.at < STOP_BURST_MS;
      const others = live?.status === "running";
      if (before.settled && before.idleSaid !== true && !burst && !others) {
        before.idleSaid = true;
        logger.info(`stopRound: ${sender} said stop again; nothing of theirs is under way, told so`);
        this.sendTextTo(sender, NOTHING_RUNNING_LINE, { uncapped: true, transient: true, aside: true });
      } else {
        const why = !before.settled || before.idleSaid === true ? "already stopped"
          : burst ? "right after the stop, taken as the same one" : "the bot is answering someone else";
        logger.info(`stopRound: ${sender} said stop again; ${why}, nothing more to do`);
      }
      return true;
    }
    // Their messages in the agent's inbox, the turn's own among them, are taken out unread.
    const ids = new Set<string>(this.inboxIds.get(sender) ?? []);
    // The round their last 「停」 stopped is still ending (cancelled, not yet over: two 「停」 in one WeChat batch),
    // and nothing of theirs came since: the first 「好，停下了。」 stands (G3 recheck).
    const stillStopping = (running && this.stopTurn !== undefined && this.stopTurn === this.hostTurn)
      || (before !== undefined && !before.settled);
    if (stillStopping && dropped === 0 && ids.size === 0) {
      logger.info(`stopRound: ${sender} said stop again while the round is still stopping; the first answer stands`);
      return true;
    }
    if (workerOnTheirs && this.turnMessage !== undefined) ids.add(this.turnMessage.id);
    for (const id of ids) {
      this.inboxTasks.delete(id);
      try {
        live?.inbox.remove(id as never);
      } catch { /* read already */ }
    }
    this.inboxIds.delete(sender);
    this.steeredIntoOtherTurn.delete(sender);
    const stopping = live !== undefined && (running || workerOnTheirs);
    const handed = running ? this.stopHandoffs(sender) : undefined;
    // Their next message tells the bot (enqueueMessage): a note now could ride into someone else's round.
    const note: StopNote = { text: stopping ? stoppedNote(handed) : STOPPED_QUEUED_NOTE, at: this.now(), settled: !stopping };
    this.stopNotes.set(sender, note);
    logger.info(`stopRound: ${sender} said stop; ${stopping ? "stopping the round under way" : "nothing was running"}${dropped > 0 ? `, ${dropped} queued message(s) dropped` : ""}`);
    if (stopping) {
      // Its end sends what its reminders owed (turn/end).
      if (running) this.stopTurn = this.hostTurn;
      const nudge = this.lastNudge;
      // No slow line after 「好，停下了」.
      this.watch.end();
      try {
        // As the web UI's stop does: the turn ends at once, the inbox stays (others' messages, reminders).
        live.cancel({ kind: "user" } as never, { keepInbox: true });
      } catch (err) {
        logger.warn(`stopRound: cancel failed: ${String(err).slice(0, 160)}`);
        // Nothing is ending: another 「停」 tries again instead of being taken for this one.
        if (this.stopTurn === this.hostTurn) this.stopTurn = undefined;
        note.settled = true;
      }
      const settled = (): void => { note.settled = true; };
      void Promise.resolve(live.whenIdle()).then(() => { settled(); this.afterStop(live, ids, nudge); }, settled);
    }
    this.sendTextTo(sender, stopping ? stoppedLine(handed) : STOPPED_LINE, { uncapped: true, transient: true, aside: true });
    return true;
  }

  /**
   * What the round being stopped handed on (G3 review). Background commands it started (DSH runs them as jobs
   * of this session) are killed; waiting on each settles it as collected, so the host sends the bot no notice
   * of it, and any that comes all the same is dropped (stoppedJobs). What goes on is returned for the line.
   */
  private stopHandoffs(sender: string): StopHandoffs {
    const since = this.turnStartedAt;
    const now = Date.now();
    for (const [id, at] of this.stoppedJobs) if (now - at > 3_600_000) this.stoppedJobs.delete(id);
    let jobsLeft = 0;
    const jobs = this.ctx.get("jobs" as never) as JobsLike | undefined;
    try {
      for (const job of jobs?.list(String(this.sessionId)) ?? []) {
        if (job.owner !== String(this.sessionId) || typeof job.startedAt !== "number" || job.startedAt < since) continue;
        this.stoppedJobs.set(job.id, now);
        if (job.status !== "running" && job.status !== "stopping") continue;
        try {
          jobs!.kill(job.id, String(this.sessionId), "stopped on WeChat (停)");
          void Promise.resolve(jobs!.wait?.(job.id, 60_000, String(this.sessionId))).catch(() => undefined);
          logger.info(`stopRound: background job ${job.id} (${String(job.label ?? "").slice(0, 60)}) stopped with the round`);
        } catch (err) {
          jobsLeft += 1;
          logger.warn(`stopRound: could not stop background job ${job.id}: ${String(err).slice(0, 160)}`);
        }
      }
    } catch (err) {
      logger.warn(`stopRound: could not list the background jobs: ${String(err).slice(0, 160)}`);
    }
    let tasks: number[] = [];
    if (!this.isGuest(sender)) {
      try {
        tasks = taskTable().list()
          .filter((t) => t.source === undefined && t.createdAt >= since && (t.status === "running" || t.status === "question"))
          .map((t) => t.id);
      } catch (err) {
        logger.warn(`stopRound: could not read the task table: ${String(err).slice(0, 160)}`);
      }
    }
    const relayed = [...RELAY_TOOLS].some((name) => this.turnTools.has(name));
    const files = [...this.uploads.values()].filter((u) => u.to === sender && u.since >= since).map((u) => u.name);
    return { tasks, relayed, files, jobsLeft };
  }

  /**
   * After a stopped round settled (audit C6, G3 review): what the host put back into the inbox from it goes
   * too (their messages, the round's nudge, notices of the jobs it started), the plugin's own notes the host
   * put back as turns of their own wait for the next step instead (a note alone must not wake the bot), and
   * the first thing someone waits on (a reminder that fired meanwhile, someone else's message, the web UI,
   * the pet) runs, since a stop keeps the inbox without waking it.
   */
  private afterStop(live: Agent, ids: ReadonlySet<string>, nudge: string | undefined): void {
    if (this.disposed) return;
    const gone = new Set<string>(ids);
    if (nudge !== undefined) gone.add(nudge);
    for (const message of [...live.inbox.nextStep, ...live.inbox.nextTurn]) {
      const job = (message.source as { kind?: unknown } | undefined)?.kind === "tool-jobs" ? jobOfNotice(message) : undefined;
      if (job !== undefined && this.stoppedJobs.has(job)) gone.add(message.id);
    }
    for (const id of gone) {
      try {
        live.inbox.remove(id as never);
      } catch { /* gone already */ }
    }
    if (live.status === "running") return;
    try {
      for (const message of [...live.inbox.nextTurn]) {
        const own = (message.source as { kind?: unknown } | undefined)?.kind === "plugin:wechat-clawbot" && !this.inboxTasks.has(message.id);
        if (own && live.inbox.remove(message.id)) live.inject(message);
      }
      const next = live.inbox.nextTurn[0];
      if (next !== undefined && live.inbox.remove(next.id)) {
        live.followup(next);
        logger.info("stopRound: a message left waiting after the stop runs now");
      }
    } catch (err) {
      logger.warn(`stopRound: could not wake what was left waiting: ${String(err).slice(0, 160)}`);
    }
  }

  /** send_wechat_file started uploading to `to` (tool.ts): a stop meanwhile says it goes on (G3 review). */
  noteUpload(to: string, path: string, upload: Promise<unknown>): void {
    const key = {};
    this.uploads.set(key, { to, name: basename(path), since: Date.now() });
    const done = (): void => { this.uploads.delete(key); };
    upload.then(done, done);
  }

  /**
   * send_wechat_file's upload still going after FILE_BACKGROUND_AFTER_MS, or when its round was stopped
   * (audit B1, HANG-3): the tool has returned and the upload goes on here. How it ends reaches the bot
   * with what comes next: sent; kept to go later (a reason that passes, as a text is: audit A6); or not
   * sent at all, which the owner is told in one plain line, unless they had said stop.
   */
  fileInBackground(to: string, upload: Promise<FileUploadResult>, file: { path: string; caption?: string; original?: boolean }, stopped: () => boolean): void {
    const name = basename(file.path);
    void upload.then((result) => {
      if (this.disposed) return;
      if (result.ok) {
        logger.info(`send_wechat_file: ${file.path} went out in the background`);
        this.noteSession(`[后台发送] 刚才在后台传的「${name}」已经发到他微信上了，不用再说，也不用再发。`);
        return;
      }
      if (!result.permanent) {
        const why = result.why ?? (result.windowClosed ? "window" : "other");
        if (this.keepFile(to, file, why)) {
          logger.info(`send_wechat_file: ${file.path} did not go out in the background (${why}); kept for later`);
          this.noteSession(`[后台发送] 刚才在后台传的「${name}」这次没发出去，已经存下，${laterPhrase(why)}，不用重发。`);
          return;
        }
      }
      logger.warn(`send_wechat_file: ${file.path} failed in the background: ${result.message}`);
      if (stopped()) {
        this.noteSession(`[后台发送] 刚才在后台传的「${name}」没发出去（${result.message}）。那一轮他已经叫停了，他问起再说。`);
        return;
      }
      const line = result.permanent ? `「${name}」没发出去，微信那边不收这个文件。` : `「${name}」没发出去，要再发就跟我说。`;
      this.sendTextTo(to, line, { uncapped: true, transient: true, aside: true });
      this.noteSession(`[后台发送] 刚才在后台传的「${name}」没发出去（${result.message}）。插件已经告诉他「${line}」，不用再说一遍；`
        + (result.permanent ? "原样再发也一样，要换办法（压缩、分卷、发链接）先问他。" : "他要再发时再发。"));
    }, (err: unknown) => logger.warn(`send_wechat_file: background upload of ${file.path}: ${String(err)}`));
  }

  get id(): SessionId {
    return this.sessionId;
  }

  /**
   * Ask the user a question THROUGH WeChat and wait for their reply.
   * Used by the WeChat-scoped ask_user_question override so bot questions
   * never pop up in the webapp GUI.
   *
   * As askOwner does (audit B5): the wait starts once the question is out, a question that did not go
   * out is said at once and waits for nothing, and only what they write after it reached them is its
   * answer. Before, a question lost to the network still waited 5 minutes, and the next thing they
   * wrote about something else was taken as its answer.
   */
  async askWechat(question: string, timeoutMs = 300_000, signal?: AbortSignal): Promise<WechatAnswer> {
    const sender = this.currentSender ?? this.deps.getAccount()?.userId;
    if (!sender) return { status: "no_recipient" };
    if (signal?.aborted) return { status: "stopped" };
    // Never dropped by the turn's cap (uncapped), never kept for later (transient): a question
    // arriving after the wait is over would only be answered into the void.
    const delivery = this.sendTextTo(sender, question, { uncapped: true, transient: true });
    const sent = delivery === false ? { ok: false as const, reason: "没有发出去" } : await settleDelivery(delivery, signal);
    if (sent === "stopped") return { status: "stopped" };
    if (!sent.ok) {
      // Unsure (a 5xx, a timeout, a connection cut midway): it may have reached them all the same (G3 review).
      const unsure = "unsure" in sent && sent.unsure === true;
      logger.warn(`askWechat: question ${unsure ? "maybe not" : "not"} delivered to ${sender} (${sent.reason}); not waiting for an answer`);
      return { status: "undelivered", detail: sent.reason, ...(unsure ? { unsure: true as const } : {}) };
    }
    if (signal?.aborted) return { status: "stopped" };
    return new Promise<WechatAnswer>((resolve) => {
      let settled = false;
      const finish = (answer: WechatAnswer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const entry: PendingAnswer = {
        tag: "question",
        sender,
        // Delivered just now: a message they wrote before this is not the answer.
        notBefore: Date.now(),
        resolve: (reply) => finish(reply === null ? { status: "timeout" } : { status: "answered", reply }),
      };
      // Timed out or the turn was stopped: withdraw only this question. The
      // entry must not outlive its waiter, or the sender's next message would
      // be taken as its answer and never reach the agent.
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
   * Tell the owner something outside any turn: the first-time checklist, the
   * end of a download they asked for. Goes out like any notification (kept for
   * the digest when WeChat will not take it now), with a copy in the
   * conversation so the bot knows what they were told.
   */
  private async tellOwner(
    text: string,
    from: { source: "Claude" | "Codex" | "DSH"; origin?: string; detail?: string } = { source: "DSH" },
  ): Promise<void> {
    const outcome = await notifyOwner(
      this.ctx,
      { config: this.config, sendText: this.sendText, getAccount: () => this.deps.getAccount(), backlog: this.backlog },
      {
        text, source: from.source,
        ...(from.origin === undefined ? {} : { origin: from.origin }),
        ...(from.detail === undefined ? {} : { detail: from.detail }),
      },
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
      askOwner: (question, signal, what) => this.askOwner(question, 600_000, signal, what === undefined ? {} : { what }),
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
  async askOwner(question: string, timeoutMs: number, signal?: AbortSignal, opts: { desktop?: boolean; what?: string } = {}): Promise<OwnerAnswer> {
    // Answering the owner at the computer: ask there (see asksGoToDesktop). `desktop: false` for a
    // question that is not the turn's own (Codex asks whenever its work needs it): always WeChat.
    if (opts.desktop !== false && this.asksGoToDesktop()) return this.waitOnDesktop("question", question, timeoutMs, signal);
    // A round nobody is chatting in (a reminder, a 「任务」) never waits for the owner (audit C7): they are
    // told in plain words that `what` (the question when not given) waits for them, and the asker hears so
    // at once. Not a question that is not the round's own (desktop: false): that one is asked as ever.
    if (opts.desktop !== false && this.nobodyChatting()) {
      this.deferToOwner(opts.what ?? question);
      return { status: "deferred" };
    }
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
    this.watch.replied(owner);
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
        // Delivered just now: a message the owner wrote before this is not the answer.
        notBefore: Date.now(),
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

  // ------------------------------------------------------- the computer (the 微信 Bot page, desktop pets)

  /**
   * Whether a question or approval raised now goes to the computer (the 微信
   * Bot page, a desktop pet): a turn is under way, and the latest owner message
   * it read was typed there. A WeChat message or a reminder read after it sends
   * them back to WeChat, and so does the end of the turn: a question raised
   * hours after a desktop chat must not wait there while the owner has only the phone.
   */
  asksGoToDesktop(): boolean {
    return this.turnRunning && this.turnOrigin === "desktop";
  }

  /** Whether send_desktop_text may answer now: this turn read a desktop message (pet-hub.ts). */
  answeringDesktop(): boolean {
    return this.desktopRead;
  }

  /**
   * Where the request the running turn works on was written, as the board and the task history name a
   * task it dispatches (audit B8): 微信, a reminder (定时任务), a desktop pet (which computer), or the
   * 微信 Bot page (网页: its chat, or the whole session typed into in the web UI). Undefined when the turn
   * read only notes (a task's report, a relayed notice): the task then names no place rather than a wrong one.
   */
  turnPlace(): string | undefined {
    if (this.turnPlaceSeen === "wechat") return "微信";
    if (this.turnPlaceSeen === "schedule") return "定时任务";
    if (this.turnPlaceSeen === "web") return "网页";
    if (this.turnPlaceSeen !== "desktop") return undefined;
    let dev: string | undefined;
    try {
      const entries = this.desktopHub().ledger.entries();
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const e = entries[i];
        if (e.from === "me" && e.ch === "desktop") {
          dev = e.dev;
          break;
        }
      }
    } catch {
      dev = undefined;
    }
    return dev === "web" ? "网页" : dev === "mac" ? "桌宠 · Mac" : dev === "windows" ? "桌宠 · Windows" : "电脑";
  }

  /** Where desktop lines go: the hub a test hands in, else the process's (pet-hub.ts). */
  private desktopHub(): PetHub {
    return this.deps.petHub ?? petHub();
  }

  /** Put a line of the bot's into the pet (a question, an approval's answer). */
  private sayOnDesktop(text: string): void {
    const shown = this.config.stripEmoji ? stripEmoji(text) : stripWechatCodes(text);
    this.desktopHub().recordDesktopReply(shown || text);
  }

  /**
   * Ask in the pet and wait for the owner's next desktop message, which
   * deliverDesktop hands here instead of to the agent (as InboundRouter does
   * with a WeChat answer). Withdrawn when the turn stops or time runs out, so it
   * never outlives its waiter and takes a later message as its answer.
   */
  private waitOnDesktop(tag: string, question: string, timeoutMs: number, signal?: AbortSignal): Promise<OwnerAnswer> {
    if (signal?.aborted || this.disposed) return Promise.resolve({ status: "stopped" });
    this.sayOnDesktop(question);
    return new Promise<OwnerAnswer>((resolve) => {
      let settled = false;
      const finish = (answer: OwnerAnswer): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const entry: PendingAnswer = {
        tag,
        sender: DESKTOP_ASKER,
        notBefore: Date.now(),
        resolve: (reply) => finish(reply === null ? { status: "stopped" } : { status: "answered", reply }),
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.desktopAnswers.remove(entry);
          finish({ status: "timeout" });
        }, timeoutMs)
        : undefined;
      const onAbort = (): void => {
        this.desktopAnswers.remove(entry);
        finish({ status: "stopped" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.desktopAnswers.push(entry);
    });
  }

  /** ask_user_question in a desktop turn: the reply text, or null on timeout or stop (as askWechat). */
  async askDesktop(question: string, timeoutMs = 300_000, signal?: AbortSignal): Promise<string | null> {
    const answer = await this.waitOnDesktop("question", question, timeoutMs, signal);
    return answer.status === "answered" ? answer.reply : null;
  }

  /**
   * For the approval relay (approvals.ts): where this turn's approval goes when
   * it is a desktop turn, or undefined for WeChat as before. `timeoutMs` 0 waits
   * for ever, like `approvalTimeoutMs`.
   */
  desktopApproval(): { ask: (question: string, timeoutMs: number, signal?: AbortSignal) => Promise<OwnerAnswer>; say: (text: string) => void } | undefined {
    if (!this.asksGoToDesktop()) return undefined;
    return {
      ask: (question, timeoutMs, signal) => this.waitOnDesktop("approval", question, timeoutMs, signal),
      say: (text) => this.sayOnDesktop(text),
    };
  }

  /**
   * Install the deployment default model selection (provider/model/
   * reasoningEffort from settings.yaml) onto an agent context, once per
   * context. Used both by the agent setup and for agents the harness
   * resumed directly without running the bridge setup.
   */
  /**
   * The plugin's current choice, shared by every agent context this bridge
   * installs into. A new value is recorded in the WeChat session
   * (recordSelection) and the host routes the next step by it — no reinstall,
   * no restart, no dropped WeChat connection.
   */
  private readonly selectionRef: SelectionHolder = { current: undefined };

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

  /**
   * The model the bot's requests go to from the next step: the selection this
   * bridge put on the agent (the plugin's pin once refreshSelection took it,
   * else the WeChat session's own pick), undefined until it has one. The pet's
   * status bar shows it (pet-bar.ts): the global default moves with other
   * sessions' picks, and a pin refreshSelection refused is not what the bot runs.
   */
  selectedModel(): { provider: string; model: string } | undefined {
    const current = this.selectionRef.current;
    return current === undefined ? undefined : { provider: current.provider, model: current.model };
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
   * no-op when the session already has this choice, or has no `agent.model`.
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
      // From DSH 0.2.2 this only adds the "model changed" notice (the host adds
      // it for agents it composes; this plugin composes its own); the route
      // itself follows the session's recorded selection.
      installModelSelection(agentCtx);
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

  /** The sender the current activity is attributed to (whom its replies go to). */
  get activeSender(): string | undefined {
    return this.currentSender;
  }

  /** The account owner's WeChat id, while logged in. */
  ownerId(): string | undefined {
    const id = this.deps.getAccount()?.userId;
    return typeof id === "string" && id !== "" ? id : undefined;
  }

  /** Whether `sender` is someone other than the owner (with no known owner, everyone is: fail closed). */
  isGuest(sender: string): boolean {
    const owner = this.ownerId();
    return owner === undefined || sender.toLowerCase() !== owner.toLowerCase();
  }

  /**
   * Who the round under way answers (audit C5/C7): what its steps read, else whom it is attributed to;
   * `web` when that was a message typed in the web UI; undefined when nothing says.
   */
  round(): { kind: RoundKind; who?: string; web?: true } | undefined {
    const decided = this.roundFor;
    if (decided !== undefined) {
      return { kind: decided.kind, ...(decided.who === undefined ? {} : { who: decided.who }), ...(decided.web === true ? { web: true as const } : {}) };
    }
    const sender = this.currentSender;
    if (sender === undefined) return undefined;
    return { kind: this.isGuest(sender) ? "guest" : "owner", who: sender };
  }

  /** Why the round under way may not relay into another conversation (audit C5): only the owner's own rounds may. */
  private relayRefusal(): string | undefined {
    return this.round()?.kind === "guest"
      ? "这一轮在回复白名单里的别人，不是机主：转给别的会话只在机主自己的对话里能用。"
      : undefined;
  }

  /** A round nobody is chatting in (a reminder, a 「任务」): nothing in it may wait for the owner (audit C7). */
  nobodyChatting(): boolean {
    return this.round()?.kind === "nobody";
  }

  /** One of this session's latest tool calls by its id: the name and the arguments (audit A5). */
  callOf(callId: unknown): { name: string; args: unknown } | undefined {
    return typeof callId === "string" ? this.recentCalls.get(callId) : undefined;
  }

  /**
   * In a round nobody is chatting in (audit C7): tell the owner in plain words that `what` needs their
   * confirmation and waits until they are back (deferredNotice), and tell the bot so, so it neither says it
   * again nor finds another way. Once per thing a round; kept for later when WeChat will not take it now.
   * Returns whether it went out or was kept.
   */
  deferToOwner(what: string): boolean {
    const owner = this.ownerId();
    if (owner === undefined || this.disposed) return false;
    const text = deferredNotice(what);
    if (this.deferredThisRound.has(text)) return true;
    this.deferredThisRound.add(text);
    logger.info(`deferToOwner: nobody is chatting; told the owner it waits for them: ${what.slice(0, 80)}`);
    const sent = this.sendOwnLine(owner, text);
    this.noteSession(`[等机主确认] 这一轮没人在聊（定时提醒或「任务」），要机主确认的事没有做，也不能等他回答。`
      + `插件已经告诉机主：「${text}」不用再跟他说一遍，也不要换别的办法去做；等他回来回复了再做。`);
    return sent;
  }

  /**
   * ask_user_question in a round nobody is chatting in (audit C7): the question goes to the owner and is not
   * waited on; their answer comes later as a message of its own. Returns whether it went out or was kept.
   */
  askLater(question: string): boolean {
    const owner = this.ownerId();
    if (owner === undefined || this.disposed) return false;
    logger.info("askLater: nobody is chatting; the question goes to the owner without waiting for the answer");
    return this.sendOwnLine(owner, question);
  }

  /**
   * A line of the plugin's own to the owner in a reminder's round: on the outbound chain, never dropped by
   * the turn's cap, kept when WeChat will not take it now. It is not the reminder's answer: a turn that
   * fails afterwards still sends the reminder itself (reminderFallback).
   */
  private sendOwnLine(owner: string, text: string): boolean {
    const reminders = new Map(this.unansweredReminders);
    const delivery = this.sendTextTo(owner, text, { uncapped: true });
    for (const [key, value] of reminders) this.unansweredReminders.set(key, value);
    return delivery !== false;
  }

  /**
   * Decide who the round answers from a message one of its steps takes in (onInboxClaimed), before the
   * step reads its tools: someone other than the owner keeps the round chat only (tool-fence.ts), and it
   * stays so to the end of the turn; the owner's message makes a reminder's round the owner's. A new turn
   * decides afresh. A reminder's turn that runs while the worker waits for its own turn to end (the host
   * runs the next queued turn in the same go) answers the owner, not whoever the worker last served.
   */
  private noteRoundMessage(agent: unknown, message: { id?: unknown; source?: { kind?: unknown; plugin?: unknown }; content?: unknown } | undefined, turn: unknown): void {
    const fresh = this.roundTurn !== turn || turn === undefined;
    if (fresh) {
      this.roundTurn = turn;
      this.deferredThisRound.clear();
    }
    const incoming = this.audienceOf(message);
    const current = fresh ? undefined : this.roundFor;
    const rank: Record<RoundKind, number> = { nobody: 0, owner: 1, guest: 2 };
    let next = current;
    if (incoming !== undefined && (next === undefined || rank[incoming.kind] > rank[next.kind])) next = { ...incoming, turn };
    if (fresh && next === undefined) {
      // Nothing to go on (a web-UI message, a note): whom the turn is attributed to, as before.
      const sender = this.currentSender;
      if (sender !== undefined) next = { kind: this.isGuest(sender) ? "guest" : "owner", who: sender, turn };
    }
    // A turn the host runs while the worker waits for its own turn to end: a reminder's, or a background job's
    // notice (held back from someone else's round, G3 review) answers the owner, not whoever the worker last
    // served, and nobody waits on WeChat for it (no nudge, no slow line meant for them).
    const jobNotice = message?.source?.kind === "tool-jobs";
    if (fresh && (next?.kind === "nobody" || jobNotice) && this.worker !== null) {
      const owner = this.ownerId();
      if (owner !== undefined && this.currentSender !== owner) {
        logger.info(`round: a ${jobNotice ? "background job's notice" : "reminder's"} turn runs before the worker's next one; it answers the owner ${owner}`);
        this.currentSender = owner;
        this.turnMessageCount = 0;
        this.watch.begin(undefined);
      }
    }
    // Another round of the owner's ran since they said 「停」 (the web UI, the pet, a job's notice): that note is stale.
    if (fresh && next?.kind === "owner") {
      const owner = this.ownerId();
      if (owner !== undefined && this.stopNotes.delete(owner)) logger.debug("stopRound: another round of the owner's ran; the stop note is dropped");
    }
    if (next?.kind === current?.kind && next?.who === current?.who && !fresh) return;
    this.roundFor = next;
    if (next?.kind === "guest") logger.info(`round: answering ${next.who ?? "someone"}, who is not the owner: chat only`);
    setGuestRound(agent, next?.kind === "guest" ? next.who ?? "(unknown)" : undefined);
  }

  /** Who a message the agent takes in comes from, for its round (noteRoundMessage); undefined when it says nothing. */
  private audienceOf(message: { id?: unknown; source?: { kind?: unknown; plugin?: unknown }; content?: unknown } | undefined): { kind: RoundKind; who?: string; web?: true } | undefined {
    const id = message?.id;
    const tracked = typeof id === "string" ? this.inboxTasks.get(id)?.sender : undefined;
    if (tracked !== undefined) return { kind: this.isGuest(tracked) ? "guest" : "owner", who: tracked };
    const source = message?.source;
    if (source?.kind === "schedule" || source?.plugin === "schedule") return { kind: "nobody" };
    if (source?.kind === DESKTOP_SOURCE) return { kind: "owner" };
    if (source?.kind === "user") return { kind: "owner", web: true }; // typed in the web UI, at the computer
    // A background job the bot started finished (DSH 0.2.2+): only the owner's rounds start jobs (audit B1).
    if (source?.kind === "tool-jobs") return { kind: "owner" };
    if (source?.kind === "retry") {
      // 重试 in the web UI runs the turn before it again: someone else's stays theirs (chat only), else
      // it is the owner's, at the web page. Read before this turn's decision replaces the last one.
      const before = this.roundFor;
      return before?.kind === "guest" ? { kind: "guest", who: before.who ?? "(unknown sender)" } : { kind: "owner", web: true };
    }
    if (source?.kind === "plugin:wechat-clawbot" && messageText(message).startsWith("[微信消息 ")) {
      // A WeChat message nobody recorded: its sender unknown, it gets what a stranger gets.
      logger.warn("round: a WeChat message of unknown sender was read; this round is chat only");
      return { kind: "guest", who: "(unknown sender)" };
    }
    return undefined;
  }

  /** Before the worker hands a sender's message to the agent: their round, until its first step confirms it. */
  private startRound(agent: unknown, sender: string): void {
    const kind: RoundKind = this.isGuest(sender) ? "guest" : "owner";
    this.roundFor = { kind, who: sender, turn: this.roundTurn };
    setGuestRound(agent, kind === "guest" ? sender : undefined);
  }

  /**
   * Lift a round for someone other than the owner from the WeChat agent (dispose): nothing would lift it
   * later, and the owner's own turns in this session (the web UI) would stay chat only. A turn still
   * running keeps it to its end, since it answers that person: lifted once the agent is idle (the next
   * turn's first claim decides afresh anyway, if a bridge is listening by then).
   */
  private endGuestRound(): void {
    this.roundFor = undefined;
    let live: unknown;
    try {
      live = this.ctx.agents.get(this.sessionId);
    } catch { /* the host may be going away */ }
    for (const agent of new Set([live, this.handle?.agent])) {
      if (agent === undefined || agent === null) continue;
      const who = guestRoundOf(agent);
      if (who === undefined) continue;
      const a = agent as { status?: unknown; whenIdle?: () => Promise<unknown> };
      if (a.status !== "running") {
        setGuestRound(agent, undefined);
        continue;
      }
      logger.info(`dispose: the round for ${who} is still running; it stays chat only until it ends`);
      void Promise.resolve(a.whenIdle?.()).then(() => {
        if (guestRoundOf(agent) === who && a.status !== "running") setGuestRound(agent, undefined);
      }, () => undefined);
    }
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
    // One creation or resume at a time; whoever comes meanwhile waits for it. At startup the warm-up
    // (index.ts) and the first message's turn used to get here together, before either had a handle:
    // both resumed the session, and the second failed with SessionAlreadyOwnedError. On DSH 0.2.2 that
    // was the message's turn (lost: no reply), on 0.3 the warm-up (old reminders' migration, the vision
    // and idle-compaction checks skipped).
    const opening = this.agentInFlight;
    if (opening !== undefined) return opening;

    const live = this.ctx.agents.get(this.sessionId);
    if (live) return this.adoptLive(live);
    if (this.handle) return this.handle.agent;
    const flight = this.openAgent().finally(() => {
      if (this.agentInFlight === flight) this.agentInFlight = undefined;
    });
    this.agentInFlight = flight;
    return flight;
  }

  /**
   * Take on a live agent of the WeChat session that this bridge did not set up.
   * The harness may have resumed this session directly (e.g. from a GUI message)
   * without running the bridge setup, so the deployment model selection —
   * including reasoningEffort from settings.yaml — was never installed. Install
   * it now on the live agent so per-request config follows settings instead of
   * the session's persisted header. Same for the WeChat tools: re-register them
   * on the live agent scope so send_wechat_file / preview_wechat_image /
   * send_wechat_text are available even when the agent was resumed outside the
   * bridge setup.
   */
  private adoptLive(live: Agent): Agent {
    this.installSelection(live.ctx);
    this.ensureTools(live.ctx);
    this.fenceWechatAgent(live);
    return live;
  }

  /** Create or resume the WeChat session's agent (ensureAgent runs one of these at a time). */
  private async openAgent(): Promise<Agent> {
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
        // with and without the agent-presets service). A default that runs
        // code (PTC) is swapped for the standard preset (tool-fence.ts).
        try {
          const agentPresets = (agentCtx.get as ((name: string) => unknown) | undefined)?.("agentPresets") as AgentPresetsService | undefined;
          if (agentPresets) {
            const pinned = await fencedPreset(agentCtx, "the WeChat session");
            try {
              await agentPresets.mount(agentCtx, pinned);
            } catch (err) {
              if (pinned === undefined) throw err;
              logger.warn(`ensureAgent: preset "${pinned}" did not mount (${String(err)}); using the default`);
              await agentPresets.mount(agentCtx);
            }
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
          // Someone else resumed it meanwhile (the host itself, for a reminder due at startup, or the
          // web page): the session is theirs now, and creating or resuming again could only fail.
          const taken = this.ctx.agents.get(this.sessionId);
          if (taken) {
            logger.warn(`ensureAgent: resume failed (${String(err).slice(0, 160)}); the session is live already, using that agent`);
            return this.adoptLive(taken);
          }
          logger.warn(`ensureAgent: resume failed (${String(err)}); will create a fresh session`);
        }
      }
      if (!this.handle) {
        const defaultModel = this.ctx.get("agentDefaultModel");
        const selection = defaultModel?.currentSelection();
        try {
          this.handle = await this.ctx.agents.create({
            sessionId: this.sessionId,
            meta: { cwd: this.config.cwd ?? defaultSessionCwd() },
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
          try {
            this.handle = await this.ctx.agents.resume({
              resumeSessionId: this.sessionId,
              setup,
            });
          } catch (again) {
            const taken = this.ctx.agents.get(this.sessionId);
            if (!taken) throw again;
            logger.warn(`ensureAgent: resume failed (${String(again).slice(0, 160)}); the session is live already, using that agent`);
            markSessionCreated(this.sessionId);
            return this.adoptLive(taken);
          }
        }
        markSessionCreated(this.sessionId);
      }
      // Before its first message (agent/created did it already where the host has that event).
      this.fenceWechatAgent(this.handle.agent);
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
      prep = await prepareForUpload(imagePath, {
        maxImageEdge: this.config.maxImageEdge,
        imageQuality: this.config.imageQuality,
        compressThresholdBytes: this.config.compressThresholdBytes,
      });
      const data = readFileSync(prep.path);
      // Declare what the bytes are: the store checks them against the declared type, so a GIF or
      // WebP that went in as "image/jpeg" (small ones are never re-encoded) failed to attach.
      const mediaType = sniffImageMediaType(data);
      if (mediaType === undefined) {
        logger.warn(`${tag}: ${basename(imagePath)} 不是附件库认的图片格式(PNG/JPEG/GIF/WebP),跳过附图`);
        return null;
      }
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
    // When it reached the bot: the nudge to say a line first counts from here (audit B1).
    const at = this.quickClock.now();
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
    // Someone other than the owner (audit C5): their round is chat only, and the bot is told so.
    const guest = this.isGuest(sender);
    if (guest) marked += `\n${GUEST_MESSAGE_NOTE}`;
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
        ? (guest
          ? "\n（图片没有附在本条消息里,这一轮也不能用工具看图:如实告诉对方这张图看不了。）"
          : "\n（图片没有附在本条消息里,请用视觉工具读上面那个路径来查看。）")
        : "\n（上面这张图已附在本条消息里,直接看图回应,不用再调视觉工具。）";
    }
    const parts: unknown[] = block === null
      ? [{ type: "text", text: marked }]
      : [{ type: "text", text: marked }, block];
    // They stopped the round before this one with 「停」 (stopRound): the bot hears it with this message.
    const stopNote = this.stopNoteFor(sender);
    if (stopNote !== undefined) {
      this.stopNotes.delete(sender);
      parts.push({ type: "text", text: stopNote });
    }
    const message = wechatUserMessage(parts);
    const task: QueuedMessage = { sender, text, message, parts, at };
    // Now it reaches the bot (an image may have taken a while to download).
    this.lastInbound.set(sender, this.now());
    const live = this.ctx.agents.get(this.sessionId);
    if (this.worker !== null && sender === this.currentSender && this.mergeIntoWaitingTurn(live, sender, parts, text)) {
      this.typing.start(sender);
      return;
    }
    if (live && live.status === "running" && mayRestartTurn({
      wechatTurn: this.worker !== null && this.turnMessage !== undefined,
      turnSender: this.currentSender,
      sender,
      // Not once the host has claimed anything else after it (onInboxClaimed).
      recorded: this.turnMessage?.recordedAt !== undefined && this.turnMessage.claimedSince !== true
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
        // Known before the host can take it in: its round is decided from its sender (noteRoundMessage).
        this.trackInbox({ sender, text, message: restart, parts, at });
        live.followup(restart);
        this.restarts += 1;
        this.chainTexts.push(text);
        this.turnMessage = { id: restart.id, parts: [...parts], restarted: true };
        // The new turn's first step has to produce something again (the slow line, audit C6).
        this.watch.restarted();
        logger.info(`enqueueMessage: newer message while the bot was still thinking; restarting the turn to answer both together (${this.restarts}/${MAX_RESTARTS})`);
        this.typing.start(sender);
        return;
      } catch (err) {
        logger.warn(`enqueueMessage: restart failed (${String(err)}); steering instead`);
      }
    }
    // Steer only into a turn that answers this sender (or nobody yet, a web
    // turn): steering someone else's message in would re-address the running
    // turn's reply to them. Theirs waits for its own turn in the queue. Someone
    // other than the owner never joins a turn that is not already theirs (audit
    // C5): it would run with the owner's tools, or cut the owner's work down.
    if (live && live.status === "running" && (sender === this.currentSender || (this.currentSender === undefined && !guest))) {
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
        this.trackInbox({ ...task, message: steered });
        live.steer(steered);
        if (this.worker !== null) this.chainTexts.push(text);
        else this.steeredIntoOtherTurn.add(sender);
        // Into a round nobody chatted in (a reminder's, the web UI's): from now on it waits for them (audit B1/C6).
        this.watch.join(sender, at);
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
   * A message the owner typed into the desktop pet (pet-route.ts): into this
   * bot's session as `[电脑消息 MM-DD HH:mm] …`, source `plugin:clawbot-pet`.
   *
   * A question or approval asked in the pet takes it first, as its answer (the
   * way InboundRouter hands a WeChat reply to the pending registry). Otherwise it
   * goes to the agent, never through enqueueMessage: it is not a WeChat message,
   * so it never restarts a WeChat turn, holds a WeChat reply or answers a
   * question waiting on WeChat. A desktop turn is the owner's (sendDesktop).
   *
   * The agent comes from ensureAgent, so a session that was not in memory is
   * resumed with this bridge's model, preset and tools (send_desktop_text).
   *
   * @returns how it went in, or undefined when the bot is not running.
   */
  async deliverDesktop(text: string, extra: DesktopExtra = {}): Promise<DesktopDelivery | undefined> {
    if (this.disposed) return undefined;
    const files = extra.files ?? [];
    const waiting = this.desktopAnswers.popFor(DESKTOP_ASKER, Date.now());
    if (waiting !== undefined) {
      if (files.length === 0 && text !== "") {
        waiting.resolve(text);
        logger.info(`desktop: a message answered the ${waiting.tag} asked in the pet`);
        return { delivered: "answered" };
      }
      // Photos or files answer nothing (as on WeChat): the question is withdrawn and the message goes to the bot.
      waiting.resolve(null);
      logger.info(`desktop: a message with attachments withdrew the ${waiting.tag} asked in the pet`);
    }
    let agent: Agent;
    try {
      agent = await this.ensureAgent();
    } catch (err) {
      logger.warn(`desktop: the bot's session could not be woken: ${String(err).slice(0, 160)}`);
      return undefined;
    }
    if (this.disposed) return undefined;
    const body = desktopBody(text, extra);
    const parts: unknown[] = [{ type: "text", text: desktopMessageText(body) }];
    const images = files.filter((f) => f.kind === "photo").map((f) => f.path);
    if (images.length > 0) {
      // The pictures themselves when the route takes images; their paths are in the words either way,
      // so a failure here costs the attachment, never the message.
      try {
        if (await this.routeTakesImages()) {
          for (const at of images.slice(0, DESKTOP_IMAGE_BLOCKS)) {
            const block = await this.imageBlock(at);
            if (block !== null) parts.push(block);
          }
        }
      } catch (err) {
        logger.warn(`desktop: the pictures were not attached (their paths are in the message): ${String(err).slice(0, 160)}`);
      }
    }
    if (this.disposed) return undefined;
    const message = desktopUserMessage(parts as Parameters<typeof desktopUserMessage>[0]);
    try {
      return this.sendDesktop(agent, message, body);
    } catch (err) {
      logger.warn(`desktop: not delivered: ${String(err).slice(0, 160)}`);
      return undefined;
    }
  }

  /**
   * Put a desktop message to the agent. A desktop turn is the owner's: one it
   * starts, or a running turn nobody was attributed to, gets the owner as its
   * sender, so another sender's WeChat message queues meanwhile as during a
   * reminder. It is never steered into someone else's turn (their reply would
   * take it in), and not started while the WeChat worker is between turns: it
   * waits in that queue and is followed up after them.
   */
  private sendDesktop(agent: Agent, message: UserMessage, text: string): DesktopDelivery {
    const owner = this.deps.getAccount()?.userId;
    const running = agent.status === "running";
    const others = owner !== undefined && this.currentSender !== undefined && this.currentSender !== owner;
    this.idleCompact.noteActivity();
    this.desktopUnread.set(message.id, message);
    if (owner !== undefined && ((running && others) || (!running && this.worker !== null))) {
      this.queue.push({ sender: owner, text, message, parts: [...message.content], desktop: true });
      logger.info(`desktop: waiting for ${running ? "someone else's turn" : "the WeChat queue"} (queueDepth=${this.queue.length})`);
      this.runWorker();
      return { delivered: "queued" };
    }
    if (owner !== undefined && (!running || this.currentSender === undefined)) this.currentSender = owner;
    if (running) agent.steer(message);
    else agent.followup(message);
    logger.info(`desktop: ${running ? "steered" : "followed up"} ${text.length} chars`);
    return { delivered: running ? "steered" : "followup" };
  }

  /**
   * After a turn that failed: a desktop message still waiting unread in the
   * inbox (steered in, then the turn ended) is taken out and sent again, once,
   * as requeueUnread does for WeChat.
   */
  private requeueDesktop(agent: Agent): void {
    const waiting = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
      .filter((m) => this.desktopUnread.has(m.id) && !this.desktopRequeued.has(m.id));
    for (const message of waiting) {
      try {
        if (!agent.inbox.remove(message.id)) continue;
        this.desktopRequeued.add(message.id);
        logger.info("desktop: a message was still unread after a failed turn; sending it again");
        this.sendDesktop(agent, message, messageText(message));
      } catch (err) {
        logger.warn(`desktop: could not send an unread message again (${String(err).slice(0, 160)})`);
      }
    }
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
    this.watch?.replied(this.currentSender);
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
      // A desktop message (sendDesktop) waits here for its own turn, never merged with WeChat ones.
      while (this.queue.length > 0 && this.queue[0].sender === first.sender && !first.desktop && !this.queue[0].desktop) batch.push(this.queue.shift()!);
      const parts = batch.flatMap((t) => t.parts);
      const message = batch.length === 1 ? first.message : wechatUserMessage(parts);
      if (batch.length > 1) logger.info(`drainQueue: ${batch.length} messages from the same sender answered together`);
      if (!first.desktop) this.typing.start(first.sender);
      const started = Date.now();
      /** Undone 「任务」 this turn was told to do (audit B2). */
      let handed: string[] = [];
      /** The message is with the agent (steered or followed up): from then on the turn answers it, or says it failed. */
      let delivered = false;
      // Until it goes in, their 「停」 takes it back (stopRound; GC review). Not a desktop message: 「停」 is WeChat's.
      const held: HeldBatch | undefined = first.desktop ? undefined : { sender: first.sender, count: batch.length, withdrawn: false };
      this.heldBatch = held;
      try {
        const agent = await this.ensureAgent();
        // Someone other than the owner gets a turn of their own (audit C5): never one already running for
        // anyone else, not even an unattributed one (a web turn), which would then run on their tools.
        const guest = !first.desktop && this.isGuest(first.sender);
        for (let waits = 0; agent.status === "running" && this.currentSender !== first.sender
          && (this.currentSender !== undefined || guest) && waits < 20; waits += 1) {
          // A turn for someone else (a reminder for the owner, another sender)
          // is running: let it finish rather than re-address its reply.
          logger.info(`drainQueue: waiting for the running turn to finish before answering ${first.sender}`);
          await agent.whenIdle();
        }
        // From here on it goes in without waiting: a 「停」 now finds it with the agent.
        if (this.heldBatch === held) this.heldBatch = undefined;
        if (held?.withdrawn === true) {
          logger.info(`drainQueue: ${first.sender} said stop before their message reached the bot; it is dropped`);
          if (this.queue.length === 0) {
            this.typing.stop();
            this.idleCompact.noteIdle();
          }
          continue;
        }
        this.currentSender = first.sender;
        this.turnMessageCount = 0; // 新回合重置发送计数
        this.chainTexts = batch.map((t) => t.text);
        this.toolCallsThisTurn = 0;
        this.restarts = 0;
        this.turnMessage = undefined;
        // Known before the host can take it in: its round is decided from its sender (noteRoundMessage).
        if (!first.desktop) this.trackInbox({ sender: first.sender, text: batch.map((t) => t.text).join("\n"), message, parts });
        if (agent.status === "running" && !guest) {
          // Mid-turn steer (unexpected via queue): inject into next-step so
          // the running turn absorbs the message instead of starting a new one.
          logger.info(`drainQueue: steering queued message into running turn`);
          agent.steer(message);
          delivered = true;
          if (!first.desktop) this.watch.join(first.sender, arrivedAt(batch, this.quickClock.now()));
        } else {
          // A desktop turn is never restarted by a newer WeChat message: no turnMessage.
          if (!first.desktop) this.turnMessage = { id: message.id, parts, restarted: false };
          // The round's tools before its first step (an idle agent starts the turn at once).
          if (agent.status !== "running") this.startRound(agent, first.sender);
          // The owner wrote before a failed 「任务」 was done again: this turn does it.
          if (!first.desktop && first.sender === this.ownerId()) handed = this.handOverTasks(first.sender);
          this.answeredEnd = undefined;
          // Who waits on WeChat, since when (audit B1/C6); a message typed at the computer is answered there.
          this.watch.begin(first.desktop ? undefined : first.sender, arrivedAt(batch, this.quickClock.now()));
          agent.followup(message);
          delivered = true;
        }
        await agent.whenIdle();
        this.watch.end();
        this.turnMessage = undefined;
        // Whether that turn did them is how the turn that read this message ended, not whatever ran after it.
        this.settleHanded(first.sender, handed, this.answeredEnd?.done);
        handed = [];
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
        // A desktop message's turn is left out: the classifier stays as it was before the pet. So is a
        // round for someone other than the owner (audit C5): memory.md rides in every prompt, the owner's
        // rounds with every tool included, so their words never go to the judge nor into it.
        const turnTexts = first.desktop || guest ? [] : [...this.chainTexts];
        // Opt-in (see ClawbotConfig.autoMemory). Since 2026-09-22 the
        // classifier goes through the host `llm` service on **this session's
        // own route**, so it is no longer a second data destination — the text
        // only reaches the model the user is already chatting with.
        if (this.config.autoMemory) {
          void Promise.resolve().then(async () => {
            try {
              if (turnTexts.length > 0) await captureTurnMemory(turnTexts, this.memoryJudge());
            } catch (err) {
              logger.warn(`memory-auto: capture failed: ${String(err)}`);
            }
          });
        }
        logger.debug(`drainQueue: idle after ${Date.now() - started}ms`);
      } catch (err) {
        if (this.heldBatch === held) this.heldBatch = undefined;
        logger.error(`drainQueue: turn failed sender=${first.sender} err=${String(err)}`);
        this.watch.end();
        this.turnMessage = undefined;
        this.settleHanded(first.sender, handed, this.disposed ? this.answeredEnd?.done : (this.answeredEnd?.done ?? false));
        // It never reached the bot (the session would not open): nothing else answers it, and iLink will not
        // send it again, so they hear it, not silence (client tests, B1). Not while the plugin is going away;
        // not when they took it back with 「停」 meanwhile, nor for a 「停」 itself (GC review): nothing to send again.
        if (!delivered && !this.disposed && !first.desktop && held?.withdrawn !== true && !batch.every((t) => isStopWord(t.text))) {
          this.sendTextTo(first.sender, TURN_LOST_LINE, { uncapped: true, transient: true, aside: true });
        }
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
    // Messages typed on this computer (the 微信 Bot page, a desktop pet): where the turn's questions go.
    this.trackDesktop(event);
    // Follow a model picked in the web UI. The picker appends `model/selection`
    // (and sets the global default), but neither writes the plugin's own choice,
    // which installSelection() records back into the session on every WeChat
    // message: without mirroring the pick here it would last only until the next
    // message. `model/selection` is declared by the agent package rather than by
    // the session's own event union, so compare it as a plain string.
    // Only when the plugin's settings pin no model: a pinned model is the bot's
    // model whatever the web UI picks (the branch further down records it again).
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
      // A step finished: the model is not stuck on its first word (the slow line, audit C6).
      this.watch.produced();
    }
    // Real work after a reply (search, shell, files…): 「正在输入」 comes back now
    // instead of after the quiet window. A reply tool is the answer itself.
    if (event.type === "turn/start") {
      this.answeredThisTurn = false;
      this.holdsThisTurn = 0;
      this.toolCallsThisTurn = 0;
      this.reminderDueAt = undefined;
      this.unansweredReminders.clear();
      this.turnReminders.clear();
      this.turnScheduleIds.clear();
      this.turnTools.clear();
      this.turnStartedAt = Date.now();
      this.lastNudge = undefined;
      const turn = (event.data as { turn?: unknown } | undefined)?.turn;
      this.hostTurn = typeof turn === "number" ? turn : this.hostTurn + 1;
      this.hostStep = 0;
      // A 「停」 whose turn ended some other way (it finished just then) must not mark a later turn with the same number.
      if (this.stopTurn !== this.hostTurn) this.stopTurn = undefined;
      // A turn the worker did not start (a reminder's, the web UI's, a job's notice): nobody waits on WeChat
      // yet; a WeChat message read in it makes someone (onInboxClaimed, enqueueMessage).
      if (this.worker === null) this.watch.begin(undefined);
    }
    if (event.type === "step/start") {
      const step = (event.data as { step?: unknown } | undefined)?.step;
      this.hostStep = typeof step === "number" ? step : this.hostStep + 1;
    }
    if (event.type === "tool/call") {
      this.toolCallsThisTurn += 1;
      // A reply answers the person waiting; other work may call for the nudge to say a line first (audit B1).
      const called = (event.data as { name?: unknown } | undefined)?.name;
      this.watch.toolCall(typeof called === "string" && REPLY_TOOLS.has(called));
      if (typeof called === "string") this.turnTools.add(called);
      // What each call asks for, so an approval question can say what will run (audit A5).
      const call = event.data as { callId?: unknown; id?: unknown; name?: unknown; arguments?: unknown } | undefined;
      const callId = call?.callId ?? call?.id;
      if (typeof callId === "string" && typeof call?.name === "string") {
        this.recentCalls.delete(callId);
        this.recentCalls.set(callId, { name: call.name, args: call.arguments });
        for (const old of this.recentCalls.keys()) {
          if (this.recentCalls.size <= 64) break;
          this.recentCalls.delete(old);
        }
      }
    }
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
        this.noteReminder((event.data as { id?: unknown } | undefined)?.id, messageText(event.data), true);
      }
    }
    // A reminder's turn that failed before the bot said anything: the host has
    // already marked the reminder delivered and never retries it.
    if (event.type === "turn/end") {
      const unanswered = new Set(this.unansweredReminders.keys());
      const reminders = [...this.unansweredReminders.values()];
      this.unansweredReminders.clear();
      const taken = [...this.turnReminders];
      this.turnReminders.clear();
      const scheduled = [...this.turnScheduleIds];
      this.turnScheduleIds.clear();
      const reason = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason;
      const failed = typeof reason?.kind === "string" && FAILED_TURN.has(reason.kind);
      // A stopped turn (the stop button, a cancel) sends no reminder in its stead, but did not finish what it was asked either.
      const stopped = reason?.kind === "aborted";
      // Stopped with 「停」 on WeChat (G3 review): a reminder it had not answered still goes out as it was set,
      // and every 「任务」 it took in gets its one line (「…没做完：你叫停了…回我「补做」」), answered or not:
      // a reply to something the owner asked meanwhile does not mean the job was done.
      if (stopped && this.stopTurn !== undefined && this.stopTurn === this.hostTurn) {
        this.stopTurn = undefined;
        const owed = taken.flatMap(([key, r]) => {
          const items = r.items.filter((item) => isTaskPrompt(item.prompt) || unanswered.has(key));
          return items.length === 0 ? [] : [{ ...r, items, prompts: items.map((item) => item.prompt) }];
        });
        if (owed.length > 0) this.reminderFallback(owed, STOPPED_BY_OWNER, this.toolCallsThisTurn > 0);
      }
      // The turn that read the message the worker waits on (its user/message is in this turn): how it went decides
      // the 「任务」 handed to it (settleHanded), whatever turn runs after it before the agent is idle.
      if (this.turnMessage?.recordedAt !== undefined && this.turnMessage.recordedAt.turn === this.hostTurn) {
        this.answeredEnd = { done: !failed && !stopped };
      }
      const fallback = failed && reminders.length > 0;
      if (fallback) this.reminderFallback(reminders, reason, this.toolCallsThisTurn > 0);
      // A 「任务」 whose turn went well (or said something before it failed): its kept lines go (audit B2).
      // Not when it was stopped: a re-run stopped halfway is given up by its watch, with its line.
      if (scheduled.length > 0 && !stopped) {
        const handled = new Set(fallback ? reminders.flatMap((r) => r.items.flatMap((item) => (item.scheduleId === undefined ? [] : [item.scheduleId]))) : []);
        this.settleScheduledTasks(scheduled, handled);
      }
    }
    if (event.type === "tool/call" && this.currentSender) {
      const name = (event.data as { name?: unknown } | undefined)?.name;
      if (typeof name === "string" && !REPLY_TOOLS.has(name)) this.typing.noteWorking(this.currentSender);
    }
    if (event.type === "turn/start") this.idleCompact.noteActivity();
    // The owner's job notices held back from someone else's round go in now (G3 review).
    if (event.type === "turn/end") this.releaseHeldNotices();
    if (event.type === "turn/end" && !this.worker) {
      this.typing.stop();
      this.watch.end();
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
        if (live) this.adoptLive(live);
      } else if (source?.kind === "tool-jobs") {
        // A background job the bot started finished (DSH 0.2.2+): the bot may tell the owner how it went
        // (audit B1: say it is running, end the turn, answer when it is done). A turn of its own for the cap.
        const owner = this.ownerId();
        if (owner) {
          logger.info(`sessionEvent: a background job's notice; the turn is attributed to owner ${owner}`);
          this.currentSender = owner;
          this.turnMessageCount = 0;
        }
      } else {
        // Direct GUI message: leave currentSender unset so send tools have
        // no WeChat recipient (the agent will answer in the GUI only).
        logger.debug(`sessionEvent: external turn from ${String(source?.kind ?? source?.plugin ?? "unknown")}; GUI-only, no wechat recipient`);
      }
    }
  }

  /**
   * What the desktop pet needs from the turn events: where the latest owner
   * message read came from (questions follow it), whether a desktop message was
   * read (send_desktop_text may answer), which desktop messages are still unread,
   * and after a failed turn, the unread ones sent again.
   */
  private trackDesktop(event: { type: string; data?: unknown }): void {
    if (event.type === "turn/start") {
      if (this.turnFinished) {
        this.turnOrigin = undefined;
        this.turnPlaceSeen = undefined;
        this.desktopRead = false;
      }
      this.turnFinished = false;
      this.turnRunning = true;
      return;
    }
    if (event.type === "user/message") {
      const id = (event.data as { id?: unknown } | undefined)?.id;
      if (typeof id === "string") {
        this.desktopUnread.delete(id);
        this.desktopRequeued.delete(id);
      }
      const origin = messageOrigin(event.data);
      if (origin !== undefined) this.turnOrigin = origin;
      if (origin === "desktop") this.desktopRead = true;
      const place = messagePlace(event.data);
      if (place !== undefined) this.turnPlaceSeen = place;
      return;
    }
    if (event.type !== "turn/end") return;
    this.turnRunning = false;
    const kind = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason?.kind;
    // A stopped or failed turn still owes its desktop message: the next one carries on.
    this.turnFinished = kind === "completed";
    if (typeof kind !== "string" || !FAILED_TURN.has(kind) || this.desktopUnread.size === 0) return;
    const live = this.ctx.agents.get(this.sessionId);
    if (live === undefined) return;
    void live.whenIdle().then(() => {
      if (!this.disposed) this.requeueDesktop(live);
    }).catch((err: unknown) => logger.warn(`desktop: requeue after a failed turn: ${String(err)}`));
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
        entries.push({
          time: event.time,
          text,
          imagePath: savedImagePath(text),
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
      register: (definition: unknown, options?: unknown) => unknown;
      restrict?: (filter: unknown) => unknown;
    };
    const record = (off: unknown): unknown => {
      if (typeof off === "function") this.toolDisposers.push(off as () => void);
      return off;
    };
    // A round for someone other than the owner is chat only (audit C5, tool-fence.ts setGuestRound). DSH
    // 0.2.2 restricts only what an agent inherits, so these tools, on the agent's own scope, leave such a
    // round's list through their registration's step-time condition (`when`, read as each step starts).
    // DSH 0.3 takes the definition alone and leaves them out through the fence's own root instead.
    const gated = (definition: unknown, options: unknown): unknown => {
      const name = String((definition as { name?: unknown } | null)?.name ?? "");
      const own = (options as { when?: (context: unknown) => unknown } | undefined)?.when;
      return {
        ...(typeof options === "object" && options !== null ? options : {}),
        when: async (context: { agent?: unknown } | undefined): Promise<boolean> =>
          fenceAdmits(context?.agent, name) && (own === undefined || (await own(context)) !== false),
      };
    };
    const wrapped = {
      register: (definition: unknown, options?: unknown) => record(tools.register(definition, gated(definition, options))),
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
      const hub = this.deps.petHub;
      registerSendFileTool(agentCtx, {
        getBridge: () => this,
        getAccount: this.deps.getAccount,
        config: this.config,
        ...(hub === undefined ? {} : { desktopHub: () => hub }),
      });
      // Visibility into the user's Claude Code sessions, so a WeChat message can
      // ask "what is Claude doing" or redirect a coding session the user is not
      // sitting in front of. Only when Claude Code is on this computer (and the
      // switch is not off): every registered tool rides along on every request.
      // The tool fence (tool-fence.ts) is a DENY list, so these three are visible
      // without being named there.
      const claude = this.config.claudePeer !== false && claudeCodePresent();
      // A relay into a closed Claude session finishes in the background; its reply,
      // or why it did not get there, goes to the owner like any notification from Claude.
      if (claude) {
        registerClaudePeerTools(agentCtx, this.config, {
          report: (text, origin, detail) => this.tellOwner(text, { source: "Claude", origin, ...(detail === undefined ? {} : { detail }) }),
          relayRefusal: () => this.relayRefusal(),
        });
      }
      // The same for the owner's other DSH conversations, in any folder.
      registerDshSessionTools(agentCtx, this.ctx, this.config.sessionId, () => this.relayRefusal());
      // 派活 (tasks.ts): give work to a new DSH conversation of its own and follow it.
      // On its own: a failure here loses only these tools, never the ones that reach WeChat.
      try {
        registerTaskTools(agentCtx, {
          ctx: this.ctx,
          config: this.config,
          getAccount: this.deps.getAccount,
          activeSender: () => this.activeSender,
          place: () => this.turnPlace(),
          table: () => taskTable(),
        });
      } catch (err) {
        logger.warn(`ensureTools: the task tools did not register (the rest did): ${String(err).slice(0, 200)}`);
      }
      // The whole chat history, by meaning or by words (chat-recall.ts): the ledger the 微信 Bot page
      // reads, kept on every install.
      try {
        registerChatHistoryTool(agentCtx, {
          hub: () => this.desktopHub(),
          semantic: () => currentSemanticIndex(),
          getAccount: () => this.deps.getAccount(),
          activeSender: () => this.activeSender,
        });
      } catch (err) {
        logger.warn(`ensureTools: search_chat_history did not register (the rest did): ${String(err).slice(0, 200)}`);
      }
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
          askOwner: (question, signal, what) => this.askOwner(question, 600_000, signal, what === undefined ? {} : { what }),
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
      // The tools this session does not get are kept away per agent, once it exists (tool-fence.ts:
      // agent/created, and fenceWechatAgent below), not here: setup has no agent to read a tool list from.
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
   * Keep WECHAT_HIDDEN_TOOLS away from the WeChat agent (tool-fence.ts): restrictions for what it
   * inherits, on DSH 0.3 a root of our own that leaves the names out of the model's tool list
   * (computer use registers cua_run_code on the agent's own scope, which no restriction reaches),
   * and a guard that refuses a call. The fence stays with the agent when this bridge goes: the
   * agent is the WeChat session's whoever drives it, and a newer instance only updates the list.
   */
  private fenceWechatAgent(agent: unknown): void {
    try {
      fenceAgent(agent, WECHAT_HIDDEN_TOOLS, "WeChat session", String(this.sessionId));
    } catch (err) {
      logger.warn(`tool fence: WeChat session: ${String(err).slice(0, 200)}`);
    }
  }

  /** Tear down the owned agent handle (the persisted session log survives). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.offInboxClaimed?.();
    for (const off of this.offAgentEvents.splice(0)) {
      try {
        off();
      } catch { /* the host may be going away */ }
    }
    this.watch.dispose();
    // The owner's job notices held back from someone else's round: back into the inbox, not lost with this bridge.
    const live = this.ctx.agents.get(this.sessionId);
    for (const notice of this.heldNotices.splice(0)) {
      try {
        live?.followup(notice);
      } catch { /* the agent is going away too */ }
    }
    for (const planned of this.redoTimers.values()) clearTimeout(planned.timer);
    this.redoTimers.clear();
    this.flushHeld.clear();
    // A round for someone other than the owner ends with this bridge (audit C5): nothing would lift it
    // later, and the owner's own turns in this session (the web UI) would stay chat only.
    this.endGuestRound();
    // Nothing answers in the pet from here on: a question waiting there ends unanswered.
    this.desktopAnswers.close();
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
