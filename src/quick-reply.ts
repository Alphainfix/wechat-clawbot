/**
 * Replies that feel quick (audit B1, C6): after dispatching work, first tell the
 * person, then wait for the result in the background.
 *
 * Measured over two weeks of chats, from a message to the bot's first reply:
 * about 12 s in the middle and 55 s at the 90th percentile; of the rounds over
 * 45 s almost none said anything first, and stayed silent for one to four
 * minutes behind 10 to 20 tool calls with only 「正在输入」 on the phone.
 * Three things here, and their clock (injected: tests move it):
 *
 * - The nudge (B1). Once the person's message has waited NUDGE_AFTER_MS with
 *   nothing said to them, and the bot is already at work on a tool that is not
 *   a reply, a short note goes into its next step: say in one line what you are
 *   doing, then go on. Once a round; taken back if a reply gets there first. On
 *   the real step times of those two weeks the first answer's 90th percentile
 *   went from 54.5 s to about 28 s, for one step more (2–3 s).
 * - The slow line (C6). The round's first step has produced nothing (no text
 *   or tool call streamed, nothing finished) SLOW_LINE_AFTER_MS after the
 *   person's message reached the bot: the plugin tells them SLOW_LINE, once a
 *   round. Not in a round nobody chats in (a reminder, a quiet 「任务」) unless
 *   the owner wrote into it meanwhile. Reasoning alone does not count as output:
 *   the person sees nothing of it.
 * - Stop words (C6). A message that is only 「停」 (or 停下, 别做了, 算了…)
 *   stops the round under way (bridge.ts stopRound).
 *
 * Nothing here talks to WeChat or the agent: the bridge hands in what to do.
 */

/** B1: how long the person's message waits with no reply, the bot already working, before it is nudged. */
export const NUDGE_AFTER_MS = 12_000;
/** C6: how long the round's first step may produce nothing before the plugin says SLOW_LINE. */
export const SLOW_LINE_AFTER_MS = 45_000;
/** B1: a file still uploading this long after send_wechat_file was called goes on in the background. */
export const FILE_BACKGROUND_AFTER_MS = 15_000;

/** What the bot reads in its next step when it is nudged (audit B1). */
export const NUDGE_NOTE = "[先回一句] 他发来消息已经过了 12 秒，你还一句都没回他。"
  + "先用 send_wechat_text 用一句话告诉他你在做什么，再接着做；这一句不算预告，也不算废话。"
  + "要是已经能回答了，直接回答就行，不用再先说一句。"
  + "这一轮只是给他发文件的话就不用说，直接发。这条提示不用回复，也别跟他提起。";

/** C6: what the plugin says when the first step has produced nothing after SLOW_LINE_AFTER_MS. */
export const SLOW_LINE = "模型那边有点慢，我还在等。";

/** C6: the answer to a stop word that stopped something. */
export const STOPPED_LINE = "好，停下了。";

/** C6: what the bot reads with the next message from whoever stopped a round. */
export const STOPPED_NOTE = "[停下] 在这条之前，他在微信上发了「停」，你那时在做的那一轮已经停下，插件也回了他「好，停下了」。"
  + "那一轮没做完的事别再接着做，也别再提；回他这条要的就行。";

/**
 * C6: what a stopped round had already handed on and goes on all the same (G3 review): tasks it dispatched
 * (their numbers), messages it relayed to other conversations, files still uploading. Background commands it
 * started are stopped with it and need no word.
 */
export type StopHandoffs = { tasks: readonly number[]; relayed: boolean; files: readonly string[]; jobsLeft: number };

export const NO_HANDOFFS: StopHandoffs = { tasks: [], relayed: false, files: [], jobsLeft: 0 };

/** What the owner hears about what goes on after a stop, sentence by sentence (empty when nothing does). */
function handoffSentences(h: StopHandoffs): string[] {
  const out: string[] = [];
  if (h.tasks.length > 0) out.push(`派出去的 ${h.tasks.map((id) => `#${id}`).join("、")} 还在做，要停就跟我说。`);
  if (h.relayed) out.push("已经转给别的会话的话收不回来，那边会接着做。");
  if (h.files.length > 0) out.push(`${h.files.map((name) => `「${name}」`).join("")}已经在传了，传完会发到。`);
  if (h.jobsLeft > 0) out.push("后台还有命令没能停下来。");
  return out;
}

/** C6: the answer to a stop word that stopped a round, with what goes on all the same. */
export function stoppedLine(h: StopHandoffs = NO_HANDOFFS): string {
  return [STOPPED_LINE, ...handoffSentences(h)].join("");
}

/** C6: what the bot reads with the next message from whoever stopped a round, with what goes on all the same. */
export function stoppedNote(h: StopHandoffs = NO_HANDOFFS): string {
  const said = handoffSentences(h);
  if (said.length === 0) return STOPPED_NOTE;
  // A replacer, not a replacement string: a file name may hold $& or $` and must come through as written.
  const line = stoppedLine(h);
  return STOPPED_NOTE.replace("插件也回了他「好，停下了」", () => `插件也回了他「${line}」`)
    + (h.tasks.length > 0 ? "他要停派出去的任务，就用 cancel_task。" : "");
}

/**
 * C6 (G3 recheck): the answer to a lone 「停」 that has nothing to stop, within STOP_NOTE_TTL_MS of a stop
 * but not within STOP_BURST_MS of it, while the bot is not answering anyone else either (GC review).
 * Said once; any further 「停」 then is swallowed, and none of them goes to the bot as a message.
 */
export const NOTHING_RUNNING_LINE = "现在没有在做的事。";

/** C6 (G3 review): how long a 「[停下]」 note waits for that person's next WeChat message before it is stale. */
export const STOP_NOTE_TTL_MS = 10 * 60_000;

/**
 * C6 (GC review): 「停」 again this soon after a stop is the same stop, tapped twice, and gets no second line.
 * On WeChat each of the two comes on its own (each picks up a long poll of its own), and a real host has
 * ended the stopped round in well under the gap between them.
 */
export const STOP_BURST_MS = 10_000;

/** C6: …when nothing of theirs was running yet, only their messages waiting for their turn were dropped. */
export const STOPPED_QUEUED_NOTE = "[停下] 在这条之前，他在微信上发了「停」，他前面几条还没轮到你看的消息已经撤掉了，插件也回了他「好，停下了」。"
  + "回他这条要的就行。";

/**
 * A message that is only a stop word. Kept narrow on purpose: it must mean
 * "stop what you are doing" whatever the bot was doing, so 「不用了」 (often a
 * plain no to a question) and 「停了」 ("it stopped") are not among them.
 */
const STOP_WORDS = new Set([
  "停", "停下", "停止", "停一下", "停下来", "先停", "先停下", "先停一下", "快停", "快停下",
  "别做了", "不做了", "别弄了", "不弄了", "别干了", "不干了", "别查了", "不查了", "别找了", "不找了",
  "不用做了", "不用弄了", "不用查了", "不用找了", "算了", "取消", "stop",
]);

/**
 * The stop words that still stop while a question waits for that person's answer (G3 review): 「取消」, 「算了」,
 * 「不用查了」 are then their answer to it (「改时间还是取消？」), only the plain 「停」 family is a stop.
 */
const HARD_STOP_WORDS = new Set([
  "停", "停下", "停止", "停一下", "停下来", "先停", "先停下", "先停一下", "快停", "快停下", "别做了", "不做了", "别弄了", "stop",
]);

/**
 * Whether `text` is only a stop word (punctuation, spaces and a closing 吧/啊/呀 around it allowed).
 * `strict`: a question waits for their answer, so only HARD_STOP_WORDS count.
 */
export function isStopWord(text: string | null | undefined, opts: { strict?: boolean } = {}): boolean {
  if (typeof text !== "string") return false;
  let t = text.normalize("NFKC").trim().toLowerCase();
  if (t.length > 16) return false;
  t = t.replace(/[\s.,!?~;:'"`…。，、！？～；：“”‘’]+/gu, "").replace(/[吧啊呀啦嘛哈]+$/u, "");
  if (t === "") return false;
  return /^停+$/u.test(t) || (opts.strict === true ? HARD_STOP_WORDS : STOP_WORDS).has(t);
}

/** Timers and time for the watch; the bridge passes the real ones, tests a clock they move. */
export type WatchClock = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export const realClock: WatchClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type RoundWatchDeps = {
  clock?: WatchClock;
  nudgeMs?: number;
  slowMs?: number;
  /**
   * Put NUDGE_NOTE into the running turn's next step; the id of the message
   * (to take it back), or undefined when it could not go in. Never called
   * inside a session event: the session refuses an append while it publishes one.
   */
  nudge: () => string | undefined;
  /** Take back a nudge the bot has not read yet: a reply got there first, or the round ended. Never inside a session event. */
  withdraw: (id: string) => void;
  /** Tell `to` the model is slow (SLOW_LINE). */
  slowLine: (to: string) => void;
};

type Round = {
  /** Who waits for an answer on WeChat; undefined in a round nobody chats in. */
  waiting: string | undefined;
  /** When their message reached the bot: the nudge counts from here. */
  since: number;
  /** When the round started: the slow line counts from here, or from `since` when that is later. */
  started: number;
  /** Something reached them, or a reply tool was called for them, since. */
  replied: boolean;
  /** Tool calls this round other than replies. */
  work: number;
  nudged: boolean;
  nudgeId?: string;
  /** The model has streamed text or a tool call, or finished a step, this round. */
  output: boolean;
  slowSent: boolean;
  nudgeTimer?: unknown;
  slowTimer?: unknown;
};

/**
 * One round at a time: from the moment a message is handed to the agent (or
 * a turn nobody drives starts) until the agent is idle again.
 */
export class RoundWatch {
  private readonly deps: RoundWatchDeps;
  private readonly clock: WatchClock;
  private readonly nudgeMs: number;
  private readonly slowMs: number;
  private round: Round | undefined;
  private disposed = false;

  constructor(deps: RoundWatchDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? realClock;
    this.nudgeMs = deps.nudgeMs ?? NUDGE_AFTER_MS;
    this.slowMs = deps.slowMs ?? SLOW_LINE_AFTER_MS;
  }

  /** A round is under way. */
  get active(): boolean {
    return this.round !== undefined;
  }

  /** Who the round under way waits for, if anyone (for tests and logs). */
  get waiting(): string | undefined {
    return this.round?.waiting;
  }

  /**
   * A round starts: `waiting` wrote on WeChat at `since` and waits for the
   * answer; undefined for a round nobody chats in (a reminder, a 「任务」, a
   * message typed at the computer).
   */
  begin(waiting: string | undefined, since: number = this.clock.now()): void {
    this.end();
    if (this.disposed) return;
    this.round = { waiting, since, started: this.clock.now(), replied: false, work: 0, nudged: false, output: false, slowSent: false };
    if (waiting !== undefined) this.arm();
  }

  /**
   * `sender` wrote into the round under way (steered into a reminder's turn,
   * or into their own): from now on it waits for them, when it waited for no one.
   */
  join(sender: string, at: number = this.clock.now()): void {
    const round = this.round;
    if (round === undefined || this.disposed) return;
    if (round.waiting === sender) return;
    if (round.waiting !== undefined) return;
    round.waiting = sender;
    round.since = at;
    round.replied = false;
    this.arm();
  }

  /**
   * A newer message restarted the turn while the bot was still on its first
   * thought (coalesce.ts): the new turn's first step has to produce something
   * again. The slow line stays once a round, counted from the first message.
   */
  restarted(): void {
    const round = this.round;
    if (round === undefined || round.slowSent || round.waiting === undefined) return;
    round.output = false;
    this.armSlow(this.slowDelay(round));
  }

  /** The model produced something: text or a tool call streamed, or a step finished. */
  produced(): void {
    const round = this.round;
    if (round === undefined || round.output) return;
    round.output = true;
    this.clear("slowTimer");
  }

  /** A tool call: a reply means the bot is answering; anything else is work, which may call for the nudge. */
  toolCall(reply: boolean): void {
    const round = this.round;
    if (round === undefined) return;
    this.produced();
    if (reply) {
      this.answered(round);
      return;
    }
    round.work += 1;
    this.maybeNudge();
  }

  /** Something reached `to` (or is on its way): the nudge is not needed any more. */
  replied(to: string | undefined): void {
    const round = this.round;
    if (round === undefined || round.waiting === undefined || to !== round.waiting) return;
    this.answered(round);
  }

  /** The round is over (the agent is idle). A nudge it never read must not ride into the next one. */
  end(): void {
    const round = this.round;
    if (round === undefined) return;
    this.clear("nudgeTimer");
    this.clear("slowTimer");
    this.round = undefined;
    if (round.nudgeId !== undefined) this.takeBack(round.nudgeId);
    round.nudgeId = undefined;
  }

  dispose(): void {
    this.end();
    this.disposed = true;
  }

  private answered(round: Round): void {
    if (round.replied) return;
    round.replied = true;
    this.clear("nudgeTimer");
    const id = round.nudgeId;
    if (id === undefined) return;
    round.nudgeId = undefined;
    this.takeBack(id);
  }

  /** Withdraw a nudge, out of whatever event got here (the session refuses an inbox change while it publishes one). */
  private takeBack(id: string): void {
    this.clock.setTimeout(() => {
      try {
        this.deps.withdraw(id);
      } catch { /* read already, or the agent is gone */ }
    }, 0);
  }

  private arm(): void {
    const round = this.round!;
    const elapsed = this.clock.now() - round.since;
    this.clear("nudgeTimer");
    if (!round.nudged) {
      round.nudgeTimer = this.clock.setTimeout(() => {
        if (this.round !== round) return;
        round.nudgeTimer = undefined;
        this.maybeNudge();
      }, Math.max(this.nudgeMs - elapsed, 0));
    }
    if (!round.output && !round.slowSent) this.armSlow(this.slowDelay(round));
  }

  /**
   * How long until the slow line: SLOW_LINE_AFTER_MS of the first step, which starts with the round, or
   * with the person's message when that came later (joined). A message that waited for someone else's
   * turn has waited for that turn, not for a slow model.
   */
  private slowDelay(round: Round): number {
    return Math.max(Math.max(round.since, round.started) + this.slowMs - this.clock.now(), 0);
  }

  private armSlow(ms: number): void {
    const round = this.round!;
    this.clear("slowTimer");
    round.slowTimer = this.clock.setTimeout(() => {
      if (this.round !== round) return;
      round.slowTimer = undefined;
      if (round.output || round.slowSent || round.waiting === undefined) return;
      round.slowSent = true;
      try {
        this.deps.slowLine(round.waiting);
      } catch { /* best effort */ }
    }, ms);
  }

  private maybeNudge(): void {
    const round = this.round;
    if (round === undefined || this.disposed) return;
    if (round.waiting === undefined || round.replied || round.nudged || round.work === 0) return;
    if (this.clock.now() - round.since < this.nudgeMs) return;
    round.nudged = true;
    // Out of whatever event got here (a tool call is reported inside a session event).
    this.clock.setTimeout(() => {
      if (this.round !== round || round.replied || this.disposed) return;
      let id: string | undefined;
      try {
        id = this.deps.nudge();
      } catch { /* best effort */ }
      if (id !== undefined) round.nudgeId = id;
    }, 0);
  }

  private clear(which: "nudgeTimer" | "slowTimer"): void {
    const round = this.round;
    if (round === undefined || round[which] === undefined) return;
    this.clock.clearTimeout(round[which]);
    round[which] = undefined;
  }
}
