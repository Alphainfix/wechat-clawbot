/**
 * Inbound WeChat message handling: allowlist check, pending-interaction
 * resolution, text/quote extraction, media download, and routing into the
 * DSH session. Quoted messages (微信"引用") are unpacked so the agent sees
 * what the user is referencing.
 */
import fs from "node:fs";
import path from "node:path";

import type { MessageItem, RefMessage, WeixinMessage } from "./ilink/api/types.js";
import { MessageItemType } from "./ilink/api/types.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { downloadMediaFromItem, MEDIA_MAX_BYTES, type InboundMediaResult } from "./inbound-media.js";
import { lookupQuoteMessage, recordQuoteMessage } from "./quote-history.js";
import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import type { ClawbotConfig } from "./config.js";
import type { WechatBridge } from "./bridge.js";
import { isStopWord } from "./quick-reply.js";
import { PendingRegistry } from "./pending.js";
import { loadContextToken, saveContextToken } from "./state.js";
import { noteReceived, noteSaved } from "./delivery-tap.js";
import { logger } from "./ilink/util/logger.js";
import { sharedSpeechHelper, transcribeVoiceItem, voiceLacksTranscript, voiceNotice, type HostSpeech, type VoiceOutcome } from "./voice.js";

/**
 * The picture a user message carries, read back from the notes this module
 * writes into it: its own picture first (「用户发送了一张图片，已保存到 …。」),
 * else one it quoted; never a file note. Each path runs up to the 。, ] or ）
 * closing its note, since a path may hold spaces (a Windows user folder).
 */
export function savedImagePath(text: string): string | undefined {
  const end = String.raw`(.+?)(?=。|\]|）|\n|$)`;
  const match = new RegExp(`发送了一张图片，已保存到 ${end}`).exec(text)
    ?? new RegExp(`图片，?已保存到 ${end}`).exec(text);
  return match?.[1];
}

/**
 * Keep three old copies of a log: .1 the newest. The live log is moved aside
 * first, so one that cannot be moved (held open on Windows) costs no old copy;
 * then each copy moves up one place and .3 drops off. A .0 left by a rotation
 * that stopped half way is moved up before the live log takes its place. (The
 * old order renamed the live log straight onto .1 and never made .2 or .3: one
 * copy, not three.)
 */
export function rotateRawLog(rawPath: string): void {
  const shift = (): void => {
    for (let i = 2; i >= 0; i--) {
      if (fs.existsSync(`${rawPath}.${i}`)) fs.renameSync(`${rawPath}.${i}`, `${rawPath}.${i + 1}`);
    }
  };
  if (fs.existsSync(`${rawPath}.0`)) shift();
  fs.renameSync(rawPath, `${rawPath}.0`);
  shift();
}

function isMediaItem(item: MessageItem | undefined): boolean {
  return (
    !!item &&
    (item.type === MessageItemType.IMAGE ||
      item.type === MessageItemType.VIDEO ||
      item.type === MessageItemType.FILE ||
      item.type === MessageItemType.VOICE)
  );
}

/**
 * Rebuild the message body, unpacking quoted context (微信"引用").
 * Ported from @tencent-weixin/openclaw-weixin (MIT) bodyFromItemList:
 * a quoted message becomes `[引用: <title | quoted text>]\n<current text>`.
 */
function bodyFromItemList(itemList?: MessageItem[]): string {
  if (!itemList?.length) return "";
  for (const item of itemList) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      const text = String(item.text_item.text);
      const ref = item.ref_msg;
      if (!ref) return text;
      // Quoted media is passed separately (downloaded as media); only the
      // current text goes into the body here.
      if (ref.message_item && isMediaItem(ref.message_item)) return text;
      const parts: string[] = [];
      if (ref.title) parts.push(ref.title);
      if (ref.message_item) {
        const refBody = bodyFromItemList([ref.message_item]);
        if (refBody) parts.push(refBody);
      }
      if (!parts.length) return text;
      return `[引用: ${parts.join(" | ")}]\n${text}`;
    }
    // 语音消息：微信服务端自带转文字（voice_item.text），直接使用。
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      return String(item.voice_item.text);
    }
  }
  return "";
}

/** Raw plain text of an inbound message, WITHOUT quote context (for approval matching). */
function extractPlainText(msg: WeixinMessage): string | null {
  for (const item of msg.item_list ?? []) {
    if (item.type === MessageItemType.TEXT) {
      const text = item.text_item?.text?.trim();
      if (text) return text;
    }
  }
  return null;
}

/** WeChat's own transcript of a voice message, if the message is one. */
function extractVoiceText(msg: WeixinMessage): string | null {
  for (const item of msg.item_list ?? []) {
    if (item.type === MessageItemType.VOICE) {
      const text = item.voice_item?.text?.trim();
      if (text) return text;
    }
  }
  return null;
}

/** True when the message carries any item that is not plain text. */
export function hasNonTextItem(msg: WeixinMessage): boolean {
  return (msg.item_list ?? []).some((item) => item.type !== MessageItemType.TEXT);
}

/**
 * What to tell the sender about a message nothing could be read from, by what
 * the message actually was. (Every such message used to be called a video,
 * a voice message without its transcript included.)
 */
export function unreadableNotice(msg: WeixinMessage, voice?: VoiceOutcome, media?: InboundMediaResult): string | null {
  const types = new Set((msg.item_list ?? []).map((item) => item.type));
  if (types.has(MessageItemType.VOICE)) return voiceNotice(voice);
  if (types.has(MessageItemType.VIDEO)) return "收到视频消息，暂不支持处理。";
  const what = types.has(MessageItemType.IMAGE) ? "一张图片" : types.has(MessageItemType.FILE) ? `一个文件${media?.name === undefined ? "" : `「${media.name}」`}` : undefined;
  // Too big is final: sending it again would not help (audit B4).
  if (what !== undefined && media?.failed === "too-big") return `收到${what}，${sizePhrase(media.bytes)}太大了（最多收 ${MEDIA_MAX_BYTES / (1024 * 1024)} MB），没收。`;
  if (what !== undefined && media?.failed === "timeout") return `收到${what}，但${waitedPhrase(media.limitMs)}内没下载下来（可能是网络慢），麻烦再发一次。`;
  if (types.has(MessageItemType.IMAGE)) return "收到一张图片，但没能下载下来，麻烦再发一次。";
  if (types.has(MessageItemType.FILE)) return "收到一个文件，但没能下载下来，麻烦再发一次。";
  if (hasNonTextItem(msg)) return "收到一条我还处理不了的消息（不是文字、图片、文件或语音）。";
  return null;
}

/**
 * How long a download was given, in words that never say more than it was (G4 review: every timeout
 * used to say 两分钟, while a photo of known size gets about a minute; time-limit.ts).
 */
export function waitedPhrase(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms >= 120_000) return "两分钟";
  if (ms >= 90_000) return "一分半钟";
  if (ms >= 60_000) return "一分钟";
  return `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

/** 「约 120 MB，」 from a size in bytes; nothing when it is not known. */
function sizePhrase(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "";
  return `约 ${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB，`;
}

/**
 * What the bot is told about a picture or file of the message that did not arrive, when the message
 * has something else it can answer (audit B4: a failed download used to vanish without a word, so
 * the bot answered the text not knowing a picture was meant to come with it).
 */
export function missedMediaNote(kind: "image" | "file", media: InboundMediaResult, quoted: boolean): string {
  const what = kind === "image" ? "一张图片" : `一个文件${media.name === undefined ? "" : `「${media.name}」`}`;
  const who = quoted ? "用户引用了" : "用户还发了";
  if (media.failed === "too-big") {
    return `\n（${who}${what}，${sizePhrase(media.bytes)}超过 ${MEDIA_MAX_BYTES / (1024 * 1024)} MB 的上限，没有收下；告诉他太大了没收。）`;
  }
  const why = media.failed === "timeout" ? `${waitedPhrase(media.limitMs)}内没下载下来` : "没能下载下来";
  return `\n（${who}${what}，但${why}，你看不到它；需要的话请他再发一次。）`;
}

/**
 * What a voice item carried, without the audio or the words: enough to tell
 * "WeChat sent no transcript" from "the transcript moved somewhere new".
 */
/** A quoted message in the raw log, without its content (see InboundRouter.handle). */
function refShape(ref: RefMessage): Record<string, unknown> {
  const item = ref.message_item;
  return {
    keys: Object.keys(ref).sort(),
    titleChars: typeof ref.title === "string" ? [...ref.title].length : null,
    item: item ? { type: item.type ?? null, keys: Object.keys(item).sort() } : null,
  };
}

let rawLogTightened = false;

/**
 * Make the raw log and its rotated copies 0600, once per process: files written
 * before 1.4.1 were 0644 (`mode` on append only applies to a new file).
 */
function tightenRawLog(rawPath: string): void {
  if (rawLogTightened) return;
  rawLogTightened = true;
  for (const file of [rawPath, `${rawPath}.1`, `${rawPath}.2`, `${rawPath}.3`]) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // missing, or not ours to change
    }
  }
}

function voiceShape(item: MessageItem): Record<string, unknown> {
  const voice = item.voice_item;
  return {
    itemKeys: Object.keys(item).sort(),
    keys: Object.keys(voice ?? {}).sort(),
    textChars: typeof voice?.text === "string" ? [...voice.text].length : null,
    playtime: voice?.playtime ?? null,
    encodeType: voice?.encode_type ?? null,
    sampleRate: voice?.sample_rate ?? null,
    media: voice?.media
      ? { query: !!voice.media.encrypt_query_param, url: !!voice.media.full_url, key: !!voice.media.aes_key }
      : null,
    completed: item.is_completed ?? null,
  };
}

/**
 * Resolve the quoted (引用) content of an inbound message. The wire only
 * carries the quoted message's id and creation time; the content comes from
 * the local quote-history registry, with a timestamp fallback over the
 * session log for messages that predate the registry (e.g. before restart).
 */
function buildQuotePrefix(msg: WeixinMessage, bridge: WechatBridge): string {
  for (const item of msg.item_list ?? []) {
    const ref = item.ref_msg;
    if (!ref) continue;
    const refMsgId = ref.message_item?.msg_id;
    if (refMsgId !== undefined) {
      const hit = lookupQuoteMessage(String(refMsgId));
      if (hit) {
        if (hit.imagePath) return `[引用: 用户引用了一张图片，已保存到 ${hit.imagePath}]`;
        if (hit.text) return `[引用: ${hit.text}]`;
      }
    }
    // Timestamp fallback: quoted messages older than the registry.
    const byTime = bridge.lookupQuoteByTime(ref.message_item?.create_time_ms);
    if (byTime) {
      if (byTime.imagePath) return `[引用: 用户引用了一张图片，已保存到 ${byTime.imagePath}]`;
      if (byTime.text) return `[引用: ${byTime.text}]`;
    }
    return "[引用: 用户引用了一条之前的消息，但引用内容未能获取]";
  }
  return "";
}

/**
 * A message on its way to the bot: from the moment the router takes it in until the bridge has it.
 * A lone 「停」 that comes meanwhile takes it back (handleAtOnce), as stopRound takes back what reached
 * the bridge and the bot has not read yet (G4 review).
 */
type Passage = {
  /** A later 「停」 took it back: nothing more is done with it (no answer, no download, no word to anyone). */
  taken: boolean;
  /** Ends its downloads once it is taken back. */
  readonly abort: AbortController;
  /** Its own 「停」 and question checks are done: an answer that came after it may go first. */
  pastChecks: boolean;
  /** Being handed to the bridge right now: a 「停」 waits for it to land, then stops it there. */
  delivering?: Promise<void>;
  /** A lone 「停」 being handled at once: a second one right behind it leaves it be (the bridge takes a double tap as one). */
  stopping?: boolean;
  /** Handled. */
  done: boolean;
};

/** Only words: typed text without a quote, or a voice message (a picture, a file or a quote is about something). */
function wordsOnly(msg: WeixinMessage): boolean {
  return (msg.item_list ?? []).every((item) =>
    (item.type === MessageItemType.TEXT && !item.ref_msg) || item.type === MessageItemType.VOICE);
}

export class InboundRouter {
  private readonly config: ClawbotConfig;
  private readonly account: ResolvedWeixinAccount;
  private readonly bridge: WechatBridge;
  private readonly pending: PendingRegistry;
  private readonly sendText: (to: string, text: string) => Promise<void>;
  private readonly transcribeVoice: (item: MessageItem) => Promise<VoiceOutcome>;
  /** The listener's stop: a download under way ends with it (the message then comes again on the next start). */
  private readonly signal: AbortSignal | undefined;
  /** Each message's way to the bot, while the monitor holds it (see Passage). */
  private readonly passages = new WeakMap<WeixinMessage, Passage>();

  constructor(deps: {
    config: ClawbotConfig;
    account: ResolvedWeixinAccount;
    bridge: WechatBridge;
    pending: PendingRegistry;
    sendText: (to: string, text: string) => Promise<void>;
    /** DSH's own speech recognition, when the owner has it switched on (looked up per message). */
    hostSpeech?: () => HostSpeech | undefined;
    /** Tests stand in for the speech models. */
    transcribeVoice?: (item: MessageItem) => Promise<VoiceOutcome>;
    /** The listener's stop (index.ts startMonitor). */
    signal?: AbortSignal;
  }) {
    this.signal = deps.signal;
    this.config = deps.config;
    this.account = deps.account;
    this.bridge = deps.bridge;
    this.pending = deps.pending;
    this.sendText = deps.sendText;
    this.transcribeVoice = deps.transcribeVoice ?? ((item) => transcribeVoiceItem(item, {
      cdnBaseUrl: this.account.cdnBaseUrl,
      language: this.config.voiceLanguage || "zh-CN",
      helper: sharedSpeechHelper(),
      ...(deps.hostSpeech === undefined ? {} : { hostSpeech: deps.hostSpeech }),
    }));
  }

  /** Whether a sender may talk to the agent. */
  isAllowed(sender: string): boolean {
    if (this.config.allowFrom.length > 0) {
      return this.config.allowFrom.includes(sender);
    }
    // No explicit allowlist: only the user who scanned the QR code.
    return this.account.userId === sender;
  }

  private passage(msg: WeixinMessage): Passage {
    let passage = this.passages.get(msg);
    if (passage === undefined) {
      passage = { taken: false, abort: new AbortController(), pastChecks: false, done: false };
      this.passages.set(msg, passage);
    }
    return passage;
  }

  /** Handle one inbound message from the monitor. */
  async handle(msg: WeixinMessage): Promise<void> {
    this.logRaw(msg);
    const sender = msg.from_user_id?.trim();
    if (!sender) {
      logger.debug("inbound: message without from_user_id ignored");
      return;
    }
    logger.info(`inbound: from=${sender} seq=${msg.seq ?? "?"} msgId=${msg.message_id ?? "?"}`);
    const passage = this.passage(msg);
    if (passage.done) return;

    // Remember the context token so replies stay in the same WeChat thread. Not from a message their
    // 「停」 took back before its turn: that 「停」, written after it, left the newer one.
    if (msg.context_token && !passage.taken) {
      saveContextToken(this.account.accountId, sender, msg.context_token);
    }

    if (!this.isAllowed(sender)) {
      logger.warn(`inbound: sender ${sender} is not allowed; ignored`);
      return;
    }

    // Taken back by their 「停」 before its turn came: the chat ledger still has what they sent.
    if (passage.taken) {
      passage.done = true;
      noteReceived(sender, msg);
      logger.info(`inbound: ${sender}'s message was taken back by their 「停」 before its turn`);
      return;
    }

    // Until it is handed to the bridge (an image may take seconds to download,
    // a voice message a moment to transcribe), the bot's reply tools give it a
    // moment to arrive (see coalesce.ts).
    this.bridge.noteIncoming(sender, 1);
    try {
      const voice = await this.fillVoiceTranscripts(msg);
      // The chat ledger takes the owner's messages as they arrive, whatever
      // happens to them next (an answer to a question, a photo, a video).
      noteReceived(sender, msg);
      if (passage.taken) {
        logger.info(`inbound: ${sender}'s message was taken back by their 「停」 while it was transcribed`);
        return;
      }
      await this.route(msg, sender, passage, voice);
    } finally {
      passage.done = true;
      this.bridge.noteIncoming(sender, -1);
    }
  }

  /**
   * A message that came while the sender's earlier ones (`ahead`) are still on their way: a photo still
   * downloading (up to two minutes), a voice message being transcribed. Handled now, beside them, when it
   * cannot wait (the monitor's atOnce; G4 review: a lone 「停」 behind a stuck photo waited 62 s). True
   * when it was handled:
   * - a lone 「停」 (as route() has it) takes back what they sent before it that the bridge does not have
   *   yet, waits for what is being handed over right now, then stops the round in the bridge, which drops
   *   what reached it unread (stopRound): what they want stopped is everything they sent before it;
   * - an answer to a question waiting for them, once everything ahead of it is past its own checks (one
   *   of those could be the answer otherwise, and goes first).
   * Anything else waits its turn (false). Only words that are there at once count: a voice message WeChat
   * sent without its transcript waits its turn to be transcribed.
   */
  async handleAtOnce(msg: WeixinMessage, ahead: readonly WeixinMessage[]): Promise<boolean> {
    const sender = msg.from_user_id?.trim();
    if (!sender || !this.isAllowed(sender) || !wordsOnly(msg)) return false;
    const words = extractPlainText(msg) ?? extractVoiceText(msg);
    if (words === null) return false;
    const writtenAt = typeof msg.create_time_ms === "number" ? msg.create_time_ms : undefined;
    const earlier = ahead.map((m) => this.passage(m)).filter((p) => !p.done);
    if (isStopWord(words, { strict: this.pending.waitsFor(sender, writtenAt) })) {
      const own = this.passage(msg);
      own.stopping = true;
      let takenBack = 0;
      const landing: Promise<unknown>[] = [];
      for (const p of earlier) {
        if (p.delivering !== undefined) {
          landing.push(p.delivering.catch(() => undefined));
        } else if (!p.taken && p.stopping !== true) {
          p.taken = true;
          p.abort.abort();
          takenBack += 1;
        }
      }
      await Promise.all(landing);
      // The answer to it goes to this thread.
      if (msg.context_token) saveContextToken(this.account.accountId, sender, msg.context_token);
      const stopped = this.bridge.stopRound?.(sender, takenBack) === true;
      // Nothing of theirs anywhere to stop: it waits its turn, and goes on like any message then.
      if (!stopped && takenBack === 0) {
        own.stopping = false;
        return false;
      }
      this.arrivedAtOnce(msg, sender, `a lone stop word${takenBack > 0 ? `, ${takenBack} message(s) before it taken back` : ""}`);
      return true;
    }
    if (earlier.every((p) => p.pastChecks || p.taken)) {
      const pending = this.pending.popFor(sender, writtenAt);
      if (pending !== undefined) {
        if (msg.context_token) saveContextToken(this.account.accountId, sender, msg.context_token);
        this.arrivedAtOnce(msg, sender, "the answer to a question waiting for it");
        pending.resolve(words);
        return true;
      }
    }
    return false;
  }

  /** The raw log and the chat ledger for a message handled at once (handle() does them for the rest). */
  private arrivedAtOnce(msg: WeixinMessage, sender: string, what: string): void {
    this.logRaw(msg);
    logger.info(`inbound: from=${sender} seq=${msg.seq ?? "?"} msgId=${msg.message_id ?? "?"} handled at once: ${what}`);
    noteReceived(sender, msg);
    this.passage(msg).done = true;
  }

  private logRaw(msg: WeixinMessage): void {
    // Record the structure of every inbound message (item types, quote and voice
    // fields, lengths) so quote handling and WeChat's format changes can be
    // diagnosed without the GUI terminal — the 2026-11 voice format was found
    // this way. The content stays out of it: before 1.4.1 every row carried the
    // message text and the quoted content, so a normal install kept a plaintext
    // copy of the owner's WeChat chats here (PR 4). Only at logLevel debug does a
    // row carry the text and the quote as they came. 0600; rotates at 5MB,
    // keeping 3 old files.
    try {
      const rawPath = path.join(resolveStateDir(), "inbound-raw.jsonl");
      try {
        if (fs.statSync(rawPath).size > 5 * 1024 * 1024) rotateRawLog(rawPath);
      } catch {
        // fresh file / stat race: proceed
      }
      const debug = this.config.logLevel === "debug";
      fs.appendFileSync(
        rawPath,
        JSON.stringify({
          t: Date.now(),
          seq: msg.seq,
          msgType: msg.message_type,
          msgState: msg.message_state ?? null,
          msgId: msg.message_id,
          clientId: msg.client_id,
          items: (msg.item_list ?? []).map((i) => ({
            type: i.type,
            ...(debug
              ? { text: i.text_item?.text ?? null }
              : { textChars: typeof i.text_item?.text === "string" ? [...i.text_item.text].length : null }),
            hasRef: !!i.ref_msg,
            ref: i.ref_msg ? (debug ? i.ref_msg : refShape(i.ref_msg)) : null,
            ...(i.type === MessageItemType.VOICE ? { voice: voiceShape(i) } : {}),
          })),
        }) + "\n",
        { mode: 0o600 },
      );
      tightenRawLog(rawPath);
    } catch {
      // ignore logging failures
    }
  }

  /**
   * A voice message WeChat sent without its transcript: make one on this
   * machine and put it where WeChat's would have been, so everything after —
   * the chat ledger, a pending question, the agent — reads the message the
   * way it reads any voice message. Returns what became of the first such item
   * (the reply to an unreadable message is about that one); undefined when the
   * message has none.
   */
  private async fillVoiceTranscripts(msg: WeixinMessage): Promise<VoiceOutcome | undefined> {
    let first: VoiceOutcome | undefined;
    for (const item of msg.item_list ?? []) {
      if (!voiceLacksTranscript(item)) continue;
      let outcome: VoiceOutcome;
      if (this.config.voiceTranscribe === false) {
        outcome = { ok: false, reason: "off" };
      } else {
        try {
          outcome = await this.transcribeVoice(item);
        } catch (err) {
          outcome = { ok: false, reason: "failed", detail: String((err as Error).message ?? err).slice(0, 200) };
        }
      }
      if (outcome.ok) item.voice_item = { ...item.voice_item, text: outcome.text };
      first ??= outcome;
    }
    return first;
  }

  /** Everything after the sender is known and allowed. */
  private async route(msg: WeixinMessage, sender: string, passage: Passage, voice?: VoiceOutcome): Promise<void> {
    const plainText = extractPlainText(msg);
    const body = bodyFromItemList(msg.item_list);
    const quotePrefix = buildQuotePrefix(msg, this.bridge);

    // A lone 「停」 (or 停下, 别做了…), typed or said, stops the round under way (audit C6), before a waiting
    // question can take it as its answer: the stop withdraws that question too. With nothing of theirs under
    // way it goes on like any message. Not with a picture, a file or a quote: then it is about something.
    // While a question waits for their answer only the plain 「停」 family stops (G3 review): 「取消」, 「算了」
    // are then their answer (「下午的会要改时间还是取消？」).
    const writtenAt = typeof msg.create_time_ms === "number" ? msg.create_time_ms : undefined;
    if (wordsOnly(msg) && isStopWord(plainText ?? extractVoiceText(msg), { strict: this.pending.waitsFor(sender, writtenAt) })
      && this.bridge.stopRound?.(sender) === true) return;

    // A pending approval/question for this sender wins over a new turn.
    // A voice reply answers it too (WeChat transcribes voice itself). A reply
    // with no text at all — a photo, a file — answers nothing: the question is
    // withdrawn as unanswered and the message goes on to the agent like any
    // other, instead of being used up and thrown away.
    const pending = this.pending.popFor(sender, writtenAt);
    if (pending) {
      const answer = plainText ?? extractVoiceText(msg);
      if (answer !== null) {
        pending.resolve(answer);
        return;
      }
      pending.resolve(null);
    }
    // Its own checks are done: a 「停」 or an answer that comes after it need not wait for its downloads (handleAtOnce).
    passage.pastChecks = true;

    // Download inbound images/files (decrypt + persist), so the agent can
    // inspect them (e.g. with the dsh-vision tools). Also downloads media
    // the user QUOTED (引用) inside a text reply. Each within its time limit
    // and size cap (inbound-media.ts, audit B4).
    let mediaNote = "";
    let missedNote = "";
    let firstMissed: InboundMediaResult | undefined;
    let firstImagePath: string | undefined;
    // The listener's stop, or their 「停」 taking this message back.
    const signal = this.signal === undefined ? passage.abort.signal : AbortSignal.any([this.signal, passage.abort.signal]);
    const download = (item: MessageItem, label: string): Promise<InboundMediaResult> => downloadMediaFromItem(item, {
      cdnBaseUrl: this.account.cdnBaseUrl,
      label,
      signal,
    });
    for (const [index, item] of (msg.item_list ?? []).entries()) {
      if (item.type === MessageItemType.IMAGE || item.type === MessageItemType.FILE) {
        const media = await download(item, "inbound");
        // Taken back by their 「停」: not a word about it, to them or to the bot.
        if (passage.taken) return;
        // Cut short by the listener stopping: this message comes again on the next start.
        if (media.failed === "stopped") throw new Error("the listener stopped while a download was under way");
        // The chat ledger already has this item (noteReceived above); now it knows where the file is.
        const saved = media.imagePath ?? media.filePath;
        if (saved) noteSaved(msg, index, saved);
        if (media.imagePath) {
          firstImagePath ??= media.imagePath;
          mediaNote +=
            // 图片本身会被 bridge 附到这条消息上(路由支持图片输入时)。路径仍然
            // 保留:他可能让你把同一张图发回去,而且路由万一不支持图片时,视觉
            // 工具还得靠这个路径。措辞对两种情况都成立,不需要按模型分叉。
            `\n（用户发送了一张图片，已保存到 ${media.imagePath}。）`;
        }
        if (media.filePath) {
          mediaNote += `\n（用户发送了一个文件，已保存到 ${media.filePath}。请查看内容并回应。）`;
        }
        if (media.failed !== undefined) {
          firstMissed ??= media;
          missedNote += missedMediaNote(item.type === MessageItemType.IMAGE ? "image" : "file", media, false);
        }
      }
    }

    // Quoted media: user quoted an image/file message and added text.
    const refMediaItem = msg.item_list?.find(
      (i) =>
        i.type === MessageItemType.TEXT &&
        i.ref_msg?.message_item &&
        isMediaItem(i.ref_msg.message_item),
    )?.ref_msg?.message_item;
    if (refMediaItem) {
      const media = await download(refMediaItem, "ref");
      if (passage.taken) return;
      if (media.failed === "stopped") throw new Error("the listener stopped while a download was under way");
      if (media.imagePath) {
        mediaNote +=
          `\n（用户引用的图片已保存到 ${media.imagePath}。）`;
      }
      if (media.filePath) {
        mediaNote += `\n（用户引用的文件已保存到 ${media.filePath}。请查看内容并回应。）`;
      }
      if (media.failed !== undefined) {
        missedNote += missedMediaNote(refMediaItem.type === MessageItemType.IMAGE ? "image" : "file", media, true);
      }
    }

    if (!body && !mediaNote) {
      const notice = unreadableNotice(msg, voice, firstMissed);
      if (notice !== null) await this.sendText(sender, notice).catch(() => {});
      return;
    }
    // Something to answer: what did not arrive is said to the bot, which tells them (audit B4).
    mediaNote += missedNote;
    // WeChat's own transcript is good enough to pass as typed text. This
    // machine's is rougher (names and English words above all), and the agent
    // reads it better knowing where it came from.
    if (voice?.ok === true) {
      mediaNote += "\n（这条是语音，文字是电脑转写的，可能有错字；拿不准的词按上下文理解。）";
    }

    // Record this inbound message so future quotes of it can be resolved.
    if (msg.message_id !== undefined) {
      recordQuoteMessage({
        msgId: String(msg.message_id),
        text: plainText ?? (firstImagePath ? "（图片）" : ""),
        imagePath: firstImagePath,
        time: Date.now(),
      });
    }

    // Route into the shared WeChat session (fire-and-forget: the reply is
    // streamed back by the bridge when the turn completes).
    const content = [quotePrefix, body, mediaNote].filter(Boolean).join("\n");
    if (passage.taken) return;
    // firstImagePath 让 bridge 能把图片本身附上,而不只是给一个路径。
    // From here a 「停」 waits for it to land in the bridge, which then stops it there (handleAtOnce).
    passage.delivering = this.bridge.enqueueMessage(sender, content, firstImagePath);
    await passage.delivering;
  }

  /** Context token for an outbound message to a sender ("" when unknown). */
  contextTokenFor(sender: string): string {
    return loadContextToken(this.account.accountId, sender);
  }
}
