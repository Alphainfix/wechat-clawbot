#!/usr/bin/env node
/**
 * Offline checks for what the bot could not send (audit A4, A6, B2): why a
 * message was kept and the words it goes out with (backlog.ts), how a failed
 * send is told apart (send-outcome.ts), notifications (owner-notify.ts), the
 * host schedule's view/run (schedule-migrate.ts), and the bridge: what goes as
 * soon as the network is back, the quiet re-run of a failed 「任务」, and the
 * owner writing first.
 *
 * No model, no WeChat, no DSH: a real WechatBridge with fakes around it
 * (test/fixtures/bridge-sim.mjs), a clock the test moves and a network it
 * switches off. Scheduled messages are framed by the host's own dsh-schedule
 * when the host has one (DSH_NPX=<bucket>/node_modules picks the host).
 *
 *   npm run build && node test/backlog.mjs
 *
 * Exits non-zero when any check fails.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-backlog-"));
process.env.CLAWBOT_STATE_DIR = STATE;
process.on("exit", () => rmSync(STATE, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
let skipped = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}
function skip(name, why) { skipped += 1; results.push(`  - ${name}（跳过：${why}）`); }
const lib = (p) => join(ROOT, "lib", p);

const { OWNER, sleep, textOf, dnsError, hostSchedule, loadLib, makeSim } = await import(join(HERE, "fixtures/bridge-sim.mjs"));
const L = await loadLib(join(ROOT, "lib"));
const bl = await import(lib("backlog.js"));
const so = await import(lib("send-outcome.js"));
const ns = await import(lib("net-state.js"));
const { notifyOwner } = await import(lib("owner-notify.js"));
const { resolveHostSchedule } = await import(lib("schedule-migrate.js"));
const HOST = await hostSchedule();

/** An arbitrary Tuesday, 2026-09-15 (the tests run on New York time). */
const T = (h, m = 0, s = 0, day = 15) => new Date(2026, 8, day, h, m, s).getTime();
const iso = (ms) => new Date(ms).toISOString();
const windowShut = () => new Error("sendMessage ret=-2 errmsg=prepare failed");
const noToken = () => new Error("sendMessageWeixin: contextToken missing — refusing to send to avoid silent-drop");
const connectRefused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED", syscall: "connect" } });
const midway = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
const refused = () => new Error("sendMessage ret=-14 errmsg=session timeout");

// A long 「任务」 written for the bot: steps and a command line, ~1.5 k characters.
const TODO_PROMPT = [
  "任务：整理今天的待办，把要紧的告诉我。按下面的步骤做，不要省略。",
  "1. 运行下面这条命令（超时设 300 秒）：",
  'node "/Users/you/bin/todo.mjs" --today',
  "2. 看输出的第一行：「结论：没有待办」就什么都不发，结束。",
  ...Array.from({ length: 12 }, (_, i) => `${i + 3}. ${"这一步的规则写得很长：怎么挑待办、怎么写摘要、要不要用 calendar_events 查日历、哪些事永远跳过。".repeat(2)}`),
].join("\n");
const TODO_TITLE = "整理待办 10:00";
/** What a task's steps look like: none of this may reach the owner, nor a note to the bot. */
const STEPS = /todo\.mjs|运行下面这条命令|calendar_events|\n\d+\. /;
const dnsTurn = { kind: "error", error: { code: "TRANSPORT", message: "Connection error.: getaddrinfo ENOTFOUND opencode.ai" } };

// ------------------------------------------------------------ why it was kept (audit A6)
{
  check("A6: a failed send is told apart: WeChat's window, no message from the owner yet, offline, broke midway, refused",
    so.keepWhy(windowShut()) === "window" && so.keepWhy(noToken()) === "token" && so.keepWhy(dnsError()) === "offline"
      && so.keepWhy(connectRefused()) === "offline" && so.keepWhy(midway()) === "unsure" && so.keepWhy(refused()) === "other",
    [windowShut(), noToken(), dnsError(), connectRefused(), midway(), refused()].map(so.keepWhy).join());
  check("A6: only what WeChat would not take waits for the owner's next message; offline and broken sends go once the network works",
    bl.waitsForUser("window") && bl.waitsForUser("token") && bl.waitsForUser("other") && bl.waitsForUser(undefined)
      && !bl.waitsForUser("offline") && !bl.waitsForUser("unsure"));
  check("A6: the bot is told when a kept message will go, by its reason",
    so.laterPhrase("offline") === "网络一恢复就会自动补发" && /可能会收到两遍/.test(so.laterPhrase("unsure"))
      && so.laterPhrase("window") === "对方下次发消息后会自动补发" && so.laterPhrase("other") === "对方下次发消息后会自动再发一次");
  check("A6: …and why it did not go now: offline is called offline, the window keeps its own sentence",
    so.keptReason("offline", dnsError()) === "电脑现在连不上微信的服务器（多半是没联网）"
      && so.keptReason("window", windowShut()) === "微信现在不让 bot 主动发消息（对方一段时间没说话）"
      && so.keptReason("token", noToken()) === "还没收到过对方的消息，微信不让 bot 先发");
}

// ------------------------------------------------------------ the words (audit A4)
{
  const now = new Date(T(10, 6));
  check("A4: a task is called by the title the host keeps for it",
    bl.taskTitle(TODO_PROMPT, "  整理待办 10:00 ") === TODO_TITLE);
  check("A4: without one, by its first sentence (at most 20 characters), never its steps; an empty one is 「定时任务」",
    bl.taskTitle(TODO_PROMPT) === "整理今天的待办，把要紧的告诉我"
      && bl.taskTitle("任务：整理这周所有课程的作业截止日期并且排进日历里面去") === "整理这周所有课程的作业截止日期并且排进…"
      && bl.taskTitle("任务：") === "定时任务",
    [bl.taskTitle(TODO_PROMPT), bl.taskTitle("任务：整理这周所有课程的作业截止日期并且排进日历里面去")].join(" | "));
  const line = bl.taskFailedLine({ title: TODO_TITLE, at: iso(T(10)), reason: bl.OFFLINE_LABEL, next: iso(T(15)) }, now);
  check("A4: a failed task is one short line: when, its title, why, the next run, how to have it done now",
    line === "10:00 的定时任务「整理待办 10:00」没做成：电脑当时没联网（可能合上盖子睡着了）。15:00 那次照常；要现在补做就回我「补做」。", line);
  check("A4: one that had started says it is not finished; a next run already past is not mentioned",
    bl.taskFailedLine({ title: "排闹钟", at: iso(T(10)), reason: "模型响应超时", started: true, next: iso(T(10, 5)) }, now)
      === "10:00 的定时任务「排闹钟」没做完：模型响应超时。要现在补做就回我「补做」。");
  check("A4: times read as the owner says them: today, yesterday, tomorrow, else the date",
    bl.whenLabel(new Date(T(10)), now) === "10:00" && bl.whenLabel(new Date(T(10, 0, 0, 14)), now) === "昨天 10:00"
      && bl.whenLabel(new Date(T(9, 0, 0, 16)), now) === "明天 09:00" && bl.whenLabel(new Date(T(10, 0, 0, 13)), now) === "09-13 周日 10:00",
    bl.whenLabel(new Date(T(10, 0, 0, 13)), now));
  const plain = bl.reminderFallbackText([TODO_PROMPT], dnsTurn);
  const placed = bl.reminderFallbackText([{ prompt: TODO_PROMPT, title: TODO_TITLE, at: iso(T(10)), next: iso(T(15)) }], dnsTurn, false, now);
  check("A4: the reminder fallback never sends a task's text or steps, only its line",
    plain === "定时任务「整理今天的待办，把要紧的告诉我」没做成：电脑当时没联网（可能合上盖子睡着了）。要现在补做就回我「补做」。"
      && placed === line && !STEPS.test(plain) && plain.length < 100, `${plain} | ${placed}`);
  check("A4: a model that could not be reached reads as offline when the computer could not look it up, or WeChat failed as well",
    bl.failureLabel(dnsTurn) === bl.OFFLINE_LABEL
      && bl.failureLabel({ kind: "error", error: { code: "TRANSPORT" } }) === "连不上模型服务"
      && bl.failureLabel({ kind: "error", error: { code: "TRANSPORT" } }, { offline: true }) === bl.OFFLINE_LABEL
      && bl.failureLabel({ kind: "error", error: { code: "TIMEOUT" } }, { offline: true }) === bl.OFFLINE_LABEL
      && bl.failureLabel({ kind: "error", error: { code: "TIMEOUT" } }) === "模型响应超时"
      && bl.failureLabel({ kind: "error", error: { code: "RATE_LIMIT" } }, { offline: true }) === "模型服务器太忙");
  check("B2: what may pass by itself (no network, a timeout, a busy or failing server) is worth a quiet re-run; a quota, a bad key, a cut-off or refused reply is not",
    [dnsTurn, ...["TRANSPORT", "TIMEOUT", "RATE_LIMIT", "SERVER", "EMPTY_RESPONSE"].map((code) => ({ kind: "error", error: { code } }))].every(bl.passingFailure)
      && ![{ kind: "error", error: { code: "QUOTA" } }, { kind: "error", error: { code: "INVALID_CREDENTIAL" } }, { kind: "error", error: {} },
        { kind: "max-tokens" }, { kind: "blocked" }, { kind: "completed" }, undefined].some(bl.passingFailure));
}

// ------------------------------------------------------------ the digest's first line (audit A4)
{
  const opts = { fileExists: () => true, now: new Date(T(10, 30)) };
  const item = (extra) => ({ id: String(Math.random()), at: iso(T(9)), ...extra });
  const windowOnly = bl.formatDigest([item({ kind: "text", text: "晚安", why: "window" })], opts);
  const legacy = bl.formatDigest([item({ kind: "text", text: "晚安" })], opts);
  const offline = bl.formatDigest([item({ kind: "text", text: "晚安", why: "offline" }),
    item({ kind: "notice", at: iso(T(9, 10)), source: "Claude", summary: "构建完成了。", why: "offline" })], opts);
  check("A4: the owner's sentence about WeChat not letting the bot speak first is only for that case (and for what was kept before 2.0)",
    windowOnly[0].startsWith("有 1 条消息当时没能发出（微信不允许 bot 在你一段时间没说话时主动发消息），按原定时间补上：") && legacy[0] === windowOnly[0], windowOnly[0]);
  check("A4: offline is called offline",
    offline.length === 1 && offline[0].startsWith("有 2 条消息当时电脑没联网、没能发出，按原定时间补上：") && !offline[0].includes("微信不允许"), offline[0]);
  const task = item({ kind: "task", at: iso(T(10)), title: TODO_TITLE, reason: bl.OFFLINE_LABEL, next: iso(T(15)), why: "offline" });
  const mixed = bl.formatDigest([item({ kind: "text", text: "晚安", why: "window" }), task, item({ kind: "text", at: iso(T(9, 30)), text: "发到一半断了", why: "unsure" })], opts);
  check("A4: mixed reasons get a plain first line, and each entry its own mark; a task's entry is its one line",
    mixed[0] === ["有 3 条消息当时没能发出，按原定时间补上：", "〔09-15 周二 09:00 · 微信不让先发〕\n晚安", "〔09-15 周二 09:30 · 可能没发出去〕\n发到一半断了",
      "〔09-15 周二 10:00 · 当时没联网〕\n定时任务「整理待办 10:00」没做成：电脑当时没联网（可能合上盖子睡着了）。15:00 那次照常；要现在补做就回我「补做」。"].join("\n\n"), mixed[0]);
  const unsure = bl.formatDigest([item({ kind: "text", text: "明天九点的会改到十点了", why: "unsure" })], opts);
  check("A4: a send that broke midway (it may have arrived) says so and that it may come twice, never that it did not go out",
    unsure[0].startsWith("有 1 条消息刚才可能没发出去，再发一次（收到两遍的话忽略一条）：") && !unsure[0].includes("当时没能发出"), unsure[0]);
  const neverSent = bl.formatDigest([item({ kind: "task", at: iso(T(10)), title: TODO_TITLE, reason: "模型响应超时" })], opts);
  check("A4: a task's line that was never tried on WeChat does not get WeChat's sentence",
    neverSent[0].startsWith("有 1 条消息当时没能发出，按原定时间补上：") && !neverSent[0].includes("微信不允许"), neverSent[0]);
  const waiting = item({ kind: "task", at: iso(T(10)), title: TODO_TITLE, reason: bl.OFFLINE_LABEL, redo: { until: iso(T(12)), state: "waiting" } });
  const handed = item({ kind: "task", at: iso(T(10)), title: TODO_TITLE, reason: bl.OFFLINE_LABEL, handed: iso(T(10, 39)) });
  check("B2: a task waiting for its re-run, or handed to the turn answering the owner, is not news yet",
    bl.formatDigest([waiting, handed], opts).length === 0 && !bl.inDigest(waiting) && !bl.inDigest(handed) && bl.inDigest(task));
}

// ------------------------------------------------------------ the host's framing (DSH 0.2.2 and later)
{
  if (HOST.host === undefined) skip("the host's own scheduled-message framing", "this DSH has no dsh-schedule; checked against a copy");
  const rerun = bl.scheduledItems(HOST.frame("s-todo", T(10, 8, 25), TODO_PROMPT));
  const batch = bl.scheduledItems(HOST.batch([{ id: "s-todo", at: T(10), prompt: TODO_PROMPT }, { id: "s-water", at: T(10), prompt: "提醒：浇花" }]));
  check(`B2: a scheduled message as the host (DSH ${HOST.host ?? "copy"}) frames it, a re-run's too, gives the task's id and when it was due`,
    rerun.length === 1 && rerun[0].scheduleId === "s-todo" && rerun[0].due === iso(T(10, 8, 25)) && rerun[0].prompt === TODO_PROMPT
      && batch.length === 2 && batch[0].scheduleId === "s-todo" && batch[1].scheduleId === "s-water" && batch[1].prompt === "提醒：浇花" && batch[0].due === iso(T(10)),
    JSON.stringify({ rerun, batch }));
  if (HOST.ScheduleService !== undefined) {
    check(`B2: the host (DSH ${HOST.host}) runs a task again on request and shows one task (schedule.run, schedule.view)`,
      typeof HOST.ScheduleService.prototype.run === "function" && typeof HOST.ScheduleService.prototype.view === "function");
  } else {
    skip("the host's schedule.run", "this DSH has no dsh-schedule: no quiet re-run there, the one line instead");
  }
}

// ------------------------------------------------------------ the schedule adapter: view and run
{
  const entry = (id) => ({ id, title: TODO_TITLE, prompt: TODO_PROMPT, scheduledAt: iso(T(15)), status: "active", target: { kind: "session", sessionId: "wechat-main" } });
  const ran = [];
  const v2 = {
    create: async () => entry("x"), list: async () => ({ items: [] }), catalog: async () => ({}), edit: async () => entry("x"),
    view: async ({ id }) => (id === "s-todo" ? entry(id) : { id, code: "schedule_not_found" }),
    run: async ({ id }) => { ran.push(id); return id === "s-todo" ? entry(id) : { id, code: id === "busy" ? "schedule_execution_pending" : "schedule_not_found" }; },
  };
  const a = resolveHostSchedule(v2);
  const seen = await a.viewTask("wechat-main", "s-todo");
  const missing = await a.viewTask("wechat-main", "gone");
  check("B2: viewTask gives one task's title, next time and state; a task the host does not have is undefined",
    a.generation === 2 && seen?.title === TODO_TITLE && seen?.scheduledAt === iso(T(15)) && seen?.status === "active" && missing === undefined, JSON.stringify(seen));
  const results2 = [await a.runTask?.("s-todo"), await a.runTask?.("busy"), await a.runTask?.("gone")];
  check("B2: runTask asks the host to deliver it again; a refusal (still running, gone) is false",
    results2.join() === "true,false,false" && ran.join() === "s-todo,busy,gone", results2.join());
  const { run: _run, ...noRun } = v2;
  const v1 = resolveHostSchedule({ create: async () => entry("x"), list: async () => [{ id: "s-1", prompt: "任务：看课表", scheduledAt: iso(T(11)) }], catalog: async () => ({}) });
  const old = await v1.viewTask("wechat-main", "s-1");
  check("B2: a host without schedule.run has no runTask (no re-run there); an old host's viewTask reads its list",
    resolveHostSchedule(noRun).runTask === undefined && v1.runTask === undefined && old?.scheduledAt === iso(T(11)) && old?.status === "active", JSON.stringify(old));
}

// ------------------------------------------------------------ the store
{
  const file = join(STATE, "store.json");
  const b = new bl.Backlog(file, () => T(10, 6));
  const k = b.add(OWNER, { kind: "text", at: iso(T(10)), text: "一", why: "offline" });
  check("A6: a kept item says when it was kept (the clock given) and why", k.keptAt === iso(T(10, 6)) && k.why === "offline" && typeof k.id === "string");
  const changed = b.update(OWNER, k.id, (item) => ({ ...item, text: "二", id: "other", kind: "notice" }));
  check("B2: an item is changed in place, its id and kind kept; an item that is gone is not",
    changed && b.peek(OWNER)[0].id === k.id && b.peek(OWNER)[0].kind === "text" && b.peek(OWNER)[0].text === "二"
      && b.update(OWNER, "gone", (item) => item) === false, JSON.stringify(b.peek(OWNER)));
  const f = b.add("friend", { kind: "text", at: iso(T(10)), text: "三", why: "window" });
  const both = b.recipients().sort().join();
  b.remove("friend", [f.id]);
  check("B2: everyone something waits for is listed (the network coming back goes through them)",
    both === ["friend", OWNER].sort().join() && b.recipients().join() === OWNER, both);
  const broken = join(STATE, "broken.json");
  writeFileSync(broken, "{not json");
  const c = new bl.Backlog(broken);
  const read = c.peek(OWNER);
  const aside = readdirSync(STATE).filter((n) => n.startsWith("broken.json.bad-"));
  c.add(OWNER, { kind: "text", at: iso(T(10)), text: "新的", why: "offline" });
  check("A6: a damaged file is set aside (still there to read by hand), not overwritten by the next keep",
    read.length === 0 && aside.length === 1 && c.peek(OWNER).length === 1, JSON.stringify(aside));
  const dir = join(STATE, "not-a-file");
  mkdirSync(dir);
  let threw = false;
  try { new bl.Backlog(dir).add(OWNER, { kind: "text", at: iso(T(10)), text: "存不下", why: "offline" }); } catch { threw = true; }
  check("A6: a keep that cannot be written throws (so nobody says it was kept)", threw);
}

// ------------------------------------------------------------ net-state
{
  ns.clearNetTrouble();
  ns.noteNetTrouble(T(10, 4));
  const soon = ns.recentNetTrouble(T(10, 13));
  const later = ns.recentNetTrouble(T(10, 15));
  ns.clearNetTrouble();
  check("A4: WeChat failing too is remembered for ten minutes (then a model that could not be reached reads as offline), and forgotten once it answers",
    soon && !later && !ns.recentNetTrouble(T(10, 5)));
}

// ------------------------------------------------------------ notifications (audit A6)
{
  const ctx = { agents: { get: () => undefined } };
  const store = new bl.Backlog(join(STATE, "notify.json"));
  const deps = (err, backlog = store) => ({
    config: { sessionId: "wechat-main" }, getAccount: () => ({ configured: true, userId: OWNER }), backlog,
    sendText: async () => { if (err) throw err; },
  });
  const say = (err, backlog) => notifyOwner(ctx, deps(err, backlog), { text: "构建完成了。详情在日志里。", source: "Claude", origin: "构建" });
  const off = await say(dnsError());
  const offKept = store.peek(OWNER).at(-1);
  const win = await say(windowShut());
  const winKept = store.peek(OWNER).at(-1);
  const tok = await say(noToken());
  const other = await say(refused());
  check("A6: a notification that could not go out because the computer was offline is kept, and goes once the network is back",
    off.ok && off.deferred === true && off.message.startsWith("电脑现在连不上微信的服务器（多半是没联网）。这条已存下，网络恢复后")
      && offKept.why === "offline" && offKept.summary === "构建完成了。", JSON.stringify(off));
  check("A6: …WeChat's window, no message from the owner yet, a refusal: kept too, until the owner writes",
    win.deferred === true && /机主下次发消息、bot 回复之后/.test(win.message) && winKept.why === "window"
      && tok.deferred === true && /还没收到过机主的消息/.test(tok.message) && store.peek(OWNER).at(-2).why === "token"
      && other.deferred === true && /这次没发出去（微信没有收下（ret=-14））/.test(other.message) && store.peek(OWNER).at(-1).why === "other",
    JSON.stringify([win.message, tok.message, other.message]));
  const dir = join(STATE, "notify-dir");
  mkdirSync(dir);
  let threw;
  try { await say(dnsError(), new bl.Backlog(dir)); } catch (err) { threw = err; }
  check("A6: a notification that could not be kept either is reported as a failure, never as kept", threw instanceof Error);
}

// ------------------------------------------------------------ the bridge
let simNo = 0;
const sim = (opts = {}) => {
  ns.clearNetTrouble();
  return makeSim(L, {
    start: T(9), tasks: { "s-todo": { title: TODO_TITLE, prompt: TODO_PROMPT, next: T(15) } },
    backlogFile: join(STATE, `sim-${++simNo}.json`), frame: HOST.frame, ...opts,
  });
};
const offline = (s, at) => { s.clock.now = at; s.net.up = false; s.poll("error"); };
const online = (s, at) => { s.clock.now = at; s.net.up = true; s.poll("reply"); };
/** A 10:00 run of the long task: the network drops during the turn, which ends in a DNS error. */
const failOffline = async (s, plan = {}) => {
  online(s, T(9, 59));
  s.agent.plan.push({ during: () => { offline(s, T(10, 4, 35)); s.clock.now = T(10, 6, 43); }, fail: dnsTurn, ...plan });
  s.deliver("s-todo", T(10));
  await s.settle();
};
const sentTexts = (s) => s.sent.map((m) => m.text);
const pending = (s) => s.agent.lists.step.map(textOf).join("\n");

{
  const s = sim();
  online(s, T(9));
  offline(s, T(9, 30));
  const d = await s.bridge.sendTextTo(OWNER, "明早八点有周会，别忘了带电脑。");
  s.clock.now = T(9, 40);
  s.backlog.add(OWNER, { kind: "text", at: iso(T(9, 35)), text: "微信不让先发时存下的一条", why: "window" });
  online(s, T(10, 5));
  await s.settle();
  check("A6: a reply that could not go out because the computer was offline is kept, with that reason",
    d.ok === false && d.kept === true && d.why === "offline", JSON.stringify(d));
  check("B2: when the network is back, what was kept for want of it goes at once, without waiting for the owner, under its own first line",
    s.sent.length === 1 && s.sent[0].text.startsWith("有 1 条消息当时电脑没联网、没能发出，按原定时间补上：")
      && s.sent[0].text.includes("明早八点有周会") && !s.sent[0].text.includes("微信不让先发时"), JSON.stringify(sentTexts(s)));
  check("B2: …what WeChat's window kept still waits for the owner's next message", s.keptFor().length === 1 && s.keptFor()[0].why === "window");
  s.clock.now = T(10, 20);
  s.agent.plan.push({ say: () => "在的" });
  await s.ownerSays("在吗");
  await s.settle();
  check("B2: …and goes after the reply to it, with WeChat's sentence",
    sentTexts(s).length === 3 && sentTexts(s)[1] === "在的" && sentTexts(s)[2].startsWith("有 1 条消息当时没能发出（微信不允许 bot") && s.keptFor().length === 0,
    JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  online(s, T(9));
  s.net.refuse = midway;
  const d = await s.bridge.sendTextTo(OWNER, "这条发到一半断了");
  s.net.refuse = undefined;
  online(s, T(9, 1));
  await s.settle();
  check("A6: a send that broke midway is kept (it may have arrived) and sent once more when WeChat answers again, saying it may come twice",
    d.kept === true && d.why === "unsure" && s.sent.length === 1 && s.sent[0].text.startsWith("有 1 条消息刚才可能没发出去，再发一次（收到两遍的话忽略一条）：")
      && s.keptFor().length === 0, JSON.stringify({ d, sent: sentTexts(s) }));
  const kept = s.bridge.keepFile(OWNER, { path: join(STATE, "a.png") }, "offline");
  check("A6: a file that could not go out is kept with its reason", kept && s.keptFor()[0]?.kind === "file" && s.keptFor()[0]?.why === "offline");
  await s.close();
}
{
  const s = sim();
  online(s, T(9));
  offline(s, T(9, 30));
  await s.bridge.sendTextTo(OWNER, "网断的时候存下的一条");
  let tries = 0;
  s.net.refuse = () => { tries += 1; return new Error("sendMessage 500: {}"); };
  online(s, T(9, 40));
  await s.settle();
  for (let i = 1; i <= 3; i += 1) { s.clock.now = T(9, 40 + i); s.poll("reply"); await sleep(10); }
  await s.settle();
  check("B2: a digest that fails once the network is back is not sent again on every poll (it waits for the next return, or the owner)",
    tries === 1 && s.keptFor().length === 1 && s.keptFor()[0].why === "offline", `${tries} tries, ${JSON.stringify(s.keptFor())}`);
  await s.close();
}
{
  const dir = join(STATE, "sim-unwritable");
  mkdirSync(dir);
  const s = sim({ backlogFile: dir });
  online(s, T(9));
  offline(s, T(9, 30));
  const d = await s.bridge.sendTextTo(OWNER, "存不下的一条");
  check("A6: a text the backlog cannot keep is reported as not sent, with why", d.ok === false && d.kept === false && /连不上微信的服务器/.test(d.reason), JSON.stringify(d));
  s.clock.now = T(10, 1);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "QUOTA" } } });
  s.deliver("s-todo", T(10));
  await s.settle();
  const note = pending(s);
  check("A6: …and the note to the bot says the task's line could not be kept either, never that it was",
    /发不出去（电脑现在连不上微信的服务器（多半是没联网）），也没能存下来/.test(note) && !/已经存着/.test(note) && !s.bridge.keepFile(OWNER, { path: "/x.png" }, "offline"), note);
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  const kept = s.keptFor();
  check("B2: a 「任务」 whose turn failed for want of network, before it did anything, sends the owner nothing yet: it waits for one quiet re-run",
    s.sent.length === 0 && kept.length === 1 && kept[0].kind === "task" && kept[0].title === TODO_TITLE && kept[0].scheduleId === "s-todo"
      && kept[0].redo?.state === "waiting" && kept[0].redo.until === iso(T(12)) && kept[0].prompt === undefined, JSON.stringify(kept));
  const note = pending(s);
  check("A4: the note left for the bot names the task by its title and never carries its steps",
    /^\[提醒兜底\] 10:00 的定时任务「整理待办 10:00」那一轮没做成（电脑当时没联网（可能合上盖子睡着了））/.test(note)
      && /插件等网络恢复后会让你补做一次/.test(note) && !STEPS.test(note), note);
  s.agent.plan.push({ say: () => "10:00 的待办：两件事，……" });
  online(s, T(10, 8, 5));
  s.clock.now = T(10, 8, 25);
  await sleep(80);
  await s.settle();
  check("B2: once the network is back the host runs the task again (schedule.run), once",
    s.runs.length === 1 && s.runs[0].id === "s-todo" && s.runs[0].at === T(10, 8, 25), JSON.stringify(s.runs));
  check("B2: the re-run went well: the owner sees only its normal result, and nothing is left kept",
    sentTexts(s).join("|") === "10:00 的待办：两件事，……" && s.keptFor().length === 0, JSON.stringify({ sent: sentTexts(s), kept: s.keptFor() }));
  const turn = (s.agent.turns.at(-1) ?? []).join("\n");
  check("B2: the re-run's turn is told it is late (the task itself is the scheduled message that follows, not in the note)",
    /\[补做\] 原定 10:00 的定时任务「整理待办 10:00」当时没做成/.test(turn) && /晚了 8 分钟/.test(turn) && turn.includes("[SCHEDULE REMINDER]")
      && !STEPS.test(turn.split("[SCHEDULE REMINDER]")[0]), turn.slice(0, 400));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "TIMEOUT", message: "Request timed out." } } });
  online(s, T(10, 8, 5));
  s.clock.now = T(10, 8, 25);
  await sleep(80);
  await s.settle();
  check("B2: the re-run failed too: one short line with the task's title and why, no steps, no second re-run",
    s.runs.length === 1 && sentTexts(s).join("|") === "10:00 的定时任务「整理待办 10:00」没做成：模型响应超时。15:00 那次照常；要现在补做就回我「补做」。"
      && s.keptFor().length === 0, JSON.stringify({ runs: s.runs, sent: sentTexts(s), kept: s.keptFor() }));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  online(s, T(12, 30));
  await s.settle();
  check("B2: the network came back more than 2 hours after the task was due: no re-run, its one line",
    s.runs.length === 0 && sentTexts(s).join("|") === "10:00 的定时任务「整理待办 10:00」没做成：电脑当时没联网（可能合上盖子睡着了）。15:00 那次照常；要现在补做就回我「补做」。"
      && s.keptFor().length === 0, JSON.stringify({ runs: s.runs, sent: sentTexts(s) }));
  await s.close();
}
{
  const s = sim({ tasks: { "s-todo": { title: "看看室温", prompt: "任务：看一眼室温，超过 26 度就提醒我开窗。", next: T(10, 30) } } });
  await failOffline(s);
  const until = s.keptFor()[0]?.redo?.until;
  s.tasks["s-todo"].next = T(11);
  online(s, T(10, 40));
  await s.settle();
  check("B2: …nor once the task's next run is due (the host has moved on): its one line, with the next run",
    until === iso(T(10, 30)) && s.runs.length === 0
      && sentTexts(s).join("|") === "10:00 的定时任务「看看室温」没做成：电脑当时没联网（可能合上盖子睡着了）。11:00 那次照常；要现在补做就回我「补做」。",
    JSON.stringify({ until, sent: sentTexts(s) }));
  await s.close();
}
{
  const s = sim({ tasks: { "s-half": { title: "看看室温", prompt: "任务：看一眼室温，超过 26 度就提醒我开窗。", next: T(10, 30) } } });
  online(s, T(9, 59));
  s.agent.plan.push({ during: () => offline(s, T(10, 3)), fail: dnsTurn });
  s.deliver("s-half", T(10));
  await s.settle();
  s.tasks["s-half"].next = T(11);
  s.clock.now = T(10, 30, 5);
  s.agent.plan.push({ during: () => { s.clock.now = T(10, 31); }, fail: dnsTurn });
  s.deliver("s-half", T(10, 30));
  await s.settle();
  const kept = s.keptFor();
  s.agent.plan.push({ say: () => "室温 24 度，不用开窗。" });
  online(s, T(10, 40));
  await sleep(80);
  await s.settle();
  check("B2: a newer failure of the same task replaces what was kept about the older one: one re-run, the owner sees only its result",
    kept.length === 1 && kept[0].at === iso(T(10, 30)) && kept[0].redo?.until === iso(T(11)) && s.runs.length === 1
      && sentTexts(s).join("|") === "室温 24 度，不用开窗。" && s.keptFor().length === 0, JSON.stringify({ kept, runs: s.runs, sent: sentTexts(s) }));
  await s.close();
}
{
  const s = sim();
  await failOffline(s, { tools: 2 });
  const kept = s.keptFor();
  check("B2: a 「任务」 that had already called tools is not run again by itself: its one line, kept while offline",
    s.sent.length === 0 && kept.length === 1 && kept[0].kind === "task" && kept[0].redo === undefined && kept[0].why === "offline" && kept[0].started === true,
    JSON.stringify(kept));
  check("A4: …and the bot is told to check what was already done before doing it again, without the steps",
    /做到一半断了/.test(pending(s)) && /已经存着，网络一恢复就会自动补发/.test(pending(s)) && !STEPS.test(pending(s)), pending(s));
  online(s, T(10, 9));
  await s.settle();
  check("B2: …and sent once the network is back, under the offline first line, saying it is not finished",
    s.runs.length === 0 && sentTexts(s).join("|") === "有 1 条消息当时电脑没联网、没能发出，按原定时间补上：\n\n〔09-15 周二 10:00〕\n"
      + "定时任务「整理待办 10:00」没做完：电脑当时没联网（可能合上盖子睡着了）。15:00 那次照常；要现在补做就回我「补做」。" && s.keptFor().length === 0,
    JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  online(s, T(9, 59));
  s.clock.now = T(10, 1);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "QUOTA", message: "insufficient quota" } } });
  s.deliver("s-todo", T(10));
  await s.settle();
  check("B2: a failure that will not pass by itself (the quota): the one line at once, no re-run",
    s.runs.length === 0 && sentTexts(s).join("|") === "10:00 的定时任务「整理待办 10:00」没做成：模型额度用完了。15:00 那次照常；要现在补做就回我「补做」。"
      && s.keptFor().length === 0, JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  online(s, T(9, 59));
  s.clock.now = T(10, 2);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "SERVER", message: "502 Bad Gateway" } } }, { say: () => "待办：没有要你处理的。" });
  s.deliver("s-todo", T(10));
  await s.settle();
  const waited = s.keptFor()[0]?.redo?.state;
  s.clock.now = T(10, 7);
  await sleep(150);
  await s.settle();
  check("B2: the model failed while the network worked: run again quietly a while later; the owner sees only the result",
    waited === "waiting" && s.runs.length === 1 && sentTexts(s).join("|") === "待办：没有要你处理的。" && s.keptFor().length === 0,
    JSON.stringify({ waited, runs: s.runs, sent: sentTexts(s) }));
  await s.close();
}
{
  const s = sim({ oldHost: true });
  online(s, T(9, 59));
  s.agent.plan.push({ during: () => { s.clock.now = T(10, 3); }, fail: { kind: "error", error: { code: "TIMEOUT" } } });
  s.deliver("s-todo", T(10));
  await s.settle();
  check("B2: a host without schedule.run (before 0.2.2): the one line at once",
    sentTexts(s).join("|") === "10:00 的定时任务「整理待办 10:00」没做成：模型响应超时。15:00 那次照常；要现在补做就回我「补做」。" && s.keptFor().length === 0,
    JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  s.refuseRun = true;
  online(s, T(10, 8, 5));
  s.clock.now = T(10, 8, 25);
  await sleep(80);
  await s.settle();
  check("B2: the host refused the re-run (still running, deleted): the one line instead",
    s.runs.length === 1 && s.sent.length === 1 && s.sent[0].text.startsWith("10:00 的定时任务「整理待办 10:00」没做成：电脑当时没联网") && s.keptFor().length === 0,
    JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim({ redo: { watch: 100 } });
  await failOffline(s);
  s.schedule.runTask = async (id) => { s.runs.push({ id, at: s.clock.now }); return true; }; // taken, never delivered
  online(s, T(10, 8, 5));
  s.clock.now = T(10, 8, 25);
  await sleep(300);
  await s.settle();
  check("B2: a re-run the host took but never delivered is given up after a while: the one line",
    s.runs.length === 1 && s.sent.length === 1 && /没做成：电脑当时没联网/.test(s.sent[0].text) && s.keptFor().length === 0, JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  s.clock.now = T(10, 39);
  s.agent.plan.push({ say: (texts) => (texts.some((t) => t.startsWith("[补做]")) ? "好，三点提醒你填表。顺便补上 10:00 的待办：两件事……" : "好，三点提醒你填表。") });
  await s.ownerSays("下午三点提醒我填表");
  await sleep(80); // past the settle delay: a re-run still planned would have started
  await s.settle();
  const turn = s.agent.turns.at(-1) ?? [];
  const note = turn.find((t) => t.startsWith("[补做]")) ?? "";
  check("B2: the owner wrote first: the turn answering them is told to do the undone 「任务」 in its reply (its title and where it is, no steps)",
    /^\[补做\] 对方发来了消息。还有 1 件定时任务当时没做成/.test(note) && note.includes("10:00 的「整理待办 10:00」") && note.includes('schedule_id "s-todo"')
      && !STEPS.test(note) && turn.some((t) => t.includes("下午三点提醒我填表")), JSON.stringify(turn));
  check("B2: …the host does not run it as well, the owner gets only the reply, and the plugin withdraws the 'not done' entry",
    s.runs.length === 0 && sentTexts(s).join("|") === "好，三点提醒你填表。顺便补上 10:00 的待办：两件事……" && s.keptFor().length === 0,
    JSON.stringify({ runs: s.runs, sent: sentTexts(s), kept: s.keptFor() }));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  s.clock.now = T(10, 39);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "TIMEOUT" } } });
  await s.ownerSays("下午三点提醒我填表");
  await sleep(80);
  await s.settle();
  check("B2: the owner wrote first but that turn failed: the task's line goes after it (no re-run), not with WeChat's sentence",
    s.runs.length === 0 && s.sent.length === 1 && s.sent[0].text.startsWith("有 1 条消息当时没能发出，按原定时间补上：")
      && s.sent[0].text.includes("定时任务「整理待办 10:00」没做成：电脑当时没联网") && s.keptFor().length === 0, JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  online(s, T(9, 59));
  s.net.refuse = windowShut;
  s.clock.now = T(10, 1);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "QUOTA" } } });
  s.deliver("s-todo", T(10));
  await s.settle();
  const first = s.keptFor();
  s.clock.now = T(15, 1);
  s.agent.plan.push({ say: () => "15:00 的待办：一件事……" });
  s.deliver("s-todo", T(15));
  await s.settle();
  const after = s.keptFor();
  check("B2: a later run of the same task that went well withdraws its old 'not done' line still waiting; only the new result waits",
    first.length === 1 && first[0].kind === "task" && first[0].why === "window"
      && after.length === 1 && after[0].kind === "text" && after[0].text.startsWith("15:00 的待办") && after[0].why === "window",
    JSON.stringify({ first, after }));
  await s.close();
}

// ------------------------------------------------------------ the review of the above (what the first version got wrong)
const QUOTA = { kind: "error", error: { code: "QUOTA", message: "monthly quota exhausted" } };
const STOPPED = { kind: "aborted", reason: { kind: "user" } };
const withPlain = { "s-todo": { title: TODO_TITLE, prompt: TODO_PROMPT, next: T(15) }, "s-plain": { title: "交表", prompt: "提醒：交表", next: T(21) } };
{
  // Two 「任务」 fail for a reason that does not pass (the quota) while WeChat will not let the bot write first;
  // the owner writes two days later.
  const s = sim({ tasks: {
    "s-send": { title: "把材料发给同事", prompt: "任务：把周会的材料用邮件发给同事。", next: undefined },
    "s-alarm": { title: "定起床闹钟", prompt: "任务：看明天的日程，按第一件事定一个起床闹钟。", next: T(22, 0, 0, 16) },
  } });
  online(s, T(9));
  s.net.refuse = windowShut;
  s.clock.now = T(10, 1);
  s.agent.plan.push({ fail: QUOTA });
  s.deliver("s-send", T(10));
  await s.settle();
  s.clock.now = T(22, 1);
  s.agent.plan.push({ fail: QUOTA });
  s.deliver("s-alarm", T(22));
  await s.settle();
  const kept = s.keptFor();
  s.net.refuse = undefined;
  s.clock.now = T(8, 30, 0, 17);
  s.agent.plan.push({ say: () => "早上好" });
  await s.ownerSays("早");
  await s.settle();
  const turn = (s.agent.turns.at(-1) ?? []).join("\n");
  check("B2 review: tasks that cannot be done quietly (the quota, days ago) are not handed to the turn answering the owner, nor promised to the bot",
    kept.length === 2 && kept.every((k) => k.kind === "task" && k.redo === undefined && k.why === "window")
      && !/\[补做\]/.test(turn) && !/顺带补做/.test(turn) && turn.includes("早"), JSON.stringify({ kept, turn: turn.slice(0, 400) }));
  check("B2 review: …their lines follow the reply under WeChat's sentence, and the owner decides (「补做」)",
    sentTexts(s).length === 2 && sentTexts(s)[0] === "早上好" && sentTexts(s)[1].startsWith("有 2 条消息当时没能发出（微信不允许 bot")
      && sentTexts(s)[1].includes("定时任务「把材料发给同事」没做成：模型额度用完了。要现在补做就回我「补做」。")
      && sentTexts(s)[1].includes("定时任务「定起床闹钟」没做成：模型额度用完了。") && s.keptFor().length === 0, JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  // The model failed while the network worked; its re-run is planned for later than its time lasts, and the owner writes after that.
  const s = sim({ redo: { retry: 60_000 } });
  online(s, T(9, 59));
  s.clock.now = T(10, 2);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "SERVER", message: "502 Bad Gateway" } } });
  s.deliver("s-todo", T(10));
  await s.settle();
  const waited = s.keptFor()[0]?.redo?.state;
  s.clock.now = T(12, 30);
  s.agent.plan.push({ say: () => "在的" });
  await s.ownerSays("在吗");
  await s.settle();
  const turn = (s.agent.turns.at(-1) ?? []).join("\n");
  check("B2 review: a re-run whose time is up is not handed to the owner's turn either: its line follows the reply",
    waited === "waiting" && !/\[补做\] 对方发来了消息/.test(turn) && s.runs.length === 0 && sentTexts(s)[0] === "在的"
      && sentTexts(s)[1]?.startsWith("有 1 条消息当时没能发出，按原定时间补上：")
      && sentTexts(s)[1]?.includes("定时任务「整理待办 10:00」没做成：模型服务器出错。15:00 那次照常；要现在补做就回我「补做」。") && s.keptFor().length === 0,
    JSON.stringify({ waited, sent: sentTexts(s), turn: turn.slice(0, 300) }));
  await s.close();
}
{
  // The host took the re-run; the plugin is replaced (DSH restarts, the listener starts again) before it comes.
  const file = join(STATE, "sim-replaced-running.json");
  const s1 = sim({ backlogFile: file });
  await failOffline(s1);
  s1.schedule.runTask = async (id) => { s1.runs.push({ id, at: s1.clock.now }); return true; };
  online(s1, T(10, 8, 5));
  await sleep(120);
  await s1.settle();
  const before = s1.keptFor()[0]?.redo?.state;
  await s1.close();
  const s2 = sim({ backlogFile: file, redo: { watch: 100 } });
  online(s2, T(10, 30));
  await sleep(300);
  await s2.settle();
  check("B2 review: a re-run another instance asked for is watched by the new one: its line goes after the watch, with the network up all along",
    before === "running" && sentTexts(s2).length === 1 && /^10:00 的定时任务「整理待办 10:00」没做成：电脑当时没联网/.test(sentTexts(s2)[0])
      && s2.keptFor().length === 0, JSON.stringify({ before, sent: sentTexts(s2), kept: s2.keptFor() }));
  await s2.close();
}
{
  // A process killed during the owner's turn left two tasks handed to it: one still in time, one past it.
  const file = join(STATE, "sim-handed-left.json");
  writeFileSync(file, JSON.stringify({ version: 1, recipients: { [OWNER]: [
    { id: "t-in-time", kind: "task", at: iso(T(10)), title: TODO_TITLE, reason: bl.OFFLINE_LABEL, scheduleId: "s-todo", next: iso(T(15)), inHistory: true,
      redo: { until: iso(T(12)), state: "waiting" }, handed: iso(T(10, 39)), keptAt: iso(T(10, 6, 43)) },
    { id: "t-late", kind: "task", at: iso(T(9)), title: "看看室温", reason: "模型服务器出错", scheduleId: "s-room", inHistory: true,
      redo: { until: iso(T(10, 40)), state: "waiting" }, handed: iso(T(10, 39)), keptAt: iso(T(9, 2)) },
  ] } }));
  const s = sim({ backlogFile: file });
  s.agent.plan.push({ say: () => "10:00 的待办：没有待办" });
  online(s, T(10, 45));
  await sleep(150);
  await s.settle();
  check("B2 review: tasks handed to a turn of a process that is gone are taken back by the next one: re-run while there is time, else their line",
    s.runs.length === 1 && s.runs[0].id === "s-todo" && sentTexts(s).includes("10:00 的待办：没有待办")
      && sentTexts(s).some((t) => t.startsWith("09:00 的定时任务「看看室温」没做成：模型服务器出错。")) && s.keptFor().length === 0,
    JSON.stringify({ runs: s.runs, sent: sentTexts(s), kept: s.keptFor() }));
  await s.close();
}
{
  // The model failed while the network worked; then the network goes and stays down past the task's time.
  const s = sim({ redo: { retry: 200, recheck: 40 } });
  online(s, T(9, 59));
  s.clock.now = T(10, 2);
  s.agent.plan.push({ fail: { kind: "error", error: { code: "SERVER", message: "502 Bad Gateway" } } });
  s.deliver("s-todo", T(10));
  await s.settle();
  offline(s, T(10, 30)); // gone before its re-run is tried, and down past its time
  await sleep(300);
  const stillWaiting = s.keptFor()[0]?.redo?.state;
  s.clock.now = T(12, 1);
  await sleep(150);
  await s.settle();
  const kept = s.keptFor();
  check("B2 review: a re-run waiting while there is no network looks again now and then: once its time is up it is its line, kept until the network is back",
    stillWaiting === "waiting" && kept.length === 1 && kept[0].redo === undefined && kept[0].why === "offline" && s.sent.length === 0, JSON.stringify(kept));
  online(s, T(12, 5));
  await s.settle();
  check("B2 review: …and that line goes as soon as the network is back",
    sentTexts(s).length === 1 && sentTexts(s)[0].includes("定时任务「整理待办 10:00」没做成：模型服务器出错") && s.keptFor().length === 0, JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  online(s, T(9));
  const send0 = s.bridge.sendText;
  let refusals = 0;
  s.bridge.sendText = async (to, text) => {
    if (text.includes("这条微信不收")) { refusals += 1; throw new Error('sendMessage 400: {"errmsg":"invalid text"}'); }
    return send0(to, text);
  };
  const d = await s.bridge.sendTextTo(OWNER, "这条微信不收：太长或者有怪字符");
  s.clock.now = T(9, 5);
  s.backlog.add(OWNER, { kind: "notice", at: iso(T(9, 5)), source: "Codex", summary: "Codex 任务做完了：报告在桌面", why: "window" });
  s.clock.now = T(10);
  s.agent.plan.push({ say: () => "回复 1" });
  await s.ownerSays("消息 1");
  await s.settle();
  check("A6 review: a text WeChat refuses as such (HTTP 400) is not kept, and the bot hears it did not go out (so it can say it differently)",
    d.ok === false && d.kept === false && d.refused === true && d.unsure === false && /HTTP 400/.test(d.reason) && refusals === 1, JSON.stringify({ d, refusals }));
  check("A6 review: …so nothing kept after it is held up: the notification goes after the next reply",
    sentTexts(s).join("|") === "回复 1|有 1 条消息当时没能发出（微信不允许 bot 在你一段时间没说话时主动发消息），按原定时间补上：\n\n〔09-15 周二 09:05〕Codex 的通知\nCodex 任务做完了：报告在桌面"
      && s.keptFor().length === 0, JSON.stringify(sentTexts(s)));
  await s.close();
}
{
  const s = sim();
  online(s, T(9));
  s.backlog.add(OWNER, { kind: "text", at: iso(T(9, 1)), text: "坏的一条", why: "window" });
  s.backlog.add(OWNER, { kind: "notice", at: iso(T(9, 2)), source: "Claude", summary: "构建完成了。", why: "window" });
  const send0 = s.bridge.sendText;
  let refusals = 0;
  s.bridge.sendText = async (to, text) => {
    if (text.includes("坏的一条")) { refusals += 1; throw new Error("sendMessage ret=-5 errmsg=bad content"); }
    return send0(to, text);
  };
  const after = [];
  for (let i = 1; i <= 3; i += 1) {
    s.clock.now = T(10 + i);
    s.agent.plan.push({ say: () => `回复 ${i}` });
    await s.ownerSays(`消息 ${i}`);
    await s.settle();
    after.push({ sent: sentTexts(s).length, kept: s.keptFor().map((k) => `${k.kind}:${k.attempts ?? 0}`).join() });
  }
  check("A6 review: a digest WeChat refuses for one entry goes again entry by entry: the rest are not held up behind it",
    sentTexts(s)[1] === "有 1 条消息当时没能发出（微信不允许 bot 在你一段时间没说话时主动发消息），按原定时间补上：\n\n〔09-15 周二 09:02〕Claude 的通知\n构建完成了。"
      && after[0].kept === "text:1" && after[1].kept === "text:2", JSON.stringify({ sent: sentTexts(s), after }));
  check(`A6 review: …and the entry WeChat keeps refusing is given up after ${bl.SEND_ATTEMPTS} tries, with one line to the owner (never its words) and a note to the bot`,
    refusals === 4 && s.keptFor().length === 0 && sentTexts(s).at(-1) === "〔09-15 周二 09:01〕有一条消息补发了 3 次都没发出去，没能补发。"
      && /\[补发\] 〔09-15 周二 09:01〕有一条消息补发了 3 次都没发出去，没能补发。（是这条：坏的一条；/.test(pending(s)), JSON.stringify({ refusals, sent: sentTexts(s), notes: pending(s).slice(-200) }));
  await s.close();
}
for (const [label, ownerTurn, nextTurn, expect] of [
  ["B2 review: only the turn that read the owner's message decides: it did the task, so a reminder's turn failing right after it brings no 'not done' back",
    { say: () => "好的，顺便补上待办：没有待办。" }, { fail: QUOTA },
    (sent) => sent.join("|") === "好的，顺便补上待办：没有待办。|提醒：交表\n（模型额度用完了，没能照常回复，这是提醒原文。）"],
  ["B2 review: …and when it failed, a turn that went well after it does not withdraw the 'not done' line",
    { fail: QUOTA }, { say: () => "提醒：交表" },
    (sent) => sent.length === 2 && sent[0] === "提醒：交表" && sent[1].startsWith("有 1 条消息当时没能发出，按原定时间补上：")
      && sent[1].includes("定时任务「整理待办 10:00」没做成：电脑当时没联网")],
]) {
  const s = sim({ tasks: withPlain });
  await failOffline(s);
  s.clock.now = T(10, 39);
  s.agent.plan.push({ ...ownerTurn, during: () => s.deliver("s-plain", T(10, 39, 5)) }, nextTurn);
  await s.ownerSays("三点提醒我填表");
  await sleep(80);
  await s.settle();
  check(label, expect(sentTexts(s)) && s.keptFor().length === 0 && s.runs.length === 0, JSON.stringify({ sent: sentTexts(s), kept: s.keptFor() }));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  s.clock.now = T(10, 39);
  s.agent.plan.push({ fail: STOPPED });
  await s.ownerSays("三点提醒我填表");
  await sleep(80);
  await s.settle();
  check("B2 review: the turn the task was handed to was stopped (the stop button): not done, so its line follows instead of being withdrawn",
    s.runs.length === 0 && sentTexts(s).length === 1 && sentTexts(s)[0].includes("定时任务「整理待办 10:00」没做成：电脑当时没联网") && s.keptFor().length === 0,
    JSON.stringify({ sent: sentTexts(s), kept: s.keptFor() }));
  await s.close();
}
{
  const s = sim({ redo: { watch: 150 } });
  await failOffline(s);
  s.agent.plan.push({ fail: STOPPED });
  online(s, T(10, 8, 5));
  s.clock.now = T(10, 8, 25);
  await sleep(450);
  await s.settle();
  check("B2 review: a re-run whose turn was stopped is not taken as done: its line goes after its watch",
    s.runs.length === 1 && sentTexts(s).length === 1 && /^10:00 的定时任务「整理待办 10:00」没做成：电脑当时没联网/.test(sentTexts(s)[0]) && s.keptFor().length === 0,
    JSON.stringify({ runs: s.runs, sent: sentTexts(s), kept: s.keptFor() }));
  await s.close();
}
{
  const s = sim();
  await failOffline(s);
  s.refuseRun = true;
  online(s, T(10, 8, 5));
  s.clock.now = T(10, 8, 25);
  await sleep(80);
  await s.settle();
  const notes = pending(s);
  check("B2 review: the re-run's note names its scheduled message by schedule_id (never 'the next one') and is taken back when the host refuses",
    /\[补做\] 原定 10:00 的定时任务「整理待办 10:00」[^\n]*schedule_id 为 "s-todo" 的那条定时消息到了就是它/.test(notes) && !/接下来那条/.test(notes)
      && /\[补做\] 撤回上面那条：schedule_id 为 "s-todo" 的定时任务这次没能再跑/.test(notes), notes);
  await s.close();
}
{
  const s = sim();
  online(s, T(9));
  offline(s, T(9, 30));
  await s.bridge.sendTextTo(OWNER, "网断时存下的一条");
  s.net.refuse = dnsError;
  online(s, T(9, 40)); // back: the digest is tried and fails (a DNS hiccup)
  await s.settle();
  s.net.refuse = undefined;
  offline(s, T(9, 40, 5)); // the next poll fails…
  online(s, T(9, 40, 12)); // …and the one after works, inside the 30-second gap
  await s.settle();
  const held = s.sent.length;
  s.clock.now = T(9, 40, 47);
  s.poll("reply"); // the next long poll answers, after the gap
  await s.settle();
  check("B2 review: a delivery the 30-second gap held back (the link dropped twice) goes with the first answer from WeChat after the gap",
    held === 0 && sentTexts(s).length === 1 && sentTexts(s)[0].startsWith("有 1 条消息当时电脑没联网") && s.keptFor().length === 0,
    JSON.stringify({ held, sent: sentTexts(s) }));
  await s.close();
}
{
  const dir = mkdtempSync(join(STATE, "ro-"));
  const s = sim({ backlogFile: join(dir, "backlog.json") });
  online(s, T(9));
  offline(s, T(9, 30));
  await s.bridge.sendTextTo(OWNER, "网断时存下的一条");
  chmodSync(join(dir, "backlog.json"), 0o400);
  chmodSync(dir, 0o500);
  try {
    for (let i = 0; i < 3; i += 1) {
      offline(s, T(10, i * 5));
      online(s, T(10, i * 5 + 1));
      await sleep(20);
      await s.settle();
    }
  } finally {
    chmodSync(dir, 0o700);
  }
  check("A6 review: when the backlog cannot be written, a digest that went out is not sent again on each return of the network",
    sentTexts(s).length === 1 && sentTexts(s)[0].includes("网断时存下的一条"), JSON.stringify(sentTexts(s)));
  await s.close();
}

{
  const file = join(STATE, "sim-corrupt.json");
  const s = sim({ backlogFile: file });
  await failOffline(s);
  writeFileSync(file, '{"version":1,"recipients":{"owner@im.wechat":[{"id":"x","kind":"text"');
  online(s, T(10, 8, 5));
  await sleep(100);
  await s.settle();
  const notes = pending(s);
  check("A6 review: a damaged backlog is set aside, and the bot is told that what it was promised (a re-run, a late message) will not come",
    s.runs.length === 0 && readdirSync(STATE).some((f) => f.startsWith("sim-corrupt.json.bad-")) && /插件存「没发出去的消息」的文件坏了/.test(notes), notes.slice(-300));
  await s.close();
}
ns.clearNetTrouble();
console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败${skipped > 0 ? `, ${skipped} 跳过` : ""}`);
process.exit(fail > 0 ? 1 : 0);
