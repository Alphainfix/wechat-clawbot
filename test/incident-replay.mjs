#!/usr/bin/env node
/**
 * A failed 「任务」, replayed end to end (audit A4, A6, B2). A scheduled
 * 「任务」 starts at 10:00; during its turn the computer goes offline (asleep,
 * lid closed) and the network drops; WeChat's long poll fails; the model call
 * ends in a DNS error and the reminder fallback fires; a few minutes later the
 * computer is online again; later the owner writes about something else.
 *
 * Before 2.0 nothing reached the owner until they wrote; then, after the bot's
 * reply (which did the job, told to by a note carrying the task's steps), a
 * long "not sent" message with those steps, blaming WeChat. What should
 * happen: the task runs again quietly once the network is back and the owner
 * sees only its result; if that fails too, one short line; if the owner writes
 * first, the reply does the job and nothing says it was not done.
 *
 * A real WechatBridge, a clock the test moves, a fake network and host
 * (test/fixtures/bridge-sim.mjs). CLAWBOT_LIB=<a build's lib/ folder> replays
 * it against that build instead: the one from before the change fails here.
 *
 *   npm run build && node test/incident-replay.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = resolve(process.env.CLAWBOT_LIB ?? join(HERE, "../lib"));
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-incident-"));
process.env.CLAWBOT_STATE_DIR = STATE;
process.on("exit", () => rmSync(STATE, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}

const { OWNER, sleep, textOf, hostSchedule, loadLib, makeSim } = await import(join(HERE, "fixtures/bridge-sim.mjs"));
const L = await loadLib(LIB);
const HOST = await hostSchedule();
const netState = await import(join(LIB, "net-state.js")).catch(() => undefined); // absent before 2.0

/** An arbitrary day (the tests run on New York time). */
const T = (h, m = 0, s = 0) => new Date(2026, 8, 15, h, m, s).getTime();
const clock = (ms) => new Date(ms).toTimeString().slice(0, 8);

const PROMPT = [
  "任务：整理今天的待办，把要紧的告诉我。按下面的步骤做，不要省略。",
  "1. 运行下面这条命令（超时设 300 秒）：",
  'node "/Users/you/bin/todo.mjs" --today',
  "2. 看输出的第一行：「结论：没有待办」就什么都不发，结束。",
  ...Array.from({ length: 12 }, (_, i) => `${i + 3}. ${"这一步的规则写得很长：怎么挑待办、怎么写摘要、要不要用 calendar_events 查日历、哪些事永远跳过。".repeat(2)}`),
].join("\n");
const TITLE = "整理待办 10:00";
const STEPS = /todo\.mjs|运行下面这条命令|calendar_events|\n\d+\. /;
const ASK = "下午三点提醒我填表";
const RESULT = "10:00 的待办：两件事。① 下午取快递；② 晚上交水电费。";
const REPLY = "好，三点提醒你填表。";
const REPLY_WITH_JOB = `${REPLY}顺便补上 10:00 的待办：两件事。① 下午取快递；② 晚上交水电费。`;
const dnsTurn = { kind: "error", error: { code: "TRANSPORT", message: "Connection error.: getaddrinfo ENOTFOUND opencode.ai" } };

/**
 * One run of the scenario. `rerun`: how the task's quiet re-run goes ("ok" or "fails");
 * `ownerFirst`: the computer stays offline until the owner's message comes in at 10:39.
 */
async function replay(name, { rerun = "ok", ownerFirst = false } = {}) {
  netState?.clearNetTrouble?.();
  const s = makeSim(L, {
    start: T(9, 59, 30), tasks: { "s-todo": { title: TITLE, prompt: PROMPT, next: T(15) } },
    backlogFile: join(STATE, `${name}.json`), frame: HOST.frame,
  });
  s.poll("reply"); // the listener is up
  // The model: the 10:00 turn dies on DNS; later turns do what they read. A turn whose notes hand it
  // the job (its steps, or a plain hand-over) does the job in the reply.
  s.agent.plan.push({
    during: () => {
      s.clock.now = T(10, 2, 39);
      s.net.up = false; // the computer goes offline
      s.clock.now = T(10, 4, 35);
      s.poll("error");
      s.clock.now = T(10, 5, 10);
      s.poll("error");
      s.clock.now = T(10, 6, 43); // the model call gives up
    },
    fail: dnsTurn,
  });
  s.agent.brain = (texts) => {
    const all = texts.join("\n");
    if (all.includes(ASK)) {
      const job = /\[补做\] 对方发来了消息/.test(all) || STEPS.test(texts.filter((t) => !t.includes("[SCHEDULE REMINDER")).join("\n"));
      return { say: () => (job ? REPLY_WITH_JOB : REPLY) };
    }
    if (all.includes("[SCHEDULE REMINDER")) {
      return rerun === "ok" ? { say: () => RESULT } : { fail: { kind: "error", error: { code: "TIMEOUT", message: "Request timed out." } } };
    }
    return {};
  };
  s.clock.now = T(10);
  s.deliver("s-todo", T(10));
  await s.settle();
  s.clock.now = T(10, 7, 42);
  s.poll("error");
  if (!ownerFirst) {
    s.clock.now = T(10, 8, 5);
    s.net.up = true; // online again
    s.poll("reply");
    s.clock.now = T(10, 8, 25);
    await sleep(100);
    await s.settle();
  }
  s.clock.now = T(10, 39);
  await s.ownerSays(ASK);
  await sleep(100);
  await s.settle();
  const notes = s.agent.turns.flat().concat(s.agent.lists.step.map(textOf))
    .filter((t) => !t.includes("[SCHEDULE REMINDER") && !t.includes(ASK));
  const out = {
    sent: s.sent.map((m) => ({ at: m.at, text: m.text })), runs: s.runs, notes, kept: s.keptFor(),
    turns: s.agent.turns,
  };
  await s.close();
  return out;
}

const show = (r) => r.sent.map((m) => `${clock(m.at)} (${m.text.length} 字) ${m.text.slice(0, 90).replace(/\n/g, "⏎")}`).join(" | ") || "（什么都没发）";
const noSteps = (r) => r.sent.every((m) => !STEPS.test(m.text));
const noBlame = (r) => r.sent.every((m) => !/微信不允许/.test(m.text));
const notesClean = (r) => r.notes.every((n) => !STEPS.test(n));
const afterOwner = (r) => r.sent.filter((m) => m.at >= T(10, 39)).map((m) => m.text);

{
  const r = await replay("offline-then-online");
  check("offline, then back online: the owner never gets the task's text or steps", noSteps(r), show(r));
  check("offline, then back online: nothing says WeChat refused (it was the computer being offline)", noBlame(r), show(r));
  check("offline, then back online: once the computer is online again (10:08) the task runs again by itself, and its result reaches the owner before they write",
    r.runs.length === 1 && r.runs[0].at >= T(10, 8, 5)
      && r.sent.some((m) => m.text === RESULT && m.at >= T(10, 8, 5) && m.at < T(10, 39)), `${JSON.stringify(r.runs)} ${show(r)}`);
  check("offline, then back online: the owner hears of no failure at all", r.sent.every((m) => !/没做成|没做完|没能发出/.test(m.text)), show(r));
  check("offline, then back online: after the owner writes at 10:39 they get the reply and nothing else (no stale 'not done')",
    afterOwner(r).join("|") === REPLY, show(r));
  check("offline, then back online: every note to the bot leaves the task's steps out", notesClean(r), r.notes.find((n) => STEPS.test(n))?.slice(0, 200));
  check("offline, then back online: nothing is left kept", r.kept.length === 0, JSON.stringify(r.kept).slice(0, 300));
  results.push(`      发给机主：${show(r)}`);
}
{
  const r = await replay("rerun-fails", { rerun: "fails" });
  const lines = r.sent.filter((m) => /没做成|没做完/.test(m.text));
  check("the re-run fails too: the owner gets exactly one short line with the task's title, right after it, and no steps",
    r.runs.length === 1 && lines.length === 1 && lines[0].text.length <= 100 && lines[0].text.includes(`「${TITLE}」`)
      && lines[0].at >= T(10, 8, 5) && lines[0].at < T(10, 39) && noSteps(r) && noBlame(r), show(r));
  check("the re-run fails too: after the owner writes they get the reply and nothing else", afterOwner(r).join("|") === REPLY, show(r));
  check("the re-run fails too: notes leave the steps out; nothing is left kept", notesClean(r) && r.kept.length === 0, JSON.stringify(r.kept).slice(0, 300));
  results.push(`      发给机主：${show(r)}`);
}
{
  const r = await replay("owner-first", { ownerFirst: true });
  const turn = r.turns.find((texts) => texts.some((t) => t.includes(ASK))) ?? [];
  check("the owner writes first (still offline until then): the reply does the job, the host does not run it as well, and the owner gets only that reply",
    r.runs.length === 0 && r.sent.map((m) => m.text).join("|") === REPLY_WITH_JOB, `${JSON.stringify(r.runs)} ${show(r)}`);
  check("the owner writes first: the turn answering them is handed the job by name, in the same turn, without the steps",
    turn.some((t) => /^\[补做\] 对方发来了消息/.test(t) && t.includes(`「${TITLE}」`) && !STEPS.test(t)), JSON.stringify(turn).slice(0, 400));
  check("the owner writes first: notes leave the steps out; nothing is left kept, no 'not done' after the reply",
    notesClean(r) && r.kept.length === 0 && noSteps(r) && noBlame(r), show(r));
  results.push(`      发给机主：${show(r)}`);
}

netState?.clearNetTrouble?.();
console.log(`incident replay against ${LIB}${HOST.host ? ` (framing from DSH ${HOST.host})` : ""}`);
console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
