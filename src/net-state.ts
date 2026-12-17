/**
 * What the plugin last saw of this computer's network (audit A4): when
 * WeChat's long poll or a send last failed for want of it, until the next
 * answer from WeChat says it works again.
 *
 * A model the computer cannot reach while WeChat cannot be reached either is
 * the computer being offline (asleep, lid closed), not the model service: a Mac
 * that slept on battery during a scheduled task once had the owner told
 * 「连不上模型」. The bridge writes this, and its reminder fallback and
 * the desktop pet's 「出错了」 (pet-hub.ts) read it.
 *
 * Process-wide, like the network itself; kept on `globalThis` because the
 * plugin is reloaded in place (instance-guard.ts) and a superseded instance
 * must not keep a stale answer of its own.
 */
type Slot = { at: number };
const KEY = Symbol.for("clawbot.net-trouble");

function slot(): Slot {
  const g = globalThis as unknown as Record<symbol, Slot | undefined>;
  return (g[KEY] ??= { at: 0 });
}

/** A failure further back than this is not "at the same time" any more. */
export const NET_TROUBLE_MS = 10 * 60_000;

/** WeChat could not be reached for want of a network (a failed long poll, a send that never connected). */
export function noteNetTrouble(at: number = Date.now()): void {
  slot().at = at;
}

/** WeChat answered: the network works now. */
export function clearNetTrouble(): void {
  slot().at = 0;
}

/** Whether WeChat could not be reached lately and has not answered since. */
export function recentNetTrouble(now: number = Date.now()): boolean {
  const at = slot().at;
  return at > 0 && now - at < NET_TROUBLE_MS;
}
