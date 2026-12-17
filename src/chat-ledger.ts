/**
 * The owner's chat with the bot, as one list: what they wrote on WeChat, what
 * the bot sent them on WeChat, and what the two said in the desktop pet. The
 * desktop pet (pet-route.ts) reads it to show the conversation.
 *
 * Append-only JSON lines in `<state>/chat-ledger.jsonl` (0600), one entry per
 * line. All of it is kept in memory (up to `LEDGER_KEEP` entries), so the pet
 * can page back to the very first message and search all of it; past
 * `LEDGER_MAX_BYTES` the file is moved to `.1` (one old file is kept) and a new
 * one begun — at a chat's pace that is decades away, and only a backstop.
 *
 * ## Older history
 *
 * A `<state>/chat-ledger.import.jsonl` (entries without ids, written by a tool
 * that reads the bot's session logs) is merged in once, when the ledger loads:
 * whatever in it is older than the ledger's first entry goes in front, every
 * entry is numbered again from 1, and the epoch changes, so a pet that held the
 * old ids reloads. The files as they were are kept beside it
 * (`*.before-import-<time>`), and the import file is renamed
 * `*.merged-<time>`. A crash part way leaves the import file in place and the
 * next load does it again from the same files.
 *
 * ## Ids and the epoch
 *
 * Ids count up by one and are never given out twice. Each id is written to
 * `<state>/chat-ledger.state.json` (0600) before its line is, so one whose line
 * never reached the disk (a full disk) stays used, and deleting the jsonl
 * file does not start the count again. The same file holds the epoch: a random
 * string made when the ledger starts with neither a ledger file nor that state,
 * kept from then on. A client that sees another epoch drops what it has: the
 * ids it holds belong to a ledger that is gone.
 *
 * Rotation moves the live file to `.0` first and then onto `.1`, so it can be
 * cut off between the two steps; whatever `.0` is left behind is moved onto
 * `.1` before anything else happens (the next load or rotation).
 *
 * What goes in is decided by the callers (pet-hub.ts): only the owner's
 * one-to-one chat, never other people on the allow list.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { renameSyncRetry } from "./fs-retry.js";
import type { SentLabel } from "./delivery-tap.js";
import type { MessageItem, SendMessageReq, WeixinMessage } from "./ilink/api/types.js";
import { MessageItemType } from "./ilink/api/types.js";
import { logger } from "./ilink/util/logger.js";
import { lookupQuoteMessage } from "./quote-history.js";

/**
 * How the ledger marks the bot's own messages (`from`): what is kept in memory
 * and served to a client that asks for it (pet-route.ts, `neutral=1`).
 */
export const BOT_FROM = "bot" as const;
/**
 * What versions before 2.0 wrote instead, and what the file still gets for now
 * (diskLine): a version before 2.0 reads no other value and drops every other
 * line, and its merge of older history would write them out of the file, so a
 * rollback would lose what the bot said since the upgrade. A reader takes either
 * as BOT_FROM. Desktop apps written before 2.0 compare `from` with it, so
 * pet-route.ts hands it to every client that does not ask for the new value.
 */
// Compatibility with the data and apps of versions before 2.0: the one place the old value is written out.
export const OLD_BOT_FROM = "dimoo" as const;

/** One message, exactly as the desktop client decodes it. */
export type LedgerEntry = {
  id: number;
  from: "me" | typeof BOT_FROM;
  kind: "text" | "photo" | "voice" | "file";
  text?: string;
  /** When it was written (epoch ms). */
  time: number;
  ch: "wechat" | "desktop";
  /** What a WeChat reply quoted (引用), or what a desktop message quoted (a few words of it). */
  quote?: string;
  /** The entry a desktop message quoted, so a page can jump back to it (WeChat quotes have none). */
  quoteId?: number;
  /** Voice length, seconds. */
  dur?: number;
  /** Name and a human size ("24 KB"). */
  file?: { name: string; size: string };
  /**
   * A message the bot sent on its own, not as a reply: a reminder or 「任务」
   * turn (`schedule`), a notification from another conversation or from
   * Claude/Codex (`notify`), the digest of what WeChat refused earlier
   * (`backlog`), later a task report (`task`) or a recommendation (`discover`).
   * The desktop pet shows these too (PROACTIVE), the digest excepted: its items
   * were shown when they happened.
   */
  origin?: Origin;
  /** Which computer a desktop message was typed on ("mac", "windows"). */
  dev?: string;
};

export type Origin = "schedule" | "notify" | "backlog" | "task" | "discover" | "inbox";
const ORIGINS = new Set<string>(["schedule", "notify", "backlog", "task", "discover", "inbox"]);
/** The origins the desktop pet shows beside its own conversation (`inbox`: the inbox's summaries and its results for the owner, inbox.ts). */
export const PROACTIVE: ReadonlySet<string> = new Set(["schedule", "notify", "task", "discover", "inbox"]);
/** A device name: short, lower case (what a pet says it is). */
export const DEVICE = /^[a-z][a-z0-9-]{0,23}$/;

export function isOrigin(value: unknown): value is Origin {
  return typeof value === "string" && ORIGINS.has(value);
}

/** An entry before the ledger gives it an id. */
export type NewLedgerEntry = Omit<LedgerEntry, "id">;

export const LEDGER_FILE = "chat-ledger.jsonl";
/** Entries kept in memory (what history, search and the event stream can serve): all of a chat's, in practice. */
export const LEDGER_KEEP = 200_000;
/** The live file is rotated past this size (tens of years of chat). */
export const LEDGER_MAX_BYTES = 64 * 1024 * 1024;
/** A quote longer than this is cut (it is context, not the message). */
const QUOTE_MAX = 300;

const FROM = new Set(["me", BOT_FROM, OLD_BOT_FROM]);
const KINDS = new Set(["text", "photo", "voice", "file"]);
const CHANNELS = new Set(["wechat", "desktop"]);

/**
 * A lone UTF-16 surrogate (half an emoji, from a cut somewhere upstream) made
 * into U+FFFD: JSON.stringify writes it as an escape that strict decoders, the
 * desktop client's included, refuse, and one bad entry would fail the whole
 * history response.
 */
export function wellFormed(text: string): string {
  return (text as string & { toWellFormed(): string }).toWellFormed();
}

/**
 * The entry with its fields in the contract's order and nothing else: what is
 * kept, served and broadcast is always this shape (and what is written, but for
 * the bot's `from`: diskLine).
 */
function shape(e: LedgerEntry): LedgerEntry {
  const out: Record<string, unknown> = { id: e.id, from: e.from === "me" ? "me" : BOT_FROM, kind: e.kind };
  if (typeof e.text === "string") out.text = wellFormed(e.text);
  out.time = e.time;
  out.ch = e.ch;
  if (typeof e.quote === "string" && e.quote !== "") out.quote = wellFormed(e.quote);
  // A quoted id that is not a positive integer is dropped, not the entry.
  if (out.quote !== undefined && Number.isSafeInteger(e.quoteId) && (e.quoteId as number) > 0) out.quoteId = e.quoteId;
  if (typeof e.dur === "number" && Number.isFinite(e.dur)) out.dur = Math.round(e.dur);
  if (e.file !== undefined) out.file = { name: wellFormed(String(e.file.name)), size: String(e.file.size) };
  // An origin or device this version does not know is dropped, not the entry: a newer writer's line still reads.
  if (isOrigin(e.origin)) out.origin = e.origin;
  if (typeof e.dev === "string" && DEVICE.test(e.dev)) out.dev = e.dev;
  return out as LedgerEntry;
}

/**
 * One entry as its line in the file: the bot's with OLD_BOT_FROM, which every
 * version reads, so going back to a version before 2.0 keeps the whole chat.
 * (Writing BOT_FROM waits until no version anyone goes back to reads only the
 * old value; reading already takes both.)
 */
export function diskLine(e: LedgerEntry): string {
  return `${JSON.stringify(e.from === "me" ? e : { ...e, from: OLD_BOT_FROM })}\n`;
}

/** Where the high-water mark and the epoch live: `chat-ledger.jsonl` → `chat-ledger.state.json`. */
function statePath(file: string): string {
  return path.join(path.dirname(file), `${path.basename(file).replace(/\.jsonl$/, "")}.state.json`);
}

/** Older history waiting to be merged in: `chat-ledger.jsonl` → `chat-ledger.import.jsonl`. */
export function importPath(file: string): string {
  return path.join(path.dirname(file), `${path.basename(file).replace(/\.jsonl$/, "")}.import.jsonl`);
}

/** `20260102-030405`: when a merge kept the files as they were. */
function fileStamp(now: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

type LedgerState = { epoch: string; lastId: number };

function readState(file: string): LedgerState | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<LedgerState>;
    if (typeof raw.epoch === "string" && raw.epoch !== "" && Number.isSafeInteger(raw.lastId) && (raw.lastId as number) >= 0) {
      return { epoch: raw.epoch, lastId: raw.lastId as number };
    }
  } catch {
    // missing or unreadable: as if there were none
  }
  return undefined;
}

/** One line of the file, or undefined for a line that is not an entry (a torn write). */
export function parseLedgerLine(line: string): LedgerEntry | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object") return undefined;
  const e = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(e.id) || (e.id as number) <= 0) return undefined;
  if (!FROM.has(e.from as string) || !KINDS.has(e.kind as string) || !CHANNELS.has(e.ch as string)) return undefined;
  if (typeof e.time !== "number" || !Number.isFinite(e.time)) return undefined;
  if (e.text !== undefined && typeof e.text !== "string") return undefined;
  if (e.quote !== undefined && typeof e.quote !== "string") return undefined;
  if (e.dur !== undefined && typeof e.dur !== "number") return undefined;
  const file = e.file as { name?: unknown; size?: unknown } | undefined;
  if (file !== undefined && (file === null || typeof file.name !== "string" || typeof file.size !== "string")) return undefined;
  return shape(e as unknown as LedgerEntry);
}

/** One line of an import file: an entry without its id (one that has one keeps nothing of it), or undefined. */
export function parseImportLine(line: string): NewLedgerEntry | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entry = parseLedgerLine(JSON.stringify({ ...(raw as Record<string, unknown>), id: 1 }));
  if (entry === undefined) return undefined;
  const { id: _id, ...rest } = entry;
  return rest;
}

/**
 * The newest `want` entries of a file, oldest first, and whether it ends
 * mid-line. Lines are parsed from the end, so a full 5 MB file costs a split,
 * not tens of thousands of JSON.parse calls. A missing file has none.
 */
function readLedgerFile(file: string, want: number): { entries: LedgerEntry[]; bytes: number; torn: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    return { entries: [], bytes: 0, torn: false };
  }
  const lines = text.split("\n");
  const newestFirst: LedgerEntry[] = [];
  for (let i = lines.length - 1; i >= 0 && newestFirst.length < want; i -= 1) {
    if (lines[i].trim() === "") continue;
    const entry = parseLedgerLine(lines[i]);
    if (entry !== undefined) newestFirst.push(entry);
  }
  return { entries: newestFirst.reverse(), bytes: Buffer.byteLength(text), torn: text !== "" && !text.endsWith("\n") };
}

export class ChatLedger {
  readonly file: string;
  /** The high-water mark and the epoch (see the module comment). */
  readonly stateFile: string;
  private readonly keep: number;
  private readonly maxBytes: number;
  private loaded = false;
  /** The newest entries, oldest first, ids increasing. */
  private ring: LedgerEntry[] = [];
  /** The newest id given out: the high-water mark, never lowered. */
  private last = 0;
  private epochValue = "";
  /** Bytes in the live file, as far as this process knows. */
  private bytes = 0;
  /** The live file ends mid-line (a write was cut off): the next line starts on a new one. */
  private torn = false;
  private readonly listeners = new Set<(entry: LedgerEntry) => void>();

  constructor(file: string, opts: { keep?: number; maxBytes?: number } = {}) {
    this.file = file;
    this.stateFile = statePath(file);
    this.keep = Math.max(1, opts.keep ?? LEDGER_KEEP);
    this.maxBytes = Math.max(1, opts.maxBytes ?? LEDGER_MAX_BYTES);
  }

  /** The newest id given out (0 when the ledger is empty), even if its line never reached the disk. */
  get lastId(): number {
    this.load();
    return this.last;
  }

  /** The ledger's identity: the same for as long as its ids go on, new when they start again at 1. */
  get epoch(): string {
    this.load();
    return this.epochValue;
  }

  /** Every entry in memory, oldest first. */
  entries(): LedgerEntry[] {
    this.load();
    return [...this.ring];
  }

  /** The oldest entry's id (0 when there is none): a reader paging back knows it has reached the start. */
  get firstId(): number {
    this.load();
    return this.ring.length === 0 ? 0 : this.ring[0].id;
  }

  /** How many entries there are. */
  get size(): number {
    this.load();
    return this.ring.length;
  }

  /**
   * Entries before `before`, oldest first, at most `limit`: the `limit` just
   * before it, so a reader paging back sees no gap.
   */
  before(before: number, limit: number): LedgerEntry[] {
    this.load();
    const n = Math.max(0, Math.trunc(limit));
    if (n === 0) return [];
    let lo = 0;
    let hi = this.ring.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ring[mid].id < before) lo = mid + 1;
      else hi = mid;
    }
    return this.ring.slice(Math.max(0, lo - n), lo);
  }

  /**
   * Entries after `after`, oldest first, at most `limit`: the first `limit`
   * after it (so a reader can page forward with no gap), or without `after` the
   * newest `limit`. Only what is in memory.
   */
  since(after: number | undefined, limit: number): LedgerEntry[] {
    this.load();
    const n = Math.max(0, Math.trunc(limit));
    if (n === 0) return [];
    if (after === undefined) return this.ring.slice(Math.max(0, this.ring.length - n));
    let start = 0;
    while (start < this.ring.length && this.ring[start].id <= after) start += 1;
    return this.ring.slice(start, start + n);
  }

  /**
   * Add one entry: it gets the next id, which is recorded as used before the
   * line is written (so it is never given out again, whatever happens to the
   * line), then the line goes to disk and the entry to every subscriber.
   */
  append(input: NewLedgerEntry): LedgerEntry {
    this.load();
    const entry = shape({ ...input, id: this.last + 1 } as LedgerEntry);
    this.last = entry.id;
    this.saveState();
    this.write(diskLine(entry));
    this.ring.push(entry);
    if (this.ring.length > this.keep) this.ring.splice(0, this.ring.length - this.keep);
    for (const listener of [...this.listeners]) {
      try {
        listener(entry);
      } catch (err) {
        logger.warn(`chat-ledger: a subscriber failed: ${String(err).slice(0, 160)}`);
      }
    }
    return entry;
  }

  /** The entry with this id, if it is in memory. */
  get(id: number): LedgerEntry | undefined {
    this.load();
    let lo = 0;
    let hi = this.ring.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const at = this.ring[mid].id;
      if (at === id) return this.ring[mid];
      if (at < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  /** Hear about every appended entry until the returned function is called. */
  subscribe(listener: (entry: LedgerEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const staging = `${this.file}.0`;
    const older = `${this.file}.1`;
    // A rotation that stopped after moving the live file aside: finish it.
    if (fs.existsSync(staging)) {
      try {
        renameSyncRetry(staging, older);
        logger.info(`chat-ledger: finished a rotation that was cut off (${path.basename(staging)} → ${path.basename(older)})`);
      } catch (err) {
        logger.warn(`chat-ledger: could not finish an interrupted rotation: ${String(err).slice(0, 160)}`);
      }
    }
    // Newest first: the live file, then whatever older file is needed to fill memory.
    // An older file only adds ids below the live file's first: after a merge
    // numbered everything again, one left behind by a crash holds old ids.
    const live = readLedgerFile(this.file, this.keep);
    const liveFirst = live.entries.length === 0 ? Infinity : live.entries[0].id;
    const collected = [live.entries];
    let have = live.entries.length;
    for (const file of [staging, older]) {
      if (have >= this.keep) break;
      const part = readLedgerFile(file, this.keep - have).entries.filter((e) => e.id < liveFirst);
      collected.unshift(part);
      have += part.length;
    }
    const seen = new Set<number>();
    const all = collected.flat()
      .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
      .sort((a, b) => a.id - b.id);
    // The high-water mark wins over the files: an id whose line was lost, or a
    // jsonl file someone deleted, does not bring old ids back.
    const state = readState(this.stateFile);
    const inFiles = all.length === 0 ? 0 : all[all.length - 1].id;
    this.last = Math.max(inFiles, state?.lastId ?? 0);
    this.ring = all.slice(Math.max(0, all.length - this.keep));
    this.bytes = live.bytes;
    this.torn = live.torn;
    if (live.bytes > 0) {
      try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
    }
    // A ledger with no state yet gets its epoch now: a fresh one (no files
    // either), or one whose state was lost (the ids go on, the epoch is new, so
    // a client re-reads rather than trusting what it holds).
    this.epochValue = state?.epoch ?? randomUUID();
    if (state === undefined || state.lastId !== this.last) this.saveState();
    this.mergeImport();
  }

  /**
   * Older history (`chat-ledger.import.jsonl`) in front of the ledger, once
   * (see the module comment). Order matters for a crash part way: the merged
   * file is written aside first, then the new epoch and high-water mark, then
   * the file takes the live one's place, and the import file goes last — so
   * until it is gone, the next load does the merge again from the same files.
   */
  private mergeImport(): void {
    const source = importPath(this.file);
    let text: string;
    try {
      text = fs.readFileSync(source, "utf-8");
    } catch {
      return; // nothing to merge: the usual case
    }
    const stamp = fileStamp();
    const retire = (): void => {
      try {
        renameSyncRetry(source, `${source}.merged-${stamp}`);
      } catch (err) {
        logger.warn(`chat-ledger: could not set ${path.basename(source)} aside: ${String(err).slice(0, 160)}`);
      }
    };
    // Everything on disk, not only what fits in memory: the merged file replaces all of it.
    const live = readLedgerFile(this.file, Infinity).entries;
    const liveFirst = live.length === 0 ? Infinity : live[0].id;
    const olderOnDisk = [`${this.file}.0`, `${this.file}.1`]
      .flatMap((f) => readLedgerFile(f, Infinity).entries)
      .filter((e) => e.id < liveFirst);
    const seen = new Set<number>();
    const existing = [...olderOnDisk, ...live]
      .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
      .sort((a, b) => a.id - b.id);
    const cutoff = existing.length === 0 ? Infinity : existing[0].time;
    const older = text.split("\n")
      .map((line) => (line.trim() === "" ? undefined : parseImportLine(line)))
      .filter((e): e is NewLedgerEntry => e !== undefined && e.time < cutoff)
      .sort((a, b) => a.time - b.time);
    if (older.length === 0) {
      logger.info(`chat-ledger: ${path.basename(source)} has nothing older than the ledger; set aside`);
      retire();
      return;
    }
    const merged = [...older, ...existing].map((e, i) => shape({ ...e, id: i + 1 } as LedgerEntry));
    const body = merged.map(diskLine).join("");
    const tmp = `${this.file}.merging`;
    try {
      for (const f of [this.file, `${this.file}.0`, `${this.file}.1`, this.stateFile]) {
        if (fs.existsSync(f)) fs.copyFileSync(f, `${f}.before-import-${stamp}`);
      }
      fs.writeFileSync(tmp, body, { mode: 0o600 });
    } catch (err) {
      logger.warn(`chat-ledger: could not merge ${path.basename(source)} (left for the next start): ${String(err).slice(0, 160)}`);
      return;
    }
    const epoch = randomUUID();
    const previous = { epoch: this.epochValue, last: this.last };
    this.epochValue = epoch;
    this.last = merged.length;
    this.saveState();
    try {
      renameSyncRetry(tmp, this.file);
    } catch (err) {
      // The old file is still the live one: put the old state back with it.
      this.epochValue = previous.epoch;
      this.last = previous.last;
      this.saveState();
      logger.warn(`chat-ledger: could not put the merged file in place (left for the next start): ${String(err).slice(0, 160)}`);
      return;
    }
    for (const f of [`${this.file}.0`, `${this.file}.1`]) {
      try { fs.rmSync(f, { force: true }); } catch { /* its ids are below the live file's: ignored on load */ }
    }
    retire();
    this.ring = merged.slice(Math.max(0, merged.length - this.keep));
    this.bytes = Buffer.byteLength(body);
    this.torn = false;
    logger.info(`chat-ledger: merged ${older.length} older messages from ${path.basename(source)}; ${merged.length} in all, new epoch`);
  }

  /** Write the high-water mark and the epoch (0600, replaced whole). */
  private saveState(): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ epoch: this.epochValue, lastId: this.last })}\n`, { mode: 0o600 });
      renameSyncRetry(tmp, this.stateFile);
    } catch (err) {
      logger.warn(`chat-ledger: could not save ${this.stateFile}: ${String(err).slice(0, 160)}`);
    }
  }

  private write(line: string): void {
    try {
      const bytes = Buffer.byteLength(line);
      if (this.bytes > 0 && this.bytes + bytes > this.maxBytes) this.rotate();
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const text = this.torn ? `\n${line}` : line;
      const created = this.bytes === 0 && !fs.existsSync(this.file);
      fs.appendFileSync(this.file, text, { mode: 0o600 });
      // `mode` only applies when the file is created; a file someone else made stays as it was otherwise.
      if (created) {
        try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
      }
      this.bytes += Buffer.byteLength(text);
      this.torn = false;
    } catch (err) {
      // The entry still reaches memory and the subscribers: losing it on disk beats losing it everywhere.
      // Part of the line may be on disk: the next one starts on a line of its own.
      this.torn = true;
      logger.warn(`chat-ledger: could not write ${this.file}: ${String(err).slice(0, 160)}`);
    }
  }

  /** Live file → `.0` → `.1`, finishing an earlier rotation's leftover `.0` first. */
  private rotate(): void {
    const staging = `${this.file}.0`;
    const older = `${this.file}.1`;
    try {
      if (fs.existsSync(staging)) renameSyncRetry(staging, older);
      renameSyncRetry(this.file, staging);
    } catch (err) {
      // Try again only after another full file's worth, not on every message.
      this.bytes = 0;
      logger.warn(`chat-ledger: rotation failed, writing on: ${String(err).slice(0, 160)}`);
      return;
    }
    this.bytes = 0;
    this.torn = false;
    try {
      renameSyncRetry(staging, older);
    } catch (err) {
      logger.warn(`chat-ledger: rotation stopped half way (finished next time): ${String(err).slice(0, 160)}`);
    }
  }
}

// ------------------------------------------------------------ entry builders

/** `24 KB`, `2.3 MB`; undefined when the size is not known. */
export function humanSize(bytes: number | undefined): string | undefined {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${units[unit]}`;
}

/** WeChat gives sizes as numbers or numeric strings. */
function bytesOf(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function seconds(ms: unknown): number | undefined {
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 1000)) : undefined;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** A quoted item, in a word or its own text. */
function quotedItem(item: MessageItem): string | undefined {
  switch (item.type) {
    case MessageItemType.TEXT: {
      const text = item.text_item?.text;
      return text == null || String(text).trim() === "" ? undefined : String(text).trim();
    }
    case MessageItemType.VOICE: return item.voice_item?.text?.trim() || "[语音]";
    case MessageItemType.IMAGE: return "[图片]";
    case MessageItemType.FILE: return item.file_item?.file_name?.trim() ? `[文件] ${item.file_item.file_name.trim()}` : "[文件]";
    case MessageItemType.VIDEO: return "[视频]";
    default: return undefined;
  }
}

/**
 * What a WeChat reply quoted: the summary WeChat sends with it and the quoted
 * item, else what this machine remembers under the quoted message's id.
 */
function quoteOf(item: MessageItem): string | undefined {
  const ref = item.ref_msg;
  if (ref === undefined || ref === null) return undefined;
  const parts: string[] = [];
  const title = ref.title?.trim();
  if (title) parts.push(title);
  const inner = ref.message_item === undefined ? undefined : quotedItem(ref.message_item);
  if (inner !== undefined && inner !== title) parts.push(inner);
  if (parts.length === 0 && ref.message_item?.msg_id !== undefined) {
    const hit = lookupQuoteMessage(String(ref.message_item.msg_id));
    if (hit?.text) parts.push(hit.text);
    else if (hit?.imagePath) parts.push("[图片]");
  }
  const quote = parts.join(" | ").trim();
  return quote === "" ? undefined : clip(quote, QUOTE_MAX);
}

/**
 * A message the owner sent on WeChat, one entry per item (text, photo, voice
 * with WeChat's transcript, file; a video counts as a file).
 */
export function receivedEntries(msg: WeixinMessage, now: number = Date.now()): NewLedgerEntry[] {
  return receivedItems(msg, now).map((x) => x.entry);
}

/** The same, each with the index of the item it came from (a photo's file arrives later, by that index). */
export function receivedItems(msg: WeixinMessage, now: number = Date.now()): Array<{ index: number; entry: NewLedgerEntry }> {
  const time = typeof msg.create_time_ms === "number" && msg.create_time_ms > 0 ? msg.create_time_ms : now;
  const base = { from: "me" as const, time, ch: "wechat" as const };
  const out: Array<{ index: number; entry: NewLedgerEntry }> = [];
  const push = (entry: NewLedgerEntry): void => { out.push({ index, entry }); };
  let index = -1;
  for (const item of msg.item_list ?? []) {
    index += 1;
    switch (item.type) {
      case MessageItemType.TEXT: {
        const text = item.text_item?.text;
        if (text == null || String(text).trim() === "") break;
        const quote = quoteOf(item);
        push({ ...base, kind: "text", text: String(text), ...(quote === undefined ? {} : { quote }) });
        break;
      }
      case MessageItemType.IMAGE:
        push({ ...base, kind: "photo" });
        break;
      case MessageItemType.VOICE: {
        const text = item.voice_item?.text?.trim();
        const dur = seconds(item.voice_item?.playtime);
        push({ ...base, kind: "voice", ...(text ? { text } : {}), ...(dur === undefined ? {} : { dur }) });
        break;
      }
      case MessageItemType.FILE:
        push({
          ...base,
          kind: "file",
          file: { name: item.file_item?.file_name?.trim() || "文件", size: humanSize(bytesOf(item.file_item?.len)) ?? "" },
        });
        break;
      case MessageItemType.VIDEO:
        push({ ...base, kind: "file", file: { name: "视频", size: humanSize(bytesOf(item.video_item?.video_size)) ?? "" } });
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * A message the iLink server accepted for delivery, one entry per item. A
 * caption is its own request (and its own bubble on the phone), so it comes
 * through here as a text of its own.
 */
export function sentEntries(body: SendMessageReq, label?: SentLabel, now: number = Date.now(), origin?: Origin): NewLedgerEntry[] {
  const base = { from: BOT_FROM, time: now, ch: "wechat" as const, ...(origin === undefined ? {} : { origin }) };
  const named = label === undefined ? undefined : { name: label.name, size: humanSize(label.bytes) ?? "" };
  const out: NewLedgerEntry[] = [];
  for (const item of body.msg?.item_list ?? []) {
    switch (item.type) {
      case MessageItemType.TEXT: {
        const text = item.text_item?.text;
        if (text == null || String(text) === "") break;
        out.push({ ...base, kind: "text", text: String(text) });
        break;
      }
      case MessageItemType.IMAGE:
        out.push({ ...base, kind: "photo", ...(named === undefined ? {} : { file: named }) });
        break;
      case MessageItemType.FILE:
        out.push({
          ...base,
          kind: "file",
          file: {
            name: label?.name ?? (item.file_item?.file_name?.trim() || "文件"),
            size: humanSize(label?.bytes ?? bytesOf(item.file_item?.len)) ?? "",
          },
        });
        break;
      case MessageItemType.VIDEO:
        out.push({
          ...base,
          kind: "file",
          file: { name: label?.name ?? "视频", size: humanSize(label?.bytes ?? bytesOf(item.video_item?.video_size)) ?? "" },
        });
        break;
      case MessageItemType.VOICE: {
        const text = item.voice_item?.text?.trim();
        const dur = seconds(item.voice_item?.playtime);
        out.push({ ...base, kind: "voice", ...(text ? { text } : {}), ...(dur === undefined ? {} : { dur }) });
        break;
      }
      default:
        break;
    }
  }
  return out;
}
