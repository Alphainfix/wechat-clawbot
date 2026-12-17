/**
 * `/plugins/clawbot/pet/*` — what the desktop pet (a local app) calls: the
 * owner's chat with the bot (chat-ledger.ts), whether the bot is thinking, and
 * messages typed into the pet, which go to the bot (bridge.ts deliverDesktop).
 *
 *   GET  history?limit=200&after=<id>        → { ok, messages, status, lastId, firstId, epoch }
 *   GET  history?limit=100&before=<id>       → the same, the `limit` entries just before <id> (paging back)
 *   (events: the hello frame and status say semantic: true when search by meaning is set up;
 *    the pages offer 按意思 only then; hello also carries readId, and `event: read` follows it,
 *    and images: true, which says a send may carry pictures)
 *   POST read {id}                           → { ok, readId }: the owner saw the chat up to <id> on
 *        this device; every open stream gets `event: read` (the other pets drop 有新消息)
 *   GET  search?q=…&mode=keyword|semantic&limit=50
 *        → { ok, mode, results, total | photos+indexed+indexable, epoch } (pet-search.ts); semantic
 *          answers 409 while it is not set up and 502 when the embeddings endpoint fails
 *   GET  media?id=<entry id>&size=thumb|full → the picture of a photo entry (pet-media.ts); entries with
 *        one carry `media: true` in history, search and the event stream (an `update` event when its
 *        file arrives after the entry did: a photo the owner sends is downloaded after it is recorded)
 *   GET  media?id=<entry id>&size=file       → the photo's or file's own bytes, as a download (the 微信 Bot page)
 *   POST upload?name=<file name>              → { ok, upload, kind, name, size }: the request body is one photo or
 *        file (at most UPLOAD_MAX_BYTES), saved under <state>/inbound/; `upload` names it in a send within the hour
 *   POST send  { "text": "…", "clientId"?, "device"?, "quote"?, "uploads"?, "images"? }  → { ok, message, messages }
 *        (device: "mac", "windows", "web"; quote: the id of the entry it quotes; uploads: up to 9 `upload` ids;
 *        images: up to 4 pictures inline, [{ type: "image/png" | "image/jpeg", data: <base64>, width?, height? }],
 *        each at most IMAGE_MAX_BYTES decoded (a pet app may keep its screenshots in memory; hello says
 *        images: true). Each becomes a photo the way an upload does. Text may be empty when there are pictures.
 *        `messages` is every entry the send recorded, pictures first; `message` the last)
 *   GET  events?after=<id>                   → server-sent events (Last-Event-ID too); after the board,
 *        `event: bar`: the status bar (next plain reminder, WeChat link, model; pet-bar.ts), a whole
 *        snapshot at connect and after each change (hello says bar: true)
 *   GET  status                              → { ok, status, semantic, bar }
 *
 *   history, search, send and events take `neutral=1`: the bot's messages then say `from: "bot"`.
 *   Without it they carry the value versions before 2.0 wrote (OLD_BOT_FROM), which the desktop apps
 *   of that time compare with; hello says which one a stream uses (botFrom).
 *
 * ## Who can call it
 *
 * Two callers. The 微信 Bot page in the DSH web UI (chat-route.ts) is built in:
 * a browser signed in to this DSH (the host's own check, web-auth.ts) is let in
 * whatever the switches say, and the ledger it reads is kept on every install
 * (startPetBridge).
 *
 * Desktop pet apps come with `Authorization: Bearer <token>`, the token in
 * `<state>/pet-token` (0600), compared in constant time, and only while
 * 「桌宠连接」 (`petBridge`, off by default) is on: off, they get 403 before
 * any work and no token is made. Its own file, not the MCP bridge's: a pet can
 * be given this one without being able to drive sessions or message the owner.
 * It is made when the switch goes on (or at the first request after the file
 * went missing) and read on every request, so replacing the file takes effect
 * at once; a pet's open streams end when it changes or the switch goes off.
 * The routes stay registered either way (DSH reloads this plugin without
 * disposing it, so registering and unregistering on every flip is the fragile
 * choice).
 *
 * ## One registration per process
 *
 * The web server refuses a second route on the same path, so the routes are
 * registered once per process and every request reads the newest instance's
 * deps from a `globalThis` slot (the same reason as notify_wechat in
 * owner-notify.ts). Event streams are tied to their connection, not to an
 * instance: each one unsubscribes and stops its ping when the client goes, and
 * ends when the routes are disposed; a pet's also when the switch goes off or
 * the token changes.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import type { Context } from "@deepseek-ai/cordis";

import { renameSyncRetry } from "./fs-retry.js";
import type { DesktopDelivery, DesktopExtra } from "./bridge.js";
import { BOT_FROM, DEVICE, OLD_BOT_FROM, type LedgerEntry } from "./chat-ledger.js";
import { setDeliveryListener } from "./delivery-tap.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { logger } from "./ilink/util/logger.js";
import { petHub, type PetHub, type PetStatus } from "./pet-hub.js";
import { geminiEmbedder, keywordSearch, openAiEmbedder, queryWords, SemanticIndex, VECTOR_FILE, type Embedder } from "./pet-search.js";
import { mediaFile } from "./pet-media.js";
import { boardAction, boardSnapshot, onBoard } from "./inbox.js";
import { onBar, refreshBar } from "./pet-bar.js";
import { bearerOrSignIn, signedInBrowser, type WebRouteLike } from "./web-auth.js";

export const PET_ROUTES = {
  history: "/plugins/clawbot/pet/history",
  send: "/plugins/clawbot/pet/send",
  events: "/plugins/clawbot/pet/events",
  status: "/plugins/clawbot/pet/status",
  search: "/plugins/clawbot/pet/search",
  media: "/plugins/clawbot/pet/media",
  upload: "/plugins/clawbot/pet/upload",
  read: "/plugins/clawbot/pet/read",
  board: "/plugins/clawbot/pet/board",
} as const;

export const HISTORY_DEFAULT_LIMIT = 200;
export const HISTORY_MAX_LIMIT = 1000;
export const SEARCH_DEFAULT_LIMIT = 50;
export const SEARCH_MAX_LIMIT = 200;
/** Characters (code points) a search query may have. */
export const QUERY_MAX = 200;
/** Characters (code points) a desktop message may have, after trimming. */
export const DESKTOP_TEXT_MAX = 2000;
/** A send's optional idempotency key: visible ASCII, 1–64 characters. */
const CLIENT_ID = /^[\x21-\x7e]{1,64}$/;
/** A photo or file sent from a computer (the 微信 Bot page), bytes at most. */
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
/** Attachments one send may carry. */
export const UPLOADS_PER_SEND = 9;
/** Pictures one send may carry inline (`images`), and the most each may be, decoded. */
export const IMAGES_PER_SEND = 4;
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** A send's JSON body at most: inline pictures make it big (four of 3 MB are about 17 MB in base64). */
export const SEND_BODY_MAX_BYTES = 24 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The inline picture types, the extension each is saved with, and how its bytes must start. */
const IMAGE_TYPES: Record<string, { ext: string; looksRight: (b: Buffer) => boolean }> = {
  "image/png": { ext: "png", looksRight: (b) => b.length > PNG_SIGNATURE.length && b.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) },
  "image/jpeg": { ext: "jpg", looksRight: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
};
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** How long an upload waits for its send; then its file is removed. */
export const UPLOAD_TTL_MS = 60 * 60 * 1000;
const UPLOAD_ID = /^[a-f0-9]{32}$/;
/** Characters a quote keeps of the entry it quotes (what the bot and the page show). */
export const QUOTE_MAX = 120;
/** Keepalive comment on an event stream. */
export const PING_MS = 15_000;
const MAX_BODY_BYTES = 64 * 1024;
/** A client that stopped reading is cut off past this much queued output (it reconnects with Last-Event-ID). */
const STREAM_BUFFER_LIMIT = 1024 * 1024;

/** The one method this file uses, structurally — see models-route.ts. */
type WebServerLike = { register: (route: WebRouteLike) => () => void };

export type PetRouteDeps = {
  /** The LIVE config object (read per request, so 「桌宠连接」 needs no restart): it lets the pet apps in. */
  config: { petBridge: boolean };
  hub: PetHub;
  /** Put a desktop message to the bot; undefined when no bot is running. */
  deliver: (text: string, extra?: DesktopExtra) => Promise<DesktopDelivery | undefined>;
  /** The search by meaning (pet-search.ts); absent, a semantic search answers 409. */
  semantic?: SemanticIndex;
  /** Event-stream keepalive, ms (tests shorten it). */
  pingMs?: number;
  /**
   * Whether a request comes from a DSH web page the owner is signed in to (the
   * 微信 Bot page's chat view): the host's own check, on 0.3 its Peer, on 0.2
   * the connection service's Host/Origin fence and login cookie (web-auth.ts).
   * Such a request needs no pet token, and 「桌宠连接」 does not matter to it.
   */
  signedIn?: (req: IncomingMessage, peer?: unknown) => boolean;
};

/** What a request signed in through the DSH web page (not with the pet token) is let in as. */
const BROWSER = "dsh-browser";

type ConnectionLike = { requestRejection?: (req: IncomingMessage) => number | undefined };

// ------------------------------------------------------------------ the token

export function petTokenPath(): string {
  return path.join(resolveStateDir(), "pet-token");
}

/** The token on disk, or undefined when there is none (or it cannot be read). */
function readPetToken(): string | undefined {
  try {
    const token = fs.readFileSync(petTokenPath(), "utf-8").trim();
    return token === "" ? undefined : token;
  } catch {
    return undefined;
  }
}

/**
 * Read the pet's secret, minting it if there is none. chmod every time: `mode`
 * only applies when the file is created (as in mcp-route.ts ensureMcpToken).
 * Throws when it can neither be read nor written; callers catch.
 */
export function ensurePetToken(): string {
  const file = petTokenPath();
  const existing = readPetToken();
  if (existing !== undefined) {
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    return existing;
  }
  const token = randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  logger.info(`pet: minted a new token at ${file}`);
  return token;
}

/** The token a request is checked against: the file's, made if missing; undefined when none can be had. */
function usableToken(): string | undefined {
  try {
    return ensurePetToken();
  } catch (err) {
    logger.warn(`pet: no usable token at ${petTokenPath()}: ${String(err).slice(0, 160)}`);
    return undefined;
  }
}

/** Constant-time compare that tolerates a length mismatch. */
export function secretEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf-8");
  const right = Buffer.from(b, "utf-8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization;
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? "";
}

// ------------------------------------------------------------------- plumbing

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

export class BodyError extends Error {
  constructor(readonly reason: "too long" | "bad request") {
    super(reason);
  }
}

export async function readJsonBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  // Too long: the rest is read and dropped, so the client gets to read the 400 (cutting the
  // connection mid-upload leaves it with a reset, or waiting until it times out).
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    throw new BodyError("too long");
  }
  const chunks: Buffer[] = [];
  const size = await new Promise<number>((resolve, reject) => {
    let n = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      n += chunk.length;
      if (over) return;
      if (n > limit) { over = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on("end", () => (over ? reject(new BodyError("too long")) : resolve(n)));
    req.on("error", reject);
  });
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw new BodyError("bad request");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new BodyError("bad request");
  return parsed as Record<string, unknown>;
}

/** A non-negative integer from a query or header value, else undefined. */
function intParam(value: string | string[] | null | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[value.length - 1] : value;
  if (typeof raw !== "string" || !/^\s*\d+\s*$/.test(raw)) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Whether a client reads the bot's messages as `from: "bot"` (BOT_FROM): it adds `neutral=1` to its
 * requests, as the 微信 Bot page does. A desktop app written before 2.0 does not, and compares `from`
 * with the old value; it gets that value (OLD_BOT_FROM), so it keeps working without an update.
 */
export function wantsNeutral(url: URL): boolean {
  return url.searchParams.get("neutral") === "1";
}

/** An entry as it is served: the bot's `from` may be the old value (wantsNeutral). */
export type ServedEntry = Omit<LedgerEntry, "from"> & { from: LedgerEntry["from"] | typeof OLD_BOT_FROM; media?: boolean };

/** An entry as this client reads it (wantsNeutral). */
export function forClient<T extends LedgerEntry | ServedEntry>(entry: T, neutral: boolean): T | (T & { from: typeof OLD_BOT_FROM }) {
  return neutral || entry.from === "me" ? entry : { ...entry, from: OLD_BOT_FROM };
}

function messageFrame(entry: ServedEntry): string {
  return `id: ${entry.id}\nevent: message\ndata: ${JSON.stringify(entry)}\n\n`;
}

/** An entry sent before changed (its picture arrived): no id line, so a reconnect does not resume from it. */
function updateFrame(entry: ServedEntry): string {
  return `event: update\ndata: ${JSON.stringify(entry)}\n\n`;
}

function statusFrame(status: PetStatus): string {
  return `event: status\ndata: ${JSON.stringify(status)}\n\n`;
}

// --------------------------------------------------------------------- routes

/** How an open event stream is ended; marked when it is the signed-in page's (the switch does not end it). */
type StreamEnd = (() => void) & { browser?: boolean };

type RouteSlot = {
  deps: PetRouteDeps;
  registered: boolean;
  /** Open event streams, each with the function that ends it. */
  streams: Set<StreamEnd>;
  /** Photos and files uploaded and not yet sent, by upload id. */
  uploads: Map<string, Upload>;
};

type Upload = { path: string; name: string; bytes: number; kind: "photo" | "file"; at: number };

/** `24 KB`, `1.2 MB`: how the ledger writes a file's size. */
export function humanSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** At most 80 characters, the extension (up to 10 characters) kept; "file" when nothing is left. */
function clipFileName(name: string): string {
  const chars = [...name];
  if (chars.length > 80) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : "";
    name = chars.slice(0, 80 - [...ext].length).join("") + ext;
  }
  return name === "" ? "file" : name;
}

/** The last part of a path the browser or the pet sent, in NFC. */
function baseName(raw: string | null | undefined): string {
  return String(raw ?? "").normalize("NFC").split(/[\\/]/).pop() ?? "";
}

/**
 * A name a file can be saved under and that the bot can use in a shell
 * command: no path parts, no control characters, no spaces or quoting
 * characters, at most 80 characters (the extension kept); "file" when nothing is left.
 */
export function safeFileName(raw: string | null | undefined): string {
  return clipFileName(baseName(raw).replace(/[\u0000-\u001f\u007f:*?"'`$|&;<>!#~%{}()[\]\s]+/g, "_").replace(/^[._]+/, ""));
}

/**
 * The name people see (the chat, the bot's note): the file's own name, spaces
 * and all, without path parts, control characters or the invisible
 * direction marks that can make "gpj.exe" read as "exe.jpg"; at most 80 characters.
 */
export function displayFileName(raw: string | null | undefined): string {
  return clipFileName(baseName(raw)
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, "")
    .replace(/\s+/g, " ").trim());
}

const PHOTO_TYPE = /^image\/(png|jpe?g|gif|webp|heic|heif|bmp)$/i;
const PHOTO_EXT = /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i;

/** Whether an upload is a photo (shown as a picture, attached to the bot's message) or a file. */
export function uploadKind(contentType: string, name: string): "photo" | "file" {
  return PHOTO_TYPE.test(contentType.split(";")[0].trim()) || PHOTO_EXT.test(name) ? "photo" : "file";
}

/** A few words of an entry, as a quote of it reads. */
export function quoteText(e: LedgerEntry): string {
  const base = e.kind === "photo" ? "[图片]" + (e.file?.name ? ` ${e.file.name}` : "")
    : e.kind === "file" ? `[文件] ${e.file?.name ?? ""}`
      : e.kind === "voice" ? `[语音] ${e.text ?? ""}` : (e.text ?? "");
  const words = [...base.replace(/\s+/g, " ").trim()];
  return words.length > QUOTE_MAX ? `${words.slice(0, QUOTE_MAX).join("")}…` : words.join("");
}

/** `01-02 03.04.05`: how an inline picture is named (`截屏 01-02 03.04.05.png`), like a screenshot. */
function shotStamp(now: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}.${two(now.getMinutes())}.${two(now.getSeconds())}`;
}

function stamp(now: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** Uploads nobody sent within UPLOAD_TTL_MS: their files go. */
function sweepUploads(slot: RouteSlot, now = Date.now()): void {
  for (const [id, u] of slot.uploads) {
    if (now - u.at <= UPLOAD_TTL_MS) continue;
    slot.uploads.delete(id);
    try { fs.rmSync(u.path, { force: true }); } catch { /* gone already */ }
  }
}

type Route = {
  path: string;
  method: "GET" | "POST";
  /** `peer`: what DSH 0.3 admitted a signed-in browser with (its sign-in's lifetime); 0.2.x gives none. */
  run: (slot: RouteSlot, req: IncomingMessage, res: ServerResponse, token: string, peer?: unknown) => Promise<void> | void;
};

/** The abort signal of DSH 0.3's Peer (aborted once that sign-in is gone), when there is one. */
function peerSignal(peer: unknown): AbortSignal | undefined {
  const signal = (peer as { signal?: unknown } | null | undefined)?.signal as AbortSignal | undefined;
  return signal !== undefined && signal !== null && typeof signal.aborted === "boolean" && typeof signal.addEventListener === "function"
    ? signal
    : undefined;
}

const ROUTES: readonly Route[] = [
  {
    path: PET_ROUTES.history,
    method: "GET",
    run(slot, req, res) {
      const url = new URL(req.url ?? "/", "http://localhost");
      const asked = intParam(url.searchParams.get("limit"));
      const limit = asked === undefined ? HISTORY_DEFAULT_LIMIT : Math.min(Math.max(asked, 1), HISTORY_MAX_LIMIT);
      const after = intParam(url.searchParams.get("after"));
      const before = intParam(url.searchParams.get("before"));
      const neutral = wantsNeutral(url);
      const { ledger } = slot.deps.hub;
      json(res, 200, {
        ok: true,
        messages: (before !== undefined ? ledger.before(before, limit) : ledger.since(after, limit)).map((e) => forClient(slot.deps.hub.served(e), neutral)),
        status: slot.deps.hub.status(),
        lastId: ledger.lastId,
        firstId: ledger.firstId,
        epoch: ledger.epoch,
      });
    },
  },
  {
    path: PET_ROUTES.search,
    method: "GET",
    async run(slot, req, res) {
      const url = new URL(req.url ?? "/", "http://localhost");
      const q = (url.searchParams.get("q") ?? "").trim();
      if (q === "" || [...q].length > QUERY_MAX) {
        json(res, 400, { ok: false, error: q === "" ? "empty query" : "query too long" });
        return;
      }
      const asked = intParam(url.searchParams.get("limit"));
      const limit = asked === undefined ? SEARCH_DEFAULT_LIMIT : Math.min(Math.max(asked, 1), SEARCH_MAX_LIMIT);
      const mode = url.searchParams.get("mode") === "semantic" ? "semantic" : "keyword";
      const neutral = wantsNeutral(url);
      const { ledger } = slot.deps.hub;
      if (mode === "keyword") {
        if (queryWords(q).length === 0) {
          json(res, 400, { ok: false, error: "empty query" });
          return;
        }
        const found = keywordSearch(ledger.entries(), q, limit);
        json(res, 200, { ok: true, mode, results: found.results.map((e) => forClient(slot.deps.hub.served(e), neutral)), total: found.total, epoch: ledger.epoch });
        return;
      }
      const semantic = slot.deps.semantic;
      if (semantic === undefined || !semantic.available) {
        json(res, 409, { ok: false, error: "search by meaning is not set up" });
        return;
      }
      try {
        const found = await semantic.search(q, limit);
        const serve = (e: (typeof found.results)[number]) => ({ ...forClient(slot.deps.hub.served(e), neutral), ...(e.score === undefined ? {} : { score: e.score }) });
        json(res, 200, { ok: true, mode, results: found.results.map(serve), photos: found.photos.map(serve), indexed: found.indexed, indexable: found.indexable, epoch: ledger.epoch });
      } catch (err) {
        logger.warn(`pet search by meaning failed: ${String(err).slice(0, 200)}`);
        json(res, 502, { ok: false, error: `search by meaning failed: ${String((err as Error).message ?? err).slice(0, 160)}` });
      }
    },
  },
  {
    path: PET_ROUTES.media,
    method: "GET",
    async run(slot, req, res) {
      const url = new URL(req.url ?? "/", "http://localhost");
      const id = intParam(url.searchParams.get("id"));
      if (id === undefined) {
        json(res, 400, { ok: false, error: "bad id" });
        return;
      }
      const want = url.searchParams.get("size");
      const size = want === "full" ? "full" : "thumb";
      // Only a file recorded for this entry (chat-media.ts); nothing in the request names a path.
      const file = slot.deps.hub.media.path(id);
      if (file === undefined) {
        json(res, 404, { ok: false, error: "no picture for this message" });
        return;
      }
      if (want === "file") {
        // The photo's or file's own bytes, as a download under its own name.
        let bytes: number;
        try {
          bytes = fs.statSync(file).size;
        } catch {
          json(res, 404, { ok: false, error: "the file is gone" });
          return;
        }
        const name = slot.deps.hub.ledger.get(id)?.file?.name ?? path.basename(file);
        const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(bytes),
          "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          "cache-control": "private, max-age=86400",
          "x-content-type-options": "nosniff",
        });
        const stream = fs.createReadStream(file);
        stream.on("error", () => { try { res.destroy(); } catch { /* gone */ } });
        stream.pipe(res);
        return;
      }
      const out = await mediaFile(file, size, path.join(resolveStateDir(), "thumbs"));
      if ("error" in out) {
        json(res, out.error, { ok: false, error: out.reason });
        return;
      }
      res.writeHead(200, {
        "content-type": out.type,
        "content-length": String(out.bytes),
        "cache-control": "private, max-age=86400",
        "x-content-type-options": "nosniff",
      });
      const stream = fs.createReadStream(out.path);
      stream.on("error", () => { try { res.destroy(); } catch { /* gone */ } });
      stream.pipe(res);
    },
  },
  {
    path: PET_ROUTES.status,
    method: "GET",
    run(slot, _req, res) {
      // bar: the status bar as of now (pet-bar.ts), the same snapshot `event: bar` carries.
      json(res, 200, { ok: true, status: slot.deps.hub.status(), semantic: semanticOn(slot), bar: refreshBar(false) });
    },
  },
  {
    path: PET_ROUTES.send,
    method: "POST",
    async run(slot, req, res) {
      const neutral = wantsNeutral(new URL(req.url ?? "/", "http://localhost"));
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, SEND_BODY_MAX_BYTES);
      } catch (err) {
        json(res, 400, { ok: false, error: err instanceof BodyError ? err.reason : "bad request" });
        return;
      }
      // An empty clientId counts as none; anything else must be the agreed shape.
      const clientId = body.clientId === undefined || body.clientId === "" ? undefined : body.clientId;
      if (clientId !== undefined && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) {
        json(res, 400, { ok: false, error: "bad clientId" });
        return;
      }
      const text = typeof body.text === "string" ? body.text.trim() : "";
      // The entry it quotes (引用), by id; one this ledger does not have is left out, the message still goes.
      let quote: { id: number; from: LedgerEntry["from"]; text: string; imagePath?: string } | undefined;
      if (body.quote !== undefined && body.quote !== null) {
        if (!Number.isSafeInteger(body.quote) || (body.quote as number) <= 0) {
          json(res, 400, { ok: false, error: "bad quote" });
          return;
        }
        const quoted = slot.deps.hub.ledger.get(body.quote as number);
        if (quoted !== undefined) {
          const picture = quoted.kind === "photo" ? slot.deps.hub.media.path(quoted.id) : undefined;
          quote = { id: quoted.id, from: quoted.from, text: quoteText(quoted), ...(picture === undefined ? {} : { imagePath: picture }) };
        }
      }
      // A retry of a send that went through (same clientId) gets that send's entries. Asked before the
      // uploads are checked: the first send used them up, so the retry would otherwise be 410.
      // (A hub made by older code in this process, kept across an in-place reload, has no sentBefore.)
      const hub = slot.deps.hub as { sentBefore?: PetHub["sentBefore"] };
      const already = typeof hub.sentBefore === "function"
        ? await slot.deps.hub.sentBefore<LedgerEntry[]>(clientId as string | undefined) : undefined;
      if (already !== undefined) {
        const served = already.map((e) => forClient(slot.deps.hub.served(e), neutral));
        json(res, 200, { ok: true, message: served[served.length - 1], messages: served });
        return;
      }
      // Photos and files uploaded for it (POST upload), each used once.
      sweepUploads(slot);
      let uploadIds: string[] = [];
      if (body.uploads !== undefined) {
        const raw = body.uploads;
        if (!Array.isArray(raw) || raw.length > UPLOADS_PER_SEND || !raw.every((u) => typeof u === "string" && UPLOAD_ID.test(u))) {
          json(res, 400, { ok: false, error: "bad uploads" });
          return;
        }
        uploadIds = [...new Set(raw as string[])];
      }
      const uploads = uploadIds.map((id) => slot.uploads.get(id));
      if (uploads.some((u) => u === undefined || !fs.existsSync(u.path))) {
        json(res, 410, { ok: false, error: "upload expired" });
        return;
      }
      // Pictures inline (images): all checked before any is written, so a bad one leaves nothing behind.
      const inline: Array<{ type: string; bytes: Buffer }> = [];
      if (body.images !== undefined && body.images !== null) {
        const raw = body.images;
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > IMAGES_PER_SEND || uploadIds.length + raw.length > UPLOADS_PER_SEND) {
          json(res, 400, { ok: false, error: "bad image" });
          return;
        }
        for (const item of raw) {
          const o = (item !== null && typeof item === "object" ? item : {}) as { type?: unknown; data?: unknown };
          const type = typeof o.type === "string" ? o.type.trim().toLowerCase() : "";
          const data = typeof o.data === "string" ? o.data.replace(/\s+/g, "") : "";
          const known = IMAGE_TYPES[type];
          if (known === undefined || !BASE64.test(data) || data.length % 4 === 1) {
            json(res, 400, { ok: false, error: "bad image" });
            return;
          }
          const bytes = Buffer.from(data, "base64");
          if (bytes.length > IMAGE_MAX_BYTES) {
            json(res, 413, { ok: false, error: "too large" });
            return;
          }
          if (!known.looksRight(bytes)) {
            json(res, 400, { ok: false, error: "bad image" });
            return;
          }
          inline.push({ type, bytes });
        }
      }
      if (text === "" && uploads.length === 0 && inline.length === 0) {
        json(res, 400, { ok: false, error: "empty" });
        return;
      }
      // Which computer (optional, so an older pet still sends): kept with the message.
      const device = body.device === undefined || body.device === "" ? undefined : body.device;
      if (device !== undefined && (typeof device !== "string" || !DEVICE.test(device))) {
        json(res, 400, { ok: false, error: "bad device" });
        return;
      }
      if ([...text].length > DESKTOP_TEXT_MAX) {
        json(res, 400, { ok: false, error: "too long" });
        return;
      }
      const { deps } = slot;
      // The inline pictures on disk, where an upload would be: <state>/inbound/, 0600.
      const written: Upload[] = [];
      if (inline.length > 0) {
        const dir = path.join(resolveStateDir(), "inbound");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const when = shotStamp();
        for (const [i, im] of inline.entries()) {
          const name = `截屏 ${when}${i > 0 ? ` ${i + 1}` : ""}.${IMAGE_TYPES[im.type].ext}`;
          const final = path.join(dir, `desktop-${stamp()}-${randomBytes(3).toString("hex")}-${safeFileName(name)}`);
          fs.writeFileSync(final, im.bytes, { mode: 0o600 });
          written.push({ path: final, name, bytes: im.bytes.length, kind: "photo", at: Date.now() });
        }
      }
      const attached = [...(uploads as Upload[]), ...written];
      const files = attached.map((u) => ({ kind: u.kind, path: u.path, name: u.name }));
      let tookInline = false;
      // A retry of a send that went through (same clientId) gets that send's
      // entries, and the bot does not get the message twice.
      const entries = await deps.hub.sendOnce(clientId, async () => {
        const extra: DesktopExtra = {
          ...(quote === undefined ? {} : { quote: { from: quote.from, text: quote.text, ...(quote.imagePath ? { imagePath: quote.imagePath } : {}) } }),
          ...(files.length === 0 ? {} : { files }),
        };
        const delivered = await deps.deliver(text, extra);
        if (delivered === undefined) return undefined;
        for (const id of uploadIds) slot.uploads.delete(id);
        tookInline = true;
        // Right after it went in, before any reply can exist: the ledger keeps the order.
        // Attachments first, then the words; the quote goes with the words (with the first attachment when there are none).
        const q = quote === undefined ? undefined : { id: quote.id, text: quote.text };
        const out: LedgerEntry[] = [];
        for (const [i, u] of attached.entries()) {
          out.push(deps.hub.recordDesktopFile(u.kind, { name: u.name, size: humanSize(u.bytes) }, u.path, device,
            text === "" && i === 0 ? q : undefined));
        }
        if (text !== "") out.push(deps.hub.recordDesktopMessage(text, device, q));
        logger.info(`pet: desktop message #${out[out.length - 1].id} (${[...text].length} chars`
          + `${files.length > 0 ? `, ${files.length} attachment(s)` : ""}${q ? `, quoting #${q.id}` : ""}) ${delivered.delivered}`);
        return out;
      });
      // Not delivered (no bot), or an overlapping retry got the first send's entries: these copies are nobody's.
      if (!tookInline) for (const w of written) { try { fs.rmSync(w.path, { force: true }); } catch { /* gone */ } }
      if (entries === undefined) {
        json(res, 503, { ok: false, error: "bot not running" });
        return;
      }
      const served = entries.map((e) => forClient(deps.hub.served(e), neutral));
      json(res, 200, { ok: true, message: served[served.length - 1], messages: served });
    },
  },
  {
    path: PET_ROUTES.upload,
    method: "POST",
    async run(slot, req, res) {
      const url = new URL(req.url ?? "/", "http://localhost");
      // On disk under a name the bot can type in a shell; shown under the file's own name.
      const name = displayFileName(url.searchParams.get("name"));
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > UPLOAD_MAX_BYTES) {
        json(res, 413, { ok: false, error: "too large" });
        req.resume();
        return;
      }
      sweepUploads(slot);
      const dir = path.join(resolveStateDir(), "inbound");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const id = randomBytes(16).toString("hex");
      const final = path.join(dir, `desktop-${stamp()}-${id.slice(0, 6)}-${safeFileName(name)}`);
      const part = `${final}.part`;
      const out = fs.createWriteStream(part, { mode: 0o600 });
      let bytes = 0;
      try {
        for await (const chunk of req) {
          const buf = chunk as Buffer;
          bytes += buf.length;
          if (bytes > UPLOAD_MAX_BYTES) throw new BodyError("too long");
          if (!out.write(buf)) await once(out, "drain");
        }
        await new Promise<void>((resolve, reject) => { out.end((err?: Error | null) => (err ? reject(err) : resolve())); });
      } catch (err) {
        out.destroy();
        try { fs.rmSync(part, { force: true }); } catch { /* never written */ }
        if (err instanceof BodyError) {
          json(res, 413, { ok: false, error: "too large" });
          return;
        }
        throw err;
      }
      if (bytes === 0) {
        try { fs.rmSync(part, { force: true }); } catch { /* gone */ }
        json(res, 400, { ok: false, error: "empty" });
        return;
      }
      renameSyncRetry(part, final);
      const kind = uploadKind(String(req.headers["content-type"] ?? ""), name);
      slot.uploads.set(id, { path: final, name, bytes, kind, at: Date.now() });
      logger.info(`pet: upload ${kind} ${name} (${humanSize(bytes)})`);
      json(res, 200, { ok: true, upload: id, kind, name, size: humanSize(bytes) });
    },
  },
  {
    path: PET_ROUTES.read,
    method: "POST",
    async run(slot, req, res) {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        json(res, 400, { ok: false, error: err instanceof BodyError ? err.reason : "bad request" });
        return;
      }
      if (!Number.isSafeInteger(body.id) || (body.id as number) <= 0) {
        json(res, 400, { ok: false, error: "bad id" });
        return;
      }
      json(res, 200, { ok: true, readId: slot.deps.hub.markRead(body.id as number) });
    },
  },
  {
    // A button on the board (inbox.ts boardAction): { key, do: now | later | ignore | restore | stop } → { ok, message }.
    path: PET_ROUTES.board,
    method: "POST",
    async run(_slot, req, res) {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        json(res, 400, { ok: false, error: err instanceof BodyError ? err.reason : "bad request" });
        return;
      }
      if (typeof body.key !== "string" || typeof body.do !== "string" || body.key.length > 300) {
        json(res, 400, { ok: false, error: "bad request" });
        return;
      }
      const done = await boardAction(body.key, body.do);
      json(res, done.ok ? 200 : 409, { ok: done.ok, message: done.message });
    },
  },
  {
    path: PET_ROUTES.events,
    method: "GET",
    run: openStream,
  },
];

/**
 * An event stream: first `event: hello` with the ledger's epoch and newest id,
 * then the entries after `after` (or Last-Event-ID, whichever is later), then
 * the status, then every new entry and status change as it happens, with a
 * ping comment every PING_MS. Without either id nothing is replayed. Replay and
 * subscription happen in one synchronous run, so nothing appended meanwhile is
 * missed or sent twice. A pet's stream ends when the switch goes off or the
 * token changes; the signed-in page's when its DSH sign-in ends (0.3's Peer).
 */
/** Whether search by meaning is set up (an embeddings model, its address and its key's name are all filled in). */
function semanticOn(slot: RouteSlot): boolean {
  try { return slot.deps.semantic?.available === true; } catch { return false; }
}

function openStream(slot: RouteSlot, req: IncomingMessage, res: ServerResponse, token: string, peer?: unknown): void {
  // The signed-in page's sign-in on DSH 0.3: signing out of DSH ends its stream too (G4 review). 0.2.x has no Peer.
  const signOut = token === BROWSER ? peerSignal(peer) : undefined;
  if (signOut?.aborted === true) {
    json(res, 401, { ok: false, error: "signed out" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  const fromQuery = intParam(url.searchParams.get("after"));
  const fromHeader = intParam(req.headers["last-event-id"]);
  const after = fromQuery === undefined ? fromHeader : fromHeader === undefined ? fromQuery : Math.max(fromQuery, fromHeader);
  const neutral = wantsNeutral(url);
  const { hub } = slot.deps;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  let closed = false;
  let unsubscribe: () => void = () => {};
  let offSignOut: () => void = () => {};
  let ping: ReturnType<typeof setInterval> | undefined;
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (ping !== undefined) clearInterval(ping);
    unsubscribe();
    offSignOut();
    slot.streams.delete(end);
  };
  const end = (): void => {
    close();
    try { res.end(); } catch { /* already gone */ }
  };
  // Still allowed: the signed-in page always; a pet while the switch is on and its token unchanged.
  const allowed = (): boolean => token === BROWSER || (slot.deps.config.petBridge === true && readPetToken() === token);
  const write = (chunk: string, check = true): void => {
    if (closed) return;
    if (check && !allowed()) {
      logger.info("pet: an event stream ended (the pet was switched off or its token changed)");
      end();
      return;
    }
    try {
      res.write(chunk);
    } catch {
      close();
      return;
    }
    if (res.writableLength > STREAM_BUFFER_LIMIT) {
      logger.warn("pet: an event-stream client stopped reading; closing it (it can reconnect with Last-Event-ID)");
      end();
    }
  };
  req.on("close", close);
  res.on("close", close);
  res.on("error", close);
  if (signOut !== undefined) {
    const signedOut = (): void => {
      logger.info("pet: the 微信 Bot page's event stream ended (its DSH sign-in is gone)");
      end();
    };
    signOut.addEventListener("abort", signedOut, { once: true });
    offSignOut = () => signOut.removeEventListener("abort", signedOut);
  }

  const lastId = hub.ledger.lastId;
  // semantic: whether 按意思 can be offered (the owner filled in an embeddings API; none by default)
  // images: this server takes pictures in a send (uploads, or inline `images`); a pet should send them only then.
  // board: this server sends `event: board` (the inbox and the tasks, inbox.ts) and takes POST board; the pages show it only then.
  // bar: this server sends `event: bar` (the status bar: next reminder, WeChat link, model; pet-bar.ts).
  // botFrom: what `from` the bot's messages carry in this stream (wantsNeutral).
  const hello = { epoch: hub.ledger.epoch, lastId, semantic: semanticOn(slot), readId: hub.readId, images: true, board: true, bar: true, botFrom: neutral ? BOT_FROM : OLD_BOT_FROM };
  write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`, false);
  // Never above the newest id: a client that saw more than this ledger holds (the file was reset)
  // still gets what comes next.
  let lastSent = Math.min(after ?? lastId, lastId);
  if (after !== undefined) {
    for (const entry of hub.ledger.since(after, Number.MAX_SAFE_INTEGER)) {
      write(messageFrame(forClient(hub.served(entry), neutral)), false);
      lastSent = Math.max(lastSent, entry.id);
    }
  }
  write(statusFrame(hub.status()), false);
  if (closed) return;
  // The board: a whole snapshot now and after each change. Nothing in it may end the stream.
  let offBoard: () => void = () => {};
  try {
    write(`event: board\ndata: ${JSON.stringify(boardSnapshot())}\n\n`, false);
    offBoard = onBoard((snapshot) => write(`event: board\ndata: ${JSON.stringify(snapshot)}\n\n`));
  } catch (err) {
    logger.warn(`pet: the board is not in this stream: ${String(err).slice(0, 160)}`);
  }
  if (closed) {
    offBoard();
    return;
  }
  // The status bar: a whole snapshot worked out for this moment (the reminders are listed again
  // too; a change from that comes as the next frame), then each change. Nothing in it may end the stream.
  let offBar: () => void = () => {};
  try {
    write(`event: bar\ndata: ${JSON.stringify(refreshBar(true))}\n\n`, false);
    offBar = onBar((snapshot) => write(`event: bar\ndata: ${JSON.stringify(snapshot)}\n\n`));
  } catch (err) {
    logger.warn(`pet: the status bar is not in this stream: ${String(err).slice(0, 160)}`);
  }
  if (closed) {
    offBoard();
    offBar();
    return;
  }
  const offHub = hub.subscribe({
    message: (entry) => {
      if (entry.id <= lastSent) return;
      lastSent = entry.id;
      write(messageFrame(forClient(hub.served(entry), neutral)));
    },
    status: (status) => write(statusFrame(status)),
    read: (id) => write(`event: read\ndata: ${JSON.stringify({ id })}\n\n`),
    // Only for entries this client has (sent or replayed); a newer one arrives with its flag anyway.
    update: (entry) => { if (entry.id <= lastSent) write(updateFrame(forClient(entry, neutral))); },
  });
  unsubscribe = () => {
    offHub();
    offBoard();
    offBar();
  };
  ping = setInterval(() => write(": ping\n\n"), slot.deps.pingMs ?? PING_MS);
  ping.unref?.();
  if (token === BROWSER) (end as StreamEnd).browser = true;
  slot.streams.add(end);
}

async function handle(slot: RouteSlot, route: Route, req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> {
  try {
    // 「桌宠连接」, read per request (a live switch): only it lets the pet apps' token in. Off, no
    // token is read or made, and a request that is not the signed-in page ends here, before any work.
    const pets = slot.deps.config.petBridge === true;
    const token = pets ? usableToken() : undefined;
    let via: string | undefined = token !== undefined && secretEquals(bearer(req), token) ? token : undefined;
    // The 微信 Bot page, signed in to this DSH: built in, whatever the switch says.
    if (via === undefined && slot.deps.signedIn?.(req, peer) === true) via = BROWSER;
    if (via === undefined) {
      if (!pets) json(res, 403, { ok: false, error: "disabled" });
      else if (token === undefined) json(res, 503, { ok: false, error: "no token" });
      else json(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    if ((req.method ?? "GET") !== route.method) {
      json(res, 405, { ok: false, error: "method not allowed" }, { allow: route.method });
      return;
    }
    await route.run(slot, req, res, via, peer);
  } catch (err) {
    logger.warn(`pet ${route.path}: ${String(err).slice(0, 200)}`);
    if (!res.headersSent) json(res, 500, { ok: false, error: "internal" });
    else {
      try { res.end(); } catch { /* already gone */ }
    }
  }
}

const SLOT = Symbol.for("clawbot.pet-routes");

function routeSlot(): RouteSlot | undefined {
  return (globalThis as unknown as Record<symbol, RouteSlot | undefined>)[SLOT];
}

/** End the pet apps' open event streams now (the switch went off); the signed-in page's stay. */
export function endPetStreams(): void {
  for (const end of [...(routeSlot()?.streams ?? [])]) if ((end as StreamEnd).browser !== true) end();
}

/**
 * Register the pet's routes, or — when an earlier instance in this process
 * already did — hand them this instance's deps. Mints nothing: with the switch
 * off, the pet apps get 403 and no token is made.
 *
 * `webServer` goes through `ctx.inject`, so a composition without it simply
 * has no pet routes instead of failing the plugin tree.
 */
export function registerPetRoutes(ctx: Context, deps: PetRouteDeps): void {
  const slots = globalThis as unknown as Record<symbol, RouteSlot | undefined>;
  const existing = slots[SLOT];
  if (existing?.registered === true) {
    existing.deps = deps;
    logger.debug("pet: routes already registered in this process; now served by the newest instance");
    return;
  }
  const slot: RouteSlot = { deps, registered: false, streams: existing?.streams ?? new Set(), uploads: existing?.uploads ?? new Map() };
  slots[SLOT] = slot;
  const serving = (): RouteSlot => slots[SLOT] ?? slot;
  ctx.inject(["webServer"], (scoped) => {
    const server = (scoped as unknown as { webServer: WebServerLike }).webServer;
    scoped.effect(() => {
      const offs: Array<() => void> = [];
      for (const route of ROUTES) {
        try {
          offs.push(server.register({
            kind: "exact",
            path: route.path,
            // The pet's token in a Bearer header, or a signed-in browser (0.3.0 asks; 0.2 ignores it).
            auth: bearerOrSignIn,
            handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => handle(serving(), route, req, res, peer),
          }));
        } catch (err) {
          logger.warn(`pet: could not register ${route.path}: ${String(err).slice(0, 160)}`);
        }
      }
      slot.registered = offs.length > 0;
      logger.debug(`pet: ${offs.length} routes registered`);
      return () => {
        for (const off of offs) {
          try { off(); } catch { /* already gone */ }
        }
        for (const end of [...slot.streams]) end();
        if (slots[SLOT] === slot) slot.registered = false;
      };
    }, "clawbot: pet routes");
  });
}

// ------------------------------------------------------------------ the wiring

export type PetBridgeDeps = {
  /** The live config object: the token follows `petBridge`, the search by meaning its settings, per use. */
  config: { petBridge: boolean; sessionId: string; petSearchModel?: string; petSearchBaseURL?: string; petSearchKeyRef?: string; petSearchApi?: "openai" | "gemini" };
  /** The QR-linked owner, as this instance knows it. */
  owner: () => string | undefined;
  /** Whether the bot's agent is mid-turn now (the status puts a missed turn end right). */
  running: () => boolean | undefined;
  /** Whether this is still the newest instance: only it counts turn events. */
  isCurrent: () => boolean;
  deliver: (text: string, extra?: DesktopExtra) => Promise<DesktopDelivery | undefined>;
  /** For tests: the hub, else the process's (pet-hub.ts). */
  hub?: PetHub;
};

type CredentialsLike = { resolve: (ref: string) => Promise<{ value?: string } | undefined> };

const SEMANTIC_SLOT = Symbol.for("clawbot.pet-semantic");

type SemanticLive = { config: PetBridgeDeps["config"]; credentials: () => CredentialsLike | undefined; hub: PetHub };
type SemanticSlot = { live: SemanticLive; index: SemanticIndex };

/** The process's search by meaning, once the pet bridge has built it (search_chat_history reads it; chat-recall.ts). */
export function currentSemanticIndex(): SemanticIndex | undefined {
  return (globalThis as unknown as Record<symbol, SemanticSlot | undefined>)[SEMANTIC_SLOT]?.index;
}

/**
 * The search by meaning, one per process like the hub (a reload hands the
 * newest instance's config and credentials over, and a background run keeps
 * one writer on the vector file).
 */
function semanticIndex(
  hub: PetHub,
  config: PetBridgeDeps["config"],
  credentials: () => CredentialsLike | undefined,
): SemanticIndex {
  const slots = globalThis as unknown as Record<symbol, SemanticSlot | undefined>;
  const existing = slots[SEMANTIC_SLOT];
  if (existing !== undefined) {
    existing.live = { config, credentials, hub };
    return existing.index;
  }
  const slot = { live: { config, credentials, hub } } as SemanticSlot;
  let cached: { key: string; embed: Embedder } | undefined;
  const settings = (): { model: string; baseURL: string; keyRef: string; api: "openai" | "gemini" } | undefined => {
    // Read at every use: hot fields, changed in place by the settings.
    const model = (slot.live.config.petSearchModel ?? "").trim();
    const baseURL = (slot.live.config.petSearchBaseURL ?? "").trim();
    const keyRef = (slot.live.config.petSearchKeyRef ?? "").trim();
    const api = slot.live.config.petSearchApi === "gemini" ? "gemini" : "openai";
    return model === "" || baseURL === "" || keyRef === "" ? undefined : { model, baseURL, keyRef, api };
  };
  slot.index = new SemanticIndex({
    entries: () => slot.live.hub.ledger.entries(),
    epoch: () => slot.live.hub.ledger.epoch,
    model: () => settings()?.model,
    embedder: () => {
      const s = settings();
      if (s === undefined) return undefined;
      const key = `${s.api}|${s.model}|${s.baseURL}|${s.keyRef}`;
      if (cached?.key !== key) {
        const opts = {
          baseURL: s.baseURL,
          model: s.model,
          key: async () => (await slot.live.credentials()?.resolve(s.keyRef))?.value,
        };
        cached = { key, embed: s.api === "gemini" ? geminiEmbedder(opts) : openAiEmbedder(opts) };
      }
      return cached.embed;
    },
    // Photos go by their thumbnail (a 640-pixel JPEG): small to send, and it is what the pet shows.
    hasImage: (id) => slot.live.hub.media.has(id),
    image: async (id) => {
      const file = slot.live.hub.media.path(id);
      if (file === undefined) return undefined;
      const out = await mediaFile(file, "thumb", path.join(resolveStateDir(), "thumbs"));
      if ("error" in out) return undefined;
      return { mime: out.type, data: (await fs.promises.readFile(out.path)).toString("base64") };
    },
    file: path.join(resolveStateDir(), VECTOR_FILE),
  });
  slots[SEMANTIC_SLOT] = slot;
  return slot.index;
}

/**
 * Everything the 微信 Bot page and the pets need from the plugin. The chat
 * ledger (every WeChat message in and out, through the delivery tap) and the
 * bot's status are kept on every install, because the page is built in;
 * 「桌宠连接」 only lets the pet apps in: on, the token is made; off, their
 * requests get 403 and their open streams end. `switched` follows a flip of the
 * switch (index.ts adoptSettings); `release` lets go of what is still this
 * instance's on unload.
 */
export function startPetBridge(ctx: Context, deps: PetBridgeDeps): { switched: () => void; release: () => void } {
  const hub = deps.hub ?? petHub();
  const on = (): boolean => deps.config.petBridge === true;
  const releaseHub = hub.attach({ owner: deps.owner, running: deps.running });
  // The ledger the page reads, whatever the switch says: it stays on this computer (chat-ledger.ts, 0600).
  const releaseTap = setDeliveryListener({
    sent: (body, label, origin) => hub.noteSent(body, label, origin),
    deferred: (to, message) => hub.noteDeferred(to, message),
    received: (sender, msg) => hub.noteReceived(sender, msg),
    saved: (msg, index, file) => hub.noteSaved(msg, index, file),
  });
  (ctx.on as unknown as (name: string, cb: (session: { id: unknown }, event: { type: string; data?: unknown }) => void) => unknown)(
    "session/event",
    (session, event) => {
      if (deps.isCurrent()) hub.onSessionEvent(deps.config.sessionId, session, event);
    },
  );
  // The host's credential store, for the search by meaning's key (optional: without it, that search reports no key).
  let credentials: CredentialsLike | undefined;
  try {
    ctx.inject(["credentials"], (scoped) => {
      credentials = (scoped as unknown as { credentials: CredentialsLike }).credentials;
      scoped.effect(() => () => { credentials = undefined; }, "clawbot: pet credentials");
    });
  } catch (err) {
    logger.debug(`pet: no credential store; search by meaning will report no key: ${String(err).slice(0, 160)}`);
  }
  const semantic = semanticIndex(hub, deps.config, () => credentials);
  // The host's connection service: the web page's own sign-in check (optional: without it, only the pet token works).
  let connection: ConnectionLike | undefined;
  try {
    ctx.inject(["connection"], (scoped) => {
      connection = (scoped as unknown as { connection: ConnectionLike }).connection;
      scoped.effect(() => () => { connection = undefined; }, "clawbot: pet web sign-in");
    });
  } catch (err) {
    logger.debug(`pet: no connection service; the web page cannot use the pet routes: ${String(err).slice(0, 160)}`);
  }
  const signedIn = (req: IncomingMessage, peer?: unknown): boolean => signedInBrowser(req, peer, connection);
  registerPetRoutes(ctx, { config: deps.config, hub, deliver: deps.deliver, semantic, signedIn });
  // Search by meaning, when the owner set it up (the petSearch* settings): the first time, or after a
  // merge, embed the history in the background, so the first search is quick.
  if (semantic.available) {
    const later = setTimeout(() => { void semantic.catchUp(); }, 20_000);
    later.unref?.();
  }
  const switched = (): void => {
    if (on()) {
      try {
        ensurePetToken();
      } catch (err) {
        logger.warn(`pet: switched on, but no token could be made (the pet apps get 503): ${String(err).slice(0, 160)}`);
      }
      logger.info("pet: 桌宠连接 is on; desktop pet apps may connect with the token");
    } else {
      endPetStreams();
      logger.info("pet: 桌宠连接 is off; the pet apps' open streams ended (the 微信 Bot page keeps working)");
    }
  };
  if (on()) switched();
  return {
    switched,
    release: () => {
      releaseTap();
      releaseHub();
    },
  };
}
