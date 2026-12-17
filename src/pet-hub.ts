/**
 * The computer's half of the bot: the chat ledger the 微信 Bot page and the
 * desktop pets show (chat-ledger.ts), whether the bot is thinking, and the
 * desktop channel itself — the owner types into the page or a pet, the bot
 * answers with `send_desktop_text`.
 *
 * Built in: every install keeps the ledger and has the channel, whatever
 * 「桌宠连接」 (`petBridge`) says; that switch only lets the pet apps' token in
 * (pet-route.ts). The ledger stays on this computer, owner-only (0600).
 *
 * ## One per process
 *
 * The ledger is one file with one id sequence, and DSH reloads this plugin
 * without disposing the old instance (instance-guard.ts). So the hub lives on
 * `globalThis`, keyed by the ledger's path: every instance gets the same one,
 * and only the newest instance feeds it (index.ts gates the turn events on
 * `claim.isCurrent()`; the delivery tap and `attach` keep one slot each).
 *
 * ## Only the owner
 *
 * The QR-linked owner's one-to-one chat goes in, nobody else's on the allow
 * list. The owner comes from the running instance (`attach`) and is remembered,
 * so a message that finishes sending while the listener restarts still counts.
 */
import fs from "node:fs";
import path from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";

import { renameSyncRetry } from "./fs-retry.js";
import { failureLabel } from "./backlog.js";
import { recentNetTrouble } from "./net-state.js";
import { BOT_FROM, ChatLedger, LEDGER_FILE, receivedItems, sentEntries, type LedgerEntry, type Origin } from "./chat-ledger.js";
import { ChatMedia, MEDIA_FILE } from "./chat-media.js";
import type { DeferredMessage, SentLabel } from "./delivery-tap.js";
import { stripEmoji, stripWechatCodes } from "./emoji.js";
import type { SendMessageReq, WeixinMessage } from "./ilink/api/types.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { logger } from "./ilink/util/logger.js";
import { zonedStamp } from "./localtime.js";

/**
 * Where the bot's turn came from, as the pet needs it: answering the desktop
 * (`desktop`, which wins once a desktop message was read in the turn), a
 * reminder or 「任务」 (`schedule`), or WeChat (`wechat`). Undefined until the
 * turn's message is read, and for turns from elsewhere (the web UI).
 */
export type TurnChannel = "desktop" | "schedule" | "wechat";

/** What the pet shows about the bot. `ch`: which turn (the pet shows thinking and errors only for its own). */
export type PetStatus = { state: "idle" | "thinking" | "error"; since: number; detail?: string; ch?: TurnChannel };

/** The kind WeChat messages are put in the bot's session with (bridge.ts). */
const WECHAT_SOURCE = "plugin:wechat-clawbot";

/** Photos by their name (what a deferred file is, in the ledger). */
const PHOTO_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".bmp", ".tif", ".tiff"]);

function sizeLabel(file: string): string {
  try {
    const bytes = fs.statSync(file).size;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  } catch {
    return "";
  }
}

/**
 * The source of a desktop message in the bot's session. Not the WeChat inbound
 * kind (`plugin:wechat-clawbot`) and not `schedule`: the bridge treats any
 * other kind as a GUI turn, so a desktop message never gets a WeChat sender.
 */
export const DESKTOP_SOURCE = "plugin:clawbot-pet";

/** The marker a desktop message carries, like `[微信消息 MM-DD HH:mm]` (prompt rule A0-PC). */
export const DESKTOP_MARKER = "电脑消息";

/** `[电脑消息 MM-DD HH:mm] <text>`, the local time it was sent. */
export function desktopMessageText(text: string, at: Date = new Date()): string {
  return `[${DESKTOP_MARKER} ${zonedStamp(at)}] ${text}`;
}

/**
 * Who answers a question asked in the pet: the key the bridge's desktop pending
 * queue files those questions under (one person, the owner, at the computer).
 */
export const DESKTOP_ASKER = "desktop";

/** Turn ends that are failures (the same three as bridge.ts FAILED_TURN). */
export const FAILED_TURN = new Set(["error", "max-tokens", "blocked"]);

/** How long, and how many, desktop sends are remembered by their clientId. */
export const CLIENT_ID_TTL_MS = 30 * 60_000;
export const CLIENT_ID_KEEP = 500;

/** What the running instance tells the hub. */
export type HubAttachment = {
  /** The QR-linked owner's WeChat id, or undefined while no account is bound. */
  owner: () => string | undefined;
  /** Whether the bot's agent is mid-turn right now; undefined when it cannot tell. */
  running?: () => boolean | undefined;
};

export type PetListener = {
  message?: (entry: LedgerEntry) => void;
  status?: (status: PetStatus) => void;
  /** The owner has read the chat up to this id (on any device). */
  read?: (id: number) => void;
  /** An entry already sent changed: its picture is on disk now (served with `media: true`). */
  update?: (entry: LedgerEntry & { media?: boolean }) => void;
};

/** How far the owner has read the chat (PetHub.readId), beside the ledger. */
export const READ_FILE = "chat-read.json";

export class PetHub {
  readonly ledger: ChatLedger;
  /** Where each photo's file is (chat-media.ts), beside the ledger. */
  readonly media: ChatMedia;
  private current: PetStatus;
  private readonly statusListeners = new Set<(status: PetStatus) => void>();
  private readonly updateListeners = new Set<(entry: LedgerEntry & { media?: boolean }) => void>();
  private readonly readListeners = new Set<(id: number) => void>();
  /** How far the owner has read the chat, on any device (有新消息 goes away everywhere, like WeChat). */
  private read: { epoch: string; id: number } | undefined;      // read on first use: a hub switched off touches nothing
  private readonly readFile: string;
  /** A received message's photo and file items → their ledger ids, until the files are on disk. */
  private readonly receivedIds = new WeakMap<WeixinMessage, Map<number, number>>();
  /**
   * The same by WeChat's id for the message, for the last few: a message the listener gets again
   * (its handling was cut short by a stop, monitor.ts) is not written twice, and its photo still
   * finds its entry.
   */
  private readonly receivedByKey = new Map<string, Map<number, number>>();
  private attachment: HubAttachment | undefined;
  private lastOwner: string | undefined;
  /** Recent desktop sends by the client's id: a retried send is answered, not delivered twice. */
  private readonly sends = new Map<string, { at: number; result: Promise<unknown> }>();
  /** Which turn the bot is in (see TurnChannel). */
  private turnCh: TurnChannel | undefined;

  constructor(ledger: ChatLedger) {
    this.ledger = ledger;
    this.media = new ChatMedia(path.join(path.dirname(ledger.file), MEDIA_FILE), () => ledger.epoch);
    this.current = { state: "idle", since: Date.now() };
    this.readFile = path.join(path.dirname(ledger.file), READ_FILE);
  }

  private loadRead(): { epoch: string; id: number } {
    try {
      const raw = JSON.parse(fs.readFileSync(this.readFile, "utf-8")) as { epoch?: unknown; id?: unknown };
      if (raw.epoch === this.ledger.epoch && Number.isSafeInteger(raw.id) && (raw.id as number) >= 0) {
        return { epoch: this.ledger.epoch, id: Math.min(raw.id as number, this.ledger.lastId) };
      }
    } catch { /* none yet */ }
    // The first time (or a new ledger): what is there already counts as read.
    return { epoch: this.ledger.epoch, id: this.ledger.lastId };
  }

  /** The newest entry the owner has seen, on any device (a new ledger starts with all of it read). */
  get readId(): number {
    if (this.read === undefined || this.read.epoch !== this.ledger.epoch) this.read = this.loadRead();
    return this.read.id;
  }

  /**
   * The owner saw the chat up to `id` (a pet opened its dialog or history, a notification was
   * opened, the web page was looked at): only ever forward, never past the newest entry; saved
   * beside the ledger and told to every open stream, so the other devices drop their 有新消息.
   */
  markRead(id: number): number {
    const current = this.readId;
    const next = Math.min(Math.floor(id), this.ledger.lastId);
    if (!(next > current)) return current;
    this.read = { epoch: this.ledger.epoch, id: next };
    try {
      const tmp = `${this.readFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.read)}\n`, { mode: 0o600 });
      renameSyncRetry(tmp, this.readFile);
    } catch (err) {
      logger.warn(`pet: could not save how far the chat was read: ${String(err).slice(0, 160)}`);
    }
    for (const listener of [...this.readListeners]) {
      try {
        listener(next);
      } catch (err) {
        logger.warn(`pet: a read subscriber failed: ${String(err).slice(0, 160)}`);
      }
    }
    return next;
  }

  /** An entry as the pet gets it: with `media: true` when its picture is on disk. */
  served(entry: LedgerEntry): LedgerEntry & { media?: boolean } {
    return (entry.kind === "photo" || entry.kind === "file") && this.media.has(entry.id) ? { ...entry, media: true } : entry;
  }

  /** Entry `id`'s picture is at `file`: remember it and tell the pet. */
  private attachFile(id: number, file: string): void {
    this.media.record(id, file);
    const entry = this.ledger.get(id);
    if (entry === undefined) return;
    const updated = this.served(entry);
    for (const listener of [...this.updateListeners]) {
      try {
        listener(updated);
      } catch (err) {
        logger.warn(`pet: an update subscriber failed: ${String(err).slice(0, 160)}`);
      }
    }
  }

  /** Item `index` of a received message is on disk now (inbound.ts, through the delivery tap). */
  noteSaved(msg: WeixinMessage, index: number, file: string): void {
    const id = this.receivedIds.get(msg)?.get(index);
    if (id !== undefined) this.attachFile(id, file);
  }

  /**
   * A desktop send under `clientId`, at most once: a second one with the same
   * id (the client timed out and retried) gets the first one's entry. The first
   * is remembered while it is under way, so a retry that overlaps it waits for
   * it; a send that failed is forgotten, so its retry is a real one.
   */
  /**
   * What an earlier send under `clientId` recorded, if it went through (waiting
   * for one still under way); undefined when there was none or it failed. The
   * send route asks this before it checks a retry's uploads: the first send
   * used them up, and the retry must get its entries, not 410.
   */
  async sentBefore<T>(clientId: string | undefined): Promise<T | undefined> {
    if (clientId === undefined) return undefined;
    const prior = this.sends.get(clientId);
    if (prior === undefined || Date.now() - prior.at > CLIENT_ID_TTL_MS) return undefined;
    return (await prior.result.catch(() => undefined)) as T | undefined;
  }

  async sendOnce<T>(clientId: string | undefined, send: () => Promise<T | undefined>): Promise<T | undefined> {
    if (clientId === undefined) return send();
    // Oldest first (Map order): drop what is too old, and the oldest beyond the cap.
    for (const [id, item] of this.sends) {
      if (Date.now() - item.at <= CLIENT_ID_TTL_MS && this.sends.size < CLIENT_ID_KEEP) break;
      this.sends.delete(id);
    }
    for (;;) {
      const prior = this.sends.get(clientId);
      if (prior === undefined) break;
      const entry = (await prior.result.catch(() => undefined)) as T | undefined;
      if (entry !== undefined) return entry;
      // It failed. Unless another retry has already started a new attempt, this one makes it.
      if (this.sends.get(clientId) === prior) {
        this.sends.delete(clientId);
        break;
      }
    }
    const result = send();
    this.sends.set(clientId, { at: Date.now(), result });
    const entry = await result.catch(() => undefined);
    if (entry === undefined && this.sends.get(clientId)?.result === result) this.sends.delete(clientId);
    return entry;
  }

  /** The newest instance takes over; the returned function lets go only while it still holds. */
  attach(attachment: HubAttachment): () => void {
    this.attachment = attachment;
    return () => {
      if (this.attachment === attachment) this.attachment = undefined;
    };
  }

  /** The owner now, else the last one seen in this process. */
  owner(): string | undefined {
    let id: string | undefined;
    try {
      id = this.attachment?.owner()?.trim() || undefined;
    } catch {
      id = undefined;
    }
    if (id !== undefined) this.lastOwner = id;
    return id ?? this.lastOwner;
  }

  /** Peer ids can come back in another case (state.ts tokenKey), so compare without it. */
  isOwner(id: string | undefined): boolean {
    const owner = this.owner();
    return typeof id === "string" && id !== "" && owner !== undefined && id.toLowerCase() === owner.toLowerCase();
  }

  /** A message the iLink server accepted: recorded when it went to the owner (`origin`: sent on the bot's own). */
  noteSent(body: SendMessageReq, label?: SentLabel, origin?: Origin): LedgerEntry[] {
    if (!this.isOwner(body.msg?.to_user_id)) return [];
    const entries = sentEntries(body, label, Date.now(), origin).map((entry) => this.ledger.append(entry));
    // A photo or file the bot sent: the original is where the tool found it.
    if (label?.path !== undefined) {
      for (const entry of entries) if (entry.kind === "photo" || entry.kind === "file") this.attachFile(entry.id, label.path);
    }
    return entries;
  }

  /**
   * A message the bot sent on its own that WeChat refused (the backlog keeps
   * it): recorded now, so the desktop shows it at once. The digest that later
   * brings it to the phone is recorded as `backlog` when it goes out.
   */
  noteDeferred(to: string, message: DeferredMessage): LedgerEntry | undefined {
    if (!this.isOwner(to)) return undefined;
    const base = { from: BOT_FROM, time: Date.now(), ch: "wechat" as const, origin: message.origin };
    if (message.kind === "text") {
      const text = message.text.trim();
      return text === "" ? undefined : this.ledger.append({ ...base, kind: "text", text });
    }
    const name = path.basename(message.path);
    const entry = this.ledger.append({
      ...base,
      kind: PHOTO_EXT.has(path.extname(name).toLowerCase()) ? "photo" : "file",
      file: { name, size: sizeLabel(message.path) },
    });
    this.attachFile(entry.id, message.path);
    const caption = message.caption?.trim();
    if (caption) this.ledger.append({ ...base, kind: "text", text: caption });
    return entry;
  }

  /** A message from an allowed sender: recorded when the owner wrote it. */
  noteReceived(sender: string, msg: WeixinMessage): LedgerEntry[] {
    if (!this.isOwner(sender)) return [];
    const key = msg.client_id?.trim() || (typeof msg.seq === "number" ? `seq:${msg.seq}` : "");
    const before = key === "" ? undefined : this.receivedByKey.get(key);
    if (before !== undefined) {
      this.receivedIds.set(msg, before);
      return [];
    }
    const ids = new Map<number, number>();
    const entries = receivedItems(msg).map(({ index, entry }) => {
      const appended = this.ledger.append(entry);
      if (appended.kind === "photo" || appended.kind === "file") ids.set(index, appended.id);
      return appended;
    });
    if (ids.size > 0) this.receivedIds.set(msg, ids);
    if (key !== "") {
      this.receivedByKey.set(key, ids);
      while (this.receivedByKey.size > 200) this.receivedByKey.delete(this.receivedByKey.keys().next().value as string);
    }
    return entries;
  }

  /** The owner typed this into the pet (on computer `dev`, when the pet said which). */
  recordDesktopMessage(text: string, dev?: string, quote?: { id: number; text: string }): LedgerEntry {
    return this.ledger.append({
      from: "me", kind: "text", text, time: Date.now(), ch: "desktop",
      ...(quote === undefined ? {} : { quote: quote.text, quoteId: quote.id }),
      ...(dev === undefined ? {} : { dev }),
    });
  }

  /**
   * A photo or file the owner sent from a computer (the 微信 Bot page): its
   * entry, then where it is on disk, so the page shows the picture and can
   * download the file at once (an `update` follows the entry).
   */
  recordDesktopFile(kind: "photo" | "file", file: { name: string; size: string }, at: string, dev?: string,
    quote?: { id: number; text: string }): LedgerEntry {
    const entry = this.ledger.append({
      from: "me", kind, time: Date.now(), ch: "desktop", file,
      ...(quote === undefined ? {} : { quote: quote.text, quoteId: quote.id }),
      ...(dev === undefined ? {} : { dev }),
    });
    this.attachFile(entry.id, at);
    return entry;
  }

  /** The bot answered in the pet (send_desktop_text). */
  recordDesktopReply(text: string): LedgerEntry {
    return this.ledger.append({ from: BOT_FROM, kind: "text", text, time: Date.now(), ch: "desktop" });
  }

  /**
   * The status now. A `thinking` whose turn end was missed (an instance swap
   * mid-turn) is put right when the agent is plainly not running.
   */
  status(): PetStatus {
    if (this.current.state === "thinking") {
      let running: boolean | undefined;
      try {
        running = this.attachment?.running?.();
      } catch {
        running = undefined;
      }
      if (running === false) this.setStatus("idle");
    }
    return { ...this.current };
  }

  /**
   * Turn events of the bot's session: thinking from a turn's start; idle when
   * it ends normally or is stopped; error when it ended in an error, ran out of
   * output, or was blocked.
   */
  onSessionEvent(sessionId: string, session: { id: unknown }, event: { type: string; data?: unknown }): void {
    if (String(session.id) !== sessionId) return;
    if (event.type === "turn/start") {
      this.turnCh = undefined;
      this.setStatus("thinking");
      return;
    }
    if (event.type === "user/message") {
      // Which turn this is, for the pet: the desktop's own, a reminder, or WeChat.
      const source = (event.data as { source?: { kind?: unknown; plugin?: unknown } } | undefined)?.source;
      const ch: TurnChannel | undefined = source?.kind === DESKTOP_SOURCE ? "desktop"
        : source?.kind === "schedule" || source?.plugin === "schedule" ? "schedule"
          : source?.kind === WECHAT_SOURCE ? "wechat" : undefined;
      if (ch === undefined || this.turnCh === "desktop" || ch === this.turnCh) return;
      this.turnCh = ch;
      if (this.current.state === "thinking") this.setStatus("thinking");
      return;
    }
    if (event.type !== "turn/end") return;
    const reason = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason;
    // Said as the reminder fallback says it: no network at the time reads as that, not as the model (audit A4).
    if (typeof reason?.kind === "string" && FAILED_TURN.has(reason.kind)) this.setStatus("error", failureLabel(reason, { offline: recentNetTrouble() }));
    else this.setStatus("idle");
  }

  /** New entries and status changes, until the returned function is called. */
  subscribe(listener: PetListener): () => void {
    const offMessage = listener.message === undefined ? () => {} : this.ledger.subscribe(listener.message);
    const status = listener.status;
    if (status !== undefined) this.statusListeners.add(status);
    const update = listener.update;
    if (update !== undefined) this.updateListeners.add(update);
    const read = listener.read;
    if (read !== undefined) this.readListeners.add(read);
    return () => {
      offMessage();
      if (status !== undefined) this.statusListeners.delete(status);
      if (update !== undefined) this.updateListeners.delete(update);
      if (read !== undefined) this.readListeners.delete(read);
    };
  }

  /** Live subscriptions (all kinds), for tests and logs. */
  get listenerCount(): number {
    return this.ledger.subscriberCount + this.statusListeners.size + this.updateListeners.size + this.readListeners.size;
  }

  private setStatus(state: PetStatus["state"], detail?: string): void {
    const ch = this.turnCh;
    if (this.current.state === state && this.current.detail === detail && this.current.ch === ch) return;
    // A thinking that only learned which turn it is keeps its start time.
    const since = state === "thinking" && this.current.state === "thinking" ? this.current.since : Date.now();
    this.current = { state, since, ...(detail === undefined ? {} : { detail }), ...(ch === undefined ? {} : { ch }) };
    const snapshot = { ...this.current };
    for (const listener of [...this.statusListeners]) {
      try {
        listener(snapshot);
      } catch (err) {
        logger.warn(`pet: a status subscriber failed: ${String(err).slice(0, 160)}`);
      }
    }
  }
}

const HUBS = Symbol.for("clawbot.pet-hubs");

/** The process's hub for `<state>/chat-ledger.jsonl` (or for `file`). Nothing is read until it is used. */
export function petHub(file: string = path.join(resolveStateDir(), LEDGER_FILE)): PetHub {
  const g = globalThis as unknown as Record<symbol, Map<string, PetHub> | undefined>;
  const hubs = (g[HUBS] ??= new Map<string, PetHub>());
  let hub = hubs.get(file);
  if (hub === undefined) {
    hub = new PetHub(new ChatLedger(file));
    hubs.set(file, hub);
  }
  return hub;
}

// ---------------------------------------------------------------- the tool

export type DesktopToolDeps = {
  /** Read per call, so the switch is live: the emoji policy (as on WeChat). */
  config: { stripEmoji: boolean };
  /** Where the reply goes. */
  hub: () => PetHub;
  /**
   * Whether the bot is answering a desktop message: this turn (or one that
   * ended unfinished before it) read a `plugin:clawbot-pet` message.
   */
  answeringDesktop: () => boolean;
};

/**
 * `send_desktop_text` on the WeChat bot's agent, registered next to
 * send_wechat_text (tool.ts registerSendFileTool) so the bridge tracks and
 * takes it back the same way. One required parameter and no optional ones:
 * nothing a model fills with "" or 0 can change what it does.
 *
 * It refuses outside a desktop turn: a reminder or a WeChat message "answered"
 * on a computer nobody may be looking at is a message lost.
 */
export function registerDesktopTextTool(agentCtx: Context, deps: DesktopToolDeps): void {
  agentCtx.tools.register(
    defineTool({
      name: "send_desktop_text",
      description:
        "Send ONE text message to the chat on the owner's computer (the 微信 Bot page in DSH, or a desktop pet), not WeChat. "
        + "Only for answering messages that start with [电脑消息 …] — the owner typed those on this computer; "
        + "in any other turn it refuses. "
        + "Messages that start with [微信消息 …], and reminders, are answered with send_wechat_text instead. "
        + "Keep it short, like a WeChat reply; one message per call. Text only: it cannot carry files.",
      parameters: {
        text: {
          type: "string",
          required: true,
          description: "The exact text the owner sees on the computer (plain text, no Markdown).",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            message: { type: "string", required: true },
          },
        },
        render: (_args, value) => [
          { type: "text", text: value.ok ? `已发到电脑上: ${value.message}` : `没有发到电脑上: ${value.message}` },
        ],
      },
      async execute(args, exec) {
        const { text } = args as { text?: string };
        const content = (typeof text === "string" ? text : "").trim();
        if (!content) return { ok: false, message: "消息内容为空" };
        if ((exec as { signal?: AbortSignal } | undefined)?.signal?.aborted === true) {
          return { ok: false, message: "这一轮已经停了，这条没有发出去。" };
        }
        if (!deps.answeringDesktop()) {
          return { ok: false, message: "这一轮没有 [电脑消息] 要回，电脑上没人等这条，没有发出。回微信消息和提醒用 send_wechat_text。" };
        }
        const finalText = deps.config.stripEmoji ? stripEmoji(content) : stripWechatCodes(content);
        if (!finalText) return { ok: false, message: "去掉表情之后消息是空的" };
        const entry = deps.hub().recordDesktopReply(finalText);
        logger.info(`send_desktop_text: #${entry.id} chars=${finalText.length}`);
        return { ok: true, message: finalText };
      },
    }),
  );
}
