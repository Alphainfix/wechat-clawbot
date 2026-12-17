/**
 * `search_chat_history`: the bot looks up what the owner and it said before.
 *
 * So the bot can tell quickly what was said before about something, above all when
 * the owner asks. Before this tool it grepped its own zstd session log with bash for
 * that (about a minute), and anything compacted out of the conversation was out of
 * its reach.
 *
 * Same ledger and same index as the desktop pet's search (pet-search.ts, the
 * `search` route in pet-route.ts), read in process: by meaning when the owner
 * set up an embeddings API (the petSearch* settings), by words otherwise or when
 * asked; `around` reads the messages on either side of one hit. Every install
 * keeps the ledger (the 微信 Bot page reads it) from the version that built the
 * page in, so the tool is always there; a search that finds nothing says where
 * the ledger starts, so a young one is not taken for "never said".
 *
 * The ledger is the owner's chat, so only the owner's turns may read it: a turn
 * from anyone else on the allow list gets a refusal (the same rule as 派活).
 * Optional parameters follow the empty-value rule (mac-calendar.ts): "" changes
 * nothing.
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";

import type { LedgerEntry } from "./chat-ledger.js";
import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import { logger } from "./ilink/util/logger.js";
import { USER_TIME_ZONE, zonedWeekday } from "./localtime.js";
import type { PetHub } from "./pet-hub.js";
import { keywordSearch, queryWords, type SemanticIndex } from "./pet-search.js";
import { isTimeLimit } from "./time-limit.js";

export const CHAT_HISTORY_TOOL = "search_chat_history";

/** Results shown for one search. */
const MEANING_LIMIT = 8;
const WORDS_LIMIT = 10;
/** Messages on each side of the one asked about with `around`. */
const AROUND_EACH_SIDE = 6;
/** Characters of one message in a list of hits, and around one. */
const HIT_CHARS = 240;
const AROUND_CHARS = 500;
/** A query longer than this is refused, as on the pet's route. */
const QUERY_MAX = 200;

export type ChatHistoryDeps = {
  /** The pet's hub: its ledger, and where photos are on disk. */
  hub: () => PetHub;
  /** The search by meaning, when the pet bridge has built it (it answers `available` per call). */
  semantic: () => SemanticIndex | undefined;
  getAccount: () => ResolvedWeixinAccount | null;
  /** Who this turn answers on WeChat; undefined for a desktop or reminder turn. */
  activeSender: () => string | undefined;
};

/** Only the owner's own turns (or turns with no WeChat sender: the desktop pet, a reminder). */
function refusal(deps: Pick<ChatHistoryDeps, "getAccount" | "activeSender">): string | undefined {
  const sender = deps.activeSender();
  if (sender === undefined) return undefined;
  const owner = deps.getAccount()?.userId;
  if (owner === undefined || owner === "") return "不知道机主是谁（登录信息里没有用户 id），聊天记录不开放。";
  return sender.toLowerCase() === owner.toLowerCase() ? undefined : "聊天记录只对机主开放。";
}

/** `11-19 周三 21:04` in the owner's zone. */
export function entryStamp(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: USER_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("month")}-${get("day")} ${zonedWeekday(date)} ${hour}:${get("minute")}`;
}

const ORIGIN_LABEL: Record<string, string> = {
  schedule: "提醒", notify: "通知", task: "任务回报", discover: "推荐", inbox: "收件箱", backlog: "补发",
};

/** Where the ledger starts, said with a search that found nothing: older chat is not in it. */
function ledgerStart(entries: LedgerEntry[]): string {
  const first = entries[0];
  return first === undefined ? "（聊天记录还是空的）" : `（聊天记录从 ${entryStamp(first.time)} 开始，更早的查不到）`;
}

function cut(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
}

/** One ledger entry as the bot reads it: `#id when who（where）：what`. */
export function describeEntry(e: LedgerEntry, max: number, photoPath?: (id: number) => string | undefined): string {
  const who = e.from === "me" ? "机主" : "你";
  const where = e.ch === "desktop" ? `电脑${e.dev === undefined ? "" : `·${e.dev}`}` : "微信";
  const origin = e.origin === undefined ? "" : `·${ORIGIN_LABEL[e.origin] ?? e.origin}`;
  let what = "";
  if (e.kind === "photo") {
    const file = photoPath?.(e.id);
    what = `[照片${file === undefined ? "" : `，文件 ${file}`}]`;
  } else if (e.kind === "voice") {
    what = `[语音${e.dur === undefined ? "" : ` ${e.dur} 秒`}]`;
  } else if (e.kind === "file") {
    what = `[文件${e.file === undefined ? "" : ` ${e.file.name}${e.file.size === undefined ? "" : `（${e.file.size}）`}`}]`;
  }
  const text = e.text === undefined || e.text.trim() === "" ? "" : cut(e.text, max);
  const quote = e.quote === undefined || e.quote.trim() === "" ? "" : `（引用：${cut(e.quote, 60)}）`;
  return `#${e.id} ${entryStamp(e.time)} ${who}（${where}${origin}）：${[what, text].filter((s) => s !== "").join(" ")}${quote}`;
}

/** A whole number from a string the model may have padded, or undefined for "" / junk. */
function positiveInt(value: unknown): number | undefined {
  const raw = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim().replace(/^#/, "") : "";
  if (!/^\d{1,9}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n > 0 ? n : undefined;
}

export type ChatHistoryArgs = { query?: string; mode?: string; around?: string | number };

/** The tool's work, apart from registration (tests call this directly). */
export async function chatHistory(
  args: ChatHistoryArgs,
  deps: ChatHistoryDeps,
  signal?: AbortSignal,
): Promise<{ ok: boolean; summary: string }> {
  const why = refusal(deps);
  if (why !== undefined) return { ok: false, summary: why };
  const hub = deps.hub();
  const ledger = hub.ledger;
  const photo = (id: number): string | undefined => hub.media.path(id);

  const around = positiveInt(args.around);
  if (around !== undefined) {
    const middle = ledger.get(around);
    if (middle === undefined) return { ok: false, summary: `聊天记录里没有 #${around}（可能太早，或者编号写错了）。${ledgerStart(ledger.entries())}` };
    const lines = [
      ...ledger.before(around, AROUND_EACH_SIDE).map((e) => describeEntry(e, AROUND_CHARS, photo)),
      `→ ${describeEntry(middle, AROUND_CHARS * 2, photo)}`,
      ...ledger.since(around, AROUND_EACH_SIDE).map((e) => describeEntry(e, AROUND_CHARS, photo)),
    ];
    return { ok: true, summary: `#${around} 前后的聊天（从早到晚）：\n${lines.join("\n")}` };
  }

  const query = (args.query ?? "").trim();
  if (query === "") return { ok: false, summary: "要查什么？query 写要找的内容，或者 around 写一条消息的编号。" };
  if ([...query].length > QUERY_MAX) return { ok: false, summary: `要找的内容太长了（最多 ${QUERY_MAX} 字），挑几个关键的说法再查。` };

  const index = deps.semantic();
  const meaningReady = index !== undefined && index.available;
  const wantWords = (args.mode ?? "").trim() === "words";
  const note: string[] = [];
  if (!wantWords && meaningReady) {
    try {
      const found = await index.search(query, MEANING_LIMIT, signal);
      const lines = found.results.map((e) => describeEntry(e, HIT_CHARS, photo));
      if (found.indexable > found.indexed) note.push(`（索引还在补，${found.indexed}/${found.indexable} 条已能按意思搜到）`);
      logger.info(`${CHAT_HISTORY_TOOL}: by meaning, ${lines.length} hits for ${[...query].length} chars`);
      if (lines.length === 0) return { ok: true, summary: `按意思没找到和「${cut(query, 40)}」相关的聊天。${note.join("")}${ledgerStart(ledger.entries())}` };
      return {
        ok: true,
        summary: `按意思找到的、和「${cut(query, 40)}」最相关的聊天（相关的在前，不一定是最近的）${note.join("")}：\n${lines.join("\n")}\n`
          + `要看某一条前后说了什么，用 around 写它的编号（比如 ${found.results[0].id}）。按原话、名字、数字找，用 mode=words。`,
      };
    } catch (err) {
      logger.warn(`${CHAT_HISTORY_TOOL}: by meaning failed, by words instead: ${String(err).slice(0, 200)}`);
      // Out of time (60 s) is said as such (audit HANG-8); anything else as an error.
      note.push(isTimeLimit(err) ? "（按意思搜的服务一分钟没回应，下面是按字搜的）" : "（按意思搜这次出错了，下面是按字搜的）");
    }
  } else if (!wantWords) {
    note.push("（按意思搜没有设置，下面是按字搜的）");
  }

  if (queryWords(query).length === 0) return { ok: false, summary: `「${cut(query, 40)}」里没有能按字搜的词。` };
  const all = ledger.entries();
  const found = keywordSearch(all, query, WORDS_LIMIT);
  logger.info(`${CHAT_HISTORY_TOOL}: by words, ${found.total} hits`);
  if (found.total === 0) {
    return { ok: true, summary: `聊天记录里没有同时含有这些字的消息：${queryWords(query).join(" ")}。${note.join("")}换个说法、少几个词再查。${ledgerStart(all)}` };
  }
  const lines = found.results.map((e) => describeEntry(e, HIT_CHARS, photo));
  return {
    ok: true,
    summary: `按字找到 ${found.total} 条${found.total > lines.length ? `，下面是最近的 ${lines.length} 条` : ""}（新的在前）${note.join("")}：\n${lines.join("\n")}\n`
      + `要看某一条前后说了什么，用 around 写它的编号。`,
  };
}

/** Register search_chat_history on the WeChat bot's agent (bridge.ts ensureTools, on every install). */
export function registerChatHistoryTool(agentCtx: Context, deps: ChatHistoryDeps): void {
  agentCtx.tools.register(
    defineTool({
      name: CHAT_HISTORY_TOOL,
      description:
        "Look up what the owner and you said to each other before, in the whole chat history (WeChat and this computer's chat, "
        + "including everything that has been compacted out of this conversation). Use it whenever the owner asks about "
        + "something said, sent or decided earlier (之前说过 / 上次 / 那天 / 我跟你讲过 / 那个照片、文件、地址、价格…) or "
        + "you need an old fact that is no longer in front of you — before answering, and instead of guessing or "
        + "grepping session files. Default search is by MEANING (finds it even in other words; ranked by relevance, "
        + "not by date); mode=words finds exact names, numbers, codes (newest first). Each hit starts with its "
        + "number (#1234): pass it as around to read the messages before and after it. Read-only, owner only. "
        + "Answer from what it returns; if it finds nothing, say so.",
      parameters: {
        query: {
          type: "string",
          description: "What to look for, in a few words (e.g. 聚餐 谁付的钱, 周报 提纲). Empty when you use around.",
        },
        mode: {
          type: "string",
          enum: ["meaning", "words"],
          description: "meaning (the default): by meaning. words: messages that contain every word of the query.",
        },
        around: {
          type: "string",
          description: "A message number from an earlier result (#1234 or 1234): shows the messages around it instead of searching. Empty to search.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            summary: { type: "string", required: true },
          },
        },
        render: (_args, value) => [{ type: "text", text: value.summary }],
      },
      async execute(args, exec) {
        const signal = (exec as { signal?: AbortSignal } | undefined)?.signal;
        try {
          return await chatHistory(args as ChatHistoryArgs, deps, signal);
        } catch (err) {
          logger.warn(`${CHAT_HISTORY_TOOL}: failed: ${String(err).slice(0, 200)}`);
          return { ok: false, summary: `聊天记录这次没查成：${String((err as Error)?.message ?? err).slice(0, 160)}` };
        }
      },
    }),
  );
}
