/**
 * Compact the WeChat session while nobody is waiting on it.
 *
 * The host compacts automatically, but at `agent/pre-step` — right before a
 * model call. For a chat bot that means the owner's message is the thing that
 * triggers it: on 2026-10-04 a reply waited 17 s behind a compaction of ~30万
 * tokens. Here the same work moves into the quiet time after a reply: once a
 * turn has ended, typing has stopped and nothing new has arrived for a while,
 * and the last request was already close to the host's threshold (or past the
 * owner's own `idleCompactionTokens`), run the host's own `/compact` on the
 * session. The next message then finds a short history and the host's
 * pre-step check has nothing to do.
 *
 * `/compact` folds the whole history into one summary (it keeps no verbatim
 * tail, unlike the pre-step compaction). That is why it waits for a quiet
 * period: a conversation in progress is never cut; by the time the owner comes
 * back the chat restarts anyway, with the summary and long-term memory behind it.
 *
 * Best effort throughout: every failure is logged and swallowed — the host's
 * pre-step compaction is still there as the fallback.
 *
 * A compaction under way gives way to the person (audit B6): a message, a new
 * turn or anything else that wakes the session (noteActivity) cancels it at
 * once, and the message is answered without waiting for it. Before, it ran to
 * its end (19 to 174 s in the logs) or to its 3-minute limit while the message
 * waited. If the history is still too long, the host's own compaction before
 * the next model call takes over.
 */
import { logger } from "./ilink/util/logger.js";

/** The longest an idle compaction may run. */
export const IDLE_COMPACT_LIMIT_MS = 180_000;
/** Quiet period after the last turn before the size is checked. */
export const IDLE_COMPACT_DELAY_MS = 10 * 60 * 1000;
/** Compact once the last request reached this share of the host's threshold. */
export const IDLE_COMPACT_RATIO = 0.85;
/** compaction-basic's default `headroomTokens` (its summary output reserve). */
const HOST_HEADROOM_TOKENS = 65_536;
/** compaction-basic's default `thresholdRatio`. */
const HOST_THRESHOLD_RATIO = 0.8;

/**
 * The token count at which the host's compaction-basic compacts before a step,
 * with its default policy: `min(window × 0.8, window − maxTokens − 65536)`.
 * Undefined when the route does not declare a usable window.
 */
export function hostCompactionThreshold(contextWindow: unknown, maxTokens: unknown): number | undefined {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  const reserved = typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  const budget = contextWindow - reserved - HOST_HEADROOM_TOKENS;
  if (budget <= 0) return undefined;
  return Math.floor(Math.min(contextWindow * HOST_THRESHOLD_RATIO, budget));
}

export type IdleCompactDeps = {
  /** The owner's switch (config `idleCompaction`), read each time. */
  enabled: () => boolean;
  /** A turn running, a message queued, or a question waiting on the owner. */
  isBusy: () => boolean;
  /** Tokens the session's last model request carried, as the provider reported. */
  lastRequestTokens: () => number | undefined;
  /** The host's compaction threshold for the current route. */
  hostThreshold: () => Promise<number | undefined>;
  /**
   * The owner's own trigger (config `idleCompactionTokens`), read each time;
   * when set it replaces ratio × host threshold.
   */
  fixedTrigger?: () => number | undefined;
  /** Run the host's `/compact` on the session; undefined when it is not available. */
  compact: (signal: AbortSignal) => Promise<{ ok: boolean; text: string } | undefined>;
  /** The history was just compacted: forget the last request size. */
  onCompacted?: () => void;
  delayMs?: number;
  ratio?: number;
};

export class IdleCompactor {
  private readonly deps: IdleCompactDeps;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private disposed = false;
  /** Cancels the compaction under way (noteActivity, dispose). */
  private stop: AbortController | undefined;

  constructor(deps: IdleCompactDeps) {
    this.deps = deps;
  }

  /** A turn ended and nothing is queued: (re)start the quiet-period clock. */
  noteIdle(): void {
    if (this.disposed) return;
    this.clear();
    const timer = setTimeout(() => {
      this.timer = undefined;
      void this.check();
    }, this.deps.delayMs ?? IDLE_COMPACT_DELAY_MS);
    timer.unref?.();
    this.timer = timer;
  }

  /** Something happened (a message, a new turn): the session is not quiet, and a compaction under way stops. */
  noteActivity(): void {
    this.clear();
    this.cancel("a message came in");
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.cancel("the plugin stopped");
  }

  /** Whether a compaction is under way (for tests and logs). */
  get compacting(): boolean {
    return this.running;
  }

  private cancel(why: string): void {
    const stop = this.stop;
    if (stop === undefined || stop.signal.aborted) return;
    logger.info(`idle-compact: stopped, ${why}; the host compacts before its next model call if it still has to`);
    stop.abort(new Error(`idle compaction stopped: ${why}`));
  }

  /** Whether a quiet-period check is pending (for tests and logs). */
  get pending(): boolean {
    return this.timer !== undefined;
  }

  private clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** One check after the quiet period; exposed for tests. */
  async check(): Promise<void> {
    if (this.disposed || this.running || !this.deps.enabled() || this.deps.isBusy()) return;
    const used = this.deps.lastRequestTokens();
    if (used === undefined || used <= 0) return;
    const fixed = this.deps.fixedTrigger?.();
    let threshold: number | undefined;
    try {
      threshold = await this.deps.hostThreshold();
    } catch (err) {
      logger.debug(`idle-compact: threshold unavailable: ${String(err)}`);
    }
    if (fixed === undefined && threshold === undefined) return;
    const trigger = fixed ?? Math.floor(threshold! * (this.deps.ratio ?? IDLE_COMPACT_RATIO));
    const basis = fixed !== undefined ? `configured trigger, host threshold ${threshold ?? "unknown"}` : `host threshold ${threshold}`;
    if (used < trigger) {
      logger.debug(`idle-compact: ${used} tokens < ${trigger} (${basis}); nothing to do`);
      return;
    }
    // The threshold lookup awaited; the owner may have written meanwhile.
    if (this.disposed || this.deps.isBusy()) return;
    this.running = true;
    const stop = new AbortController();
    this.stop = stop;
    try {
      logger.info(`idle-compact: last request ${used} tokens >= ${trigger} (${basis}); compacting while idle`);
      const result = await this.deps.compact(AbortSignal.any([stop.signal, AbortSignal.timeout(IDLE_COMPACT_LIMIT_MS)]));
      if (result?.ok === true) {
        // Done, even if a message came in just as it finished.
        this.deps.onCompacted?.();
        logger.info(`idle-compact: done — ${result.text}`);
      } else if (stop.signal.aborted) {
        // Given way to a message (noteActivity, logged there): the host's own compaction takes over if needed.
      } else if (result === undefined) {
        logger.info("idle-compact: /compact is not available for this session; leaving it to the host's pre-step compaction");
      } else {
        logger.warn(`idle-compact: /compact declined — ${result.text}`);
      }
    } catch (err) {
      if (!stop.signal.aborted) logger.warn(`idle-compact: failed: ${String(err)}`);
    } finally {
      this.running = false;
      if (this.stop === stop) this.stop = undefined;
    }
  }
}
