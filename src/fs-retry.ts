/**
 * `fs.renameSync` that rides out Windows' brief file locks. Replacing a file
 * fails with EBUSY while another program holds the source without
 * FILE_SHARE_DELETE, and with EPERM while the destination is open at all (the
 * replace is not POSIX-style) or read-only; on Windows that is mostly antivirus
 * or the search indexer reading a file that was just written. Those locks
 * usually last milliseconds, some antivirus holds them for seconds. graceful-fs
 * retries an async rename for up to 60 s; libuv shipped a 1 s retry in 2018 and
 * reverted it over the latency. This waits at most 0.6 s, blocking (every caller
 * is synchronous), and only on Windows. Elsewhere it is plain renameSync.
 */
import fs from "node:fs";

const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function renameSyncRetry(from: string, to: string, platform: NodeJS.Platform = process.platform): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (platform !== "win32" || attempt >= 5 || code === undefined || !RETRYABLE.has(code)) throw err;
      // 20, 40, 80, 160, 320 ms: 0.6 s in all before giving up.
      Atomics.wait(sleeper, 0, 0, 20 * 2 ** attempt);
    }
  }
}
