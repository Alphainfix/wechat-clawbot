#!/usr/bin/env node
/**
 * Offline checks for replies that feel quick (audit B1, B6, C6): the nudge to
 * say a line first once the person has waited 12 s while the bot works, the
 * slow line when the first step has produced nothing in 45 s, a lone 「停」
 * stopping the round, a big file going on in the background after 15 s, a job's
 * notice reaching the owner, and an idle compaction giving way to a message.
 *
 * No model, no WeChat, no DSH: a real WechatBridge with fakes around it, an
 * agent that runs the turns each check scripts (claim, stream, call tools, wait,
 * reply), and a clock the test moves, so no check waits 12 or 45 seconds.
 *
 *   npm run build && node test/quick-reply.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-quick-"));
process.env.CLAWBOT_STATE_DIR = STATE;
process.on("exit", () => rmSync(STATE, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}
const lib = (p) => join(ROOT, "lib", p);

const { OWNER, sleep, textOf, loadLib } = await import(join(HERE, "fixtures/bridge-sim.mjs"));
const L = await loadLib(join(ROOT, "lib"));
const Q = await import(lib("quick-reply.js"));
const BridgeLib = await import(lib("bridge.js"));
const { InboundRouter } = await import(lib("inbound.js"));
const { IdleCompactor } = await import(lib("idle-compact.js"));
const { registerSendFileTool } = await import(lib("tool.js"));
const prompt = await import(lib("prompt.js"));
const GUEST = "guest@im.wechat";

/** Timers on a clock the test moves; `advance` runs what falls due, in order, timers set meanwhile included. */
function fakeClock(start = Date.UTC(2026, 11, 16, 15, 0, 0)) {
  const timers = [];
  let seq = 0;
  const clock = {
    now: start,
    setTimeout(fn, ms) {
      const timer = { at: clock.now + Math.max(0, ms), fn, seq: ++seq };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const i = timers.indexOf(timer);
      if (i >= 0) timers.splice(i, 1);
    },
    advance(ms) {
      const until = clock.now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const next = timers[0];
        if (next === undefined || next.at > until) break;
        timers.shift();
        clock.now = next.at;
        next.fn();
      }
      clock.now = until;
    },
  };
  clock.watch = { now: () => clock.now, setTimeout: (fn, ms) => clock.setTimeout(fn, ms), clearTimeout: (t) => clock.clearTimeout(t) };
  return clock;
}

/** An agent as the host runs one, turn by turn as the check scripts it; `cancel` stops the turn under way. */
class TurnAgent {
  constructor(h) {
    this.h = h;
    this.id = h.sessionId;
    this.lists = { step: [], turn: [] };
    this.running = false;
    this.idle = Promise.resolve();
    this.plan = [];
    this.turns = [];
    this.cancels = [];
    this.abort = undefined;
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
      replace: (id, message) => { if (h.publishing) throw new Error("inbox change while publishing"); return drop(id, message); },
      remove: (id) => { if (h.publishing) throw new Error("inbox change while publishing"); return drop(id); },
    };
  }
  get status() { return this.running ? "running" : "idle"; }
  insert(list, message) {
    this.lists[list].push(message);
    this.h.emit("agent/inbox/inserted", { message, agent: this });
  }
  /** Rides with the next step; refused while an event is being published, as the host's session refuses an append then. */
  inject(message) {
    if (this.h.publishing) throw new Error("session append cannot reenter while another append is being published");
    this.insert("step", message);
  }
  steer(message) { this.insert("step", message); this.wake(); }
  followup(message) { this.insert("turn", message); this.wake(); }
  cancel(cause, options = {}) {
    this.cancels.push({ cause, options });
    if (!options.keepInbox) { this.lists.step.length = 0; this.lists.turn.length = 0; }
    this.abort?.abort(cause);
  }
  wake() {
    if (this.running) return;
    this.running = true;
    this.idle = (async () => {
      try {
        await sleep(0);
        // As the host's driver does: an aborted turn ends the run, whatever waits in the inbox (a stop keeps it unwoken).
        while (this.lists.turn.length > 0) if ((await this.turn()) === "aborted") break;
      } finally {
        this.running = false;
      }
    })();
  }
  async whenIdle() { let a; do await (a = this.idle); while (a !== this.idle); }
  async turn() {
    const h = this.h;
    const n = ++h.turnNo;
    let step = 0;
    const abort = new AbortController();
    this.abort = abort;
    h.ev("turn/start", { turn: n });
    const read = [];
    this.turns.push(read);
    const t = {
      signal: abort.signal,
      /** A step starts: it takes the turn's message (first step) and whatever waits for the next step. */
      claim: () => {
        const claimed = step === 0 ? [...this.lists.turn.splice(0, 1), ...this.lists.step.splice(0)] : this.lists.step.splice(0);
        for (const message of claimed) h.emit("agent/inbox/claimed", { message, agent: this, turn: n });
        step += 1;
        h.ev("step/start", { turn: n, step });
        for (const message of claimed) h.ev("user/message", message);
        const texts = claimed.map(textOf);
        read.push(...texts);
        return texts;
      },
      stream: (type, text = "嗯") => h.emit("agent/assistant-stream", { agent: this, frame: { type: "chunk", chunk: { type, index: 0, text } } }),
      tool: (name = "bash") => h.ev("tool/call", { name, callId: `call-${++h.callNo}` }),
      endStep: () => h.ev("assistant/message", { usage: { totalTokens: 1000 } }),
      say: (text, to = OWNER) => h.bridge.sendTextTo(to, text),
      /** Waits until the check releases it, or the turn is stopped. */
      hold: () => new Promise((resolve, reject) => {
        h.gates.push(resolve);
        abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    };
    let reason = { kind: "completed" };
    try {
      await (this.plan.shift() ?? ((tt) => { tt.claim(); }))(t);
    } catch (err) {
      reason = abort.signal.aborted ? { kind: "aborted" } : { kind: "error", message: String(err) };
    }
    if (abort.signal.aborted) reason = { kind: "aborted" };
    this.abort = undefined;
    h.ev("turn/end", { turn: n, reason });
    return reason.kind;
  }
}

let files = 0;
function makeHarness() {
  const clock = fakeClock();
  const listeners = new Map();
  const sessionId = "quick-wechat";
  const h = { clock, sent: [], publishing: false, turnNo: 0, callNo: 0, msgNo: 0, sessionId, gates: [], activity: 0, failSend: undefined, services: {} };
  h.emit = (name, payload) => { for (const fn of [...(listeners.get(name) ?? [])]) fn(payload); };
  const ctx = {
    agents: { get: () => h.agent },
    get: (name) => h.services[name],
    on: (name, fn) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
      return () => { const l = listeners.get(name) ?? []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
    },
  };
  const backlog = new L.Backlog(join(STATE, `quick-${++files}.json`), () => clock.now);
  const config = { ...L.DEFAULT_CONFIG, sessionId, autoMemory: false, idleCompaction: false };
  const sendText = async (to, text) => {
    if (h.failSend !== undefined) throw h.failSend();
    h.sent.push({ to, text, at: clock.now });
  };
  const pending = new L.PendingRegistry();
  const deps = {
    getAccount: () => ({ configured: true, userId: OWNER }), getContextToken: () => "", pending, backlog,
    now: () => clock.now, quick: { clock: clock.watch },
  };
  h.agent = new TurnAgent(h);
  const bridge = new L.WechatBridge(ctx, config, sendText, deps);
  bridge.typing = new Proxy({}, { get: () => () => {} });
  bridge.idleCompact = { noteActivity: () => { h.activity += 1; }, noteIdle: () => {}, dispose: () => {} };
  bridge.installSelection = () => {};
  bridge.ensureTools = () => {};
  bridge.ensureAgent = async () => h.agent;
  bridge.onboarding = { afterReply: async () => {} };
  let seq = 0;
  Object.assign(h, {
    bridge, backlog, pending, config, listeners,
    ev(type, data) {
      h.publishing = true;
      try { bridge.onSessionEvent({ id: sessionId }, { type, data, seq: ++seq, time: clock.now }); } finally { h.publishing = false; }
    },
    says: (text, from = OWNER) => bridge.enqueueMessage(from, text, undefined),
    release() { for (const gate of h.gates.splice(0)) gate(); },
    async until(cond) {
      for (let i = 0; i < 400; i += 1) {
        if (cond()) return true;
        await sleep(2);
      }
      return cond();
    },
    async settle() {
      for (let i = 0; i < 300; i += 1) {
        await sleep(3);
        if (!h.agent.running && bridge.worker === null) break;
      }
      await bridge.sendChain;
      await sleep(5);
    },
    texts: () => h.sent.map((s) => s.text),
    count: (text) => h.sent.filter((s) => s.text === text).length,
    inboxTexts: () => [...h.agent.lists.step, ...h.agent.lists.turn].map(textOf),
    remind(text = "[SCHEDULE REMINDER]\nreminder_prompt_json: \"喝水\"") {
      h.agent.followup({ id: `sched-${++h.msgNo}`, role: "user", source: { kind: "schedule" }, content: [{ type: "text", text }] });
    },
    close: () => bridge.dispose(),
  });
  return h;
}

// ------------------------------------------------------------- stop words (C6)
{
  const yes = ["停", "停！", " 停下 ", "停下来", "别做了", "停停停", "算了吧", "STOP", "stop.", "先停一下", "不用查了", "停吧", "取消", "别弄了啊"];
  const no = ["停了", "不用了", "停车场在哪", "我想停一下再说", "别做了，改成明天", "好的", "", "   ", null, undefined, "停".repeat(20)];
  const wrongYes = yes.filter((w) => !Q.isStopWord(w));
  const wrongNo = no.filter((w) => Q.isStopWord(w));
  check("C6: a lone 停 and its plain variants are stop words (punctuation, spaces and a closing 吧/啊 allowed)", wrongYes.length === 0, JSON.stringify(wrongYes));
  check("C6: 停了, 不用了, a sentence with 停 in it, or anything longer are not", wrongNo.length === 0, JSON.stringify(wrongNo));
}

// ------------------------------------------------------- the watch on its own (B1, C6)
{
  const make = (opts = {}) => {
    const clock = fakeClock(0);
    const log = { nudges: 0, withdrawn: [], slow: [] };
    const watch = new Q.RoundWatch({
      clock: clock.watch,
      nudge: () => { log.nudges += 1; return `note-${log.nudges}`; },
      withdraw: (id) => log.withdrawn.push(id),
      slowLine: (to) => log.slow.push({ to, at: clock.now }),
      ...opts,
    });
    return { clock, watch, log };
  };
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    clock.advance(5_000);
    watch.toolCall(false);
    clock.advance(6_999);
    const before = log.nudges;
    clock.advance(1);
    const at12 = log.nudges;
    watch.toolCall(false);
    clock.advance(30_000);
    check("B1: working and still silent 12 s after the message: one nudge, not before, never twice", before === 0 && at12 === 1 && log.nudges === 1,
      JSON.stringify({ before, at12, total: log.nudges }));
  }
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    watch.toolCall(false);
    clock.advance(8_000);
    watch.replied("u");
    clock.advance(30_000);
    check("B1: a reply before 12 s means no nudge", log.nudges === 0);
  }
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    clock.advance(20_000);
    const thinking = log.nudges;
    watch.toolCall(false);
    clock.advance(0);
    check("B1: no nudge while the bot has called nothing yet; the first tool call after 12 s brings it", thinking === 0 && log.nudges === 1,
      JSON.stringify({ thinking, after: log.nudges }));
    watch.toolCall(true);
    clock.advance(0);
    check("B1: a reply after the nudge takes the unread note back", log.withdrawn.join() === "note-1", log.withdrawn.join());
  }
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    watch.toolCall(false);
    clock.advance(12_000);
    watch.end();
    clock.advance(0);
    check("B1: a nudge nobody read is taken back when the round ends", log.nudges === 1 && log.withdrawn.join() === "note-1", log.withdrawn.join());
  }
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    clock.advance(44_999);
    const early = log.slow.length;
    clock.advance(1);
    clock.advance(120_000);
    check("C6: the first step silent for 45 s: the slow line once, to the one waiting", early === 0 && log.slow.length === 1 && log.slow[0].to === "u" && log.slow[0].at === 45_000,
      JSON.stringify(log.slow));
  }
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    clock.advance(10_000);
    watch.produced();
    clock.advance(120_000);
    check("C6: no slow line once the model has produced something", log.slow.length === 0);
  }
  {
    const { clock, watch, log } = make();
    watch.begin(undefined, 0);
    watch.toolCall(false);
    clock.advance(120_000);
    check("B1/C6: a round nobody waits in (a reminder, a 「任务」, the pet) gets neither", log.slow.length === 0 && log.nudges === 0);
    watch.join("u", clock.now);
    clock.advance(11_999);
    watch.toolCall(false);
    clock.advance(0);
    const early = log.nudges;
    clock.advance(1);
    check("B1: the owner writing into it makes it wait for them; the nudge counts from their message", early === 0 && log.nudges === 1,
      JSON.stringify({ early, nudges: log.nudges }));
  }
  {
    const { clock, watch, log } = make();
    watch.begin(undefined, 0);
    clock.advance(30_000);
    watch.join("u", 30_000);
    clock.advance(44_999);
    const early = log.slow.length;
    clock.advance(1);
    check("C6: joined at 30 s, the slow line comes 45 s after their message", early === 0 && log.slow.length === 1 && log.slow[0].at === 75_000, JSON.stringify(log.slow));
  }
  {
    const { clock, watch, log } = make();
    // The message waited 40 s for someone else's turn before its own round began.
    clock.advance(40_000);
    watch.begin("u", 0);
    watch.toolCall(false);
    clock.advance(0);
    const nudged = log.nudges;
    clock.advance(44_999);
    const early = log.slow.length;
    watch.restarted();
    clock.advance(1);
    check("B1/C6: after a wait in the queue the nudge is due at once, but the slow line counts from the round's own start",
      nudged === 1 && early === 0 && log.slow.length === 1 && log.slow[0].at === 85_000, JSON.stringify({ nudged, slow: log.slow }));
  }
  {
    const { clock, watch, log } = make();
    watch.begin("u", 0);
    clock.advance(5_000);
    watch.produced();
    clock.advance(1_000);
    watch.restarted();
    clock.advance(38_999);
    const early = log.slow.length;
    clock.advance(1);
    watch.restarted();
    clock.advance(120_000);
    check("C6: a restarted turn must produce again, still 45 s from the start, and the line stays once a round",
      early === 0 && log.slow.length === 1 && log.slow[0].at === 45_000, JSON.stringify(log.slow));
  }
}

// ------------------------------------------------------------- the bridge (B1, C6)
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.stream("text-delta", ""); t.stream("reasoning-delta"); await t.hold(); t.stream("text-delta"); await t.say("明天晴，27 度左右"); });
  await h.says("明天天气怎么样");
  await h.until(() => h.gates.length === 1);
  h.clock.advance(44_000);
  await sleep(5);
  const early = h.count(Q.SLOW_LINE);
  h.clock.advance(1_000);
  await h.until(() => h.count(Q.SLOW_LINE) === 1);
  const budget = h.bridge.turnMessageCount;
  h.clock.advance(120_000);
  h.release();
  await h.settle();
  check("C6: a first step that only thinks (or streams an empty delta) for 45 s: the plugin says the slow line once, outside the turn's 10-message budget",
    early === 0 && h.count(Q.SLOW_LINE) === 1 && budget === 0 && h.texts().at(-1) === "明天晴，27 度左右", JSON.stringify({ early, budget, sent: h.texts() }));
  await h.close();
}
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.stream("text-delta"); await t.hold(); await t.say("好"); });
  await h.says("在吗");
  await h.until(() => h.gates.length === 1);
  h.clock.advance(120_000);
  h.release();
  await h.settle();
  check("C6: no slow line once the first step streams text", h.count(Q.SLOW_LINE) === 0, JSON.stringify(h.texts()));
  await h.close();
}
{
  const h = makeHarness();
  let second;
  h.agent.plan.push(async (t) => {
    t.claim();
    t.tool("web_search");
    await t.hold();
    second = t.claim();
    await t.say("在查明天的车次，稍等");
    await t.say("有，9 点那班还有票");
  });
  await h.says("明天去上海的车还有票吗");
  await h.until(() => h.gates.length === 1);
  h.clock.advance(11_999);
  const early = h.inboxTexts().some((t) => t.startsWith("[先回一句]"));
  h.clock.advance(1);
  const injected = h.inboxTexts().some((t) => t.startsWith("[先回一句]"));
  h.release();
  await h.settle();
  check("B1: silent 12 s after the message while a tool runs: the next step reads the nudge (not before 12 s)",
    !early && injected && second?.some((t) => t === Q.NUDGE_NOTE) && h.texts()[0] === "在查明天的车次，稍等", JSON.stringify({ early, injected, second, sent: h.texts() }));
  await h.close();
}
{
  const h = makeHarness();
  let second;
  h.agent.plan.push(async (t) => {
    t.claim();
    t.tool();
    await t.hold();
    await t.say("在整理，马上好");
    h.clock.advance(0);
    second = t.claim();
  });
  await h.says("把照片整理一下");
  await h.until(() => h.gates.length === 1);
  h.clock.advance(12_000);
  const injected = h.inboxTexts().some((t) => t.startsWith("[先回一句]"));
  h.release();
  await h.settle();
  check("B1: a reply that gets there before the next step takes the nudge back unread", injected && second !== undefined && second.length === 0,
    JSON.stringify({ injected, second }));
  await h.close();
}
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.say("好，我看一下"); t.tool(); t.tool(); await t.hold(); });
  await h.says("帮我看看日程");
  await h.until(() => h.gates.length === 1);
  h.clock.advance(60_000);
  const nudged = h.inboxTexts().some((t) => t.startsWith("[先回一句]"));
  h.release();
  await h.settle();
  check("B1: no nudge when the bot already said its line", !nudged && h.count(Q.SLOW_LINE) === 0, JSON.stringify(h.inboxTexts()));
  await h.close();
}
{
  // A reminder's round: nobody waits, until the owner writes into it.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.hold(); t.claim(); await t.say("该喝水啦"); });
  h.remind();
  await h.until(() => h.gates.length === 1);
  h.clock.advance(120_000);
  await sleep(5);
  const quiet = h.count(Q.SLOW_LINE) === 0 && !h.inboxTexts().some((t) => t.startsWith("[先回一句]"));
  await h.says("顺便帮我查下快递");
  h.clock.advance(44_999);
  await sleep(5);
  const early = h.count(Q.SLOW_LINE);
  h.clock.advance(1);
  await h.until(() => h.count(Q.SLOW_LINE) === 1);
  h.release();
  await h.settle();
  check("C6: a reminder's round says nothing of its own; the owner writing into it gets the slow line 45 s after their message",
    quiet && early === 0 && h.count(Q.SLOW_LINE) === 1, JSON.stringify({ quiet, early, sent: h.texts() }));
  await h.close();
}

// -------------------------------------------------------------------- 停 (C6)
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); await t.say("这句不该发出去"); });
  await h.says("帮我把照片都整理一下");
  await h.until(() => h.gates.length === 1);
  await h.says("顺便把视频也整理了");
  const steered = h.agent.lists.step.length;
  const stopped = h.bridge.stopRound(OWNER);
  await h.settle();
  h.clock.advance(120_000);
  await sleep(5);
  const cancel = h.agent.cancels[0];
  check("C6: 「停」 stops the owner's round like the web UI's stop, and drops what they wrote after it",
    stopped === true && cancel?.cause?.kind === "user" && cancel.options.keepInbox === true && steered === 1 && h.agent.lists.step.length === 0
      && h.agent.turns.length === 1, JSON.stringify({ stopped, cancel, steered, left: h.inboxTexts(), turns: h.agent.turns.length }));
  check("C6: the owner hears 「好，停下了。」, nothing the stopped round had left, and no slow line after it",
    h.texts().join("|") === Q.STOPPED_LINE, JSON.stringify(h.texts()));
  h.agent.plan.push(async (t) => { t.claim(); await t.say("下午三点"); });
  await h.says("现在几点");
  await h.settle();
  const read = h.agent.turns.at(-1)?.join("\n") ?? "";
  check("C6: their next message tells the bot the round before was stopped", read.includes("现在几点") && read.includes(Q.STOPPED_NOTE), read.slice(0, 300));
  await h.close();
}
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.hold(); await t.say("好"); });
  await h.says("帮我查一下");
  await h.until(() => h.gates.length === 1);
  const byGuest = h.bridge.stopRound(GUEST);
  h.release();
  await h.settle();
  const idle = h.bridge.stopRound(OWNER);
  await h.settle();
  check("C6: someone else's 「停」 cannot stop the owner's round, and with nothing running 「停」 is just a message",
    byGuest === false && idle === false && h.agent.cancels.length === 0 && h.count(Q.STOPPED_LINE) === 0, JSON.stringify({ byGuest, idle, sent: h.texts() }));
  await h.close();
}
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.hold(); await t.say("在呢", GUEST); });
  await h.says("你好", GUEST);
  await h.until(() => h.gates.length === 1);
  await h.says("帮我查一下天气");
  const queued = h.bridge.queue.length;
  const byOwner = h.bridge.stopRound(OWNER);
  h.release();
  await h.settle();
  check("C6: during someone else's round the owner's 「停」 drops only the owner's waiting message, and stops nothing of theirs",
    queued === 1 && byOwner === true && h.bridge.queue.length === 0 && h.agent.cancels.length === 0 && h.agent.turns.length === 1
      && h.sent.some((s) => s.to === OWNER && s.text === Q.STOPPED_LINE) && h.sent.some((s) => s.to === GUEST && s.text === "在呢"),
    JSON.stringify({ queued, byOwner, turns: h.agent.turns.length, sent: h.sent }));
  h.agent.plan.push(async (t) => { t.claim(); await t.say("晴"); });
  await h.says("明天天气呢");
  await h.settle();
  const read = h.agent.turns.at(-1)?.join("\n") ?? "";
  check("C6: …and their next message tells the bot that what they had sent before was withdrawn, not that a round stopped",
    read.includes(Q.STOPPED_QUEUED_NOTE) && !read.includes(Q.STOPPED_NOTE), read.slice(0, 300));
  const own = makeHarness();
  own.agent.plan.push(async (t) => { t.claim(); await t.hold(); });
  await own.says("讲个笑话", GUEST);
  await own.until(() => own.gates.length === 1);
  const byThem = own.bridge.stopRound(GUEST);
  await own.settle();
  check("C6: someone else stops their own round", byThem === true && own.agent.cancels.length === 1
    && own.sent.some((s) => s.to === GUEST && s.text === Q.STOPPED_LINE), JSON.stringify(own.sent));
  await h.close();
  await own.close();
}
{
  // G4 review: a 「停」 that took back a photo still downloading (inbound.ts handleAtOnce): nothing reached the bridge, nothing
  // runs, and still the stop answers for what it took back, and the bot hears with their next message.
  const h = makeHarness();
  const nothing = h.bridge.stopRound(OWNER, 0);
  const taken = h.bridge.stopRound(OWNER, 1);
  await h.settle();
  h.agent.plan.push(async (t) => { t.claim(); await t.say("好的"); });
  await h.says("明天几点开会");
  await h.settle();
  const read = h.agent.turns.at(-1)?.join("\n") ?? "";
  check("G4: stopRound with messages the router took back answers 「好，停下了。」 though nothing reached it, and the next message carries the note",
    nothing === false && taken === true && h.count(Q.STOPPED_LINE) === 1 && h.agent.cancels.length === 0 && read.includes(Q.STOPPED_QUEUED_NOTE),
    JSON.stringify({ nothing, taken, sent: h.texts(), read: read.slice(0, 200) }));
  await h.close();
}
{
  // G3 review: a reminder the stopped round had not answered still reaches the owner, as it was set.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.hold(); await t.say("该喝水啦"); });
  h.remind();
  await h.until(() => h.gates.length === 1);
  const stopped = h.bridge.stopRound(OWNER);
  await h.settle();
  const texts = h.texts();
  check("C6: the owner's 「停」 stops a reminder's round too, and the reminder still reaches them as it was set (not the stopped round's reply)",
    stopped === true && h.agent.cancels.length === 1 && !texts.includes("该喝水啦") && texts[0] === Q.STOPPED_LINE
      && texts.some((x) => x.includes("提醒：喝水") && x.includes("你叫停了")), JSON.stringify(texts));
  await h.close();
}
{
  // G3 review: a 「任务」 round the owner talked into, answered, then stopped: the task gets its one line (补做).
  const h = makeHarness();
  const task = "[SCHEDULE REMINDER]\nreminder_prompt_json: \"任务：整理今天的待办，有要紧的告诉我\"";
  h.agent.plan.push(async (t) => {
    t.claim();
    t.tool();
    await t.hold();
    t.claim();
    await t.say("三点开会", h.bridge.activeSender);
    t.tool();
    await t.hold();
  });
  h.remind(task);
  await h.until(() => h.gates.length === 1);
  await h.says("下午几点开会？");
  h.release();
  await h.until(() => h.gates.length === 1 && h.sent.length === 1);
  h.bridge.stopRound(OWNER);
  await h.settle();
  const line = h.texts().find((x) => x.includes("整理今天的待办")) ?? "";
  check("C6: a 「任务」 round stopped after the bot answered the owner's question: the task's one line still comes (没做完：你叫停了…补做)",
    h.texts().includes(Q.STOPPED_LINE) && /没做完：你叫停了/.test(line) && /补做/.test(line) && !/任务：/.test(line), JSON.stringify(h.texts()));
  await h.close();
}
{
  // G3 review: the owner's background job finishing during someone else's round never reaches that round.
  const h = makeHarness();
  const notice = { id: "job-g", role: "user", source: { kind: "tool-jobs" }, content: [{ type: "text", text: "background job bash-1234abcd (bash: sleep 3) finished [status: exited 0]. Output:\nG3-OWNER-SECRET-MAIL" }] };
  let secondStep;
  h.agent.plan.push(async (t) => { t.claim(); t.tool("send_wechat_text"); await t.hold(); secondStep = t.claim(); await t.say("你好呀", h.bridge.activeSender); });
  h.agent.plan.push(async (t) => { t.claim(); await t.say("邮件看完了", h.bridge.activeSender); });
  await h.says("在吗", GUEST);
  await h.until(() => h.gates.length === 1);
  h.agent.inject(notice);
  const inboxDuring = h.inboxTexts().join("\n");
  h.release();
  await h.settle();
  await h.until(() => h.agent.turns.length === 2 && h.sent.length >= 2);
  await h.settle();
  const toGuest = h.sent.filter((x) => x.to === GUEST).map((x) => x.text);
  const toOwner = h.sent.filter((x) => x.to === OWNER).map((x) => x.text);
  check("G3: the owner's job notice that comes during someone else's round is taken out before that round's next step reads it",
    !inboxDuring.includes("G3-OWNER-SECRET") && Array.isArray(secondStep) && !secondStep.join("\n").includes("G3-OWNER-SECRET")
      && !(h.agent.turns[0] ?? []).join("\n").includes("G3-OWNER-SECRET"), JSON.stringify({ inboxDuring, secondStep }));
  check("G3: …it goes in once that round is over, a turn of its own for the owner, and its answer reaches the owner only",
    (h.agent.turns[1] ?? []).join("\n").includes("G3-OWNER-SECRET") && toOwner.includes("邮件看完了") && toGuest.join() === "你好呀",
    JSON.stringify({ turns: h.agent.turns, sent: h.sent }));
  await h.close();
}
{
  // G3 review: 「停」 reaches what the round handed on: its background jobs are killed and their notices dropped;
  // what goes on (a dispatched task, a relay, a file still uploading) is said in the same line.
  const h = makeHarness();
  const T = await import(lib("tasks.js"));
  const kills = [];
  const waits = [];
  const jobs = [];
  h.services.jobs = {
    list: () => jobs,
    kill: (id, caller, reason) => { kills.push({ id, caller, reason }); return "requested"; },
    wait: (id) => { waits.push(id); return new Promise(() => {}); },
  };
  h.agent.plan.push(async (t) => {
    t.claim();
    const now = Date.now();
    jobs.push({ id: "bash-old", owner: h.sessionId, status: "running", startedAt: now - 3_600_000, label: "older" });
    jobs.push({ id: "bash-bg", owner: h.sessionId, status: "running", startedAt: now, label: "sleep 6" });
    jobs.push({ id: "bash-done", owner: h.sessionId, status: "exited", startedAt: now, label: "echo" });
    jobs.push({ id: "bash-other", owner: "someone-else", status: "running", startedAt: now, label: "theirs" });
    const table = T.taskTable();
    table.put({ id: table.nextId(), title: "任务 #1：整理照片", computer: "mac", cwd: "/tmp", sessionId: "task-1", status: "running", createdAt: now, updatedAt: now });
    t.tool("send_to_dsh_session");
    h.bridge.noteUpload(OWNER, "/tmp/report.pdf", new Promise(() => {}));
    t.tool();
    await t.hold();
  });
  await h.says("整理照片，派个活，再把报告发我");
  await h.until(() => h.gates.length === 1);
  // A notice the host had put in before the stop (bash-done), and the host returning the stopped step's claim.
  h.agent.inject({ id: "job-done", role: "user", source: { kind: "tool-jobs" }, content: [{ type: "text", text: "background job bash-done (bash: echo) finished [status: exited 0]. No new output." }] });
  h.bridge.stopRound(OWNER);
  await h.settle();
  h.agent.followup({ id: "job-bg", role: "user", source: { kind: "tool-jobs" }, content: [{ type: "text", text: "background job bash-bg (bash: sleep 6) finished [status: killed]. No new output." }] });
  await h.settle();
  const line = h.texts()[0] ?? "";
  check("G3: 「停」 kills the background jobs the round started (only its own, only this round's) and waits on them, so no notice is sent",
    kills.map((k) => k.id).join() === "bash-bg" && kills[0]?.caller === h.sessionId && waits.join() === "bash-bg", JSON.stringify({ kills, waits }));
  check("G3: …and notices of that round's jobs never reach the bot, whether already waiting or coming later",
    !h.inboxTexts().some((x) => x.includes("background job")) && h.agent.turns.length === 1, JSON.stringify({ inbox: h.inboxTexts(), turns: h.agent.turns.length }));
  check("G3: the stop line says what goes on: the dispatched task, the relay, the file still uploading",
    line.startsWith(Q.STOPPED_LINE) && /#1 还在做/.test(line) && /转给别的会话/.test(line) && /「report\.pdf」已经在传/.test(line) && h.count(line) === 1, line);
  h.agent.plan.push(async (t) => { t.claim(); await t.say("好", h.bridge.activeSender); });
  await h.says("算了不用管了，现在几点");
  await h.settle();
  const read = h.agent.turns.at(-1)?.join("\n") ?? "";
  check("G3: …and the bot hears it with the next message (cancel_task for the task)", read.includes("[停下]") && /#1 还在做/.test(read) && /cancel_task/.test(read), read.slice(0, 400));
  await h.close();
}
{
  // G3 review: two 「停」 in a row: one 「好，停下了。」, the second is no message. GC review: the round is already
  // over at the second, as on a real host (WeChat brings each 「停」 of a double tap on its own), and it still
  // gets no line: within STOP_BURST_MS of the stop it is the same stop. G3 recheck: a lone 「停」 after that, with
  // nothing running, is told so in one short line, once; another is swallowed.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); });
  await h.says("帮我查一下");
  await h.until(() => h.gates.length === 1);
  const first = h.bridge.stopRound(OWNER);
  await h.settle();
  const over = !h.agent.running && h.bridge.worker === null;
  h.clock.advance(150);
  const second = h.bridge.stopRound(OWNER);
  await h.settle();
  check("G3: 「停」 twice, 150 ms apart, the round over at the second: the second is no message and no second line (no turn)",
    first === true && second === true && over && h.texts().join("|") === Q.STOPPED_LINE && h.agent.turns.length === 1 && h.bridge.queue.length === 0,
    JSON.stringify({ first, second, over, sent: h.texts(), turns: h.agent.turns.length }));
  h.clock.advance(Q.STOP_BURST_MS - 151);
  const tapped = h.bridge.stopRound(OWNER);
  await h.settle();
  check("GC review: …nor one more just under STOP_BURST_MS after the stop: still the same stop",
    tapped === true && h.texts().join("|") === Q.STOPPED_LINE, JSON.stringify({ tapped, sent: h.texts() }));
  h.clock.advance(1);
  const third = h.bridge.stopRound(OWNER);
  await h.settle();
  const fourth = h.bridge.stopRound(OWNER);
  await h.settle();
  check("G3 recheck: …from STOP_BURST_MS on, with nothing running, a lone 「停」 gets 「现在没有在做的事。」, once: the next is swallowed in silence",
    third === true && fourth === true && h.count(Q.NOTHING_RUNNING_LINE) === 1 && h.texts().join("|") === `${Q.STOPPED_LINE}|${Q.NOTHING_RUNNING_LINE}`
      && h.agent.cancels.length === 1 && h.agent.turns.length === 1, JSON.stringify({ third, fourth, sent: h.texts(), cancels: h.agent.cancels.length }));
  h.clock.advance(Q.STOP_NOTE_TTL_MS + 1000);
  const late = h.bridge.stopRound(OWNER);
  h.agent.plan.push(async (t) => { t.claim(); await t.say("好", h.bridge.activeSender); });
  await h.says("现在几点");
  await h.settle();
  check("G3: after 10 minutes the note is stale: a lone 「停」 with nothing running is a message again, and the next one carries no 「[停下]」",
    late === false && !(h.agent.turns.at(-1) ?? []).join("\n").includes("[停下]"), JSON.stringify(h.agent.turns.at(-1)));
  await h.close();
}
{
  // GC review: the owner's message waits behind someone else's round. 「停」 twice in one batch: the first takes
  // it back (nothing was running for them, so that stop is over at once), the second is the same stop, not
  // 「现在没有在做的事。」. Later, while the bot still answers that someone else, a lone 「停」 is not told so either
  // (something is under way, only not theirs); once that round is over, it is, once.
  const h = makeHarness();
  const toOwner = () => h.sent.filter((s) => s.to === OWNER).map((s) => s.text);
  h.agent.plan.push(async (t) => { t.claim(); await t.hold(); await t.say("在呢", GUEST); });
  await h.says("你好", GUEST);
  await h.until(() => h.gates.length === 1);
  await h.says("帮我查一下天气");
  const queued = h.bridge.queue.length;
  const one = h.bridge.stopRound(OWNER);
  h.clock.advance(120);
  const two = h.bridge.stopRound(OWNER);
  await sleep(20);
  check("GC review: the owner's message waiting behind someone else's round, two 「停」 in one batch: one 「好，停下了。」, nothing more",
    queued === 1 && one === true && two === true && toOwner().join("|") === Q.STOPPED_LINE && h.bridge.queue.length === 0 && h.agent.cancels.length === 0,
    JSON.stringify({ queued, one, two, sent: h.sent, cancels: h.agent.cancels.length }));
  h.clock.advance(Q.STOP_BURST_MS);
  const during = h.bridge.stopRound(OWNER);
  await sleep(20);
  check("GC review: …a lone 「停」 later, while the bot still answers someone else: not 「现在没有在做的事。」, and stops nothing of theirs",
    during === true && h.agent.running && toOwner().join("|") === Q.STOPPED_LINE && h.agent.cancels.length === 0,
    JSON.stringify({ during, running: h.agent.running, sent: h.sent }));
  h.release();
  await h.settle();
  const after = h.bridge.stopRound(OWNER);
  await h.settle();
  check("GC review: …once that round is over, a lone 「停」 gets 「现在没有在做的事。」, once; the guest got their answer",
    after === true && toOwner().join("|") === `${Q.STOPPED_LINE}|${Q.NOTHING_RUNNING_LINE}` && h.sent.some((s) => s.to === GUEST && s.text === "在呢")
      && h.agent.turns.length === 1, JSON.stringify({ after, sent: h.sent, turns: h.agent.turns.length }));
  await h.close();
}
{
  // G3 recheck: two 「停」 in one WeChat batch, the second while the round is still ending: one answer, one cancel.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); await t.say("这句不该发出去"); });
  await h.says("帮我把照片都整理一下");
  await h.until(() => h.gates.length === 1);
  const router = new InboundRouter({
    config: { allowFrom: [] },
    account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: h.bridge,
    pending: h.pending,
    sendText: async () => {},
  });
  // As the monitor hands a batch over: one message after the other, each awaited.
  await router.handle({ from_user_id: OWNER, message_id: 901, item_list: [{ type: 1, text_item: { text: "停" } }] });
  const stillRunning = h.agent.running;
  await router.handle({ from_user_id: OWNER, message_id: 902, item_list: [{ type: 1, text_item: { text: "停！" } }] });
  await h.settle();
  check("G3 recheck: two 「停」 in one batch, the round still ending at the second: one 「好，停下了。」, one cancel, nothing more",
    stillRunning === true && h.texts().join("|") === Q.STOPPED_LINE && h.agent.cancels.length === 1 && h.agent.turns.length === 1 && h.bridge.queue.length === 0,
    JSON.stringify({ stillRunning, sent: h.texts(), cancels: h.agent.cancels.length, turns: h.agent.turns.length }));
  // Direct calls too, back to back, as the stop words of one batch reach stopRound.
  const d = makeHarness();
  d.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); });
  await d.says("帮我查一下");
  await d.until(() => d.gates.length === 1);
  const one = d.bridge.stopRound(OWNER);
  const two = d.bridge.stopRound(OWNER);
  await d.settle();
  check("G3 recheck: …and back to back: the second is swallowed while the first is still stopping (the stopped turn's number)",
    one === true && two === true && d.count(Q.STOPPED_LINE) === 1 && d.count(Q.NOTHING_RUNNING_LINE) === 0 && d.agent.cancels.length === 1,
    JSON.stringify({ sent: d.texts(), cancels: d.agent.cancels.length }));
  await h.close();
  await d.close();
}
{
  // G3 recheck: a 「停」 whose cancel failed did not stop anything: the next 「停」 tries again.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); });
  await h.says("帮我查一下");
  await h.until(() => h.gates.length === 1);
  const cancel = h.agent.cancel.bind(h.agent);
  let refused = 0;
  h.agent.cancel = (...args) => { if (refused++ === 0) throw new Error("cannot cancel now"); return cancel(...args); };
  h.bridge.stopRound(OWNER);
  const again = h.bridge.stopRound(OWNER);
  await h.settle();
  check("G3 recheck: a stop whose cancel threw is not taken for one under way: the next 「停」 cancels the round",
    again === true && refused === 2 && h.agent.cancels.length === 1 && !h.agent.running, JSON.stringify({ refused, cancels: h.agent.cancels.length, sent: h.texts() }));
  await h.close();
}
{
  // G3 recheck: the note the bot reads keeps a file name as written ($& and $` are not replacement patterns).
  const name = "a$&b$`c$'d.pdf";
  const note = Q.stoppedNote({ tasks: [], relayed: false, files: [name], jobsLeft: 0 });
  check("G3 recheck: stoppedNote keeps a file name with $&, $` and $' as it is",
    note.includes(`「${name}」已经在传了`) && note.includes(`插件也回了他「${Q.STOPPED_LINE}`) && !note.includes("插件也回了他「好，停下了」」"),
    note);
}
{
  // Client tests B1: a message the session never took (it would not open) is not lost in silence.
  const h = makeHarness();
  let opens = 0;
  h.bridge.ensureAgent = async () => { opens += 1; throw new Error('SessionAlreadyOwnedError: session "quick-wechat" is already owned by an active write handle'); };
  await h.says("你好");
  await h.settle();
  check("client tests B1: the session would not open: they hear 「刚才那条没接上，请再发一次。」 once, and nothing reached the bot",
    opens === 1 && h.texts().join("|") === BridgeLib.TURN_LOST_LINE && h.agent.turns.length === 0, JSON.stringify({ opens, sent: h.texts() }));
  // The session opens again: the next message is answered as usual, with no such line.
  h.bridge.ensureAgent = async () => h.agent;
  h.agent.plan.push(async (t) => { t.claim(); await t.say("在"); });
  await h.says("在吗");
  await h.settle();
  check("client tests B1: …the next message, with the session back, is answered as usual",
    h.texts().join("|") === `${BridgeLib.TURN_LOST_LINE}|在` && h.agent.turns.length === 1, JSON.stringify(h.texts()));
  await h.close();
  // A turn that failed after the message reached the bot answers (or fails) on its own: no such line.
  const late = makeHarness();
  late.agent.plan.push(async (t) => { t.claim(); await t.say("好的"); });
  const idle = late.agent.whenIdle.bind(late.agent);
  let first = true;
  late.agent.whenIdle = async () => { await idle(); if (first) { first = false; throw new Error("host went away mid-turn"); } };
  await late.says("帮我看看");
  await late.settle();
  check("client tests B1: a failure after the message reached the bot adds no 「没接上」 line",
    late.texts().join("|") === "好的" && late.count(BridgeLib.TURN_LOST_LINE) === 0, JSON.stringify(late.texts()));
  await late.close();
}
{
  // GC review: 「停」 while the session is still opening for their message takes that message back: it never
  // reaches the bot (it was answered all the same, and 「停」 went to the bot as a message), and their next one
  // carries the note that what they sent before was withdrawn.
  const h = makeHarness();
  let open;
  let opened = false;
  h.bridge.ctx.agents.get = () => (opened ? h.agent : undefined);
  h.bridge.ensureAgent = () => new Promise((resolve, reject) => { open = { resolve, reject }; });
  h.agent.plan.push(async (t) => { t.claim(); await t.say("这句不该发出去"); });
  await h.says("帮我查一下");
  await h.until(() => open !== undefined);
  const router = new InboundRouter({
    config: { allowFrom: [] },
    account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: h.bridge,
    pending: h.pending,
    sendText: async () => {},
  });
  await router.handle({ from_user_id: OWNER, message_id: 911, item_list: [{ type: 1, text_item: { text: "停" } }] });
  const queuedAfterStop = h.bridge.queue.length;
  opened = true;
  h.bridge.ensureAgent = async () => h.agent;
  open.resolve(h.agent);
  await h.settle();
  check("GC review: 「停」 while the session opens for their message: 「好，停下了。」, and neither that message nor 「停」 reaches the bot",
    queuedAfterStop === 0 && h.texts().join("|") === Q.STOPPED_LINE && h.agent.turns.length === 0 && h.inboxTexts().length === 0 && h.bridge.queue.length === 0,
    JSON.stringify({ queuedAfterStop, sent: h.texts(), turns: h.agent.turns, inbox: h.inboxTexts() }));
  h.agent.plan.length = 0;
  h.agent.plan.push(async (t) => { t.claim(); await t.say("下午三点"); });
  await h.says("现在几点");
  await h.settle();
  const read = h.agent.turns.at(-1)?.join("\n") ?? "";
  check("GC review: …their next message reaches the bot with the note that what they sent before was withdrawn, and is answered",
    h.agent.turns.length === 1 && read.includes("现在几点") && read.includes(Q.STOPPED_QUEUED_NOTE) && !read.includes("帮我查一下")
      && h.texts().join("|") === `${Q.STOPPED_LINE}|下午三点`, JSON.stringify({ read: read.slice(0, 300), sent: h.texts() }));
  await h.close();
  // The session never opens: one 「好，停下了。」, no 「刚才那条没接上」 for the message they took back.
  const f = makeHarness();
  let fopen;
  f.bridge.ctx.agents.get = () => undefined;
  f.bridge.ensureAgent = () => new Promise((resolve, reject) => { fopen = { resolve, reject }; });
  await f.says("帮我查一下");
  await f.until(() => fopen !== undefined);
  const stopped = f.bridge.stopRound(OWNER);
  fopen.reject(new Error('SessionAlreadyOwnedError: session "quick-wechat" is already owned by an active write handle'));
  await f.settle();
  check("GC review: …and when the session then fails to open: only 「好，停下了。」, no 「请再发一次」 for what they took back",
    stopped === true && f.texts().join("|") === Q.STOPPED_LINE && f.count(BridgeLib.TURN_LOST_LINE) === 0, JSON.stringify({ stopped, sent: f.texts() }));
  await f.close();
  // A lone 「停」 with nothing under way is a message; when the session will not open for it, nothing is asked again.
  const m = makeHarness();
  m.bridge.ensureAgent = async () => { throw new Error('SessionAlreadyOwnedError: session "quick-wechat" is already owned by an active write handle'); };
  const mrouter = new InboundRouter({
    config: { allowFrom: [] },
    account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: m.bridge,
    pending: m.pending,
    sendText: async () => {},
  });
  await mrouter.handle({ from_user_id: OWNER, message_id: 921, item_list: [{ type: 1, text_item: { text: "停" } }] });
  await m.settle();
  await mrouter.handle({ from_user_id: OWNER, message_id: 922, item_list: [{ type: 1, text_item: { text: "帮我看看" } }] });
  await m.settle();
  check("GC review: a lone 「停」 that went on as a message, the session not opening: no 「刚才那条没接上，请再发一次。」 for it (one for the next message)",
    m.texts().join("|") === BridgeLib.TURN_LOST_LINE && m.agent.turns.length === 0, JSON.stringify(m.texts()));
  await m.close();
}
{
  // GC review: someone else's message waits for the owner's round (a reminder's) to end; their 「停」 takes it
  // back, and it never starts a round of theirs.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.hold(); await t.say("该喝水啦"); });
  h.remind();
  await h.until(() => h.gates.length === 1);
  h.agent.plan.push(async (t) => { t.claim(); await t.say("这句不该发出去", GUEST); });
  await h.says("你好", GUEST);
  await h.until(() => h.bridge.worker !== null && h.bridge.queue.length === 0);
  await sleep(10);
  const stopped = h.bridge.stopRound(GUEST);
  h.release();
  await h.settle();
  const toGuest = h.sent.filter((s) => s.to === GUEST).map((s) => s.text);
  check("GC review: someone else's message waiting out the owner's reminder round, then their 「停」: 「好，停下了。」 to them, no round of theirs, the reminder untouched",
    stopped === true && toGuest.join("|") === Q.STOPPED_LINE && h.agent.turns.length === 1 && h.agent.cancels.length === 0 && h.texts().includes("该喝水啦"),
    JSON.stringify({ stopped, sent: h.sent, turns: h.agent.turns.length, cancels: h.agent.cancels.length }));
  await h.close();
}
{
  // G3 review: another round of the owner's (here the web UI) since the stop makes the note stale.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); });
  await h.says("帮我查一下");
  await h.until(() => h.gates.length === 1);
  h.bridge.stopRound(OWNER);
  await h.settle();
  h.agent.followup({ id: "web-1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "网页上问一句" }] });
  await h.settle();
  h.agent.plan.push(async (t) => { t.claim(); await t.say("好", h.bridge.activeSender); });
  await h.says("现在几点");
  await h.settle();
  check("G3: a round of the owner's on the web UI since the stop: their next WeChat message carries no 「[停下]」",
    !(h.agent.turns.at(-1) ?? []).join("\n").includes("[停下]") && (h.agent.turns.at(-1) ?? []).join("\n").includes("现在几点"), JSON.stringify(h.agent.turns));
  await h.close();
}
{
  // G3 review: what the host puts back from the stopped round: the nudge goes, the plugin's own notes wait for
  // the next step (never a turn of their own), someone else's waiting message runs.
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); t.tool(); await t.hold(); });
  await h.says("帮我查一下");
  await h.until(() => h.gates.length === 1);
  h.clock.advance(13_000);
  await h.until(() => h.inboxTexts().some((x) => x.includes("[先回一句]")));
  const nudge = h.agent.lists.step.find((m) => textOf(m).includes("[先回一句]"));
  h.bridge.stopRound(OWNER);
  // As DSH 0.3 does when the stop lands before the next step opened: the step's claim goes back to next-turn.
  h.agent.lists.step.length = 0;
  h.agent.lists.turn.unshift(nudge, { id: "note-bg", role: "user", source: { kind: "plugin:wechat-clawbot" }, content: [{ type: "text", text: "[后台发送] 刚才在后台传的「a.pdf」已经发到他微信上了" }] });
  await h.settle();
  check("G3: after a stop the host's returned batch wakes nothing: the nudge is gone, the plugin's note waits in next-step",
    h.agent.turns.length === 1 && !h.inboxTexts().some((x) => x.includes("[先回一句]")) && h.agent.lists.step.some((m) => m.id === "note-bg") && h.agent.lists.turn.length === 0,
    JSON.stringify({ turns: h.agent.turns.length, step: h.agent.lists.step.map(textOf), turn: h.agent.lists.turn.map(textOf) }));
  await h.close();
}
{
  // G3 review: a question that may have gone out (a 5xx): the bot is not told he never saw it.
  const h = makeHarness();
  h.failSend = () => new Error("sendMessage 503: upstream busy");
  h.bridge.currentSender = OWNER;
  const asked = await h.bridge.askWechat("下午的会要改时间还是取消？", 5_000);
  const told = (await import(lib("tool.js"))).askedOnWechat(asked);
  const sure = (await import(lib("tool.js"))).askedOnWechat({ status: "undelivered", detail: "微信没有收下（HTTP 400）" });
  check("G3: a question whose send is unsure: nothing waits, and the bot may take his next message as its answer",
    asked.status === "undelivered" && asked.unsure === true && h.pending.size === 0 && /可能没发出去/.test(told.message)
      && /你自己判断是不是在回答这个问题/.test(told.message) && !/不是这个问题的回答/.test(told.message) && /不是这个问题的回答/.test(sure.message),
    JSON.stringify({ asked, told: told.message }));
  await h.close();
}

// ------------------------------------------------------------- 停 at the door (C6)
{
  const make = (stopResult) => {
    const enqueued = [];
    const stops = [];
    const pending = new L.PendingRegistry();
    const answers = [];
    pending.push({ tag: "question", sender: "u1", resolve: (reply) => answers.push(reply) });
    const router = new InboundRouter({
      config: { allowFrom: [] },
      account: { accountId: "acc", userId: "u1", cdnBaseUrl: "http://127.0.0.1:9" },
      bridge: {
        enqueueMessage: async (...args) => { enqueued.push(args); }, noteIncoming: () => {}, lookupQuoteByTime: () => null,
        stopRound: (s) => { stops.push(s); return stopResult; },
      },
      pending,
      sendText: async () => {},
    });
    return { router, enqueued, stops, answers, pending };
  };
  {
    const h = make(true);
    await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: "停！" } }] });
    check("C6: a lone 「停」 stops the round before a waiting question can take it as its answer",
      h.stops.join() === "u1" && h.enqueued.length === 0 && h.answers.length === 0, JSON.stringify({ stops: h.stops, answers: h.answers }));
  }
  {
    const h = make(true);
    await h.router.handle({ from_user_id: "u1", item_list: [{ type: 3, voice_item: { text: "停下。" } }] });
    check("C6: said, not typed, it stops the round too", h.stops.join() === "u1" && h.enqueued.length === 0);
  }
  {
    const h = make(false);
    await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: "停" } }] });
    check("C6: with nothing to stop, 「停」 goes on like any message (here: the answer to the waiting question)",
      h.stops.length === 1 && h.answers.join() === "停", JSON.stringify(h.answers));
  }
  {
    const h = make(true);
    await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: "停" }, ref_msg: { title: "之前那条", message_item: { type: 1, text_item: { text: "x" } } } }] });
    check("C6: a quoted 「停」 is about the quoted message, not a stop", h.stops.length === 0, JSON.stringify(h.stops));
  }
  {
    // G3 review: 「改时间还是取消？」 — 「取消」 / 「算了」 / 「不用查了」 are the answer while a question waits.
    const answered = [];
    for (const word of ["取消", "算了", "不用查了", "别找了"]) {
      const h = make(true);
      await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: word } }] });
      if (h.stops.length !== 0 || h.answers.join() !== word) answered.push(word);
    }
    const stops = [];
    for (const word of ["停", "停下", "别做了", "stop"]) {
      const h = make(true);
      await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: word } }] });
      if (h.stops.join() !== "u1" || h.answers.length !== 0) stops.push(word);
    }
    const free = make(true);
    free.pending.abortAll();
    await free.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: "算了" } }] });
    check("G3: while a question waits, 「取消」「算了」「不用查了」 answer it; 「停」「停下」「别做了」「stop」 still stop; with no question 「算了」 stops",
      answered.length === 0 && stops.length === 0 && free.stops.join() === "u1", JSON.stringify({ answered, stops, free: free.stops }));
  }
}

// ------------------------------------------------------------ a job's notice (B1)
{
  const h = makeHarness();
  h.agent.plan.push(async (t) => { t.claim(); await t.say("编译好了，没有报错"); });
  h.agent.followup({ id: "job-1", role: "user", source: { kind: "tool-jobs" }, content: [{ type: "text", text: "background job j1 exited 0. Read its output with job_output." }] });
  await h.until(() => h.sent.length === 1);
  const round = h.bridge.round();
  await h.settle();
  check("B1: a background job's notice is a turn for the owner: its answer reaches them, as an owner round",
    h.sent[0]?.to === OWNER && round?.kind === "owner", JSON.stringify({ sent: h.sent, round }));
  await h.close();
}

// ---------------------------------------------------- a big file in the background (B1)
{
  const file = join(STATE, "报告.pdf");
  writeFileSync(file, "%PDF-1.4 test");
  const send = async (h, upload, opts = {}) => {
    const tools = new Map();
    registerSendFileTool({ tools: { register: (def) => tools.set(def.name, def) }, get: () => undefined }, {
      getBridge: () => h.bridge,
      getAccount: () => ({ configured: true, userId: OWNER }),
      config: h.config,
      upload,
      fileBackgroundMs: 20,
    });
    return tools.get("send_wechat_file").execute({ path: file }, { signal: opts.signal });
  };
  const slow = (ms, result, announce) => async (params) => {
    if (announce) params.announce?.("正在发送 报告.pdf（3.0 MB），大文件可能需要一会儿…");
    params.beforeUpload?.();
    await sleep(ms);
    params.afterUpload?.();
    return result;
  };
  {
    const h = makeHarness();
    const out = await send(h, slow(2, { ok: true }));
    check("B1: a file that goes out quickly is sent in the foreground as before", out.ok === true && out.background === undefined && out.message === file, JSON.stringify(out));
    await h.close();
  }
  {
    const h = makeHarness();
    const out = await send(h, slow(80, { ok: true }));
    const quiet = h.inboxTexts().length;
    await h.until(() => h.inboxTexts().some((t) => t.startsWith("[后台发送]")));
    check("B1: still uploading after 15 s: the bot is told to say one line and is free; the file still goes, and the bot hears so",
      out.ok === true && out.background === true && /先用一句话告诉他正在发/.test(out.message) && /不要重发/.test(out.message)
        && quiet === 0 && h.inboxTexts().some((t) => /已经发到他微信上了/.test(t)), JSON.stringify({ out, notes: h.inboxTexts() }));
    await h.close();
  }
  {
    const h = makeHarness();
    const out = await send(h, slow(80, { ok: true }, true));
    check("B1: …and when the plugin already said 「正在发送」, the bot need not say anything",
      out.background === true && /不用再说/.test(out.message) && !/先用一句话/.test(out.message), out.message);
    await h.close();
  }
  {
    const h = makeHarness();
    const out = await send(h, slow(60, { ok: false, windowClosed: false, permanent: true, message: "发送失败: HTTP 413" }));
    await h.until(() => h.sent.length === 1);
    await sleep(5);
    check("B1: a background upload WeChat refuses for good: the owner is told in one plain line, and the bot hears it",
      out.background === true && h.texts().join() === "「报告.pdf」没发出去，微信那边不收这个文件。"
        && h.inboxTexts().some((t) => /没发出去/.test(t) && /不用再说一遍/.test(t)), JSON.stringify({ sent: h.texts(), notes: h.inboxTexts() }));
    await h.close();
  }
  {
    const h = makeHarness();
    await send(h, slow(60, { ok: false, windowClosed: false, permanent: false, message: "发送失败: fetch failed", why: "offline" }));
    await h.until(() => h.inboxTexts().some((t) => t.startsWith("[后台发送]")));
    check("B1: a background upload that fails for a reason that passes is kept to go later, as a text is",
      h.backlog.peek(OWNER).some((item) => item.kind === "file" && item.path === file) && h.sent.length === 0
        && h.inboxTexts().some((t) => /已经存下/.test(t)), JSON.stringify({ kept: h.backlog.peek(OWNER), notes: h.inboxTexts() }));
    await h.close();
  }
  {
    const h = makeHarness();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 5);
    const out = await send(h, slow(60, { ok: false, windowClosed: false, permanent: true, message: "发送失败: HTTP 413" }), { signal: stop.signal });
    await h.until(() => h.inboxTexts().some((t) => t.startsWith("[后台发送]")));
    check("B1: a round stopped while its file uploads returns at once; if the file then fails, only the bot hears it",
      out.ok === false && /已经在传/.test(out.message) && h.sent.length === 0 && h.inboxTexts().some((t) => /叫停/.test(t)),
      JSON.stringify({ out, sent: h.texts(), notes: h.inboxTexts() }));
    await h.close();
  }
}

// ------------------------------------------------------------- idle compaction (B6)
{
  const make = (finish) => {
    const seen = {};
    const compactor = new IdleCompactor({
      enabled: () => true, isBusy: () => false, lastRequestTokens: () => 900_000, hostThreshold: async () => 1_000_000,
      compact: (signal) => new Promise((resolve) => {
        seen.signal = signal;
        signal.addEventListener("abort", () => resolve(finish), { once: true });
      }),
      onCompacted: () => { seen.compacted = (seen.compacted ?? 0) + 1; },
      delayMs: 60_000,
    });
    return { compactor, seen };
  };
  {
    const { compactor, seen } = make({ ok: false, text: "Compaction cancelled." });
    const running = compactor.check();
    await sleep(5);
    const during = compactor.compacting;
    compactor.noteActivity();
    const settled = await Promise.race([running.then(() => true), sleep(200).then(() => false)]);
    check("B6: a message coming in stops an idle compaction under way at once", during === true && seen.signal?.aborted === true && settled
      && compactor.compacting === false && seen.compacted === undefined, JSON.stringify({ during, aborted: seen.signal?.aborted, settled }));
  }
  {
    const { compactor, seen } = make({ ok: true, text: "Compacted." });
    const running = compactor.check();
    await sleep(5);
    compactor.noteActivity();
    await running;
    check("B6: one that finished just as the message came counts as done", seen.compacted === 1);
  }
  {
    const h = makeHarness();
    const before = h.activity;
    h.emit("agent/inbox/inserted", { message: { source: { kind: "schedule" } }, agent: h.agent });
    const afterReminder = h.activity;
    h.emit("agent/inbox/inserted", { message: { source: { kind: "plugin:wechat-clawbot" } }, agent: h.agent });
    h.emit("agent/inbox/inserted", { message: { source: { kind: "user" } }, agent: { id: "another-session" } });
    check("B6: anything else going into the bot's inbox (a reminder, the web UI, the pet, a job) stops it too; its own notes and other sessions do not",
      afterReminder === before + 1 && h.activity === afterReminder, JSON.stringify({ before, afterReminder, now: h.activity }));
    await h.close();
  }
}

// --------------------------------------------------------------- the words (B1, C6)
{
  const text = prompt.buildWechatSystemPrompt(false);
  check("B1: rule A.1 counts tools: a line before the second tool, if nothing was said yet",
    text.includes(prompt.RULE_A1_HEAD) && /要调第二个工具\(发送工具不算\)时还没回过他/.test(text) && !/只有当你预计要花 10 秒以上/.test(text));
  check("B1: rules B, C and H say that line is neither a preview nor filler",
    text.includes(prompt.RULE_B_CONFIRM) && text.includes(prompt.RULE_C_CONFIRM) && text.includes(prompt.RULE_H1_CONFIRM)
      && /不算预告,也不算废话/.test(prompt.RULE_B_CONFIRM) && /不算这里说的过程汇报/.test(prompt.RULE_C_CONFIRM));
  check("B1: slow work goes to the background (bash timeoutMs 15000 / run_in_background) and the turn ends without waiting on job_output",
    text.includes(prompt.RULE_A4_BACKGROUND) && /timeoutMs: 15000/.test(text) && /run_in_background: true/.test(text) && /不要用 job_output 干等/.test(text)
      && /定时提醒和「任务」那一轮照常做完/.test(text));
  const plain = [Q.SLOW_LINE, Q.STOPPED_LINE];
  check("C6: what the plugin says on WeChat is short and plain (no markdown, no brackets)",
    plain.every((s) => s.length <= 16 && !/[*`#\[\]_]/.test(s)), JSON.stringify(plain));
  check("B1: the nudge is the owner's sentence and says the line is no preview, nor needed when the answer is ready",
    Q.NUDGE_NOTE.includes("先用 send_wechat_text 用一句话告诉他你在做什么，再接着做") && /不算预告/.test(Q.NUDGE_NOTE) && /发文件/.test(Q.NUDGE_NOTE)
      && /已经能回答了，直接回答就行/.test(Q.NUDGE_NOTE));
  // G3 review: rule A.4 follows what the host's bash does with a slow command.
  const bashDef = (params) => ({ ctx: { tools: { get: (name) => (name === "bash" ? { name: "bash", parameters: { type: "object", properties: params } } : undefined) } } });
  const promote = bashDef({ command: {}, timeoutMs: { description: "on expiry the command moves to the background as a job instead of being killed." }, run_in_background: {} });
  const noPromote = bashDef({ command: {}, timeoutMs: { description: "The executor applies its configured default and cap, and kills the command on expiry." }, run_in_background: {} });
  const foreground = bashDef({ command: {}, timeoutMs: { description: "kills the command on expiry" } });
  const modes = [promote, noPromote, foreground, {}].map((a) => prompt.bashModeFor(a));
  const none = prompt.buildWechatSystemPrompt(false, false, 1, "wechat-main", "none");
  const bg = prompt.buildWechatSystemPrompt(false, false, 1, "wechat-main", "background");
  check("G3: rule A.4 asks for timeoutMs 15000 only where the host moves a command past it to the background",
    modes.join() === "promote,background,none," && !/timeoutMs/.test(none) && none.includes(prompt.RULE_A4_FOREGROUND) && !/run_in_background/.test(none)
      && !/timeoutMs/.test(bg) && bg.includes(prompt.RULE_A4_NO_PROMOTE) && /run_in_background: true/.test(bg), JSON.stringify(modes));
  const sections = [];
  const fakeCtx = { systemPrompt: { section: (s) => sections.push(s) } };
  prompt.registerWechatGuidanceGlobal(fakeCtx, "wx", { stripEmoji: true });
  const guidance = sections.find((s) => s.name === "wechat-guidance");
  const at = (agent) => guidance.text({ agent: { ...agent, session: { id: "wx" } } });
  const seen = [at(noPromote), at({}), at(promote)];
  check("G3: …read per prompt from the agent's bash; a round that does not list bash (someone else's) keeps what was seen",
    seen[0].includes(prompt.RULE_A4_NO_PROMOTE) && seen[1].includes(prompt.RULE_A4_NO_PROMOTE) && seen[2].includes(prompt.RULE_A4_BACKGROUND),
    JSON.stringify(seen.map((x) => /timeoutMs: 15000/.test(x))));
  check("B1/C6: the delays are the ones decided (12 s, 45 s, 15 s)",
    Q.NUDGE_AFTER_MS === 12_000 && Q.SLOW_LINE_AFTER_MS === 45_000 && Q.FILE_BACKGROUND_AFTER_MS === 15_000);
}

console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
