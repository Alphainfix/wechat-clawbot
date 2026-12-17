/**
 * The pictures in the owner's chat, as the desktop pet shows them
 * (pet-route.ts `media`): a thumbnail, or the full picture.
 *
 * A thumbnail is a JPEG of at most `THUMB_PX` on its long side, made with
 * `sips` (macOS) once and kept in `<state>/thumbs/` under a name derived from
 * the file's path, size and modification time (a changed file gets a new one).
 * The full picture is the file itself for what WebKit shows as it is (JPEG,
 * PNG, GIF, WebP), and a JPEG copy (at most `FULL_PX`) for the rest (HEIC,
 * TIFF, BMP). Without `sips` a thumbnail falls back to the file itself when
 * WebKit can show it, and other formats are refused.
 *
 * Only images; at most two `sips` at a time (scrolling past many photos asks
 * for many thumbnails at once).
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".bmp", ".tif", ".tiff"]);
const AS_IS: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp" };
export const THUMB_PX = 640;
export const FULL_PX = 2400;
const MAX_BYTES = 64 * 1024 * 1024;
const SIPS = "/usr/bin/sips";
const MAX_SIPS = 2;

export type MediaSize = "thumb" | "full";
export type MediaResult = { path: string; type: string; bytes: number } | { error: number; reason: string };

let running = 0;
const waiting: Array<() => void> = [];

async function slot<T>(run: () => Promise<T>): Promise<T> {
  if (running >= MAX_SIPS) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await run();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/**
 * A JPEG of `file` at most `px` on its long side, at `out` (written beside and renamed, so a half-written one is
 * never served). Owner-only, like the chat it comes from: sips writes with the umask's mode.
 */
function sipsJpeg(file: string, px: number, out: string): Promise<boolean> {
  return slot(() => new Promise<boolean>((resolve) => {
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp.jpg`;
    execFile(SIPS, ["-Z", String(px), "-s", "format", "jpeg", "-s", "formatOptions", "82", file, "--out", tmp], { timeout: 30_000 }, (err) => {
      if (err) {
        fs.rm(tmp, { force: true }, () => resolve(false));
        return;
      }
      try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
      fs.rename(tmp, out, (renameErr) => {
        if (renameErr) fs.rm(tmp, { force: true }, () => resolve(false));
        else resolve(true);
      });
    });
  }));
}

/** What to send for `file` at `size`: a path and its type, or why not. */
export async function mediaFile(file: string, size: MediaSize, cacheDir: string): Promise<MediaResult> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return { error: 404, reason: "the picture is no longer on disk" };
  }
  if (!stat.isFile()) return { error: 404, reason: "not a file" };
  if (stat.size > MAX_BYTES) return { error: 413, reason: "too large" };
  const ext = path.extname(file).toLowerCase();
  if (!IMAGE_EXT.has(ext)) return { error: 415, reason: "not a picture" };
  const asIs = AS_IS[ext];
  if (size === "full" && asIs !== undefined) return { path: file, type: asIs, bytes: stat.size };
  const px = size === "full" ? FULL_PX : THUMB_PX;
  const key = crypto.createHash("sha1").update(`${file}|${stat.size}|${stat.mtimeMs}|${px}`).digest("hex");
  const out = path.join(cacheDir, `${key}.jpg`);
  try {
    const cached = await fs.promises.stat(out);
    if (cached.isFile() && cached.size > 0) return { path: out, type: "image/jpeg", bytes: cached.size };
  } catch {
    // not made yet
  }
  const haveSips = fs.existsSync(SIPS);
  if (haveSips) {
    try {
      await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    } catch {
      // sips will fail and we fall back below
    }
    if (await sipsJpeg(file, px, out)) {
      try {
        const made = await fs.promises.stat(out);
        return { path: out, type: "image/jpeg", bytes: made.size };
      } catch {
        // fall through
      }
    }
  }
  if (asIs !== undefined) return { path: file, type: asIs, bytes: stat.size };
  return { error: 415, reason: haveSips ? "could not convert this picture" : "this picture needs converting, and there is no sips here" };
}
