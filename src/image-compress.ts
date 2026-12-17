/**
 * Outbound image auto-compression: downscale + re-encode large images with
 * macOS's built-in `sips` before uploading to WeChat, so the slow CDN upload
 * stays short. Elsewhere there is no sips, so the same steps run on the DSH
 * host's own copy of sharp (see {@link prepareForUpload}). Best effort: any
 * failure falls back to sending the original file.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { getMimeFromFilename } from "./ilink/media/mime.js";
import { logger } from "./ilink/util/logger.js";

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".bmp", ".tiff", ".tif"]);

export type ImageCompressOptions = {
  /** Long-edge pixel cap for the compressed image. */
  maxImageEdge: number;
  /** Primary JPEG quality (ladder falls back to 60 then 40). */
  imageQuality: number;
  /** Only compress images larger than this many bytes. */
  compressThresholdBytes: number;
};

/**
 * Create a downscaled JPEG copy of an image for FAST local analysis (vision
 * tools choke on multi-megapixel originals). Returns the copy path, or the
 * original path when the image is already small or not an image. The caller
 * must delete the returned temp file when it differs from the input path.
 */
export function makePreviewCopy(
  filePath: string,
  opts: ImageCompressOptions,
): string {
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext) && !getMimeFromFilename(filePath).startsWith("image/")) {
    return filePath;
  }
  if (ext === ".gif" || ext === ".svg") return filePath;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return filePath;
  }
  // Already small AND small enough on the long edge: analyze the original.
  if (stat.size <= opts.compressThresholdBytes) {
    try {
      const out = execFileSync(
        "sips",
        ["-g", "pixelWidth", "-g", "pixelHeight", filePath],
        { encoding: "utf8", timeout: 15_000 },
      );
      const w = Number(/pixelWidth: (\d+)/.exec(out)?.[1] ?? 0);
      const h = Number(/pixelHeight: (\d+)/.exec(out)?.[1] ?? 0);
      if (Math.max(w, h) <= opts.maxImageEdge) return filePath;
    } catch {
      return filePath;
    }
  }

  const tmp = path.join(
    os.tmpdir(),
    `clawbot-preview-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.jpg`,
  );
  try {
    execFileSync(
      "sips",
      [
        "-Z",
        String(opts.maxImageEdge),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        String(opts.imageQuality),
        filePath,
        "--out",
        tmp,
      ],
      { timeout: 60_000 },
    );
    logger.info(`makePreviewCopy: ${filePath} -> ${tmp} (${fs.statSync(tmp).size} bytes)`);
    return tmp;
  } catch (err) {
    logger.warn(`makePreviewCopy: sips failed, using original: ${String(err)}`);
    fs.rmSync(tmp, { force: true });
    return filePath;
  }
}

/** Quality ladder tried after the primary quality still exceeds the target. */
const QUALITY_LADDER = [60, 40];

/** Long edge / byte size of an image, or null when sips cannot read it. */
function imageDims(filePath: string): { w: number; h: number } | null {
  try {
    const out = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", filePath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const w = Number(/pixelWidth: (\d+)/.exec(out)?.[1] ?? 0);
    const h = Number(/pixelHeight: (\d+)/.exec(out)?.[1] ?? 0);
    return w > 0 && h > 0 ? { w, h } : null;
  } catch {
    return null;
  }
}

/** What {@link compressForUpload} decided. `temp` marks a file the caller must delete. */
export type UploadPrep = {
  path: string;
  bytes: number;
  temp: boolean;
  /** Human note for the pre-upload notice, e.g. "5568x3712 11.5MB → 2048x1365 0.6MB". */
  note?: string;
  /** Set when this machine has no image compressor at all (not macOS, and sharp did not load). */
  noCompressor?: boolean;
  /** Set when sharp could not read or re-encode this image (a BMP, say): settings cannot help. */
  unreadable?: boolean;
};

/**
 * Shrink an outbound image so the WeChat CDN will actually accept it.
 *
 * Full-resolution camera files (5568x3712, 5-12MB) make the C2C CDN answer
 * HTTP 500 — not a clean size error — and each failure burns the whole retry
 * ladder, so a single photo could hang for minutes and then fail. Downscaling
 * to `maxImageEdge` and walking the quality ladder until the copy fits
 * `compressThresholdBytes` keeps uploads in the range that works (a 108KB
 * image sends in ~9s).
 *
 * Best effort throughout: any sips failure returns the original, because
 * sending something beats sending nothing.
 */
export function compressForUpload(
  filePath: string,
  opts: ImageCompressOptions,
): UploadPrep {
  const original = (bytes: number): UploadPrep => ({ path: filePath, bytes, temp: false });

  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext) && !getMimeFromFilename(filePath).startsWith("image/")) {
    return original(safeSize(filePath));
  }
  // Animated / vector formats do not survive a sips re-encode meaningfully.
  if (ext === ".gif" || ext === ".svg") return original(safeSize(filePath));

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return original(0);
  }

  const dims = imageDims(filePath);
  const longEdge = dims ? Math.max(dims.w, dims.h) : 0;
  const withinBytes = stat.size <= opts.compressThresholdBytes;
  const withinEdge = longEdge === 0 || longEdge <= opts.maxImageEdge;
  if (withinBytes && withinEdge) return original(stat.size);

  const from = dims ? `${dims.w}x${dims.h} ${mb(stat.size)}` : mb(stat.size);
  let best: { path: string; bytes: number } | null = null;

  for (const quality of [opts.imageQuality, ...QUALITY_LADDER]) {
    const tmp = path.join(
      os.tmpdir(),
      `clawbot-send-${Date.now()}-${Math.random().toString(16).slice(2, 6)}-q${quality}.jpg`,
    );
    try {
      execFileSync(
        "sips",
        [
          "-Z",
          String(opts.maxImageEdge),
          "-s",
          "format",
          "jpeg",
          "-s",
          "formatOptions",
          String(quality),
          filePath,
          "--out",
          tmp,
        ],
        { timeout: 60_000 },
      );
      const bytes = fs.statSync(tmp).size;
      // Keep the smallest copy produced so far; drop the previous one.
      if (best === null || bytes < best.bytes) {
        if (best !== null) fs.rmSync(best.path, { force: true });
        best = { path: tmp, bytes };
      } else {
        fs.rmSync(tmp, { force: true });
      }
      if (bytes <= opts.compressThresholdBytes) break;
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      logger.warn(`compressForUpload: sips q${quality} failed: ${String(err)}`);
    }
  }

  if (best === null) {
    logger.warn(`compressForUpload: every attempt failed, sending original ${filePath}`);
    return original(stat.size);
  }
  // A "compressed" copy that grew is worse than the original.
  if (best.bytes >= stat.size) {
    fs.rmSync(best.path, { force: true });
    return original(stat.size);
  }

  const toDims = imageDims(best.path);
  const to = toDims ? `${toDims.w}x${toDims.h} ${mb(best.bytes)}` : mb(best.bytes);
  logger.info(`compressForUpload: ${filePath} ${from} -> ${best.path} ${to}`);
  return { path: best.path, bytes: best.bytes, temp: true, note: `${from} → ${to}` };
}

type SharpFn = typeof import("sharp").default;

/**
 * The DSH host's own sharp: every supported host (0.2.2 and 0.3) carries it for its attachment
 * store (dsh-attachment-local), 0.35.5 on every bucket seen. It is looked up from the host's
 * @deepseek-ai/dsh-attachment, a peer DSH hands this plugin, not with a bare import: in a plugin
 * installed into the profile that would prefer a sharp another package hoisted there, putting a
 * second libvips build into the host process. Never call sharp.cache() or sharp.concurrency()
 * here: they are global to the host. Null when it cannot be loaded; then images go out uncompressed.
 */
let sharpLoad: Promise<SharpFn | null> | undefined;
function loadSharp(): Promise<SharpFn | null> {
  sharpLoad ??= (async () => {
    try {
      const fromHost = createRequire(import.meta.resolve("@deepseek-ai/dsh-attachment"));
      const m = fromHost("sharp") as SharpFn | { default?: SharpFn };
      const sharp = typeof m === "function" ? m : m.default;
      if (typeof sharp !== "function") throw new Error("not the sharp module");
      return sharp;
    } catch (err) {
      logger.warn(`image-compress: sharp unavailable, images go out uncompressed: ${String(err)}`);
      return null;
    }
  })();
  return sharpLoad;
}

/**
 * The images sharp re-encodes here: what compressForUpload / makePreviewCopy take, minus
 * HEIC/HEIF, which prebuilt sharp reads the header of but cannot decode (no HEVC decoder).
 */
function isCompressible(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext) && !getMimeFromFilename(filePath).startsWith("image/")) return false;
  return ext !== ".gif" && ext !== ".svg" && ext !== ".heic" && ext !== ".heif";
}

/**
 * {@link compressForUpload} on every platform. macOS keeps sips, unchanged. Elsewhere photos used
 * to go out at full size, and anything over the CDN's ~3 MB ceiling was refused outright; there the
 * same downscale + quality ladder runs on sharp.
 */
export async function prepareForUpload(filePath: string, opts: ImageCompressOptions): Promise<UploadPrep> {
  if (process.platform === "darwin") return compressForUpload(filePath, opts);
  if (!isCompressible(filePath)) return { path: filePath, bytes: safeSize(filePath), temp: false };
  const sharp = await loadSharp();
  if (sharp === null) return { path: filePath, bytes: safeSize(filePath), temp: false, noCompressor: true };
  return compressWithSharp(filePath, opts, sharp);
}

/** {@link makePreviewCopy} on every platform (sharp off macOS, or the original when it is missing). */
export async function previewImage(filePath: string, opts: ImageCompressOptions): Promise<string> {
  sweepOldPreviews();
  if (process.platform === "darwin") return makePreviewCopy(filePath, opts);
  if (!isCompressible(filePath)) return filePath;
  const sharp = await loadSharp();
  return sharp === null ? filePath : previewWithSharp(filePath, opts, sharp);
}

// rotate() applies the EXIF orientation; flatten() puts transparent PNGs on white instead of black.
function toJpeg(sharp: SharpFn, filePath: string, edge: number, quality: number): Promise<Buffer> {
  return sharp(filePath, { failOn: "error" })
    .rotate()
    .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality })
    .toBuffer();
}

/**
 * Delete preview copies older than an hour. A preview is handed to the model by path and read
 * after the tool returns, so it cannot be deleted right away; without this every look at a large
 * image left one behind in the temp folder. At most every ten minutes.
 */
let lastSweep = 0;
function sweepOldPreviews(): void {
  const now = Date.now();
  if (now - lastSweep < 10 * 60_000) return;
  lastSweep = now;
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (!name.startsWith("clawbot-preview-")) continue;
      const file = path.join(os.tmpdir(), name);
      try {
        if (now - fs.statSync(file).mtimeMs > 60 * 60_000) fs.rmSync(file, { force: true });
      } catch {
        // gone or not ours to delete
      }
    }
  } catch {
    // an unreadable temp folder only means no sweep
  }
}

function tempJpeg(prefix: string): string {
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.jpg`);
}

/** The sips steps of {@link compressForUpload}, in-process on sharp. Exported for tests. */
export async function compressWithSharp(
  filePath: string,
  opts: ImageCompressOptions,
  sharp: SharpFn,
): Promise<UploadPrep> {
  const original = (bytes: number): UploadPrep => ({ path: filePath, bytes, temp: false });
  if (!isCompressible(filePath)) return original(safeSize(filePath));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return original(0);
  }
  let w = 0;
  let h = 0;
  try {
    const meta = await sharp(filePath).metadata();
    w = meta.width ?? 0;
    h = meta.height ?? 0;
  } catch (err) {
    // A file libvips cannot parse at all, a BMP for one; this ends with the original, as does a
    // decode failure in the ladder below.
    logger.warn(`compressForUpload: sharp cannot read ${filePath}, sending original: ${String(err)}`);
    return { ...original(stat.size), unreadable: true };
  }
  const longEdge = Math.max(w, h);
  if (stat.size <= opts.compressThresholdBytes && (longEdge === 0 || longEdge <= opts.maxImageEdge)) {
    return original(stat.size);
  }

  const from = w > 0 && h > 0 ? `${w}x${h} ${mb(stat.size)}` : mb(stat.size);
  let best: Buffer | null = null;
  for (const quality of [opts.imageQuality, ...QUALITY_LADDER]) {
    try {
      const out = await toJpeg(sharp, filePath, opts.maxImageEdge, quality);
      if (best === null || out.length < best.length) best = out;
      if (out.length <= opts.compressThresholdBytes) break;
    } catch (err) {
      logger.warn(`compressForUpload: sharp q${quality} failed: ${String(err)}`);
    }
  }
  if (best === null) {
    logger.warn(`compressForUpload: every attempt failed, sending original ${filePath}`);
    return { ...original(stat.size), unreadable: true };
  }
  // A "compressed" copy that grew is worse than the original.
  if (best.length >= stat.size) return original(stat.size);

  const tmp = tempJpeg("clawbot-send");
  try {
    fs.writeFileSync(tmp, best, { flag: "wx" });
  } catch (err) {
    logger.warn(`compressForUpload: cannot write ${tmp}, sending original: ${String(err)}`);
    return original(stat.size);
  }
  let to = mb(best.length);
  try {
    const meta = await sharp(best).metadata();
    if (meta.width && meta.height) to = `${meta.width}x${meta.height} ${to}`;
  } catch { /* the note just loses the dimensions */ }
  logger.info(`compressForUpload: ${filePath} ${from} -> ${tmp} ${to}`);
  return { path: tmp, bytes: best.length, temp: true, note: `${from} → ${to}` };
}

/** The sips steps of {@link makePreviewCopy}, in-process on sharp. Exported for tests. */
export async function previewWithSharp(
  filePath: string,
  opts: ImageCompressOptions,
  sharp: SharpFn,
): Promise<string> {
  if (!isCompressible(filePath)) return filePath;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return filePath;
  }
  try {
    if (stat.size <= opts.compressThresholdBytes) {
      const meta = await sharp(filePath).metadata();
      if (Math.max(meta.width ?? 0, meta.height ?? 0) <= opts.maxImageEdge) return filePath;
    }
    const out = await toJpeg(sharp, filePath, opts.maxImageEdge, opts.imageQuality);
    const tmp = tempJpeg("clawbot-preview");
    fs.writeFileSync(tmp, out, { flag: "wx" });
    logger.info(`makePreviewCopy: ${filePath} -> ${tmp} (${out.length} bytes)`);
    return tmp;
  } catch (err) {
    logger.warn(`makePreviewCopy: sharp failed, using original: ${String(err)}`);
    return filePath;
  }
}

function safeSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
