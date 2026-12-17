/**
 * One WeChat bot per state folder, across processes.
 *
 * The in-process guard (instance-guard.ts) cannot see a second DSH: DSH Desktop
 * and `dsh web` on the same computer, or a restarted host that overlaps the old
 * one for a moment. Both read the same ~/.dsh/clawbot and would each long-poll
 * the same account, so every message would be answered twice. The lock file
 * names the process and plugin instance running the bot, and its holder touches
 * it every 30 s. A waiting process takes over at once when the holder has
 * exited; a holder that is alive but no longer touches the lock (a frozen
 * process, a pid reused by another program) is taken over once the waiter has
 * itself seen the lock unchanged on seven checks at least 12 s apart.
 *
 * Staleness is counted in the waiter's own checks, never by comparing the
 * clock with the file's time: after the computer sleeps, every lock looks
 * hours old, and the holder would lose the bot while still polling.
 *
 * DSH never unloads the plugin, so every restart or shutdown leaves the lock
 * behind, naming a pid that may by now be another program's (Windows hands
 * pids out again quickly; a Mac counts them from the start after a reboot).
 * Such a lock is taken over at once, not after the waiter's checks: it was
 * last touched before this computer booted, or the process with its pid now
 * started at another time than the holder did (the lock records the holder's
 * start; proc-info.ts asks the system, once per holder).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { renameSyncRetry } from "./fs-retry.js";
import { bootTime, processStartedAt } from "./proc-info.js";

/** `started`: when the holder's process started (ms since the epoch); locks from 1.5.0 and before have none. */
export type LockHolder = { pid: number; instance: string; host: string; since: number; started?: number };

/** What the lock is checked against; tests hand in their own. */
export type LockFacts = {
  /** When this computer booted, ms since the epoch. */
  bootAt: () => number;
  /** When process `pid` started, ms since the epoch; undefined when that cannot be told. */
  startedAt: (pid: number) => number | undefined;
};

const SYSTEM_FACTS: LockFacts = { bootAt: bootTime, startedAt: (pid) => processStartedAt(pid) };

/** Last touched this long before the computer booted: left by a DSH that is gone. */
const BOOT_SLACK_MS = 60_000;
/**
 * The process with the holder's pid started this far from the holder's own start (or, for an older
 * lock without one, this long after the lock was last touched, when the holder was still alive):
 * it is another program.
 */
const START_SLACK_MS = 30_000;

/** Unchanged on this many of the waiter's own checks, a live holder's lock counts as abandoned. */
export const LOCK_STALE_CHECKS = 7;
/** Checks closer together than this count once (a burst of account-file changes, say). */
const MIN_CHECK_GAP_MS = 12_000;

export class MonitorLock {
  /** This plugin instance; a newer instance in the same process may take the lock over. */
  readonly instance = `${process.pid}-${randomBytes(4).toString("hex")}`;
  /** What the last checks found while another process held the lock. */
  private watched: { key: string; checks: number; lastCheck: number } | undefined;
  /** Per holder (pid, instance, start): whether the process with that pid now is that holder. */
  private readonly verdicts = new Map<string, "same" | "other" | "unknown">();

  constructor(
    private readonly file: string,
    /** What the log calls this host, e.g. "dsh web". */
    private readonly host: string,
    private readonly alive: (pid: number) => boolean = processAlive,
    /** Monotonic milliseconds: the spacing of checks, never compared with file times. */
    private readonly clock: () => number = () => performance.now(),
    private readonly facts: LockFacts = SYSTEM_FACTS,
  ) {}

  /** Take the lock unless another live process holds it; then say who does. */
  acquire(): { ok: true } | { ok: false; holder: LockHolder } {
    const held = this.read();
    if (held !== undefined && this.otherHolder(held) !== undefined && !this.abandoned(held)) {
      return { ok: false, holder: held.holder };
    }
    this.watched = undefined;
    this.write();
    return { ok: true };
  }

  /**
   * Touch the lock while the bot runs. False when another live process has
   * taken it over; this one should then stop its bot. A lock that vanished, or
   * names a process that has exited, is written again.
   */
  beat(): boolean {
    const held = this.read();
    if (this.otherHolder(held) !== undefined) return false;
    if (held === undefined || held.holder.pid !== process.pid) {
      this.write();
    } else if (held.holder.instance === this.instance) {
      const at = new Date();
      fs.utimesSync(this.file, at, at);
    }
    return true;
  }

  /**
   * Who runs the bot from another live process right now, if anyone: work that
   * belongs to the DSH running the bot (its tasks, say) is left to that one.
   */
  heldElsewhere(): LockHolder | undefined {
    return this.otherHolder(this.read());
  }

  /** The lock's holder when that is another process that is alive and may still run the bot. */
  private otherHolder(held: { holder: LockHolder; touched: number } | undefined): LockHolder | undefined {
    if (held === undefined || held.holder.pid === process.pid || !this.alive(held.holder.pid)) return undefined;
    return this.leftBehind(held) ? undefined : held.holder;
  }

  /**
   * Whether a lock naming a live pid was left behind by a process that is gone:
   * touched before this computer booted, or the process with that pid now
   * started at another time than the holder (a pid handed to another program).
   */
  private leftBehind(held: { holder: LockHolder; touched: number }): boolean {
    if (held.touched < this.facts.bootAt() - BOOT_SLACK_MS) return true;
    const { pid, instance, started, since } = held.holder;
    const key = `${pid}:${instance}:${started ?? since}`;
    let verdict = this.verdicts.get(key);
    if (verdict === undefined) {
      const start = this.facts.startedAt(pid);
      if (start === undefined) verdict = "unknown";
      else if (started !== undefined) verdict = Math.abs(start - started) > START_SLACK_MS ? "other" : "same";
      // A lock from 1.5.0 or before: its holder was alive when it last touched the lock.
      else verdict = start > held.touched + START_SLACK_MS ? "other" : "same";
      if (this.verdicts.size >= 16) this.verdicts.clear();
      this.verdicts.set(key, verdict);
    }
    return verdict === "other";
  }

  /** Give the lock up, if it is still this instance's. */
  release(): void {
    if (this.read()?.holder.instance === this.instance) fs.rmSync(this.file, { force: true });
  }

  /** Whether a live holder's lock has stayed untouched through enough of this waiter's checks. */
  private abandoned(held: { holder: LockHolder; touched: number }): boolean {
    const key = `${held.holder.instance}@${held.touched}`;
    const now = this.clock();
    if (this.watched?.key !== key) {
      this.watched = { key, checks: 1, lastCheck: now };
      return false;
    }
    if (now - this.watched.lastCheck >= MIN_CHECK_GAP_MS) {
      this.watched.checks += 1;
      this.watched.lastCheck = now;
    }
    return this.watched.checks >= LOCK_STALE_CHECKS;
  }

  private read(): { holder: LockHolder; touched: number } | undefined {
    try {
      const touched = fs.statSync(this.file).mtimeMs;
      const holder = JSON.parse(fs.readFileSync(this.file, "utf-8")) as Partial<LockHolder> | null;
      if (typeof holder?.pid !== "number" || typeof holder.instance !== "string") return undefined;
      return {
        holder: {
          pid: holder.pid,
          instance: holder.instance,
          host: String(holder.host ?? "DSH"),
          since: Number(holder.since ?? 0),
          ...(typeof holder.started === "number" && Number.isFinite(holder.started) ? { started: holder.started } : {}),
        },
        touched,
      };
    } catch {
      return undefined;
    }
  }

  private write(): void {
    const holder: LockHolder = {
      pid: process.pid, instance: this.instance, host: this.host, since: Date.now(), started: Math.round(performance.timeOrigin),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(holder), { mode: 0o600 });
    renameSyncRetry(tmp, this.file);
  }
}

/** Whether a process exists (EPERM: it does, it is just not ours to signal). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
