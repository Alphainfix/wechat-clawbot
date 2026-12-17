/**
 * Time limits for the bot's network waits (audit B4). Before, a CDN download, a CDN upload, an
 * iLink body or a search by meaning could wait for Node's own ~300 s, and a round's stop signal
 * replaced a limit instead of joining it.
 */

/** The given signal (a round's or the listener's stop), or `ms` passing: whichever comes first. */
export function withTimeLimit(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const limit = AbortSignal.timeout(ms);
  return signal === undefined ? limit : AbortSignal.any([signal, limit]);
}

/** Whether an error is a time limit running out (AbortSignal.timeout), not a stop. */
export function isTimeLimit(err: unknown): boolean {
  return (err as { name?: unknown } | undefined)?.name === "TimeoutError";
}

/**
 * How long a download from WeChat's CDN may take, all of it (the body included): a minute, plus a
 * second per 256 KB, at most two minutes. Measured: 107 downloads, median 2.1 s, the
 * slowest 8.6 s. Unknown size: the longest.
 */
export function downloadTimeLimitMs(bytes: number | undefined): number {
  return clampLimit(bytes, 256 * 1024, 120_000);
}

/**
 * How long one upload to WeChat's CDN may take: a minute, plus a second per 8 KB, at most five
 * minutes. Uploads are slow (0.5 MB took 61 s and 79 s, 6-10 KB/s), so a 3 MB photo can need about
 * five minutes and still go through; a shorter limit would cut off uploads that work today. The bot
 * does not wait on them: a file still uploading after 15 s goes on in the background
 * (quick-reply.ts FILE_BACKGROUND_AFTER_MS).
 */
export function uploadTimeLimitMs(bytes: number): number {
  return clampLimit(bytes, 8 * 1024, 300_000);
}

/** Everything one file send may take: every try of every upload it makes (the photo path, then the file path). */
export const FILE_SEND_LIMIT_MS = 10 * 60_000;

function clampLimit(bytes: number | undefined, perSecond: number, max: number): number {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return max;
  return Math.min(max, 60_000 + Math.ceil(bytes / perSecond) * 1000);
}
