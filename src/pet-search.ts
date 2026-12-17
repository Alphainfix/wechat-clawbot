/**
 * Search the owner's chat with the bot (chat-ledger.ts) for the desktop pet:
 * by words, always, and by meaning when an embeddings endpoint is set up.
 *
 * ## By words
 *
 * Every entry's text, what it quoted and a file's name, NFKC-folded and
 * lower-cased (full-width letters and digits match half-width ones); every
 * word of the query has to be in it. Newest first. The whole ledger is in
 * memory, so this is a scan — a few thousand entries take a millisecond.
 *
 * ## By meaning
 *
 * Off unless `petSearchModel`, `petSearchBaseURL` and `petSearchKeyRef` are all
 * set: an OpenAI-compatible `/embeddings` endpoint and the name of the key in
 * the host's credential store (`~/.dsh/.credentials.yaml` refs), resolved per
 * call and never written anywhere. Each entry with something to go on (two
 * characters or more) is embedded once, as "我：…" / "<label>：…", at
 * `EMBED_DIMENSIONS` dimensions, and kept quantized to int8 in
 * `<state>/chat-vectors.jsonl` (0600; a header line names the model, the
 * dimensions and the ledger's epoch, and a file for another one is started
 * over — after a merge the ids mean other messages). The header also names
 * the bot's label the file was begun with (EMBED_BOT_LABEL now; a file from
 * before 2.0 names none and keeps OLD_EMBED_BOT_LABEL until it is begun
 * again), and new entries are embedded with it. A query is embedded and
 * compared with all of them (cosine).
 *
 * A long message (more than PIECE_FROM characters) is also embedded in pieces
 * of about PIECE_CHARS, cut at line and sentence ends, kept in
 * `<state>/chat-vectors.pieces.jsonl` (the same header plus the way of cutting,
 * PIECES_VERSION). A message is as close as its whole or its closest piece,
 * and the result is still the whole message ("small to big"): one vector for a
 * long message averages everything in it, so a query about one part of it
 * falls down the list. Measured with 25 searches for known
 * messages in a real chat (gemini-embedding-2): first 11 times with one
 * vector per message, 15 with pieces; the worst from 38th to 6th; the short
 * messages' places unchanged.
 *
 * Not mixed with a ranking by words. The same searches with a BM25 ranking
 * (over words and CJK character pairs) fused in by reciprocal rank found fewer
 * first, the more weight it had (14 at 0.15, 9 at 1): the pairs pull
 * paraphrases down (one found first by meaning came 21st). Exact
 * words are what 按字 is for.
 *
 * New messages cost nothing until someone searches: the next search embeds the
 * ones not in the index yet together with the query, in the same request (in a
 * few, where the endpoint takes fewer inputs a request; openAiEmbedder). Only
 * a backlog larger than one request (the first time, or after a merge) is
 * embedded in the background, a batch at a time; a search meanwhile uses what
 * is there and says how far along it is.
 */
import fs from "node:fs";
import path from "node:path";

import { renameSyncRetry } from "./fs-retry.js";
import type { LedgerEntry } from "./chat-ledger.js";
import { logger } from "./ilink/util/logger.js";
import { withTimeLimit } from "./time-limit.js";

/** A search result: the entry, and for a search by meaning how close it is (cosine, -1…1: its whole or its closest piece). */
export type SearchHit = LedgerEntry & { score?: number };

// ------------------------------------------------------------------- by words

/** NFKC-folded and lower-cased: "ＡＢＣ" finds "abc", "１２" finds "12". */
export function foldForSearch(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** What an entry is found by: its text, what it quoted, a file's name. */
function haystack(e: LedgerEntry): string {
  return foldForSearch([e.text ?? "", e.quote ?? "", e.file?.name ?? ""].join("\n"));
}

/** The query's words (split on spaces); empty when there are none. */
export function queryWords(query: string): string[] {
  return foldForSearch(query).split(/\s+/u).filter((w) => w !== "");
}

/** Entries with every word of `query`, newest first, at most `limit`; `total` counts all of them. */
export function keywordSearch(entries: readonly LedgerEntry[], query: string, limit: number): { results: LedgerEntry[]; total: number } {
  const words = queryWords(query);
  if (words.length === 0) return { results: [], total: 0 };
  const results: LedgerEntry[] = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const text = haystack(entries[i]);
    if (!words.every((w) => text.includes(w))) continue;
    total += 1;
    if (results.length < limit) results.push(entries[i]);
  }
  return { results, total };
}

// ----------------------------------------------------------------- by meaning

/** One thing to embed: a text, as a query or as a document; or a picture (always a document). */
export type EmbedInput =
  | { kind: "text"; text: string; role: "query" | "document" }
  | { kind: "image"; mime: string; data: string };

/**
 * Turns inputs into vectors, one per input, in order. `images`: the picture types it takes (none: text only).
 * A hole (undefined): the endpoint refused that input on its own while it takes other text (openAiEmbedder).
 */
export type Embedder = {
  readonly images: readonly string[];
  embed(inputs: EmbedInput[], signal?: AbortSignal): Promise<Array<Float32Array | undefined>>;
};

export const VECTOR_FILE = "chat-vectors.jsonl";
/** text-embedding-3 models can be asked for fewer dimensions; 1024 keeps nearly all of large's quality. */
export const EMBED_DIMENSIONS = 1024;
/** One request: at most this many inputs (Gemini's batchEmbedContents takes at most 100) … */
export const BATCH_INPUTS = 100;
/** … and about this many characters. */
const BATCH_CHARS = 40_000;
/** A message longer than this is embedded by its beginning. */
const EMBED_CHARS = 1500;
/** At most this many new messages ride along with a query; more go to the background. */
export const RIDE_ALONG = 96;
/** Pictures per request: Gemini takes at most 6 (and does not say whether per item or per call). */
export const BATCH_IMAGES = 6;
/** Gemini's batchEmbedContents takes at most this many requests in one call (a 400 otherwise). */
export const GEMINI_MAX_REQUESTS = 100;
/**
 * A search by meaning also names the photos closest to the query, this many
 * at most. A text query lands nearer to any text than to any picture
 * (gemini-embedding-2 on a real chat: texts 0.6-0.8,
 * pictures 0.5-0.63), so in one list the photos never make the first few
 * hundred; among the photos alone the order is good (the bot's own
 * description of a photo finds it first 55 times in 91).
 */
export const PHOTO_HITS = 8;
const EMBED_TIMEOUT_MS = 60_000;

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/**
 * The bot's label in the embedded text ("我：…" / "<label>：…") of an index begun now.
 * An index keeps the label it was begun with (its header's `label`): its vectors were
 * made with it, and another label would make new entries read differently from the
 * old ones until the whole index were embedded again (a paid rebuild).
 */
export const EMBED_BOT_LABEL = "小bot";
/**
 * The label of an index begun before 2.0 (its header names none). Such an index keeps
 * working with it, new entries included, until it is begun again (another model, a merge).
 */
// Compatibility with search indexes made before 2.0 (rebuilding one costs money): used only for those.
export const OLD_EMBED_BOT_LABEL = "DIMOO";

/** What an entry is embedded as, or undefined for one with nothing to go on (a photo, "嗯"). */
export function embedText(e: LedgerEntry, label: string = EMBED_BOT_LABEL): string | undefined {
  const body = (e.text ?? (e.kind === "file" ? e.file?.name : undefined) ?? "").trim();
  if ([...body].length < 2) return undefined;
  const who = e.from === "me" ? "我" : label;
  const quote = e.quote ? `（回复：${clip(e.quote, 120)}）` : "";
  return clip(`${who}：${body}${quote}`, EMBED_CHARS);
}

export const PIECE_SUFFIX = ".pieces.jsonl";
/** A message longer than this (characters) is also embedded in pieces. */
export const PIECE_FROM = 120;
/** A piece gathers lines and sentences up to this many characters … */
export const PIECE_CHARS = 100;
/** … a last piece shorter than this joins the one before … */
const PIECE_MIN = 30;
/** … and a message has a few dozen pieces at most: a very long one gets longer pieces. */
const PIECES_ABOUT = 24;
/** The way messages are cut: bumped when it changes, and the pieces file is started over. */
export const PIECES_VERSION = 1;
const LINE_END = /[。！？!?；;\n]/u;
const CLAUSE_END = /[，,、：:\s]/u;

function charCount(s: string): number {
  return [...s].length;
}

/** `text` cut after each character that `marks` matches (the mark stays with what it ends). */
function cutAfter(text: string, marks: RegExp): string[] {
  const out: string[] = [];
  let cur = "";
  for (const ch of text) {
    cur += ch;
    if (marks.test(ch)) {
      out.push(cur);
      cur = "";
    }
  }
  if (cur !== "") out.push(cur);
  return out;
}

/** `text` in parts of at most `max` characters. */
function cutEvery(text: string, max: number): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += max) out.push(chars.slice(i, i + max).join(""));
  return out;
}

/**
 * A long text cut into pieces: lines and sentences gathered up to PIECE_CHARS
 * characters (a longer text, longer pieces, so there are about PIECES_ABOUT at
 * most); a sentence longer than that is cut at commas, colons and spaces, and
 * then every so many characters. Two pieces at least, else none: a text of
 * PIECE_FROM characters or fewer has none.
 */
export function pieces(text: string): string[] {
  const body = text.trim();
  const total = charCount(body);
  if (total <= PIECE_FROM) return [];
  const size = Math.max(PIECE_CHARS, Math.ceil(total / PIECES_ABOUT));
  const units = cutAfter(body, LINE_END).flatMap((line) =>
    charCount(line) <= size ? [line] : cutAfter(line, CLAUSE_END).flatMap((part) => (charCount(part) <= size ? [part] : cutEvery(part, size))));
  const out: string[] = [];
  let cur = "";
  for (const unit of units) {
    if (cur !== "" && charCount(cur) + charCount(unit) > size) {
      out.push(cur);
      cur = "";
    }
    cur += unit;
  }
  if (cur !== "") out.push(cur);
  if (out.length >= 2 && charCount(out[out.length - 1].trim()) < PIECE_MIN) {
    const last = out.pop() as string;
    out[out.length - 1] += last;
  }
  const kept = out.map((p) => p.trim()).filter((p) => charCount(p) >= 2);
  return kept.length >= 2 ? kept : [];
}

/** What a long entry's pieces are embedded as ("我：…" / "<label>：…" each), or none. */
export function pieceTexts(e: LedgerEntry, label: string = EMBED_BOT_LABEL): string[] {
  const who = e.from === "me" ? "我" : label;
  return pieces(e.text ?? "").map((p) => `${who}：${p}`);
}

/** Unit-length int8: each vector scaled by its largest component (cosine does not care about length). */
export function quantize(v: Float32Array | number[]): Int8Array {
  let max = 0;
  for (const x of v) max = Math.max(max, Math.abs(x));
  const out = new Int8Array(v.length);
  if (max === 0) return out;
  for (let i = 0; i < v.length; i += 1) out[i] = Math.round((v[i] / max) * 127);
  return out;
}

function norm(v: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < v.length; i += 1) s += v[i] * v[i];
  return Math.sqrt(s);
}

type StoredVector = { q: Int8Array; norm: number };

/** HTTP statuses that can mean "too many inputs in one request" (a bad request, too large, unprocessable). */
const TOO_MANY_STATUSES = new Set([400, 413, 422]);
/** Sent alone right after an input is refused on its own: does the endpoint still take text? */
const PROBE_TEXT = "hello";

/** One embed call: its key and stop, and how many holes it has left. */
type EmbedCall = { key: string; signal?: AbortSignal; holes: number };

/**
 * An OpenAI-compatible `POST <base>/embeddings` with the key in both headers gateways look for.
 *
 * Endpoints take different numbers of inputs in one request: OpenAI 2048, Alibaba Cloud Model Studio
 * (DashScope's compatible mode) 10 for text-embedding-v3/v4, 20 for qwen3.7-text-embedding, 25 for v1/v2.
 * A request carries at most `most` inputs (BATCH_INPUTS to begin with). When one with more than one input is
 * refused with 400, 413 or 422, its inputs go again in two halves (each split the same way if refused too);
 * once the halves all went through, `most` drops to the size that did, for as long as this embedder lives (the
 * settings unchanged). A refusal that splitting did not cure leaves `most` as it was: a bad model name or one bad
 * input does not shrink later requests.
 *
 * A request of one input refused the same way is followed by PROBE_TEXT alone. If that goes through, the endpoint
 * still takes text and refused just this input (a content check, say): it is left a hole and the rest go on. If not
 * (a bad model name, an account that ran out of credit meanwhile), the refusal is the error.
 */
export function openAiEmbedder(opts: {
  baseURL: string;
  model: string;
  key: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
}): Embedder {
  const doFetch = opts.fetchImpl ?? fetch;
  let most = BATCH_INPUTS;
  const send = async (texts: string[], call: EmbedCall): Promise<Float32Array[]> => {
    const res = await doFetch(`${opts.baseURL.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${call.key}`,
        "api-key": call.key,
      },
      body: JSON.stringify({ model: opts.model, input: texts, dimensions: EMBED_DIMENSIONS }),
      // The round's stop and the limit together (audit HANG-8: a round's signal used to replace the limit).
      signal: withTimeLimit(call.signal, EMBED_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`), { status: res.status });
    }
    const body = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
    const rows = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== texts.length || rows.some((r) => !Array.isArray(r.embedding) || r.embedding.length === 0)) {
      throw new Error(`embeddings: asked for ${texts.length}, got ${rows.length} usable rows`);
    }
    return rows.map((r) => Float32Array.from(r.embedding as number[]));
  };
  /** `texts` in requests of at most `most`, in order. */
  const inRequests = async (texts: string[], call: EmbedCall): Promise<Array<Float32Array | undefined>> => {
    const out: Array<Float32Array | undefined> = [];
    for (let start = 0; start < texts.length; ) {
      const chunk = texts.slice(start, start + most);
      out.push(...(await oneOrHalves(chunk, call)));
      start += chunk.length;
    }
    return out;
  };
  /** One request for `texts`; refused as too many, two halves (the second at the `most` the first left), or a hole for one. */
  const oneOrHalves = async (texts: string[], call: EmbedCall): Promise<Array<Float32Array | undefined>> => {
    try {
      return await send(texts, call);
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (typeof status !== "number" || !TOO_MANY_STATUSES.has(status) || call.signal?.aborted === true) throw err;
      if (texts.length === 1) {
        if (!(await takesText(call))) throw err;
        call.holes += 1;
        return [undefined];
      }
      const half = Math.ceil(texts.length / 2);
      const holes = call.holes;
      const first = await oneOrHalves(texts.slice(0, half), call);
      const rest = await inRequests(texts.slice(half), call);
      if (call.holes === holes) most = Math.min(most, half);
      return [...first, ...rest];
    }
  };
  /** Whether the endpoint takes text now: PROBE_TEXT alone goes through (asked after each lone refusal). */
  const takesText = async (call: EmbedCall): Promise<boolean> => {
    try {
      await send([PROBE_TEXT], call);
      return true;
    } catch (err) {
      if (call.signal?.aborted === true) throw err;
      return false;
    }
  };
  return { images: [], embed: async (inputs, signal) => {
    if (inputs.some((i) => i.kind !== "text")) throw new Error("this embeddings endpoint takes text only");
    const texts = inputs.map((i) => (i as { text: string }).text);
    const key = await opts.key();
    if (key === undefined || key === "") throw new Error("no key: the key named by petSearchKeyRef is not in the credential store");
    return inRequests(texts, { key, signal, holes: 0 });
  } };
}

/**
 * Gemini's own `batchEmbedContents` (`<base>/models/<model>:batchEmbedContents`,
 * the key in `x-goog-api-key`), pictures as inline data.
 *
 * Multimodal models (`gemini-embedding-2…`) put texts and pictures in one
 * space, so a text query finds photos. They do not take `taskType`: the task
 * goes into the text, `task: search result | query: …` for a query and
 * `title: none | text: …` for a document; a picture goes as it is. They take
 * JPEG and PNG only. `gemini-embedding-001` (text only) takes `taskType`
 * (RETRIEVAL_QUERY / RETRIEVAL_DOCUMENT) instead. (Gemini API embeddings
 * guide.) At most GEMINI_MAX_REQUESTS a call: a longer
 * list goes in several calls, one after another.
 */
export function geminiEmbedder(opts: {
  baseURL: string;
  model: string;
  key: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
}): Embedder {
  const doFetch = opts.fetchImpl ?? fetch;
  const model = opts.model.startsWith("models/") ? opts.model : `models/${opts.model}`;
  const multimodal = /embedding-2/.test(opts.model);
  return {
    images: multimodal ? ["image/jpeg", "image/png"] : [],
    embed: async (inputs, signal) => {
      const key = await opts.key();
      if (key === undefined || key === "") throw new Error("no key: the key named by petSearchKeyRef is not in the credential store");
      const requests = inputs.map((i) => {
        if (i.kind === "image") {
          if (!multimodal) throw new Error(`${opts.model} takes text only`);
          return { model, content: { parts: [{ inline_data: { mime_type: i.mime, data: i.data } }] }, outputDimensionality: EMBED_DIMENSIONS };
        }
        if (multimodal) {
          const text = i.role === "query" ? `task: search result | query: ${i.text}` : `title: none | text: ${i.text}`;
          return { model, content: { parts: [{ text }] }, outputDimensionality: EMBED_DIMENSIONS };
        }
        return { model, content: { parts: [{ text: i.text }] }, taskType: i.role === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT", outputDimensionality: EMBED_DIMENSIONS };
      });
      const url = `${opts.baseURL.replace(/\/+$/, "")}/${model}:batchEmbedContents`;
      const out: Float32Array[] = [];
      for (let start = 0; start < requests.length; start += GEMINI_MAX_REQUESTS) {
        const chunk = requests.slice(start, start + GEMINI_MAX_REQUESTS);
        const res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", "x-goog-api-key": key },
          body: JSON.stringify({ requests: chunk }),
          signal: withTimeLimit(signal, EMBED_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const body = (await res.json()) as { embeddings?: Array<{ values?: number[] }> };
        const rows = body.embeddings ?? [];
        if (rows.length !== chunk.length || rows.some((r) => !Array.isArray(r.values) || r.values.length === 0)) {
          throw new Error(`embeddings: asked for ${chunk.length}, got ${rows.length} usable rows`);
        }
        for (const r of rows) out.push(Float32Array.from(r.values as number[]));
      }
      return out;
    },
  };
}

/** What a search by meaning needs from the plugin, all read per call. */
export type SemanticDeps = {
  /** The ledger's entries and epoch (pet-hub.ts). */
  entries: () => readonly LedgerEntry[];
  epoch: () => string;
  /** The configured model, or undefined while the search by meaning is off. */
  model: () => string | undefined;
  /** The embedder for the configured endpoint (undefined: off). */
  embedder: () => Embedder | undefined;
  /** Whether a photo entry has its picture on disk (chat-media.ts) … */
  hasImage?: (id: number) => boolean;
  /** … and that picture, small, for an embedder that takes pictures (undefined when it cannot be had). */
  image?: (id: number) => Promise<{ mime: string; data: string } | undefined>;
  /** `<state>/chat-vectors.jsonl`; the pieces' vectors go beside it (PIECE_SUFFIX). */
  file: string;
  /** For tests and measurements: whether long messages are also embedded in pieces (yes). */
  usePieces?: boolean;
};

/** Something to embed for an entry: its text, a piece of it (`piece`: which), or (`image`) its picture. `size` counts toward a request's budget. */
type Item = { id: number; text?: string; image?: boolean; piece?: number; size: number };

/** How an item is named in the index's refused list: its entry's id, and the piece's number for a piece. */
const refusedKey = (item: { id: number; piece?: number }): string => (item.piece === undefined ? `${item.id}` : `${item.id}:${item.piece}`);

export type SemanticResult = {
  results: SearchHit[];
  /** The photos closest in meaning, best first, at most PHOTO_HITS (none unless pictures are embedded). */
  photos: SearchHit[];
  /** Entries with everything embedded (their vector and their pieces'), and entries that have something to embed. */
  indexed: number;
  indexable: number;
};

/**
 * The index of the chat by meaning. One per process
 * (the routes outlive a plugin reload); it reads its files the first time it
 * is used for a given model and epoch.
 */
export class SemanticIndex {
  private readonly deps: SemanticDeps;
  private vectors = new Map<number, StoredVector>();
  /** A long entry's pieces' vectors, by piece (a hole: that piece is not embedded yet). */
  private pieceVectors = new Map<number, Array<StoredVector | undefined>>();
  private loadedFor: string | undefined;
  private background: Promise<void> | undefined;
  /** Pictures that could not be had (gone, unconvertible): not asked for again until a restart. */
  private readonly noImage = new Set<number>();
  /** What the endpoint refused on its own (refusedKey): not sent again until a restart, other settings, or another model or ledger. */
  private readonly refused = new Set<string>();
  private refusedBy: Embedder | undefined;
  /** Each entry's pieces as last cut, with the text they were cut from. */
  private readonly cut = new Map<number, { raw: string; texts: string[] }>();
  /** The bot's label in the vectors file and in the pieces file, as each was begun (see load). */
  private label = EMBED_BOT_LABEL;
  private pieceLabel = EMBED_BOT_LABEL;

  constructor(deps: SemanticDeps) {
    this.deps = deps;
  }

  private get pieceFile(): string {
    return `${this.deps.file.replace(/\.jsonl$/, "")}${PIECE_SUFFIX}`;
  }

  private get piecesOn(): boolean {
    return this.deps.usePieces !== false;
  }

  /** What an entry's pieces are embedded as (none for a short one, or with pieces off). */
  private piecesOf(e: LedgerEntry): string[] {
    if (!this.piecesOn) return [];
    const raw = e.text ?? "";
    const had = this.cut.get(e.id);
    if (had !== undefined && had.raw === raw) return had.texts;
    const texts = pieceTexts(e, this.pieceLabel);
    this.cut.set(e.id, { raw, texts });
    return texts;
  }

  /** What an entry is embedded as: its text, else its picture (when the embedder takes pictures), else nothing. */
  private item(e: LedgerEntry, images: readonly string[]): Item | undefined {
    if (this.refused.has(refusedKey({ id: e.id }))) return undefined;
    const text = embedText(e, this.label);
    if (text !== undefined) return { id: e.id, text, size: text.length };
    if (images.length > 0 && e.kind === "photo" && !this.noImage.has(e.id) && this.deps.hasImage?.(e.id) === true) {
      return { id: e.id, image: true, size: 3000 };
    }
    return undefined;
  }

  /** The inputs for these items (pictures read now); items whose picture cannot be had, or not in a type the embedder takes, are dropped. */
  private async inputs(items: Item[], types: readonly string[]): Promise<{ items: Item[]; inputs: EmbedInput[] }> {
    const keptItems: Item[] = [];
    const inputs: EmbedInput[] = [];
    for (const item of items) {
      if (item.text !== undefined) {
        keptItems.push(item);
        inputs.push({ kind: "text", text: item.text, role: "document" });
        continue;
      }
      const picture = await (this.deps.image?.(item.id) ?? Promise.resolve(undefined)).catch(() => undefined);
      if (picture === undefined || !types.includes(picture.mime)) {
        this.noImage.add(item.id);
        continue;
      }
      keptItems.push(item);
      inputs.push({ kind: "image", mime: picture.mime, data: picture.data });
    }
    return { items: keptItems, inputs };
  }

  /** Whether a search by meaning is set up. */
  get available(): boolean {
    return this.deps.model() !== undefined && this.deps.embedder() !== undefined;
  }

  /** What has something to embed and no vector yet, oldest first: entries, and the pieces of long ones. */
  private missing(images: readonly string[]): Item[] {
    const out: Item[] = [];
    for (const e of this.deps.entries()) {
      if (!this.vectors.has(e.id)) {
        const item = this.item(e, images);
        if (item !== undefined) out.push(item);
      }
      const texts = this.piecesOf(e);
      if (texts.length === 0) continue;
      const have = this.pieceVectors.get(e.id);
      texts.forEach((text, k) => {
        if (have?.[k] === undefined && !this.refused.has(refusedKey({ id: e.id, piece: k }))) out.push({ id: e.id, text, piece: k, size: text.length });
      });
    }
    return out;
  }

  /** Whether an entry has its vector and all its pieces' (a piece the endpoint refused counts as done). */
  private complete(e: LedgerEntry): boolean {
    if (!this.vectors.has(e.id)) return false;
    const want = this.piecesOf(e).length;
    if (want === 0) return true;
    const have = this.pieceVectors.get(e.id);
    for (let k = 0; k < want; k += 1) if (have?.[k] === undefined && !this.refused.has(refusedKey({ id: e.id, piece: k }))) return false;
    return true;
  }

  /** Entries that have (or could have) a vector, and those of them with everything embedded. */
  private progress(images: readonly string[]): { indexed: number; indexable: number } {
    let indexed = 0;
    let indexable = 0;
    for (const e of this.deps.entries()) {
      if (!this.vectors.has(e.id) && this.item(e, images) === undefined) continue;
      indexable += 1;
      if (this.complete(e)) indexed += 1;
    }
    return { indexed, indexable };
  }

  private pieceCount(): number {
    let n = 0;
    for (const list of this.pieceVectors.values()) for (const v of list) if (v !== undefined) n += 1;
    return n;
  }

  /** Read the files for this model and epoch, or start them over (another model, another ledger, no file; the pieces' also for another way of cutting). */
  private ready(model: string): void {
    const epoch = this.deps.epoch();
    const key = `${model}|${EMBED_DIMENSIONS}|${epoch}`;
    if (this.loadedFor === key) return;
    this.loadedFor = key;
    this.vectors = new Map();
    this.pieceVectors = new Map();
    this.cut.clear();
    this.refused.clear();
    const head = { v: 1, model, dims: EMBED_DIMENSIONS, epoch };
    const whole = this.load(this.deps.file, head);
    this.label = whole.label;
    for (const rec of whole.recs) if (rec.k === undefined) this.vectors.set(rec.id, rec.v);
    if (!this.piecesOn) return;
    const parts = this.load(this.pieceFile, { ...head, pieces: PIECES_VERSION });
    this.pieceLabel = parts.label;
    for (const rec of parts.recs) {
      if (rec.k === undefined) continue;
      const list = this.pieceVectors.get(rec.id) ?? [];
      list[rec.k] = rec.v;
      this.pieceVectors.set(rec.id, list);
    }
  }

  /**
   * The vectors in `file` when its header is `head`, and the bot's label the file was begun with;
   * otherwise none, and the file is started over with that header and today's label. The label
   * is not compared: a file keeps its own (OLD_EMBED_BOT_LABEL when it names none), never begun
   * again for it.
   */
  private load(file: string, head: Record<string, unknown>): { label: string; recs: Array<{ id: number; k?: number; v: StoredVector }> } {
    let lines: string[] = [];
    try {
      lines = fs.readFileSync(file, "utf-8").split("\n");
    } catch {
      // none yet
    }
    let found: Record<string, unknown> | undefined;
    try {
      found = lines[0] ? (JSON.parse(lines[0]) as Record<string, unknown>) : undefined;
    } catch {
      found = undefined;
    }
    const was = found;
    if (was === undefined || Object.entries(head).some(([k, v]) => was[k] !== v)) {
      this.startOver(file, { ...head, label: EMBED_BOT_LABEL });
      return { label: EMBED_BOT_LABEL, recs: [] };
    }
    const label = typeof was.label === "string" && was.label.trim() !== "" ? was.label : OLD_EMBED_BOT_LABEL;
    const out: Array<{ id: number; k?: number; v: StoredVector }> = [];
    for (const line of lines.slice(1)) {
      if (line.trim() === "") continue;
      try {
        const rec = JSON.parse(line) as { id?: unknown; k?: unknown; q?: unknown };
        if (!Number.isSafeInteger(rec.id) || typeof rec.q !== "string") continue;
        const k = rec.k;
        if (k !== undefined && !(Number.isSafeInteger(k) && (k as number) >= 0 && (k as number) < 1000)) continue;
        const buf = Buffer.from(rec.q, "base64");
        if (buf.length !== EMBED_DIMENSIONS) continue;
        const q = new Int8Array(buf.buffer, buf.byteOffset, buf.length);
        out.push({ id: rec.id as number, ...(k === undefined ? {} : { k: k as number }), v: { q, norm: norm(q) } });
      } catch {
        // a torn line
      }
    }
    return { label, recs: out };
  }

  private startOver(file: string, head: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(head)}\n`, { mode: 0o600 });
      renameSyncRetry(tmp, file);
    } catch (err) {
      logger.warn(`pet-search: could not start ${file}: ${String(err).slice(0, 160)}`);
    }
  }

  /** Keep these vectors, in memory and on disk (an entry's in the vectors file, a piece's in the pieces file). */
  private store(items: Item[], vectors: Float32Array[]): void {
    const whole: string[] = [];
    const parts: string[] = [];
    items.forEach((item, i) => {
      const q = quantize(vectors[i]);
      const v = { q, norm: norm(q) };
      const data = Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString("base64");
      if (item.piece === undefined) {
        this.vectors.set(item.id, v);
        whole.push(`${JSON.stringify({ id: item.id, q: data })}\n`);
        return;
      }
      const list = this.pieceVectors.get(item.id) ?? [];
      list[item.piece] = v;
      this.pieceVectors.set(item.id, list);
      parts.push(`${JSON.stringify({ id: item.id, k: item.piece, q: data })}\n`);
    });
    for (const [file, lines] of [[this.deps.file, whole], [this.pieceFile, parts]] as const) {
      if (lines.length === 0) continue;
      try {
        fs.appendFileSync(file, lines.join(""), { mode: 0o600 });
      } catch (err) {
        logger.warn(`pet-search: could not write ${file} (kept in memory): ${String(err).slice(0, 160)}`);
      }
    }
  }

  /** Whether what was begun for `model` still fits: the same model, the files read for it, and the ledger as it is now. */
  private fits(model: string): boolean {
    return this.deps.model() === model && this.loadedFor === `${model}|${EMBED_DIMENSIONS}|${this.deps.epoch()}`;
  }

  /** The refused list is one embedder's (one set of settings): another starts it over. */
  private forEmbedder(embed: Embedder): void {
    if (this.refusedBy === embed) return;
    this.refusedBy = embed;
    this.refused.clear();
  }

  /**
   * Keep the vectors that came (store). An input `embed` refused on its own (a hole) goes on the refused list, while
   * that list is still `embed`'s: after other settings it is left for them to try. How many came.
   */
  private keep(items: Item[], vectors: ReadonlyArray<Float32Array | undefined>, embed: Embedder): number {
    const came: Item[] = [];
    const got: Float32Array[] = [];
    const left: string[] = [];
    items.forEach((item, i) => {
      const v = vectors[i];
      if (v !== undefined) {
        came.push(item);
        got.push(v);
        return;
      }
      if (this.refusedBy !== embed) return;
      this.refused.add(refusedKey(item));
      left.push(refusedKey(item));
    });
    if (came.length > 0) this.store(came, got);
    if (left.length > 0) {
      logger.warn(`pet-search: the endpoint refused ${left.length} input(s) on their own, not sent again until a restart: ${left.slice(0, 20).join(", ")}`);
    }
    return came.length;
  }

  /** Batches of at most BATCH_INPUTS inputs, BATCH_IMAGES pictures and about BATCH_CHARS characters. */
  private static batches(items: Item[]): Item[][] {
    const out: Item[][] = [];
    let batch: Item[] = [];
    let chars = 0;
    let images = 0;
    for (const item of items) {
      const n = item.size;
      const image = item.image === true ? 1 : 0;
      if (batch.length > 0 && (batch.length >= BATCH_INPUTS || chars + n > BATCH_CHARS || images + image > BATCH_IMAGES)) {
        out.push(batch);
        batch = [];
        chars = 0;
        images = 0;
      }
      batch.push(item);
      chars += n;
      images += image;
    }
    if (batch.length > 0) out.push(batch);
    return out;
  }

  /**
   * Embed whatever has no vector yet, a batch at a time, in the background;
   * one run at a time (a second call joins the first). Stops at the first
   * failure (the next search or start tries again).
   */
  catchUp(): Promise<void> {
    if (this.background !== undefined) return this.background;
    const model = this.deps.model();
    const embed = this.deps.embedder();
    if (model === undefined || embed === undefined) return Promise.resolve();
    this.ready(model);
    this.forEmbedder(embed);
    const run = (async () => {
      const todo = this.missing(embed.images);
      if (todo.length === 0) return;
      let done = 0;
      for (const batch of SemanticIndex.batches(todo)) {
        // Switched off, or another model or ledger meanwhile: stop; the next run starts from the files.
        if (!this.fits(model)) return;
        try {
          const ready = await this.inputs(batch, embed.images);
          if (ready.items.length === 0) continue;
          const vectors = await embed.embed(ready.inputs);
          // The same while this batch was out: its vectors belong to neither the new model nor the new ledger.
          if (!this.fits(model)) return;
          done += this.keep(ready.items, vectors, embed);
        } catch (err) {
          logger.warn(`pet-search: indexing stopped after ${done} of ${todo.length}: ${String(err).slice(0, 200)}`);
          return;
        }
      }
      logger.info(`pet-search: embedded ${done} (now ${this.vectors.size} messages and ${this.pieceCount()} pieces of long ones)`);
    })().finally(() => {
      this.background = undefined;
    });
    this.background = run;
    return run;
  }

  /** The entries closest in meaning to `query` (each as close as its whole or its closest piece), best first, at most `limit`. */
  async search(query: string, limit: number, signal?: AbortSignal): Promise<SemanticResult> {
    const model = this.deps.model();
    const embed = this.deps.embedder();
    if (model === undefined || embed === undefined) throw new Error("search by meaning is off");
    this.ready(model);
    this.forEmbedder(embed);
    const missing = this.missing(embed.images);
    // A few new messages (and pictures, and pieces) ride along with the query; a backlog goes to the background.
    const ride = missing.length <= RIDE_ALONG && this.background === undefined && missing.filter((m) => m.image).length <= BATCH_IMAGES;
    const riders = ride ? await this.inputs(missing, embed.images) : { items: [] as Item[], inputs: [] as EmbedInput[] };
    const vectors = await embed.embed([{ kind: "text", text: query, role: "query" }, ...riders.inputs], signal);
    if (!this.fits(model)) throw new Error("the model or the chat changed during this search by meaning: search again");
    if (riders.items.length > 0) this.keep(riders.items, vectors.slice(1), embed);
    if (!ride && missing.length > 0) void this.catchUp();
    const first = vectors[0];
    // Refused on its own (a content check, say): what rode along is kept, the search fails.
    if (first === undefined) throw new Error("the embeddings endpoint refused this query (it takes other text)");
    const qv: Float32Array = first;
    const qn = norm(qv) || 1;
    const entries = this.deps.entries();
    const byId = new Map(entries.map((e) => [e.id, e] as const));
    const cosine = (v: StoredVector): number => {
      let dot = 0;
      for (let i = 0; i < v.q.length; i += 1) dot += qv[i] * v.q[i];
      return dot / (qn * v.norm);
    };
    // By meaning: an entry is as close as its whole, or its closest piece.
    const close = new Map<number, number>();
    for (const [id, v] of this.vectors) if (byId.has(id) && v.norm !== 0) close.set(id, cosine(v));
    if (this.piecesOn) {
      for (const [id, list] of this.pieceVectors) {
        if (!byId.has(id)) continue;
        for (const v of list) {
          if (v === undefined || v.norm === 0) continue;
          const c = cosine(v);
          if (c > (close.get(id) ?? -Infinity)) close.set(id, c);
        }
      }
    }
    const order = [...close].sort((a, b) => b[1] - a[1] || b[0] - a[0]).map(([id]) => id);
    const hit = (id: number): SearchHit => ({ ...(byId.get(id) as LedgerEntry), score: Math.round((close.get(id) as number) * 1000) / 1000 });
    const photos = order.filter((id) => byId.get(id)?.kind === "photo").slice(0, PHOTO_HITS).map(hit);
    return { results: order.slice(0, limit).map(hit), photos, ...this.progress(embed.images) };
  }
}
