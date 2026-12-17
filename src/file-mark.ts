/**
 * What an append-only file looked like when this process last read or wrote
 * it, to tell when another process wrote to it since: two DSH on one computer
 * (DSH Desktop and dsh web, monitor-lock.ts) share the state folder, and a
 * table read once at start would go on from a stale copy — handing out a task
 * number the other DSH already used, or working an inbox job it already did.
 */
import fs from "node:fs";

/** Size and modification time; null: the file did not exist. */
type Seen = { size: number; mtimeMs: number } | null;

export class FileMark {
  /** undefined: not looked at yet, or this process may have missed a write; read the file again. */
  private seen: Seen | undefined;

  constructor(private readonly file: string) {}

  /** Whether the file is not as this process last left it (another process wrote to it). */
  changed(): boolean {
    if (this.seen === undefined) return true;
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return this.seen !== null;
    }
    return this.seen === null || st.size !== this.seen.size || st.mtimeMs !== this.seen.mtimeMs;
  }

  /** Read the whole file and remember it as read; null when there is none. */
  read(): string | null {
    let buf: Buffer;
    try {
      buf = fs.readFileSync(this.file);
    } catch {
      this.seen = null;
      return null;
    }
    let mtimeMs = -1;
    try {
      const st = fs.statSync(this.file);
      // Written to between the read and this look: remember only what was read, so the rest is read next time.
      if (st.size === buf.length) mtimeMs = st.mtimeMs;
    } catch {
      // gone again: read next time
    }
    this.seen = { size: buf.length, mtimeMs };
    return buf.toString("utf-8");
  }

  /** After this process appended `bytes`: remembered, unless another process wrote meanwhile. */
  appended(bytes: number): void {
    const before = this.seen === undefined ? undefined : (this.seen?.size ?? 0);
    try {
      const st = fs.statSync(this.file);
      this.seen = before !== undefined && st.size === before + bytes ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
    } catch {
      this.seen = undefined;
    }
  }
}
