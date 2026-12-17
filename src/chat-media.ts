/**
 * Where the pictures in the owner's chat are on this disk, for the desktop pet
 * (pet-route.ts `media`): `<state>/chat-media.jsonl` (0600), one line per
 * photo or file the ledger (chat-ledger.ts) has an entry for:
 *
 *   {"epoch":"…","id":123,"path":"/…/inbound/1789…-ab12cd.jpg"}
 *
 * A side file and not a field of the entry: a photo the owner sends is in the
 * ledger the moment it arrives, and on disk only once it is downloaded, a few
 * seconds later; and older history (imported from the session logs) gets its
 * paths from a tool, without rewriting the ledger. Lines carry the ledger's
 * epoch: after a merge renumbers the ledger, older lines name other messages
 * and are ignored.
 *
 * Only paths written here are ever served, and only ones that this plugin
 * (an inbound download, a file the bot sent) or the import tool recorded:
 * nothing in a request names a path.
 */
import fs from "node:fs";
import path from "node:path";

import { logger } from "./ilink/util/logger.js";

export const MEDIA_FILE = "chat-media.jsonl";

export class ChatMedia {
  readonly file: string;
  private readonly epoch: () => string;
  private map = new Map<number, string>();
  /** What the map was read from: epoch, size, mtime (re-read when another writer appended). */
  private seen = "";

  constructor(file: string, epoch: () => string) {
    this.file = file;
    this.epoch = epoch;
  }

  private fresh(): void {
    const epoch = this.epoch();
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(this.file);
    } catch {
      stat = undefined;
    }
    const key = `${epoch}|${stat?.size ?? -1}|${stat?.mtimeMs ?? -1}`;
    if (key === this.seen) return;
    this.seen = key;
    this.map = new Map();
    if (stat === undefined) return;
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf-8");
    } catch (err) {
      logger.warn(`chat-media: could not read ${this.file}: ${String(err).slice(0, 160)}`);
      return;
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const rec = JSON.parse(line) as { epoch?: unknown; id?: unknown; path?: unknown };
        if (rec.epoch !== epoch || !Number.isSafeInteger(rec.id) || typeof rec.path !== "string" || !path.isAbsolute(rec.path)) continue;
        this.map.set(rec.id as number, rec.path);
      } catch {
        // a torn line
      }
    }
  }

  /** The file behind entry `id`, if one was recorded for this ledger. */
  path(id: number): string | undefined {
    this.fresh();
    return this.map.get(id);
  }

  has(id: number): boolean {
    return this.path(id) !== undefined;
  }

  /** Entry `id`'s picture is at `file` (an absolute path). */
  record(id: number, file: string): void {
    if (!path.isAbsolute(file)) return;
    this.fresh();
    if (this.map.get(id) === file) return;
    const line = `${JSON.stringify({ epoch: this.epoch(), id, path: file })}\n`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const created = !fs.existsSync(this.file);
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      if (created) {
        try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
      }
    } catch (err) {
      logger.warn(`chat-media: could not write ${this.file}: ${String(err).slice(0, 160)}`);
    }
    this.map.set(id, file);
    // Our own write: count it as read, so the next lookup does not re-read the whole file.
    try {
      const stat = fs.statSync(this.file);
      this.seen = `${this.epoch()}|${stat.size}|${stat.mtimeMs}`;
    } catch {
      // the next lookup re-reads
    }
  }
}
