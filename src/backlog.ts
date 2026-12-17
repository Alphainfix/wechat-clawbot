/**
 * Messages that did not get through, kept and delivered later as one.
 *
 * iLink lets a bot write first only for a while after the user's last message.
 * In this owner's logs every `sendMessage ret=-2 errmsg=prepare failed` came
 * 24.8–53 h after their last message and every delivered reminder within
 * 20.5 h; the vendored api.ts says the same (agent-initiated sends need a
 * context token that only a recent inbound message refreshes). A reminder that
 * fired later than that, or a Claude/Codex notification, was simply lost, and
 * send_wechat_text had already told the model it was sent.
 *
 * Now such a message waits here, on disk: one message lists everything in
 * time order and marks when each part was due, then any files.
 *
 * Each item records why it is here (`why`, audit A4/A6), and that decides when
 * it goes: WeChat's window (ret=-2) and a missing context token wait until the
 * user has written again and the bot has answered; a computer with no network,
 * or a send that broke midway, goes as soon as the network is back (bridge.ts
 * onNetworkBack). The digest's first line says which it was. Before 2.0 a
 * reminder kept because the Mac had gone to sleep waited for the owner to
 * write, and then said WeChat had refused it.
 *
 * A 「任务」 (a job for the bot) whose turn failed is kept as one line with its
 * title and why, never its steps, which are written for the bot. While one
 * quiet re-run is still possible (`redo`, audit B2) it is in no digest.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { zonedDate, zonedDatePlus, zonedStamp, zonedWeekday } from "./localtime.js";
import { logger } from "./ilink/util/logger.js";
import { renameSyncRetry } from "./fs-retry.js";

/** Who sent a notification: Claude Code or Codex (MCP), or a DSH conversation (notify_wechat). */
export type NoticeSource = "Claude" | "Codex" | "DSH";

/**
 * Why a message did not get through (send-outcome.ts keepWhy):
 * - `window`: WeChat will not let the bot write first now (ret=-2);
 * - `token`: nothing from them yet, so no context token to write with;
 * - `offline`: the computer never reached WeChat's server (no network, a name that did not resolve);
 * - `unsure`: it broke after the connection was made (a timeout, a 5xx): it may have arrived;
 * - `other`: anything else (no account, a request WeChat refused).
 * `offline` and `unsure` go once the network is back; the rest wait for the user to write again.
 */
export type KeepWhy = "window" | "token" | "offline" | "unsure" | "other";

/** Whether something kept for `why` waits for the user's next message (an item from before 2.0 has no `why`: window). */
export function waitsForUser(why: KeepWhy | undefined): boolean {
  return why !== "offline" && why !== "unsure";
}

/** One quiet re-run a failed 「任务」 may still get (audit B2). */
export type TaskRedo = {
  /** Not after this: two hours after it was due, or the task's next time if that comes sooner. */
  until: string;
  /** `waiting` for the network or a quiet moment; `running`: the host is delivering it again. */
  state: "waiting" | "running";
};

/**
 * Why an item is kept (`why`) and when it was (`keptAt`, UTC ISO): absent on items kept before 2.0.
 * `attempts`: deliveries that failed for a reason that may be the item's own (WeChat refused it, a timeout);
 * given up after SEND_ATTEMPTS (FILE_ATTEMPTS for a file).
 */
type Kept = { why?: KeepWhy; keptAt?: string; attempts?: number };

/** A 「任务」 whose turn failed (audit A4/B2), as kept. */
export type TaskItem = {
  kind: "task";
  /** When it was due. */
  at: string;
  /** The host's title for it, else its first sentence (taskTitle). */
  title: string;
  /** Why it was not done, as the owner reads it (failureLabel). */
  reason: string;
  /** The turn had made tool calls: half done, never re-run on its own. */
  started?: boolean;
  scheduleId?: string;
  /** Its next time, when it has one. */
  next?: string;
  /** Its words, for the bot only (when the scheduled message never reached the conversation's history). */
  prompt?: string;
  /** The scheduled message is in the conversation's history (the bot can read the job there). */
  inHistory?: boolean;
  /** While set, it waits for its re-run and is in no digest. */
  redo?: TaskRedo;
  /** Handed to a turn answering the owner (UTC ISO): that turn does it; it is in no digest meanwhile. */
  handed?: string;
};

export type BacklogItem =
  /** A text the bot sent (a reminder, or any reply) that did not get through. */
  | ({ id: string; kind: "text"; at: string; text: string } & Kept)
  /** A notification from Claude, Codex or another DSH conversation (`origin` names it), kept as one sentence. */
  | ({ id: string; kind: "notice"; at: string; source: NoticeSource; origin?: string; summary: string } & Kept)
  /**
   * A file or image, sent again after the digest if it still exists. Once a
   * digest has said it follows (`announced`), later deliveries only retry it.
   */
  | ({ id: string; kind: "file"; at: string; path: string; caption?: string; original?: boolean; announced?: boolean } & Kept)
  | ({ id: string } & TaskItem & Kept);

/** What callers hand in; the backlog stamps the id (and `keptAt` when not given). */
export type NewBacklogItem =
  | ({ kind: "text"; at: string; text: string } & Kept)
  | ({ kind: "notice"; at: string; source: NoticeSource; origin?: string; summary: string } & Kept)
  | ({ kind: "file"; at: string; path: string; caption?: string; original?: boolean } & Kept)
  | (TaskItem & Kept);

/** Items kept per recipient; the oldest go first beyond this. */
export const BACKLOG_LIMIT = 100;

/** A digest message is split at entry boundaries beyond this many characters. */
export const DIGEST_MAX_CHARS = 3000;

/** Deliveries a kept file gets before it is given up (a CDN or network failure each time). */
export const FILE_ATTEMPTS = 3;

/**
 * Deliveries a kept text, notification or 「任务」 line gets when each one fails for what may be its own
 * fault (WeChat refused it, it timed out); then it is given up with one line (bridge.ts sendDigest).
 * No network and WeChat's window are not counted: those pass.
 */
export const SEND_ATTEMPTS = 3;

/** Whether a send failed because WeChat will not let the bot write first right now. */
export function isSendWindowClosed(err: unknown): boolean {
  return /\bret=-2\b/.test(err instanceof Error ? err.message : String(err));
}

/**
 * When a scheduled reminder was due, from the message dsh-schedule writes
 * (`occurrence_at: 2026-10-06T17:30:00.000Z`). A reminder that fired late (the
 * computer was asleep) is still stamped with its own time.
 */
export function occurrenceAt(text: string): string | undefined {
  const m = /^occurrence_at:\s*(\S+)\s*$/m.exec(text);
  if (m !== null) {
    const t = Date.parse(m[1]);
    return Number.isNaN(t) ? undefined : new Date(t).toISOString();
  }
  // A recurring reminder comes as a batch: `reminders_json: [{ occurrence_at, … }]`. The latest one.
  const batch = /^reminders_json:\s*(\[.*\])\s*$/m.exec(text);
  if (batch === null) return undefined;
  try {
    const times = (JSON.parse(batch[1]) as Array<{ occurrence_at?: unknown }>)
      .map((r) => (typeof r?.occurrence_at === "string" ? Date.parse(r.occurrence_at) : Number.NaN))
      .filter((t) => !Number.isNaN(t));
    return times.length === 0 ? undefined : new Date(Math.max(...times)).toISOString();
  } catch {
    return undefined;
  }
}

/** One reminder of a scheduled message: what it says, and its task id and due time when the message gives them. */
export type ScheduledItem = { prompt: string; scheduleId?: string; due?: string };

function isoOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function idOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : typeof value === "number" ? String(value) : undefined;
}

/**
 * The words of a batch entry whose fields this plugin does not know (the host
 * renamed `reminder_prompt`): a text-like field, else its longest string that is
 * not an id or a time (audit A4, MSG-10).
 */
function textField(entry: Record<string, unknown>): string | undefined {
  const strings = Object.entries(entry)
    .filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== "")
    .filter(([key]) => !/(^|_)(id|kind|status|type)$|_at$|^at$|time/i.test(key));
  const named = strings.find(([key]) => /prompt|text|message|content|instruction/i.test(key));
  if (named !== undefined) return named[1];
  return strings.sort((a, b) => b[1].length - a[1].length)[0]?.[1];
}

/**
 * Each reminder in a scheduled message (one, or a recurring batch), with its
 * task id and due time. If dsh-schedule renames the field that carries the
 * words, the entry's other text, or another `…_json` line's text, stands in.
 */
export function scheduledItems(text: string): ScheduledItem[] {
  const due = occurrenceAt(text);
  let scheduleId: string | undefined;
  const idLine = /^schedule_id_json:\s*(.+?)\s*$/m.exec(text);
  if (idLine !== null) {
    try {
      scheduleId = idOf(JSON.parse(idLine[1]));
    } catch {
      scheduleId = undefined;
    }
  }
  const one = /^reminder_prompt_json:\s*(".*")\s*$/m.exec(text);
  if (one !== null) {
    try {
      const prompt = JSON.parse(one[1]) as unknown;
      return typeof prompt === "string" ? [{ prompt, ...(scheduleId === undefined ? {} : { scheduleId }), ...(due === undefined ? {} : { due }) }] : [];
    } catch {
      return [];
    }
  }
  const items: ScheduledItem[] = [];
  const batch = /^reminders_json:\s*(\[.*\])\s*$/m.exec(text);
  if (batch !== null) {
    try {
      const entries = JSON.parse(batch[1]) as unknown;
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry === null || typeof entry !== "object") continue;
        const r = entry as Record<string, unknown>;
        const prompt = typeof r.reminder_prompt === "string" ? r.reminder_prompt : textField(r);
        if (prompt === undefined) continue;
        const id = idOf(r.schedule_id);
        const at = isoOf(r.occurrence_at);
        items.push({ prompt, ...(id === undefined ? {} : { scheduleId: id }), ...(at === undefined ? {} : { due: at }) });
      }
      return items;
    } catch {
      return [];
    }
  }
  // Another `<name>_json: "<words>"` line (a renamed reminder_prompt_json), never the id.
  for (const line of text.split("\n")) {
    const m = /^([a-z][a-z0-9_]*)_json:\s*(.+?)\s*$/i.exec(line);
    if (m === null || /^(schedule_id|source_input)$/i.test(m[1])) continue;
    try {
      const value = JSON.parse(m[2]) as unknown;
      if (typeof value === "string" && value.trim() !== "") {
        items.push({ prompt: value, ...(scheduleId === undefined ? {} : { scheduleId }), ...(due === undefined ? {} : { due }) });
      }
    } catch {
      // not JSON: left to scheduledReminders' plain lines
    }
  }
  return items;
}

/** What each reminder in a scheduled message says (one, or a recurring batch). */
export function reminderPrompts(text: string): string[] {
  return scheduledItems(text).map((item) => item.prompt);
}

/** A reminder that is a job for the bot (prompt rule G5.5): it starts with 「任务:」 or 「任务：」. */
export function isTaskPrompt(prompt: string): boolean {
  return /^\s*任务\s*[:：]/.test(prompt);
}

/** A prompt without its lead-in word: `strip("提醒：交报告", "提醒")` is 「交报告」. Trimmed. */
export function strip(prompt: string, word: string): string {
  return prompt.trim().replace(new RegExp(`^${word}\\s*[:：]\\s*`), "");
}

/** A scheduled message made only of 「任务」: it may end without a word to the owner. */
export function quietTask(text: string): boolean {
  const prompts = reminderPrompts(text);
  return prompts.length > 0 && prompts.every(isTaskPrompt);
}

/** The lines of a scheduled message that are the host's, not the user's: never shown to the owner. */
const MACHINE_LINE = /^\s*(\[SCHEDULE REMINDER( BATCH)?\]|This is a scheduled message|Treat source_input_json|[a-z][a-z0-9_]*(_json|_at)\s*:)/i;

/**
 * What a scheduled message asks for, for the reminder fallback: its reminder
 * prompts. If dsh-schedule ever changes the format beyond what
 * scheduledItems reads, the message without its machine lines instead, never
 * nothing and never a machine line: a reminder that cannot be parsed is still a reminder.
 */
export function scheduledReminders(text: string): string[] {
  const prompts = reminderPrompts(text);
  if (prompts.length > 0) return prompts;
  const rest = text
    .split("\n")
    .filter((line) => !MACHINE_LINE.test(line))
    .join("\n")
    .trim();
  return rest === "" ? [] : [rest];
}

/** scheduledItems, or the plain words scheduledReminders falls back to (with the message's id and time). */
export function scheduledEntries(text: string): ScheduledItem[] {
  const items = scheduledItems(text);
  if (items.length > 0) return items;
  const due = occurrenceAt(text);
  return scheduledReminders(text).map((prompt) => ({ prompt, ...(due === undefined ? {} : { due }) }));
}

/** The owner's words for a computer that had no network at the time (audit A4). */
export const OFFLINE_LABEL = "电脑当时没联网（可能合上盖子睡着了）";

/**
 * A reminder's or a 「任务」's round the owner stopped with 「停」 (bridge.ts stopRound, G3 review): what its
 * fallback is told as the turn's reason, and how the owner reads it. Never a quiet re-run: they stopped it.
 */
export const STOPPED_BY_OWNER = { kind: "stopped-by-owner" } as const;
export const STOPPED_LABEL = "你叫停了";

/** A model error saying the computer could not even look the server up, or had no route to it. */
function noNetwork(message: unknown): boolean {
  return typeof message === "string" && /ENOTFOUND|EAI_AGAIN|getaddrinfo|ENETUNREACH|EADDRNOTAVAIL|network is unreachable/i.test(message);
}

/**
 * Why a failed turn (`turn/end` reason) failed, as the owner reads it (also the
 * desktop pet's status detail). `offline`: WeChat could not be reached at the
 * same time either, so a model that could not be reached or never answered was
 * the computer being offline (asleep, lid closed), not the model service.
 */
export function failureLabel(reason: unknown, opts: { offline?: boolean } = {}): string {
  const r = reason as { kind?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  if (r?.kind === STOPPED_BY_OWNER.kind) return STOPPED_LABEL;
  if (r?.kind === "max-tokens") return "模型的回复被截断了";
  if (r?.kind === "blocked") return "模型请求被拦下了";
  const code = r?.error?.code;
  if (noNetwork(r?.error?.message) || ((code === "TRANSPORT" || code === "TIMEOUT") && opts.offline === true)) return OFFLINE_LABEL;
  switch (code) {
    case "RATE_LIMIT": return "模型服务器太忙";
    case "TIMEOUT": return "模型响应超时";
    case "SERVER": return "模型服务器出错";
    case "TRANSPORT": return "连不上模型服务";
    case "EMPTY_RESPONSE": return "模型没有回复";
    case "QUOTA":
    case "ACCOUNT_QUOTA": return "模型额度用完了";
    case "INVALID_CREDENTIAL": return "模型的 key 不能用";
    default: return "模型暂时出错";
  }
}

/**
 * Whether a failed turn may well work when run again a little later (audit
 * B2): no network, a timeout, a busy or failing server. Not a used-up quota,
 * a bad key, a refused request, or an error nobody knows.
 */
export function passingFailure(reason: unknown): boolean {
  const r = reason as { kind?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  if (r?.kind !== "error") return false;
  const code = r.error?.code;
  return noNetwork(r.error?.message) || code === "TRANSPORT" || code === "TIMEOUT" || code === "RATE_LIMIT"
    || code === "SERVER" || code === "EMPTY_RESPONSE";
}

/**
 * What a 「任务」 is called to the owner (audit A4): the title the host keeps
 * for it, else its first sentence, at most 20 characters. Never its steps.
 */
export function taskTitle(prompt: string, hostTitle?: string): string {
  const own = (hostTitle ?? "").trim();
  if (own !== "") return own;
  const first = oneSentence(strip(prompt, "任务"), 20).replace(/[。！？!?，,；;：:]+$/u, "");
  return first === "" ? "定时任务" : first;
}

/** A time as the owner says it: 「10:00」 today, 「昨天 / 明天 10:00」, else 「12-14 周一 10:00」. */
export function whenLabel(at: Date, now: Date = new Date()): string {
  const clock = zonedStamp(at).slice(6);
  const day = zonedDate(at);
  if (day === zonedDate(now)) return clock;
  if (day === zonedDatePlus(-1, now)) return `昨天 ${clock}`;
  if (day === zonedDatePlus(1, now)) return `明天 ${clock}`;
  return dueStamp(at);
}

/**
 * The one line a failed 「任务」 gets (audit A4): its title and why, the next
 * time it runs anyway, and how to have it done now. `withTime`: lead with when
 * it was due (a digest entry has its own stamp instead).
 */
export function taskFailedLine(
  task: { title: string; at: string; reason: string; started?: boolean; next?: string },
  now: Date = new Date(),
  withTime = true,
): string {
  const at = new Date(task.at);
  const when = withTime && !Number.isNaN(at.getTime()) ? `${whenLabel(at, now)} 的` : "";
  const nextAt = task.next === undefined ? Number.NaN : Date.parse(task.next);
  const next = Number.isFinite(nextAt) && nextAt > now.getTime() ? `${whenLabel(new Date(nextAt), now)} 那次照常；` : "";
  return `${when}定时任务「${task.title}」没${task.started === true ? "做完" : "做成"}：${task.reason}。${next}要现在补做就回我「补做」。`;
}

/** A 「任务」 for reminderFallbackText: its words, and what the host says about it when known. */
export type FallbackTask = { prompt: string; title?: string; at?: string; next?: string };

/**
 * What the owner gets when a reminder's turn ended in an error before the bot
 * sent anything (the model was down): each plain reminder as it was set, and
 * why it reads plainer than usual; then one line per 「任务」 (taskFailedLine):
 * its title, never its steps, which are written for the bot (audit A4). If the
 * turn had already started on it (`started`: it made tool calls), it is not finished.
 * `reason` is a turn/end reason, or the label itself.
 */
export function reminderFallbackText(
  items: ReadonlyArray<string | FallbackTask>,
  reason?: unknown,
  started = false,
  now: Date = new Date(),
): string {
  const label = typeof reason === "string" ? reason : failureLabel(reason);
  const all = items.map((item) => (typeof item === "string" ? { prompt: item } as FallbackTask : item));
  const reminders = all.filter((item) => !isTaskPrompt(item.prompt)).map((item) => `提醒：${strip(item.prompt, "提醒")}`);
  const tasks = all.filter((item) => isTaskPrompt(item.prompt)).map((item) => taskFailedLine(
    { title: taskTitle(item.prompt, item.title), at: item.at ?? "", reason: label, started, ...(item.next === undefined ? {} : { next: item.next }) },
    now,
    item.at !== undefined,
  ));
  const why = label === STOPPED_LABEL ? `（${label}那一轮，这是提醒原文。）` : `（${label}，没能照常回复，这是提醒原文。）`;
  return [...reminders, ...(reminders.length > 0 ? [why] : []), ...tasks].join("\n");
}

/**
 * The line that goes with a scheduled message delivered on a later day than it
 * was due (the Mac slept, DSH was down), or undefined. The message reads the
 * same whenever it arrives and its only time is UTC, while the prompt's date
 * line says today: a nightly 「任务」 about "the next day" would plan the wrong
 * one. So the dates are worked out here, not left to the model.
 */
export function lateScheduleNote(text: string, now: Date = new Date()): string | undefined {
  const due = occurrenceAt(text);
  if (due === undefined) return undefined;
  const at = new Date(due);
  const day = zonedDate(at);
  if (day >= zonedDate(now)) return undefined;
  const next = zonedDatePlus(1, at);
  const label = (d: string): string => `${d.slice(5)} ${zonedWeekday(d)}`;
  return `[定时消息晚到] 上面这条定时消息原定 ${dueStamp(at)}，${dueStamp(now)} 才送到（电脑睡着了，或 DSH 没在运行）。`
    + `照原定那天算：内容里的「今天」是 ${label(day)}，「明天」「第二天」是 ${label(next)}；要设的闹钟、要排的日程，时间已经过了的就跳过。`;
}

/** What a file is called in the digest: 图片 or 文件, and its name. */
export function fileLabel(p: string): string {
  return `${IMAGE_EXT.test(p) ? "图片" : "文件"} ${path.basename(p)}`;
}

/** `10-13 周一 09:00` in the user's zone. */
export function dueStamp(at: Date): string {
  const stamp = zonedStamp(at);
  return `${stamp.slice(0, 5)} ${zonedWeekday(zonedDate(at))} ${stamp.slice(6)}`;
}

/**
 * One short sentence for a long notification when the sender gave no summary:
 * its first non-empty line, cut at the first sentence end, at most `max` chars.
 */
export function oneSentence(text: string, max = 60): string {
  const line = text.split(/\r?\n/).map((s) => s.trim()).find((s) => s !== "") ?? "";
  // Counted and cut in code points: a cut in UTF-16 units can split an emoji
  // and leave half of it, which strict JSON decoders refuse.
  const chars = [...line.replace(/[：:]\s*$/, "")];
  const end = chars.findIndex((c) => /[。！？!?]/.test(c));
  if (end >= 0 && end < max) return chars.slice(0, end + 1).join("");
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i;

/** Whether a digest carries this item now: not a file already announced, not a 「任务」 still to be done again. */
export function inDigest(item: BacklogItem): boolean {
  if (item.kind === "file") return item.announced !== true;
  if (item.kind === "task") return item.redo === undefined && item.handed === undefined;
  return true;
}

/**
 * How a digest's first line groups reasons: the window (and a missing token), no network, a send that
 * may have arrived after all (`unsure`), anything else.
 */
type HeaderKind = "window" | "offline" | "unsure" | "other";

/** An item kept before 2.0 has no `why`: only WeChat's window was kept then. A 「任务」 line is new in 2.0, so it always has one, or was never sent at all. */
function headerKind(item: BacklogItem): HeaderKind {
  const why = item.why;
  if (why === "offline") return "offline";
  if (why === "unsure") return "unsure";
  if (why === "window" || why === "token" || (why === undefined && item.kind !== "task")) return "window";
  return "other";
}

/** Each entry's mark when a digest mixes reasons. */
const WHY_TAG: Record<HeaderKind, string> = { window: "微信不让先发", offline: "当时没联网", unsure: "可能没发出去", other: "当时没发出去" };

/**
 * A digest's first line, by why its items were kept (audit A4): the owner's own
 * sentence for WeChat's window, the computer being offline, a send that broke
 * midway and may have arrived (so it may come twice), or plainly not sent;
 * `tagged` when the reasons are mixed and each entry carries its own.
 */
export function digestHeader(items: readonly BacklogItem[]): { text: string; tagged: boolean } {
  const kinds = new Set(items.map(headerKind));
  const n = items.length;
  if (kinds.size === 1 && kinds.has("window")) {
    return { text: `有 ${n} 条消息当时没能发出（微信不允许 bot 在你一段时间没说话时主动发消息），按原定时间补上：`, tagged: false };
  }
  if (kinds.size === 1 && kinds.has("offline")) return { text: `有 ${n} 条消息当时电脑没联网、没能发出，按原定时间补上：`, tagged: false };
  if (kinds.size === 1 && kinds.has("unsure")) return { text: `有 ${n} 条消息刚才可能没发出去，再发一次（收到两遍的话忽略一条）：`, tagged: false };
  return { text: `有 ${n} 条消息当时没能发出，按原定时间补上：`, tagged: kinds.size > 1 };
}

/**
 * The digest: one header sentence, then every item in time order with the time
 * it was due. Split into several messages at entry boundaries when long.
 */
export function formatDigest(
  items: readonly BacklogItem[],
  opts: { fileExists: (p: string) => boolean; maxChars?: number; now?: Date },
): string[] {
  return digestChunks(items, opts).map((chunk) => chunk.text);
}

/** The digest's messages, each with the ids of the items it carries (forgotten once it is out). */
export function digestChunks(
  items: readonly BacklogItem[],
  opts: { fileExists: (p: string) => boolean; maxChars?: number; now?: Date },
): Array<{ text: string; ids: string[] }> {
  const maxChars = opts.maxChars ?? DIGEST_MAX_CHARS;
  const now = opts.now ?? new Date();
  // A file an earlier digest already announced is only retried, not announced again; a 「任务」 still
  // waiting for its re-run (or handed to a turn that does it) is not news yet.
  const sorted = [...items].filter(inDigest).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (sorted.length === 0) return [];
  const header = digestHeader(sorted);
  const entries = sorted.map((item) => {
    const due = `〔${dueStamp(new Date(item.at))}${header.tagged ? ` · ${WHY_TAG[headerKind(item)]}` : ""}〕`;
    if (item.kind === "text") return `${due}\n${item.text}`;
    if (item.kind === "task") return `${due}\n${taskFailedLine(item, now, false)}`;
    if (item.kind === "notice") {
      const from = item.origin === undefined ? item.source : `${item.source} 会话「${item.origin}」`;
      return `${due}${from}${item.origin === undefined ? " " : ""}的通知\n${item.summary}`;
    }
    const exists = opts.fileExists(item.path);
    const status = exists ? "（随后补发）" : "（文件已经不在了，没法补发）";
    // The file carries its own caption; when it is gone, the caption is all that is left.
    return `${due}${fileLabel(item.path)}${status}${!exists && item.caption ? `\n${item.caption}` : ""}`;
  });
  const chunks: Array<{ text: string; ids: string[] }> = [];
  let current = { text: header.text, ids: [] as string[] };
  entries.forEach((entry, i) => {
    const next = `${current.text}\n\n${entry}`;
    if (next.length > maxChars && current.ids.length > 0) {
      chunks.push(current);
      current = { text: entry, ids: [sorted[i].id] };
    } else {
      current = { text: next, ids: [...current.ids, sorted[i].id] };
    }
  });
  chunks.push(current);
  return chunks;
}

type BacklogFile = { version: 1; recipients: Record<string, BacklogItem[]> };

/** The kept messages, one list per recipient, in `<state dir>/backlog.json`. */
export class Backlog {
  /**
   * Told when a damaged file has been set aside (its new path): what it held will not be delivered,
   * nor re-run, so whoever was promised that is told (bridge.ts).
   */
  onSetAside: ((aside: string) => void) | undefined;

  constructor(
    private readonly file: string = path.join(resolveStateDir(), "backlog.json"),
    /** The clock that stamps `keptAt` (tests set it). */
    private readonly now: () => number = Date.now,
  ) {}

  /** Keep one message for `to`. Throws when it cannot be written: then it is not kept. */
  add(to: string, item: NewBacklogItem): BacklogItem {
    const data = this.read();
    const list = data.recipients[to] ?? [];
    const kept = { keptAt: new Date(this.now()).toISOString(), ...item, id: randomUUID() } as BacklogItem;
    list.push(kept);
    if (list.length > BACKLOG_LIMIT) {
      const dropped = list.splice(0, list.length - BACKLOG_LIMIT);
      logger.warn(`backlog: more than ${BACKLOG_LIMIT} waiting for ${to}; dropped the ${dropped.length} oldest`);
    }
    data.recipients[to] = list;
    this.write(data);
    return kept;
  }

  /** What is waiting for `to`, oldest first. */
  peek(to: string): BacklogItem[] {
    return [...(this.read().recipients[to] ?? [])];
  }

  /** Everyone something is waiting for. */
  recipients(): string[] {
    return Object.keys(this.read().recipients);
  }

  /** Change one kept item in place (`change` returns the new item, its id and kind kept); false when it is gone. */
  update(to: string, id: string, change: (item: BacklogItem) => BacklogItem): boolean {
    const data = this.read();
    const list = data.recipients[to] ?? [];
    const index = list.findIndex((item) => item.id === id);
    if (index < 0) return false;
    list[index] = { ...change(list[index]), id, kind: list[index].kind } as BacklogItem;
    this.write(data);
    return true;
  }

  /** Count one more failed delivery of a kept item; returns the new count (0 when it is gone). */
  bumpAttempts(to: string, id: string): number {
    const data = this.read();
    const item = (data.recipients[to] ?? []).find((i) => i.id === id);
    if (item === undefined) return 0;
    item.attempts = (item.attempts ?? 0) + 1;
    this.write(data);
    return item.attempts;
  }

  /** Note that a digest has told the user these files follow. */
  markAnnounced(to: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    const data = this.read();
    const want = new Set(ids);
    for (const item of data.recipients[to] ?? []) if (item.kind === "file" && want.has(item.id)) item.announced = true;
    this.write(data);
  }

  /** Forget items once delivered (by id, so anything added meanwhile stays). */
  remove(to: string, ids: readonly string[]): void {
    const data = this.read();
    const gone = new Set(ids);
    const left = (data.recipients[to] ?? []).filter((item) => !gone.has(item.id));
    if (left.length > 0) data.recipients[to] = left;
    else delete data.recipients[to];
    this.write(data);
  }

  private read(): BacklogFile {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") logger.warn(`backlog: unreadable ${this.file}: ${String(err)}`);
      return { version: 1, recipients: {} };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<BacklogFile>;
      if (parsed && typeof parsed === "object" && parsed.recipients && typeof parsed.recipients === "object") {
        return { version: 1, recipients: parsed.recipients };
      }
    } catch {
      // handled below
    }
    // A damaged file is set aside, not overwritten by the next keep: what it held may still be read by hand.
    const aside = `${this.file}.bad-${Date.now()}`;
    try {
      fs.renameSync(this.file, aside);
      logger.warn(`backlog: ${this.file} could not be read; set aside as ${path.basename(aside)}`);
      try {
        this.onSetAside?.(aside);
      } catch (err) {
        logger.warn(`backlog: telling that the file was set aside failed: ${String(err)}`);
      }
    } catch (err) {
      logger.warn(`backlog: ${this.file} could not be read nor set aside: ${String(err)}`);
    }
    return { version: 1, recipients: {} };
  }

  private write(data: BacklogFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSyncRetry(tmp, this.file);
  }
}
