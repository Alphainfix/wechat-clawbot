/**
 * The desktop pet's status bar, server half: the next plain reminder, the
 * state of the WeChat link, and the model the bot runs on.
 *
 * The pets (and the 微信 Bot page) get it on their event stream as
 * `event: bar`, a whole snapshot each time:
 *
 *   { "rev", "at",
 *     "next":   { "id", "at", "title", "repeat" } | null,
 *     "wechat": { "state": "up" | "down" | "unknown", "since",
 *                 "why": null | "no-account" | "off" | "stale-token" | "failing" | "stopped" },
 *     "model":  { "provider", "model" } }
 *
 * A snapshot is published only when `next`, `wechat` or `model` changed; `rev`
 * then goes up by one (per process) and `at` is the time of that change.
 *
 * `next` is the earliest active reminder delivered to the WeChat session that
 * is not a job for the bot (「任务：…」, prompt rule G5.5): a time the owner wants
 * to be told about. Reminders that only involve the session, or that start a
 * new session, are not its reminders.
 *
 * `wechat` follows the long poll (monitor.ts onPoll) and the listener's own
 * starts and stops. It says nothing about sending: a message WeChat would not
 * take (ret=-2, the 24-hour window) waits in the backlog and is not the link
 * being down.
 *
 * Like the inbox's board, the state lives on `globalThis`: the pet's routes are
 * registered once per process and keep the first-loaded code, while every
 * reload of this plugin starts a new instance (instance-guard.ts). The current
 * instance installs how to rebuild the bar; a superseded one stops writing and
 * clears its timers.
 */
import { isTaskPrompt, strip } from "./backlog.js";
import { logger } from "./ilink/util/logger.js";
import type { PollResult } from "./monitor.js";
import type { HostSchedule, HostTaskEntry } from "./schedule-migrate.js";

export type BarNext = {
  id: string;
  /** When it will be delivered (UTC ISO). */
  at: string;
  title: string;
  /** It comes back after this time. */
  repeat: boolean;
};

export type LinkState = "up" | "down" | "unknown";
export type LinkWhy = "no-account" | "off" | "stale-token" | "failing" | "stopped";

export type BarSnapshot = {
  rev: number;
  /** When this content was worked out (UTC ISO). */
  at: string;
  next: BarNext | null;
  wechat: { state: LinkState; since: string; why: LinkWhy | null };
  model: { provider: string; model: string };
};

type BarContent = Pick<BarSnapshot, "next" | "wechat" | "model">;

/** What the listener tells the bar about the WeChat link. */
export type WechatLink = {
  /** The long poll is starting: unknown until iLink answers. */
  starting(): void;
  /** One long poll's outcome (monitor.ts onPoll). */
  poll(result: PollResult): void;
  /** Down for a known reason. `stopped` never replaces `stale-token`. */
  down(why: LinkWhy): void;
};

export type PetBarDeps = {
  /** The WeChat session (config.sessionId). */
  sessionId(): string;
  /** The Host schedule service, while there is one. */
  schedule(): HostSchedule | undefined;
  /** The model the bot runs on. */
  model(): { provider: string; model: string };
  /** Still the live instance (instance-guard.ts). */
  isCurrent(): boolean;
  /** For tests. */
  now?: () => number;
  /** For tests: how long after a reminder's time the bar looks again (the Host has delivered it by then). */
  graceMs?: number;
  /** For tests: how often the bar looks again anyway. */
  everyMs?: number;
  /** For tests: how long a listing may take. */
  listTimeoutMs?: number;
};

export type PetBar = {
  /** Hand this to the listener (startMonitor, stopMonitor, the account watcher). */
  readonly link: WechatLink;
  /** Something the bar shows may have changed; `relist` reads the reminders again first. */
  changed(relist: boolean): void;
  /** List the reminders again and publish; settles when done (tests). */
  refresh(): Promise<void>;
  /** Stop writing and clear the timers (superseded or unloaded). */
  release(): void;
};

/** A reminder is looked at again this long after its time: delivery has written to the table by then. */
const NEXT_GRACE_MS = 65_000;
/** The bar is rebuilt from a fresh listing this often whatever happens (nothing announces time passing). */
const FALLBACK_EVERY_MS = 10 * 60_000;
/** A listing that takes longer than this is given up (the next trigger tries again). */
const LIST_TIMEOUT_MS = 15_000;
/** Consecutive failed polls before the link counts as down. */
const FAILURES_DOWN = 3;
/** Longest delay setTimeout takes; a later reminder is armed by a later rebuild. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type Timer = ReturnType<typeof setTimeout>;

type BarSlot = {
  rev: number;
  snapshot?: BarSnapshot;
  /** The session the snapshot's `next` belongs to. */
  sessionId?: string;
  listeners: Set<(snapshot: BarSnapshot) => void>;
  /** The current instance, and how it rebuilds the bar (`relist`: list the reminders again too). */
  owner?: object;
  update?: (relist: boolean) => void;
  /** The current instance's timers: the next one clears them even if this one is never told. */
  timers: Set<Timer>;
};

const SLOT = Symbol.for("clawbot.pet-bar");

function slot(): BarSlot {
  const g = globalThis as unknown as Record<symbol, BarSlot | undefined>;
  return (g[SLOT] ??= { rev: 0, listeners: new Set(), timers: new Set() });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function short(err: unknown): string {
  return String((err as Error)?.message ?? err).slice(0, 160);
}

/**
 * Whether a task comes back. One-shot kinds (`at`, `after`) and an RRULE with
 * COUNT=1 do not; every other kind does. No kind (a Host that did not say): no.
 */
export function isRepeating(entry: Pick<HostTaskEntry, "kind" | "rrule">): boolean {
  const kind = entry.kind;
  if (typeof kind !== "string") return false;
  if (kind === "at" || kind === "after") return false;
  if (kind === "rrule") return !rruleCountIsOne(entry.rrule);
  return true;
}

function rruleCountIsOne(rrule: string | undefined): boolean {
  if (typeof rrule !== "string") return false;
  for (const line of rrule.split(/\r?\n/)) {
    const m = /^\s*RRULE\s*:(.*)$/i.exec(line);
    if (m) return m[1].split(";").some((part) => /^\s*COUNT\s*=\s*1\s*$/i.test(part));
  }
  return false;
}

/**
 * The earliest plain reminder of `sessionId` still ahead of `nowMs`.
 *
 * Active, delivered to that session (`target.kind === "session"`; a reminder
 * that only involves the session, or starts a new one, is not its), and not a
 * job for the bot (「任务：…」). Its time is the later of `scheduledAt` and the
 * end of the minimum delivery interval. Ties go to the smaller id. The title is
 * the task's own, else the prompt without a leading 「提醒：」.
 */
export function nextPlainReminder(entries: readonly HostTaskEntry[], sessionId: string, nowMs: number): BarNext | null {
  let best: { entry: HostTaskEntry; at: number } | undefined;
  for (const entry of entries) {
    if (entry.status !== "active") continue;
    if (entry.target?.kind !== "session" || entry.target.sessionId !== sessionId) continue;
    if (typeof entry.prompt !== "string" || isTaskPrompt(entry.prompt)) continue;
    const scheduled = Date.parse(entry.scheduledAt);
    if (!Number.isFinite(scheduled)) continue;
    const floor = entry.deliveryFloorEndsAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(entry.deliveryFloorEndsAt);
    const at = Math.max(scheduled, Number.isFinite(floor) ? floor : Number.NEGATIVE_INFINITY);
    if (!(at > nowMs)) continue;
    if (best === undefined || at < best.at || (at === best.at && entry.id < best.entry.id)) best = { entry, at };
  }
  if (best === undefined) return null;
  const own = typeof best.entry.title === "string" ? best.entry.title.trim() : "";
  return {
    id: best.entry.id,
    at: iso(best.at),
    title: own !== "" ? own : strip(best.entry.prompt, "提醒"),
    repeat: isRepeating(best.entry),
  };
}

function emptySnapshot(): BarSnapshot {
  const at = iso(Date.now());
  return { rev: 0, at, next: null, wechat: { state: "unknown", since: at, why: null }, model: { provider: "", model: "" } };
}

function contentKey(content: BarContent): string {
  return JSON.stringify([content.next, content.wechat, content.model]);
}

/** Make `content` the bar, if it differs from what the bar shows; tell the watchers. */
function publish(s: BarSlot, sessionId: string, content: BarContent, nowMs: number): void {
  s.sessionId = sessionId;
  if (s.snapshot !== undefined && contentKey(s.snapshot) === contentKey(content)) return;
  s.rev += 1;
  const snapshot: BarSnapshot = { rev: s.rev, at: iso(nowMs), next: content.next, wechat: content.wechat, model: content.model };
  s.snapshot = snapshot;
  for (const listener of [...s.listeners]) {
    try {
      listener(snapshot);
    } catch (err) {
      logger.warn(`pet bar: a watcher failed: ${short(err)}`);
    }
  }
}

/** The bar as last published (a blank one before any instance has worked it out). */
export function barSnapshot(): BarSnapshot {
  return slot().snapshot ?? emptySnapshot();
}

/**
 * The bar as of now: the current instance rebuilds it for this moment (time
 * passes, the model can change), publishing a change, and with `relist` also
 * lists the reminders again, publishing whatever that changes later.
 */
export function refreshBar(relist: boolean): BarSnapshot {
  const s = slot();
  try {
    s.update?.(relist);
  } catch (err) {
    logger.warn(`pet bar: could not rebuild the bar: ${short(err)}`);
  }
  return barSnapshot();
}

/** Every later snapshot, whole. */
export function onBar(listener: (snapshot: BarSnapshot) => void): () => void {
  const s = slot();
  s.listeners.add(listener);
  return () => { s.listeners.delete(listener); };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * Start this instance's half of the bar: it becomes the one that rebuilds it.
 * The WeChat link starts out unknown; the reminders are listed straight away
 * (until then the bar keeps the reminder it showed for this session).
 */
export function startPetBar(deps: PetBarDeps): PetBar {
  const now = deps.now ?? Date.now;
  const graceMs = deps.graceMs ?? NEXT_GRACE_MS;
  const everyMs = deps.everyMs ?? FALLBACK_EVERY_MS;
  const listTimeoutMs = deps.listTimeoutMs ?? LIST_TIMEOUT_MS;
  const token = {};
  let released = false;
  const live = (): boolean => !released && deps.isCurrent();

  /** The active tasks as last listed; undefined until the first listing. */
  let entries: HostTaskEntry[] | undefined;
  let link: { state: LinkState; why: LinkWhy | null; since: number } = { state: "unknown", why: null, since: now() };
  /** Failed polls in a row, and polls iLink did not answer since the listener started (for the log). */
  let failures = 0;
  let timeouts = 0;

  const timers = new Set<Timer>();
  const track = (timer: Timer): Timer => {
    timer.unref?.();
    timers.add(timer);
    if (slot().owner === token) slot().timers.add(timer);
    return timer;
  };
  const forget = (timer: Timer): void => {
    clearTimeout(timer);
    timers.delete(timer);
    slot().timers.delete(timer);
  };

  let nextTimer: Timer | undefined;
  let nextTimerAt: number | undefined;
  /** Look again a little after the shown reminder's time (or not at all, with none shown). */
  const armNext = (next: BarNext | null, nowMs: number): void => {
    const due = next === null ? undefined : Date.parse(next.at) + graceMs;
    if (due !== undefined && due === nextTimerAt && nextTimer !== undefined) return;
    if (nextTimer !== undefined) forget(nextTimer);
    nextTimer = undefined;
    nextTimerAt = undefined;
    if (due === undefined || !Number.isFinite(due)) return;
    const delay = due - nowMs;
    if (delay > MAX_TIMER_MS) return;
    nextTimerAt = due;
    const timer: Timer = track(setTimeout(() => {
      timers.delete(timer);
      slot().timers.delete(timer);
      if (nextTimer === timer) {
        nextTimer = undefined;
        nextTimerAt = undefined;
      }
      changed(true);
    }, Math.max(0, delay)));
    nextTimer = timer;
  };

  const rebuild = (): void => {
    if (!live()) return;
    const s = slot();
    const sessionId = deps.sessionId();
    const t = now();
    let next: BarNext | null;
    if (entries !== undefined) {
      next = nextPlainReminder(entries, sessionId, t);
    } else {
      // Not listed yet: keep the reminder the bar showed for this session while it is still ahead.
      const shown = s.sessionId === sessionId ? s.snapshot?.next ?? null : null;
      next = shown !== null && Date.parse(shown.at) > t ? shown : null;
    }
    let model = { provider: "", model: "" };
    try {
      const m = deps.model();
      model = {
        provider: typeof m?.provider === "string" ? m.provider : "",
        model: typeof m?.model === "string" ? m.model : "",
      };
    } catch {
      // No model to show.
    }
    publish(s, sessionId, { next, wechat: { state: link.state, since: iso(link.since), why: link.why }, model }, t);
    armNext(next, t);
  };

  const listOnce = async (): Promise<void> => {
    const schedule = deps.schedule();
    if (schedule === undefined) {
      // No schedule service: no reminders. Except right after a reload, before this instance has
      // listed anything: the service may not be injected yet, so the bar keeps what it showed.
      if (entries !== undefined) entries = [];
    } else {
      try {
        const listed = await withTimeout(schedule.listTaskEntries(deps.sessionId()), listTimeoutMs);
        entries = Array.isArray(listed) ? listed : [];
      } catch (err) {
        // The titles stay out of the log; the Host's own error says what went wrong.
        if (live()) logger.warn(`pet bar: could not list the reminders: ${short(err)}`);
        return;
      }
    }
    rebuild();
  };

  let inflight: Promise<void> | undefined;
  let again = false;
  /** One listing at a time; a call during one makes it list once more when done. */
  const refresh = (): Promise<void> => {
    if (!live()) return Promise.resolve();
    if (inflight !== undefined) {
      again = true;
      return inflight;
    }
    const run = (async () => {
      try {
        do {
          again = false;
          await listOnce();
        } while (again && live());
      } catch (err) {
        logger.warn(`pet bar: ${short(err)}`);
      } finally {
        // Cleared in the same step as the loop's last look at `again` (always after `inflight = run`
        // below: the loop awaits first), so a later call starts a listing of its own. Cleared a few
        // microtasks later, a call in between joined a run that had already ended and was lost.
        inflight = undefined;
      }
    })();
    inflight = run;
    return run;
  };

  const changed = (relist: boolean): void => {
    if (!live()) return;
    try {
      rebuild();
    } catch (err) {
      logger.warn(`pet bar: could not rebuild the bar: ${short(err)}`);
    }
    if (relist) void refresh();
  };

  const setLink = (state: LinkState, why: LinkWhy | null): void => {
    if (link.state === state && link.why === why) return;
    link = { state, why, since: link.state === state ? link.since : now() };
    if (state === "down") {
      logger.info(`pet bar: WeChat link down (${why ?? "?"}; ${failures} failed polls in a row, ${timeouts} unanswered since the listener started)`);
    } else {
      logger.debug(`pet bar: WeChat link ${state}`);
    }
    changed(false);
  };

  const wechatLink: WechatLink = {
    starting() {
      if (!live()) return;
      failures = 0;
      timeouts = 0;
      setLink("unknown", null);
    },
    poll(result) {
      if (!live()) return;
      switch (result) {
        case "reply":
          failures = 0;
          setLink("up", null);
          return;
        case "timeout":
          timeouts += 1;
          return;
        case "stale":
          setLink("down", "stale-token");
          return;
        case "error":
        case "ret":
          failures += 1;
          if (failures >= FAILURES_DOWN) setLink("down", "failing");
          return;
        default:
          return;
      }
    },
    down(why) {
      if (!live()) return;
      if (why === "stopped" && link.state === "down" && link.why === "stale-token") return;
      setLink("down", why);
    },
  };

  const release = (): void => {
    if (released) return;
    released = true;
    for (const timer of timers) clearTimeout(timer);
    const s = slot();
    for (const timer of timers) s.timers.delete(timer);
    timers.clear();
    nextTimer = undefined;
    nextTimerAt = undefined;
    if (s.owner === token) {
      s.owner = undefined;
      s.update = undefined;
    }
  };

  if (deps.isCurrent()) {
    const s = slot();
    // Whatever the previous instance left running.
    for (const timer of s.timers) clearTimeout(timer);
    s.timers.clear();
    s.owner = token;
    s.update = (relist) => changed(relist);
    track(setInterval(() => changed(true), everyMs));
    void refresh();
  } else {
    released = true;
  }

  return { link: wechatLink, changed, refresh, release };
}
