/**
 * A real WechatBridge (from a built lib/ folder) with fakes around it, for
 * test/backlog.mjs and test/incident-replay.mjs: a clock the test moves, a
 * network it switches off and on (what iLink's sendText and long poll see), the
 * host's schedule service, and an agent that runs turns the way the host does
 * (it claims its inbox, publishes the turn's events, answers, ends).
 *
 * No model, no WeChat, no DSH. Older builds lack some hooks (notePoll, the
 * schedule and clock deps); they are called only where they exist, so the same
 * scenario can be replayed against the build from before a change.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const OWNER = "owner@im.wechat";
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const textOf = (message) => (message?.content ?? []).map((part) => part.text ?? "").join("");

/** fetch's error when the computer cannot even look iLink up (offline, asleep). */
export const dnsError = () => Object.assign(new TypeError("fetch failed"), {
  cause: Object.assign(new Error("getaddrinfo ENOTFOUND ilinkai.weixin.qq.com"), { code: "ENOTFOUND", syscall: "getaddrinfo" }),
});

/** The DSH host the checks compare against: DSH_NPX, else the bucket whose .bin/dsh is newest (as regression.mjs). */
export function hostModules() {
  if (process.env.DSH_NPX) return process.env.DSH_NPX;
  const root = join(homedir(), ".npm/_npx");
  let best;
  for (const bucket of existsSync(root) ? readdirSync(root) : []) {
    try {
      const mtime = lstatSync(join(root, bucket, "node_modules/.bin/dsh")).mtimeMs;
      if (!best || mtime > best.mtime) best = { mtime, dir: join(root, bucket, "node_modules") };
    } catch { /* not a dsh bucket */ }
  }
  return best?.dir ?? join(root, "missing/node_modules");
}

/**
 * How the host frames a scheduled message, from the host's own dsh-schedule
 * when it has one (0.2.2 and later), else a copy of that framing (`host` undefined).
 */
export async function hostSchedule() {
  const dir = hostModules();
  let version = "?";
  try { version = JSON.parse(readFileSync(join(dir, "@deepseek-ai/dsh/package.json"), "utf-8")).version; } catch { /* unknown */ }
  try {
    const m = await import(join(dir, "@deepseek-ai/dsh-schedule/lib/index.js"));
    if (typeof m.renderReminderFraming === "function") {
      return {
        host: version,
        ScheduleService: m.ScheduleService,
        frame: (id, at, prompt) => m.renderReminderFraming({ id, scheduledAt: new Date(at).toISOString(), prompt }),
        batch: (items) => m.renderRecurringReminderBatchFraming(items.map(({ id, at, prompt }) => ({ record: { id, prompt }, occurrenceAt: new Date(at).toISOString() }))),
      };
    }
  } catch { /* no dsh-schedule in this bucket */ }
  return {
    host: undefined,
    ScheduleService: undefined,
    frame: (id, at, prompt) => ["[SCHEDULE REMINDER]", "This is a scheduled message from the user", `schedule_id_json: ${JSON.stringify(id)}`,
      `occurrence_at: ${new Date(at).toISOString()}`, `reminder_prompt_json: ${JSON.stringify(prompt)}`].join("\n"),
    batch: (items) => ["[SCHEDULE REMINDER BATCH]", "This is a scheduled message from the user",
      `reminders_json: ${JSON.stringify(items.map(({ id, at, prompt }) => ({ schedule_id: id, occurrence_at: new Date(at).toISOString(), reminder_prompt: prompt })))}`].join("\n"),
  };
}

export async function loadLib(lib) {
  const { setLogLevel } = await import(join(lib, "ilink/util/logger.js"));
  setLogLevel?.("error");
  return {
    WechatBridge: (await import(join(lib, "bridge.js"))).WechatBridge,
    Backlog: (await import(join(lib, "backlog.js"))).Backlog,
    PendingRegistry: (await import(join(lib, "pending.js"))).PendingRegistry,
    DEFAULT_CONFIG: (await import(join(lib, "config.js"))).DEFAULT_CONFIG,
  };
}

/** An agent as the host runs one: next-step and next-turn inboxes, turns that publish their events, idle when done. */
class SimAgent {
  constructor(sim) {
    this.sim = sim;
    this.lists = { step: [], turn: [] };
    this.running = false;
    this.idle = Promise.resolve();
    /** Every turn: what it read. */
    this.turns = [];
    /** How the coming turns go, in order: { during?(), tools?, say?(texts) → text, fail?: turn/end reason }. */
    this.plan = [];
    /** Once the plan is used up: how a turn goes, from what it read (texts) → as a plan entry. */
    this.brain = undefined;
    const lists = this.lists;
    const drop = (id, put) => {
      for (const list of Object.values(lists)) {
        const i = list.findIndex((m) => m.id === id);
        if (i >= 0) { if (put === undefined) list.splice(i, 1); else list[i] = put; return true; }
      }
      return false;
    };
    this.inbox = {
      get nextStep() { return lists.step; },
      get nextTurn() { return lists.turn; },
      replace: (id, message) => drop(id, message),
      remove: (id) => drop(id),
    };
  }
  get status() { return this.running ? "running" : "idle"; }
  get hasPending() { return this.lists.step.length + this.lists.turn.length > 0; }
  /** Rides with the next turn; refused while an event is being published, as the host's session refuses an append then. */
  inject(message) {
    if (this.sim.publishing) throw new Error("session append cannot reenter while another append is being published");
    this.lists.step.push(message);
  }
  steer(message) { this.lists.step.push(message); this.wake(); }
  followup(message) { this.lists.turn.push(message); this.wake(); }
  cancel() {}
  wake() {
    if (this.running) return;
    this.running = true;
    this.idle = (async () => {
      try {
        while (this.lists.turn.length > 0) await this.turn();
      } finally {
        this.running = false;
      }
    })();
  }
  async whenIdle() { let a; do await (a = this.idle); while (a !== this.idle); }
  async turn() {
    const sim = this.sim;
    const n = ++sim.turnNo;
    sim.ev("turn/start", { turn: n });
    const claimed = [...this.lists.step.splice(0), ...this.lists.turn.splice(0, 1)];
    sim.ev("step/start", { turn: n, step: 1 });
    for (const message of claimed) sim.ev("user/message", message);
    const texts = claimed.map(textOf);
    this.turns.push(texts);
    const how = this.plan.shift() ?? this.brain?.(texts) ?? {};
    await sleep(2);
    how.during?.();
    for (let i = 0; i < (how.tools ?? 0); i += 1) sim.ev("tool/call", { name: "bash" });
    const reply = how.say?.(texts);
    if (reply !== undefined) await sim.bridge.sendTextTo(OWNER, reply); // send_wechat_text waits for the delivery
    sim.ev("turn/end", { turn: n, reason: how.fail ?? { kind: "completed" } });
  }
}

/**
 * One bridge in its world. `tasks`: the host's scheduled tasks (id → { title, prompt, next }).
 * `oldHost`: a schedule service without `run` (DSH before 0.2.2).
 */
export function makeSim(L, { start = Date.now(), tasks = {}, oldHost = false, backlogFile, frame, redo = {}, sessionId = "sim-wechat" } = {}) {
  const sim = {
    clock: { now: start },
    net: { up: true, refuse: undefined },
    sent: [],
    runs: [],
    tasks,
    refuseRun: false,
    publishing: false,
    turnNo: 0,
    msgNo: 0,
    sessionId,
  };
  const config = { ...L.DEFAULT_CONFIG, sessionId, autoMemory: false, idleCompaction: false };
  const backlog = new L.Backlog(backlogFile, () => sim.clock.now);
  const agent = new SimAgent(sim);
  const schedule = {
    generation: oldHost ? 1 : 2,
    async viewTask(_sessionId, id) {
      const task = sim.tasks[id];
      if (task === undefined) return undefined;
      return {
        id, title: task.title, prompt: task.prompt, target: { kind: "session", sessionId },
        scheduledAt: new Date(task.next ?? sim.clock.now).toISOString(), status: task.next === undefined ? "ended" : "active",
      };
    },
    ...(oldHost ? {} : {
      async runTask(id) {
        sim.runs.push({ id, at: sim.clock.now });
        if (sim.tasks[id] === undefined || sim.refuseRun) return false;
        setTimeout(() => sim.deliver(id), 1); // the host appends it to the session after acknowledging
        return true;
      },
    }),
  };
  const sendText = async (to, text) => {
    if (!sim.net.up) throw dnsError();
    if (sim.net.refuse !== undefined) throw sim.net.refuse();
    sim.sent.push({ to, text, at: sim.clock.now });
  };
  const deps = {
    getAccount: () => ({ configured: true, userId: OWNER }), getContextToken: () => "", pending: new L.PendingRegistry(), backlog,
    schedule: () => schedule, now: () => sim.clock.now, redoDelays: { settle: 30, retry: 60, watch: 1000, ...redo },
  };
  const ctx = { agents: { get: () => agent }, get: () => undefined, on: () => () => {} };
  const bridge = new L.WechatBridge(ctx, config, sendText, deps);
  const quiet = new Proxy({}, { get: () => () => {} });
  bridge.typing = quiet;
  bridge.idleCompact = quiet;
  bridge.installSelection = () => {};
  bridge.ensureTools = () => {};
  bridge.ensureAgent = async () => agent;
  bridge.onboarding = { afterReply: async () => {} };
  let seq = 0;
  Object.assign(sim, {
    bridge, backlog, agent, config, schedule,
    ev(type, data) {
      sim.publishing = true;
      try { bridge.onSessionEvent({ id: sessionId }, { type, data, seq: ++seq, time: sim.clock.now }); } finally { sim.publishing = false; }
    },
    /** The host delivers task `id` to the session (its scheduled time, or schedule.run). */
    deliver(id, at = sim.clock.now) {
      agent.followup({ id: `sched-${++sim.msgNo}`, role: "user", source: { kind: "schedule" }, content: [{ type: "text", text: frame(id, at, sim.tasks[id].prompt) }] });
    },
    /** One long poll's outcome (index.ts onPoll); a build without the hook ignores it. */
    poll(result) { bridge.notePoll?.(result); },
    /** The owner writes on WeChat: the poll that brought it got an answer, so the network works. */
    async ownerSays(text) {
      sim.net.up = true;
      sim.poll("reply");
      await bridge.enqueueMessage(OWNER, text, undefined);
    },
    /** Until the agent and the bridge's worker are idle and the outbound chain has run. */
    async settle(extra = 20) {
      for (let i = 0; i < 300; i += 1) {
        await sleep(10);
        if (!agent.running && bridge.worker === null) break;
      }
      await bridge.sendChain;
      await sleep(extra);
    },
    keptFor: () => backlog.peek(OWNER),
    notes: () => agent.lists.step.map(textOf).concat(agent.turns.flat().filter((t) => /^\[(提醒兜底|补做|收件箱)/.test(t))),
    async close() { await bridge.dispose(); },
  });
  return sim;
}
