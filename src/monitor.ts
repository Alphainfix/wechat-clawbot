/**
 * WeChat message monitor: a resilient long-poll loop over the iLink
 * `getUpdates` endpoint.
 *
 * Ported from `@tencent-weixin/openclaw-weixin` (MIT) `src/monitor/monitor.ts`
 * semantics: 35s long-poll, `get_updates_buf` seq continuity, exponential
 * backoff on network failures, and a one-hour pause on stale-token errors.
 * The OpenClaw channel-runtime plumbing is replaced by a plain callback.
 */
import fs from "node:fs";
import path from "node:path";

import { getUpdates, isLongPollTimeout, notifyStart, notifyStop } from "./ilink/api/api.js";
import {
  STALE_TOKEN_ERRCODE,
  isSessionPaused,
  pauseSession,
  getRemainingPauseMs,
} from "./ilink/api/session-guard.js";
import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import type { GetUpdatesResp, WeixinMessage } from "./ilink/api/types.js";
import { getSyncBufFilePath, loadGetUpdatesBuf, saveGetUpdatesBuf } from "./ilink/storage/sync-buf.js";
import { logger } from "./ilink/util/logger.js";

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const BACKOFF_DELAY_MS = 30_000;
const RETRY_DELAY_MS = 2_000;

/**
 * How one long poll ended, for whoever shows the WeChat link's state:
 * - `reply`: iLink answered (with or without messages);
 * - `timeout`: iLink did not answer within the client timeout (normal for a long poll);
 * - `ret`: iLink answered with an error code;
 * - `stale`: the login is stale (errcode -14), or the session is still paused for it;
 * - `error`: the request itself failed (network, HTTP status).
 */
export type PollResult = "reply" | "timeout" | "ret" | "stale" | "error";

export type MonitorOptions = {
  account: ResolvedWeixinAccount;
  /**
   * Called for every inbound message: one sender's messages one at a time and in order, while
   * other senders' messages and the long poll go on (see runMonitor). A message whose handling
   * throws after `signal` stopped counts as not handled: the next start gets it again.
   */
  onMessage: (msg: WeixinMessage) => Promise<void> | void;
  /**
   * Called for a message that came while the same sender's earlier ones (`ahead`, in order) are still
   * being handled or waiting their turn: a photo still downloading, a voice message being transcribed.
   * True when it was handled here and now and needs no turn of its own (a lone 「停」, an answer to a
   * question waiting for them: they cannot wait a minute behind a photo; audit B4, C6); false, or a
   * throw, and it waits its turn as usual.
   */
  atOnce?: (msg: WeixinMessage, ahead: readonly WeixinMessage[]) => Promise<boolean> | boolean;
  /** Called when the monitor stops (token stale, abort, fatal error). */
  onStop: (reason: string) => void;
  /** Called after every long poll (never for one cut short by `signal`). Must not throw. */
  onPoll?: (result: PollResult) => void;
  signal: AbortSignal;
};

/** What a `getUpdates` response says about the link (see PollResult). */
export function pollResult(resp: GetUpdatesResp): PollResult {
  if (resp.errcode === STALE_TOKEN_ERRCODE) return "stale";
  if (isLongPollTimeout(resp)) return "timeout";
  if ((typeof resp.ret === "number" && resp.ret !== 0) || (typeof resp.errcode === "number" && resp.errcode !== 0)) return "ret";
  return "reply";
}

/** Run the monitor loop until `signal` aborts or the session goes stale. */
export async function runMonitor(opts: MonitorOptions): Promise<void> {
  const { account, signal } = opts;
  const log = logger.withAccount(account.accountId);
  const syncBufPath = getSyncBufFilePath(account.accountId);

  let getUpdatesBuf = loadGetUpdatesBuf(syncBufPath) ?? "";
  // Ids of the messages already handled, so a replayed batch (see below) does
  // not answer the same message twice.
  const seen = new SeenSet(`${syncBufPath}.seen.json`);
  let consecutiveFailures = 0;

  const report = (result: PollResult): void => {
    try {
      opts.onPoll?.(result);
    } catch (err) {
      log.warn(`onPoll failed: ${String(err)}`);
    }
  };

  const notify = async (fn: typeof notifyStart): Promise<void> => {
    try {
      await fn({ baseUrl: account.baseUrl, token: account.token });
    } catch (err) {
      log.warn(`notify failed: ${String(err)}`);
    }
  };

  await notify(notifyStart);
  log.info(`monitor started baseUrl=${account.baseUrl}`);

  // Each sender's messages are handled one after another, in order, on their own lane; no
  // sender waits for another's, and the long poll goes on meanwhile (audit B4: a photo whose
  // download hung held every later WeChat message, answers to questions included, and the stop).
  // Within a lane, a message `atOnce` takes is handled as it comes (G4 review: a lone 「停」 behind
  // a photo still downloading waited the photo's whole time limit, a minute or two).
  const lanes = new Map<string, Promise<void>>();
  // Each lane's messages not done yet, in order: what a message that came after them has ahead of it.
  const queued = new Map<string, WeixinMessage[]>();
  // Keys being handled now: a message delivered again meanwhile is not handled twice.
  const inflight = new Set<string>();
  // The cursor is saved only once every message before it is handled, in the order the
  // batches came; after a stop left one unhandled, never again in this run.
  let saving: Promise<void> = Promise.resolve();
  let held = false;
  const handleOn = (msg: WeixinMessage, key: string | null): Promise<boolean> => {
    const lane = msg.from_user_id?.trim() ?? "";
    if (key !== null) inflight.add(key);
    const line = queued.get(lane) ?? [];
    queued.set(lane, line);
    const ahead = [...line];
    line.push(msg);
    const leave = (): void => {
      const at = line.indexOf(msg);
      if (at >= 0) line.splice(at, 1);
      if (line.length === 0 && queued.get(lane) === line) queued.delete(lane);
    };
    // Something of theirs is still ahead of it: ask whether it can be handled now, beside the lane.
    const atOnce = ahead.length > 0 && opts.atOnce !== undefined && !signal.aborted
      ? Promise.resolve().then(() => opts.atOnce!(msg, ahead)).then((done) => done === true, (err: unknown) => {
        log.warn(`atOnce failed: ${String(err)}`);
        return false;
      })
      : undefined;
    void atOnce?.then((done) => {
      if (!done) return;
      // Handled: a replay finds it seen, and what comes after no longer has it ahead.
      if (key !== null) seen.add(key);
      leave();
    });
    const job = (lanes.get(lane) ?? Promise.resolve()).then(async (): Promise<boolean> => {
      // Handled beside the lane already: its place in the lane only keeps the order of what follows.
      if (atOnce !== undefined && await atOnce) return true;
      // Stopped before its turn: left for the next start.
      if (signal.aborted) return false;
      try {
        await opts.onMessage(msg);
      } catch (err) {
        // Cut short by the stop: not handled, the next start gets it again.
        if (signal.aborted) {
          log.info(`message ${key ?? "?"} not finished before the stop; it comes again on the next start`);
          return false;
        }
        // Not marked as seen, but the cursor still moves: one message that always fails (a
        // broken media item) must not wedge every later one.
        log.error(`onMessage failed: ${String(err)}`);
        return true;
      }
      if (key !== null) seen.add(key);
      return true;
    }).finally(() => {
      if (key !== null) inflight.delete(key);
      leave();
    });
    const tail = job.then(() => {}, () => {});
    lanes.set(lane, tail);
    void tail.then(() => { if (lanes.get(lane) === tail) lanes.delete(lane); });
    return job.catch(() => false);
  };

  try {
    while (!signal.aborted) {
      if (isSessionPaused(account.accountId)) {
        const remainMin = Math.ceil(getRemainingPauseMs(account.accountId) / 60_000);
        log.warn(`session paused (stale token), waiting ${remainMin} min`);
        report("stale");
        opts.onStop("session paused: token stale (errcode -14), run `clawbot login` again");
        return;
      }

      let resp;
      try {
        resp = await getUpdates({
          baseUrl: account.baseUrl,
          token: account.token,
          get_updates_buf: getUpdatesBuf,
          timeoutMs: DEFAULT_LONG_POLL_TIMEOUT_MS,
          abortSignal: signal,
        });
        consecutiveFailures = 0;
      } catch (err) {
        consecutiveFailures += 1;
        const delay =
          consecutiveFailures >= MAX_CONSECUTIVE_FAILURES ? BACKOFF_DELAY_MS : RETRY_DELAY_MS;
        log.error(
          `getUpdates failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${String(err)}; retrying in ${delay}ms`,
        );
        if (signal.aborted) break;
        report("error");
        await sleep(delay, signal);
        continue;
      }

      if (signal.aborted) break;
      report(pollResult(resp));

      if (resp.errcode === STALE_TOKEN_ERRCODE) {
        log.error(`getUpdates returned errcode ${STALE_TOKEN_ERRCODE}; pausing session`);
        pauseSession(account.accountId);
        opts.onStop("session paused: token stale (errcode -14), run `clawbot login` again");
        return;
      }
      if (resp.ret && resp.ret !== 0) {
        log.warn(`getUpdates ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`);
      }

      // Persist the server-provided continuation buffer AFTER the messages it
      // covers have been handled. Saving it first made delivery at-most-once: a
      // crash mid-batch resumed from the new position and silently dropped
      // whatever was left in that batch — and the sender's phone shows those
      // messages as delivered, so nothing on either side looks wrong. The new
      // order can replay a batch instead; the persisted set of handled ids below
      // absorbs that replay.
      const batch = resp.msgs ?? [];
      const handled: Promise<boolean>[] = [];
      for (const msg of batch) {
        const key = messageKey(msg);
        if (key !== null && (seen.has(key) || inflight.has(key))) {
          log.info(`skip replayed message ${key}`);
          continue;
        }
        handled.push(handleOn(msg, key));
      }
      const next = resp.get_updates_buf;
      if (typeof next === "string" && next !== getUpdatesBuf) {
        // The next poll asks from here at once; the file follows once the batch is handled.
        getUpdatesBuf = next;
        saving = saving.then(async () => {
          const done = await Promise.all(handled);
          if (held || done.includes(false)) {
            // Stopped mid-batch: do NOT advance the cursor, or the messages we never handled
            // would be skipped on the next start.
            held = true;
            return;
          }
          try {
            saveGetUpdatesBuf(syncBufPath, next);
          } catch (err) {
            // A full disk must not take the WeChat connection down; the next batch tries again.
            log.error(`could not persist the continuation buffer: ${String(err)}`);
          }
        });
      }
    }
  } finally {
    // What is under way finishes first (a download stops with the signal), and the cursor is saved
    // as far as it may be, so a new listener neither answers a message twice nor skips one.
    await Promise.allSettled([...lanes.values()]);
    await saving.catch(() => {});
    if (!signal.aborted) {
      await notify(notifyStop);
    }
    log.info("monitor stopped");
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** How many handled message ids are remembered: enough to cover a replayed batch. */
const SEEN_LIMIT = 500;

/**
 * The id a replayed message is recognised by.
 *
 * `client_id` is the sender's own message id; `seq` is only unique within an
 * account, so it is namespaced. The numeric `message_id` is NOT used: it
 * exceeds 2^53 and arrives rounded, which makes two different messages look
 * identical.
 */
export function messageKey(msg: WeixinMessage): string | null {
  const client = msg.client_id?.trim();
  if (client !== undefined && client !== "") return client;
  return typeof msg.seq === "number" ? `seq:${msg.seq}` : null;
}

/**
 * The last N handled message ids, on disk.
 *
 * This is the other half of saving the continuation buffer AFTER processing: a
 * crash in the middle of a batch now replays that batch instead of dropping it,
 * and this set keeps the replay from answering the same message twice.
 */
export class SeenSet {
  private ids: string[] = [];
  private loaded = false;

  constructor(private readonly file: string) {}

  has(key: string): boolean {
    this.load();
    return this.ids.includes(key);
  }

  add(key: string): void {
    this.load();
    if (this.ids.includes(key)) return;
    this.ids.push(key);
    if (this.ids.length > SEEN_LIMIT) this.ids.splice(0, this.ids.length - SEEN_LIMIT);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // 0600: the ids are WeChat's own message ids, nothing more, but every other
      // file next to them (account, cursor, context tokens) is private too.
      fs.writeFileSync(this.file, JSON.stringify({ ids: this.ids }), { encoding: "utf-8", mode: 0o600 });
    } catch (err) {
      // Best effort: a full disk degrades to at-least-once, which is the safe side.
      logger.warn(`seen: could not persist ${this.file}: ${String(err)}`);
    }
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf-8")) as { ids?: unknown };
      if (Array.isArray(parsed.ids)) {
        this.ids = parsed.ids.filter((value): value is string => typeof value === "string").slice(-SEEN_LIMIT);
      }
    } catch {
      // Fresh install or unreadable file: nothing has been seen yet.
    }
  }
}
