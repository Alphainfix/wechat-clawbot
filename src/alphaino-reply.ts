/**
 * A reply in an AlphainO comment thread, written the way AlphainO writes its
 * own (AlphainO src/comments/store.ts `reply`) and by the rules the AlphainO
 * side set down for clawbot (its comment-log contract):
 * one event file, Orbit's journal event `{schema: 1, id, entity: "comment",
 * entityId, actor, at, parents: [], patch: {taskId: "", text, deleted: false,
 * documentId, parentId}}` in `<vault>/<data folder>/comments/<UTC month of
 * at>/<event id>.json`, UTF-8 without a BOM.
 *
 * Before writing it reads the journal the way AlphainO does, and writes only
 * into a thread that is still there: its root not hidden by a delete receipt,
 * not resolved, still alive, the comment it answers not deleted, the note still
 * in the vault. A withdrawal can be late (AlphainO holds a delete for its 10 s
 * undo and retries a failed send), so this is checked again at the last moment.
 *
 * The ids come from the answer's place (login, the comment answered, which
 * answer to it this is), so a second try finds the first instead of writing it
 * twice. The file is written under comments/.tmp/ (AlphainO never lists a
 * folder starting with a dot, so it never sees a file come and go there while
 * it lists the month) and renamed into its month, never over a file that is
 * there: AlphainO reads a path once, and a file written over would stay old on
 * this computer.
 *
 * AlphainO's reader drops an event whose patch has a key it does not know, so
 * nothing beyond those fields goes in.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { renameSyncRetry } from "./fs-retry.js";

/** Orbit's limit on one event file; a reply is cut to stay under it. */
const MAX_EVENT_BYTES = 64 * 1024;
const MARGIN = 2 * 1024;
/** AlphainO's own limit on a comment's text (JS length), checked when it writes one. */
const MAX_TEXT = 10_000;
/** Orbit's login rule (AlphainO journal.ts). */
export const LOGIN = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
/** Names AlphainO keeps for itself (agents/inbox.ts). */
const RESERVED = new Set(["user", "alphaino", "claude"]);
/** A comment's id: a lowercase UUID. */
export const COMMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An event file's name, as AlphainO lists them (any case). */
const EVENT_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
/** A delete receipt's name: its id, lowercase. */
const RECEIPT_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const PATCH_KEYS = new Set(["taskId", "text", "deleted", "documentId", "parentId", "anchor", "resolved", "decisionId"]);
/** What a comment's events set (decisionId passes the check and is dropped). */
const FOLD_KEYS = ["taskId", "text", "deleted", "documentId", "parentId", "anchor", "resolved"] as const;
/** An anchor's text fields (AlphainO journal.ts). */
const ANCHOR_TEXTS = ["path", "documentKey", "documentHash", "textHash", "quote", "prefix", "suffix"] as const;
/** clawbot's name space for its reply ids (UUIDv5). */
const REPLY_NAMESPACE = "175b0a5f-5a06-4dcb-8719-1f860999fe3e";
const TMP = ".tmp";
/** A file of ours left in .tmp longer than this is from a try that stopped. */
const TMP_STALE_MS = 24 * 3_600_000;

/** Why a reply waits: the comment it answers is not on this computer yet. */
export const NOT_SYNCED_YET = "那条评论还没同步到这台电脑";

export class ReplyError extends Error {
  /**
   * The comment (or its note) is not on this computer yet: written on another one, it may still be
   * syncing (often a minute or two). Worth trying again.
   */
  readonly notYet: boolean;
  constructor(message: string, notYet = false) {
    super(message);
    this.notYet = notYet;
  }
}

/** A name-based UUID (RFC 9562 version 5): the same name, the same id. */
export function uuidv5(name: string, namespace: string = REPLY_NAMESPACE): string {
  const hash = createHash("sha1").update(Buffer.from(namespace.replace(/-/g, ""), "hex")).update(name, "utf8").digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = ((b[6] as number) & 0x0f) | 0x50;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The folder `dataFolder` names inside `vaultRoot`, or a ReplyError: relative,
 * no `..`, and it must already hold `comments/` (this writes into a journal
 * AlphainO made, never starts one).
 */
export function commentsFolder(vaultRoot: string, dataFolder: string): string {
  if (dataFolder.trim() === "" || path.isAbsolute(dataFolder) || dataFolder.split(/[\\/]/).includes("..")) {
    throw new ReplyError(`数据文件夹「${dataFolder}」不对（要库里的相对路径）`);
  }
  const root = path.resolve(vaultRoot);
  const folder = path.resolve(root, dataFolder, "comments");
  if (!folder.startsWith(root + path.sep)) throw new ReplyError(`数据文件夹「${dataFolder}」不在库里`);
  let isDir = false;
  try {
    isDir = fs.statSync(folder).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new ReplyError(`库里没有评论文件夹 ${path.relative(root, folder)}`);
  return folder;
}

// ------------------------------------------------------------------ reading the journal

type JournalEvent = {
  schema: 1;
  id: string;
  entity: "comment" | "reaction";
  entityId: string;
  actor: string;
  at: string;
  parents: string[];
  patch: Record<string, unknown>;
};

/** A place in a note, as far as this needs it. */
export type CommentAnchor = { kind: "document" | "range"; path: string; from: number; to: number } & Record<string, unknown>;

/** A comment folded from its events, as AlphainO folds it. */
export type CommentRecord = {
  id: string;
  owner: string;
  createdAt: string;
  updatedAt: string;
  taskId: string;
  text: string;
  deleted: boolean;
  documentId: string;
  parentId: string;
  anchor: CommentAnchor | null;
  resolved: boolean;
};

export type Journal = {
  /** Every comment, the hidden ones too. */
  comments: Map<string, CommentRecord>;
  /** Comments a delete receipt hides. */
  hidden: Set<string>;
  /** The id of every event file there, read or not. */
  eventFiles: Set<string>;
};

/** AlphainO's validEvent (journal.ts): anything else drops the whole event. */
function validEvent(v: unknown): v is JournalEvent {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const e = v as Record<string, unknown>;
  if (e.schema !== 1 || (e.entity !== "comment" && e.entity !== "reaction")) return false;
  if (typeof e.id !== "string" || !COMMENT_ID.test(e.id) || typeof e.entityId !== "string") return false;
  if (typeof e.actor !== "string" || e.actor === "" || typeof e.at !== "string" || Number.isNaN(Date.parse(e.at))) return false;
  if (!Array.isArray(e.parents) || !e.parents.every((p) => typeof p === "string")) return false;
  if (typeof e.patch !== "object" || e.patch === null || Array.isArray(e.patch)) return false;
  if (e.entity === "comment" && (!COMMENT_ID.test(e.entityId) || !Object.keys(e.patch).every((k) => PATCH_KEYS.has(k)))) return false;
  return true;
}

/**
 * One comment's events in the order AlphainO applies them (journal.ts): by
 * at, then id; then each one whose parents are all applied (or not in the
 * group) first; a cycle takes the first left.
 */
function ordered(events: JournalEvent[]): JournalEvent[] {
  const rest = [...events].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  const ids = new Set(events.map((e) => e.id));
  const taken = new Set<string>();
  const out: JournalEvent[] = [];
  while (rest.length > 0) {
    let i = rest.findIndex((e) => e.parents.every((p) => taken.has(p) || !ids.has(p)));
    if (i < 0) i = 0;
    const [e] = rest.splice(i, 1) as [JournalEvent];
    taken.add(e.id);
    out.push(e);
  }
  return out;
}

/** A place as AlphainO takes one (journal.ts isAnchor): every field there, of its type, the offsets in order. */
function isAnchor(value: unknown): value is CommentAnchor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  if (a.kind !== "document" && a.kind !== "range") return false;
  if (!ANCHOR_TEXTS.every((key) => typeof a[key] === "string") || !a.path) return false;
  return Number.isInteger(a.from) && Number.isInteger(a.to) && (a.from as number) >= 0 && (a.from as number) <= (a.to as number);
}

/**
 * Whether a field's value is taken (AlphainO journal.ts fieldValueFits): one of the wrong type is
 * left out and the value before it stays, so `resolved: "true"` resolves nothing.
 */
function fits(key: (typeof FOLD_KEYS)[number], value: unknown): boolean {
  if (key === "deleted" || key === "resolved") return typeof value === "boolean";
  if (key === "anchor") return value === null || isAnchor(value);
  return typeof value === "string";
}

function fold(id: string, events: JournalEvent[]): CommentRecord {
  const first = events[0] as JournalEvent;
  const record: CommentRecord = {
    id, owner: first.actor, createdAt: first.at, updatedAt: (events[events.length - 1] as JournalEvent).at,
    taskId: "", text: "", deleted: false, documentId: "", parentId: "", anchor: null, resolved: false,
  };
  const fields = record as unknown as Record<string, unknown>;
  for (const e of events) {
    for (const key of FOLD_KEYS) if (Object.hasOwn(e.patch, key) && fits(key, e.patch[key])) fields[key] = e.patch[key];
  }
  return record;
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A delete receipt's comments (journal.ts): exactly its five keys, its name its id, or none. */
async function receiptComments(file: string, name: string): Promise<string[]> {
  if (!RECEIPT_FILE.test(name)) return [];
  let v: unknown;
  try {
    v = JSON.parse(await fsp.readFile(file, "utf-8"));
  } catch {
    return [];
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return [];
  const r = v as Record<string, unknown>;
  if (Object.keys(r).sort().join() !== "actor,at,entities,id,schema") return [];
  if (r.schema !== 1 || r.id !== name.slice(0, 36) || typeof r.actor !== "string" || r.actor === "") return [];
  if (typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) return [];
  if (!Array.isArray(r.entities) || r.entities.length < 1 || r.entities.length > 10_000) return [];
  const ids: string[] = [];
  for (const entry of r.entities as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[1] !== "string") return [];
    if (entry[0] === "comment") {
      if (!COMMENT_ID.test(entry[1])) return [];
      ids.push(entry[1]);
    } else if (entry[0] !== "reaction") return [];
  }
  return ids;
}

/**
 * Every comment in a journal folder, folded as AlphainO folds them: each
 * subfolder but those starting with a dot or `purged` (the delete receipts),
 * the `<uuid>.json` files one level down, the first event of an id kept.
 */
export async function readJournal(folder: string): Promise<Journal> {
  const hidden = new Set<string>();
  const eventFiles = new Set<string>();
  const seen = new Set<string>();
  const byComment = new Map<string, JournalEvent[]>();
  const dirs = (await fsp.readdir(folder, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name).sort(byName);
  for (const dir of dirs) {
    let names: string[];
    try {
      names = (await fsp.readdir(path.join(folder, dir))).sort(byName);
    } catch {
      continue; // gone while listing
    }
    if (dir.startsWith("purged")) {
      for (const name of names) for (const id of await receiptComments(path.join(folder, dir, name), name)) hidden.add(id);
      continue;
    }
    for (const name of names) {
      if (!EVENT_FILE.test(name)) continue;
      eventFiles.add(name.slice(0, 36).toLowerCase());
      let event: unknown;
      try {
        event = JSON.parse(await fsp.readFile(path.join(folder, dir, name), "utf-8"));
      } catch {
        continue;
      }
      if (!validEvent(event) || seen.has(event.id)) continue;
      seen.add(event.id);
      if (event.entity !== "comment") continue;
      const list = byComment.get(event.entityId) ?? [];
      list.push(event);
      byComment.set(event.entityId, list);
    }
  }
  const comments = new Map<string, CommentRecord>();
  for (const [id, events] of byComment) comments.set(id, fold(id, ordered(events)));
  return { comments, hidden, eventFiles };
}

/**
 * Why a reply to `parent` in `thread` should not be written now (AlphainO's
 * own checks before a reply, store.ts), or undefined.
 */
export function threadProblem(journal: Journal, thread: string, parent: string): string | undefined {
  const shown = (id: string): CommentRecord | undefined => (journal.hidden.has(id) ? undefined : journal.comments.get(id));
  const root = shown(thread);
  if (root === undefined || root.documentId !== thread || root.anchor === null || root.parentId !== "") return "这条讨论不在了";
  if (root.resolved) return "这条讨论已经解决了";
  const replies = [...journal.comments.values()].filter((c) => {
    if (c.id === thread || c.documentId !== thread || c.parentId === "" || journal.hidden.has(c.id)) return false;
    return shown(c.parentId)?.documentId === thread;
  });
  if (root.deleted && !replies.some((c) => !c.deleted)) return "这条讨论已经删掉了";
  const asked = shown(parent);
  if (asked === undefined || asked.deleted || asked.documentId !== thread) return "提问的那条评论已经删掉了";
  return undefined;
}

/** The thread's note when it is not in the vault any more (an iCloud placeholder counts as there). */
function noteGone(vaultRoot: string, anchor: CommentAnchor | null | undefined): string | undefined {
  const note = anchor?.path;
  if (note === undefined || note === "") return undefined;
  const root = path.resolve(vaultRoot);
  const file = path.resolve(root, note);
  if (!file.startsWith(root + path.sep)) return undefined;
  if (fs.existsSync(file) || fs.existsSync(path.join(path.dirname(file), `.${path.basename(file)}.icloud`))) return undefined;
  return note;
}

// ------------------------------------------------------------------ writing

/** `text` cut to `max` characters (JS length, whole code points), the note saying so at the end. */
function cutChars(text: string, max: number, note: string): string {
  if (text.length <= max) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length + note.length > max) break;
    out += ch;
  }
  return `${out.trimEnd()}${note}`;
}

/** `text`, cut (with a note saying so) until its event fits the limit. */
function fitted(make: (text: string) => string, text: string, cutNote: string): string {
  if (Buffer.byteLength(make(text)) <= MAX_EVENT_BYTES - MARGIN) return text;
  const chars = [...text];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(make(`${chars.slice(0, mid).join("")}${cutNote}`)) <= MAX_EVENT_BYTES - MARGIN) lo = mid;
    else hi = mid - 1;
  }
  return `${chars.slice(0, lo).join("")}${cutNote}`;
}

/** Leftovers of ours in .tmp from a try that stopped (only `<uuid>.json` there, only old ones). */
function sweepTmp(dir: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const old = Date.now() - TMP_STALE_MS;
  for (const name of names) {
    if (!EVENT_FILE.test(name)) continue;
    try {
      if (fs.statSync(path.join(dir, name)).mtimeMs < old) fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      /* gone */
    }
  }
}

/**
 * Write one reply. `parent` is the comment it answers (the last one that
 * asked), `thread` the root comment's id, `seq` which answer to `parent` this
 * is (0 the first): with the actor they make the ids, so the same answer
 * tried again is found instead of written again (`written: false`).
 * Rejects with a ReplyError (or an fs error) when it cannot.
 */
export async function writeCommentReply(opts: {
  vaultRoot: string;
  dataFolder: string;
  thread: string;
  parent: string;
  actor: string;
  seq: number;
  text: string;
  /** Said at the end when the text had to be cut. */
  cutNote?: string;
  now?: Date;
}): Promise<{ eventId: string; commentId: string; file?: string; written: boolean }> {
  if (!COMMENT_ID.test(opts.thread) || !COMMENT_ID.test(opts.parent)) throw new ReplyError("讨论或评论的编号不对");
  if (!LOGIN.test(opts.actor) || RESERVED.has(opts.actor)) {
    throw new ReplyError(`署名「${opts.actor}」不能用（要小写字母、数字和 -，也不能是 user、alphaino、claude）`);
  }
  if (!Number.isInteger(opts.seq) || opts.seq < 0) throw new ReplyError("回复的序号不对");
  const body = opts.text.trim();
  if (body === "") throw new ReplyError("回复是空的");
  const folder = commentsFolder(opts.vaultRoot, opts.dataFolder);
  const journal = await readJournal(folder);
  // Neither in the journal nor hidden by a delete receipt: not here yet (made on another computer, still syncing).
  if ([opts.thread, opts.parent].some((id) => !journal.comments.has(id) && !journal.hidden.has(id))) {
    throw new ReplyError(NOT_SYNCED_YET, true);
  }
  const problem = threadProblem(journal, opts.thread, opts.parent);
  if (problem !== undefined) throw new ReplyError(problem);
  const gone = noteGone(opts.vaultRoot, journal.comments.get(opts.thread)?.anchor);
  // A note made or renamed on another computer may arrive after its comments.
  if (gone !== undefined) throw new ReplyError(`讨论所在的笔记「${gone}」不在库里了`, true);

  const name = `${opts.actor}/${opts.parent}/${opts.seq}`;
  const eventId = uuidv5(`${name}/event`);
  const commentId = uuidv5(`${name}/comment`);
  if (journal.comments.has(commentId) || journal.eventFiles.has(eventId)) return { eventId, commentId, written: false };

  // Never before the comment it answers: AlphainO orders replies by when they were made (strings, ISO).
  let atMs = (opts.now ?? new Date()).getTime();
  const askedAt = Date.parse(String(journal.comments.get(opts.parent)?.createdAt));
  if (!Number.isNaN(askedAt) && atMs <= askedAt) atMs = askedAt + 1;
  const at = new Date(atMs).toISOString();

  const make = (text: string): string => `${JSON.stringify({
    schema: 1,
    id: eventId,
    entity: "comment",
    entityId: commentId,
    actor: opts.actor,
    at,
    parents: [],
    patch: { taskId: "", text, deleted: false, documentId: opts.thread, parentId: opts.parent },
  })}\n`;
  const cutNote = opts.cutNote ?? "\n\n（太长，后面截掉了）";
  const content = make(fitted(make, cutChars(body, MAX_TEXT, cutNote), cutNote));

  const tmp = path.join(folder, TMP);
  fs.mkdirSync(tmp, { recursive: true });
  sweepTmp(tmp);
  const temp = path.join(tmp, `${eventId}.json`);
  try {
    fs.writeFileSync(temp, content, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    fs.rmSync(temp, { force: true }); // a try with this same id that stopped half way
    fs.writeFileSync(temp, content, { flag: "wx" });
  }
  const month = path.join(folder, at.slice(0, 7));
  const file = path.join(month, `${eventId}.json`);
  try {
    fs.mkdirSync(month, { recursive: true });
    if (fs.existsSync(file)) return { eventId, commentId, file, written: false };
    renameSyncRetry(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { eventId, commentId, file, written: true };
}
