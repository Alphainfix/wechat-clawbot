/**
 * Inbound WeChat media handling: download, decrypt (AES-128-ECB) and persist
 * images/files the user sends from WeChat, then hand the local path to the
 * agent so it can inspect the file (e.g. with vision tools).
 *
 * Adapted from `@tencent-weixin/openclaw-weixin` (MIT)
 * `src/media/media-download.ts`: the OpenClaw media store is replaced by a
 * plain directory under the ClawBot state dir, and voice/video are not yet
 * supported (voice needs a silk transcoder).
 */
import fs from "node:fs";
import path from "node:path";

import {
  downloadAndDecryptBuffer,
  downloadPlainCdnBuffer,
  MediaTooLargeError,
} from "./ilink/cdn/pic-decrypt.js";
import { getMimeFromFilename } from "./ilink/media/mime.js";
import type { MessageItem } from "./ilink/api/types.js";
import { MessageItemType } from "./ilink/api/types.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { logger } from "./ilink/util/logger.js";
import { downloadTimeLimitMs, isTimeLimit } from "./time-limit.js";

/** The largest picture or file taken from WeChat; a larger one is not downloaded (audit B4: it used to be defined and unused). */
export const MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** Sniff an image format from magic bytes → file extension. */
function sniffExtension(buf: Buffer): string {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return ".gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return ".webp";
  }
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x25, 0x50, 0x44, 0x46]))) {
    return ".pdf";
  }
  return ".bin";
}

/**
 * The media type of an image by its magic bytes, or undefined for anything the host's attachment
 * store does not take (it accepts PNG, JPEG, GIF and WebP, and checks the bytes against the type).
 */
export function sniffImageMediaType(buf: Buffer): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | undefined {
  switch (sniffExtension(buf)) {
    case ".png": return "image/png";
    case ".jpg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    default: return undefined;
  }
}

function inboundDir(): string {
  return path.join(resolveStateDir(), "inbound");
}

/** Persist a decrypted media buffer into the inbound dir; returns the path. */
function saveInboundMedia(buf: Buffer, ext: string, originalName?: string): string {
  const dir = inboundDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = originalName
    ? `${Date.now()}-${path.basename(originalName).replace(/[^\w.\-]/g, "_")}`
    : `${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`;
  const filePath = path.join(dir, base);
  fs.writeFileSync(filePath, buf, { mode: 0o600 });
  logger.info(`inbound media saved: ${filePath} (${buf.length} bytes)`);
  return filePath;
}

export type InboundMediaResult = {
  /** Local path of a downloaded/decrypted image. */
  imagePath?: string;
  /** Local path of a downloaded/decrypted file attachment. */
  filePath?: string;
  mime?: string;
  /**
   * Why a picture or file did not arrive: `too-big` (over MEDIA_MAX_BYTES, not downloaded or stopped
   * part way), `timeout` (not done within its time limit), `stopped` (the listener stopped), `error`.
   */
  failed?: "too-big" | "timeout" | "stopped" | "error";
  /** Its size as WeChat gave it (or as far as it got), when known. */
  bytes?: number;
  /** With `timeout`: the time limit it was given (time-limit.ts), so what is said about it is true. */
  limitMs?: number;
  /** A file's own name, when WeChat gave one. */
  name?: string;
};

/** The size WeChat states for an image or file item, if any (an image's larger copy; a file's `len`). */
export function declaredMediaBytes(item: MessageItem): number | undefined {
  if (item.type === MessageItemType.IMAGE) {
    const sizes = [item.image_item?.hd_size, item.image_item?.mid_size]
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
    return sizes.length > 0 ? Math.max(...sizes) : undefined;
  }
  if (item.type === MessageItemType.FILE) {
    const len = Number(item.file_item?.len);
    return Number.isFinite(len) && len > 0 ? len : undefined;
  }
  return undefined;
}

/** What became of a download that threw. */
function failureOf(err: unknown, signal: AbortSignal | undefined): NonNullable<InboundMediaResult["failed"]> {
  if (err instanceof MediaTooLargeError) return "too-big";
  if (isTimeLimit(err)) return "timeout";
  if (signal?.aborted === true) return "stopped";
  return "error";
}

/**
 * Download and decrypt media from a single MessageItem (image or file), within a time limit by its
 * size (time-limit.ts) and MEDIA_MAX_BYTES, stopped with `signal`. Never throws: an empty object for an
 * unsupported item, `failed` (with why) for one that did not arrive.
 */
export async function downloadMediaFromItem(
  item: MessageItem,
  deps: { cdnBaseUrl: string; label: string; signal?: AbortSignal; maxBytes?: number; timeoutMs?: number },
): Promise<InboundMediaResult> {
  const { cdnBaseUrl, label, signal } = deps;
  const maxBytes = deps.maxBytes ?? MEDIA_MAX_BYTES;
  const result: InboundMediaResult = {};
  const declared = declaredMediaBytes(item);
  if (declared !== undefined) result.bytes = declared;
  if (item.type === MessageItemType.FILE && typeof item.file_item?.file_name === "string" && item.file_item.file_name !== "") {
    result.name = item.file_item.file_name;
  }
  const limits = { ...(signal === undefined ? {} : { signal }), timeoutMs: deps.timeoutMs ?? downloadTimeLimitMs(declared), maxBytes };

  if (item.type === MessageItemType.IMAGE) {
    const img = item.image_item;
    if (!img?.media?.encrypt_query_param && !img?.media?.full_url) return result;
    if (declared !== undefined && declared > maxBytes) {
      logger.warn(`${label} image of ${declared} bytes is over ${maxBytes}; not downloaded`);
      return { ...result, failed: "too-big" };
    }
    const aesKeyBase64 = img.aeskey
      ? Buffer.from(img.aeskey, "hex").toString("base64")
      : img.media.aes_key;
    try {
      const buf = aesKeyBase64
        ? await downloadAndDecryptBuffer(
            img.media.encrypt_query_param ?? "",
            aesKeyBase64,
            cdnBaseUrl,
            `${label} image`,
            img.media.full_url,
            limits,
          )
        : await downloadPlainCdnBuffer(
            img.media.encrypt_query_param ?? "",
            cdnBaseUrl,
            `${label} image-plain`,
            img.media.full_url,
            limits,
          );
      result.imagePath = saveInboundMedia(buf, sniffExtension(buf));
      logger.debug(`${label} image saved: ${result.imagePath}`);
    } catch (err) {
      result.failed = failureOf(err, signal);
      if (err instanceof MediaTooLargeError) result.bytes = err.bytes;
      if (result.failed === "timeout") result.limitMs = limits.timeoutMs;
      logger.error(`${label} image download/decrypt failed (${result.failed}): ${String(err).slice(0, 300)}`);
    }
  } else if (item.type === MessageItemType.FILE) {
    const fileItem = item.file_item;
    if ((!fileItem?.media?.encrypt_query_param && !fileItem?.media?.full_url) || !fileItem?.media?.aes_key) {
      return result;
    }
    if (declared !== undefined && declared > maxBytes) {
      logger.warn(`${label} file of ${declared} bytes is over ${maxBytes}; not downloaded`);
      return { ...result, failed: "too-big" };
    }
    try {
      const buf = await downloadAndDecryptBuffer(
        fileItem.media.encrypt_query_param ?? "",
        fileItem.media.aes_key,
        cdnBaseUrl,
        `${label} file`,
        fileItem.media.full_url,
        limits,
      );
      const mime = getMimeFromFilename(fileItem.file_name ?? "file.bin");
      result.filePath = saveInboundMedia(
        buf,
        sniffExtension(buf),
        fileItem.file_name ?? undefined,
      );
      result.mime = mime;
      logger.debug(`${label} file: saved to ${result.filePath} mime=${mime}`);
    } catch (err) {
      result.failed = failureOf(err, signal);
      if (err instanceof MediaTooLargeError) result.bytes = err.bytes;
      if (result.failed === "timeout") result.limitMs = limits.timeoutMs;
      logger.error(`${label} file download failed (${result.failed}): ${String(err).slice(0, 300)}`);
    }
  }

  return result;
}
