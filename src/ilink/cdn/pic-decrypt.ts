import { decryptAesEcb } from "./aes-ecb.js";
import { buildCdnDownloadUrl, ENABLE_CDN_URL_FALLBACK } from "./cdn-url.js";
import { logger } from "../util/logger.js";
import { downloadTimeLimitMs, withTimeLimit } from "../../time-limit.js";

/**
 * How a download is bounded (audit B4, HANG-2): `signal` stops it (the listener stopping), `timeoutMs`
 * covers the whole of it, the body included (default: the longest download limit), and past
 * `maxBytes` it stops rather than holding more in memory.
 */
export type CdnDownloadLimits = { signal?: AbortSignal; timeoutMs?: number; maxBytes?: number };

/** A download stopped because the media is larger than it may be. */
export class MediaTooLargeError extends Error {
  readonly bytes: number;
  constructor(bytes: number, max: number) {
    super(`media is ${bytes} bytes or more, over the ${max}-byte limit`);
    this.name = "MediaTooLargeError";
    this.bytes = bytes;
  }
}

/**
 * Download raw bytes from the CDN (no decryption), within `limits`. It used to be a bare
 * `fetch`: a CDN that sent its headers and then nothing held every later WeChat message for
 * Node's own ~300 s, and a 120 MB picture was taken whole.
 */
async function fetchCdnBytes(url: string, label: string, limits: CdnDownloadLimits = {}): Promise<Buffer> {
  const signal = withTimeLimit(limits.signal, limits.timeoutMs ?? downloadTimeLimitMs(undefined));
  let res: Response;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    const cause =
      (err as NodeJS.ErrnoException).cause ?? (err as NodeJS.ErrnoException).code ?? "(no cause)";
    logger.error(
      `${label}: fetch network error url=${url} err=${String(err)} cause=${String(cause)}`,
    );
    throw err;
  }
  logger.debug(`${label}: response status=${res.status} ok=${res.ok}`);
  if (!res.ok) {
    const body = await res.text().catch(() => "(unreadable)");
    const msg = `${label}: CDN download ${res.status} ${res.statusText} body=${body.slice(0, 300)}`;
    logger.error(msg);
    throw new Error(msg);
  }
  const max = limits.maxBytes;
  const declared = Number(res.headers.get("content-length"));
  if (max !== undefined && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => { /* gone */ });
    throw new MediaTooLargeError(declared, max);
  }
  if (res.body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (max !== undefined && total > max) {
        await reader.cancel().catch(() => { /* gone */ });
        throw new MediaTooLargeError(total, max);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } catch (err) {
    if (!(err instanceof MediaTooLargeError)) logger.error(`${label}: download failed after ${total} bytes: ${String(err)}`);
    throw err;
  }
  return Buffer.concat(chunks, total);
}

/**
 * Parse CDNMedia.aes_key into a raw 16-byte AES key.
 *
 * Two encodings are seen in the wild:
 *   - base64(raw 16 bytes)          → images (aes_key from media field)
 *   - base64(hex string of 16 bytes) → file / voice / video
 *
 * In the second case, base64-decoding yields 32 ASCII hex chars which must
 * then be parsed as hex to recover the actual 16-byte key.
 */
function parseAesKey(aesKeyBase64: string, label: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) {
    return decoded;
  }
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    // hex-encoded key: base64 → hex string → raw bytes
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  const msg = `${label}: aes_key must decode to 16 raw bytes or 32-char hex string, got ${decoded.length} bytes (base64="${aesKeyBase64}")`;
  logger.error(msg);
  throw new Error(msg);
}

/**
 * Download and AES-128-ECB decrypt a CDN media file. Returns plaintext Buffer.
 * aesKeyBase64: CDNMedia.aes_key JSON field (see parseAesKey for supported formats).
 */
export async function downloadAndDecryptBuffer(
  encryptedQueryParam: string,
  aesKeyBase64: string,
  cdnBaseUrl: string,
  label: string,
  fullUrl?: string,
  limits?: CdnDownloadLimits,
): Promise<Buffer> {
  const key = parseAesKey(aesKeyBase64, label);
  let url: string;
  if (fullUrl) {
    url = fullUrl;
  } else if (ENABLE_CDN_URL_FALLBACK) {
    url = buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl);
  } else {
    throw new Error(`${label}: fullUrl is required (CDN URL fallback is disabled)`);
  }
  logger.debug(`${label}: fetching url=${url}`);
  const encrypted = await fetchCdnBytes(url, label, limits);
  logger.debug(`${label}: downloaded ${encrypted.byteLength} bytes, decrypting`);
  const decrypted = decryptAesEcb(encrypted, key);
  logger.debug(`${label}: decrypted ${decrypted.length} bytes`);
  return decrypted;
}

/**
 * Download plain (unencrypted) bytes from the CDN. Returns the raw Buffer.
 */
export async function downloadPlainCdnBuffer(
  encryptedQueryParam: string,
  cdnBaseUrl: string,
  label: string,
  fullUrl?: string,
  limits?: CdnDownloadLimits,
): Promise<Buffer> {
  let url: string;
  if (fullUrl) {
    url = fullUrl;
  } else if (ENABLE_CDN_URL_FALLBACK) {
    url = buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl);
  } else {
    throw new Error(`${label}: fullUrl is required (CDN URL fallback is disabled)`);
  }
  logger.debug(`${label}: fetching url=${url}`);
  return fetchCdnBytes(url, label, limits);
}
