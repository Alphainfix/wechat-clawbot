#!/usr/bin/env node
/**
 * Offline checks for the pet's status bar (src/pet-bar.ts): which reminder is
 * "next", the WeChat link's state machine, when a snapshot is published, the
 * instance hand-over, the schedule adapter's listing (src/schedule-migrate.ts),
 * how a long poll is reported (src/monitor.ts onPoll, src/ilink/api/api.ts),
 * the listener wiring and the unload in lib/index.js, the model the bar shows
 * (the bridge's own selection, src/bridge.ts selectedModel), and the
 * `event: bar` frames on the pet's event stream (src/pet-route.ts).
 *
 * Synthetic only: fake schedule services, a fake iLink server and the pet's
 * routes on 127.0.0.1, a fresh state folder. No DSH, no WeChat, no model.
 *
 *   npm run build && node test/pet-bar.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-pet-bar-"));
process.env.CLAWBOT_STATE_DIR = STATE;
process.on("exit", () => rmSync(STATE, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (pred()) return true;
    await sleep(10);
  }
  return pred();
};
const lib = (f) => join(ROOT, "lib", f);

{
  const { resolveStateDir } = await import(lib("ilink/storage/state-dir.js"));
  if (resolveStateDir() !== STATE) {
    console.error(`refusing to run: the state folder resolves to ${resolveStateDir()}, not the test's own`);
    process.exit(2);
  }
}

const { nextPlainReminder, isRepeating, startPetBar, barSnapshot, refreshBar, onBar } = await import(lib("pet-bar.js"));
const { resolveHostSchedule } = await import(lib("schedule-migrate.js"));
const { runMonitor, pollResult } = await import(lib("monitor.js"));
const { getUpdates, isLongPollTimeout } = await import(lib("ilink/api/api.js"));
const { pauseSession } = await import(lib("ilink/api/session-guard.js"));
const { setLogLevel, logger } = await import(lib("ilink/util/logger.js"));
setLogLevel("error");

const BAR_SLOT = Symbol.for("clawbot.pet-bar");
const freshBar = () => { delete globalThis[BAR_SLOT]; };
const SID = "wechat-main";
const MIN = 60_000;
const NOW = Date.parse("2026-12-05T15:00:00.000Z");
const at = (minutes) => new Date(NOW + minutes * MIN).toISOString();
/** A 0.2.2 catalog entry for the WeChat session (fields as the Host lists them). */
const task = (id, minutes, extra = {}) => ({
  id, kind: "at", title: `标题${id}`, prompt: `提醒：内容${id}`, scheduledAt: at(minutes),
  status: "active", target: { kind: "session", sessionId: SID }, involvedSessionIds: [SID], ...extra,
});

// ------------------------------------------------------------ which reminder is next
{
  const pick = (entries, now = NOW) => nextPlainReminder(entries, SID, now);
  check("next: none listed → null", pick([]) === null);
  check("next: the earliest active one of the session, with its time as UTC ISO",
    JSON.stringify(pick([task("b", 30), task("a", 10), task("c", 20)])) === JSON.stringify({ id: "a", at: at(10), title: "标题a", repeat: false }),
    JSON.stringify(pick([task("b", 30), task("a", 10), task("c", 20)])));
  check("next: a time with an offset comes back as UTC",
    pick([task("z", 0, { scheduledAt: "2026-12-05T10:30:00-05:00" })])?.at === "2026-12-05T15:30:00.000Z");
  check("next: paused and ended tasks are not next",
    pick([task("p", 5, { status: "paused" }), task("e", 6, { status: "ended" }), task("a", 9)])?.id === "a");
  check("next: a task with no status is not next", pick([task("x", 5, { status: undefined }), task("a", 9)])?.id === "a");
  check("next: another session's reminder is not next, even when it involves this session",
    pick([task("o", 5, { target: { kind: "session", sessionId: "other" }, involvedSessionIds: ["other", SID] }), task("a", 9)])?.id === "a");
  check("next: reminders that start a new session (new, new_once) are not next",
    pick([task("n", 5, { target: { kind: "new", create: {} } }), task("m", 6, { target: { kind: "new_once", sessionId: SID, create: {} } }), task("a", 9)])?.id === "a");
  check("next: a job for the bot (「任务:」 or 「任务：」, leading spaces too) is not next",
    pick([task("t1", 5, { prompt: "任务:查天气" }), task("t2", 6, { prompt: "  任务：整理今天的待办" }), task("a", 9)])?.id === "a");
  check("next: a prompt that only mentions 任务 later is a plain reminder",
    pick([task("r", 5, { prompt: "提醒：交任务报告" })])?.id === "r");
  check("next: one at this very moment or earlier is not ahead",
    pick([task("now", 0), task("past", -5), task("a", 9)])?.id === "a");
  check("next: the end of the delivery interval pushes its time later",
    JSON.stringify(pick([task("f", 5, { deliveryFloorEndsAt: at(12) }), task("a", 9)])) === JSON.stringify({ id: "a", at: at(9), title: "标题a", repeat: false })
      && pick([task("f", 5, { deliveryFloorEndsAt: at(8) }), task("a", 9)])?.at === at(8));
  check("next: an interval that ended before the time leaves the time as it is",
    pick([task("f", 5, { deliveryFloorEndsAt: at(1) })])?.at === at(5));
  check("next: a reminder already due but held by the interval is next until the interval ends",
    pick([task("h", -2, { deliveryFloorEndsAt: at(3) })])?.at === at(3) && pick([task("h", -2, { deliveryFloorEndsAt: at(3) })], NOW + 4 * MIN) === null);
  check("next: an unreadable interval end is ignored", pick([task("u", 5, { deliveryFloorEndsAt: "soon" })])?.at === at(5));
  check("next: an unreadable time is skipped", pick([task("bad", 0, { scheduledAt: "tomorrow" }), task("a", 9)])?.id === "a");
  check("next: a tie goes to the smaller id",
    pick([task("b2", 5), task("a2", 5), task("c2", 5)])?.id === "a2");
  check("next: the task's own title, trimmed",
    pick([task("t", 5, { title: "  交报告  " })])?.title === "交报告");
  check("next: no title (or a blank one): the prompt without its leading 提醒",
    pick([task("t", 5, { title: undefined, prompt: "提醒：交报告" })])?.title === "交报告"
      && pick([task("t", 5, { title: "   ", prompt: "提醒 : 喝水" })])?.title === "喝水"
      && pick([task("t", 5, { title: undefined, prompt: "  八点开会  " })])?.title === "八点开会");
  const long = "很长的标题".repeat(60);
  check("next: the title is not shortened", pick([task("l", 5, { title: long })])?.title === long);
  check("repeat: at and after come once; every, daily, weekly, cron come back",
    !isRepeating({ kind: "at" }) && !isRepeating({ kind: "after" })
      && ["every", "daily", "weekly", "cron"].every((kind) => isRepeating({ kind })));
  check("repeat: an RRULE comes back unless COUNT=1",
    isRepeating({ kind: "rrule", rrule: "DTSTART;TZID=America/New_York:20261205T090000\nRRULE:FREQ=DAILY" })
      && !isRepeating({ kind: "rrule", rrule: "DTSTART;TZID=America/New_York:20261205T090000\nRRULE:FREQ=DAILY;COUNT=1" })
      && !isRepeating({ kind: "rrule", rrule: "DTSTART:20261205T140000Z\r\nRRULE:COUNT=1;FREQ=WEEKLY" })
      && isRepeating({ kind: "rrule", rrule: "DTSTART:20261205T140000Z\nRRULE:FREQ=DAILY;COUNT=10" })
      && isRepeating({ kind: "rrule", rrule: "DTSTART:20261205T140000Z\nRRULE:FREQ=DAILY;COUNT=2" }));
  check("repeat: no kind (a Host that did not say) counts as once", !isRepeating({}));
  check("next: repeat is worked out for the chosen task",
    pick([task("d", 5, { kind: "daily" })])?.repeat === true && pick([task("o", 5, { kind: "rrule", rrule: "RRULE:FREQ=DAILY;COUNT=1" })])?.repeat === false);
}

// ------------------------------------------------------------ the schedule adapter's listing
{
  // 0.2.2: a Host-wide paged list; 1,200 active tasks, 500 a page.
  const calls = [];
  const all = Array.from({ length: 1200 }, (_, i) => task(`t${String(i).padStart(4, "0")}`, i + 1));
  const v2 = {
    create: async () => ({}), catalog: async () => [], edit: async () => ({}), view: async () => ({}),
    list: async (request) => {
      calls.push(request);
      const items = all.slice(request.offset, request.offset + request.limit);
      return { items, shown: items.length, total: all.length, limit: request.limit, offset: request.offset };
    },
  };
  const adapted = resolveHostSchedule(v2);
  const listed = await adapted.listTaskEntries(SID);
  check("listing (0.2.2): active only, 500 a page, until this page and the ones before it reach the total",
    calls.length === 3 && calls.every((c) => c.active === true && c.limit === 500) && calls.map((c) => c.offset).join() === "0,500,1000",
    JSON.stringify(calls));
  check("listing (0.2.2): every task, with what the bar reads",
    listed.length === 1200 && JSON.stringify(listed[0]) === JSON.stringify({
      id: "t0000", title: "标题t0000", prompt: "提醒：内容t0000", kind: "at", scheduledAt: at(1), status: "active", target: { kind: "session", sessionId: SID },
    }), JSON.stringify(listed[0]));
  const extra = resolveHostSchedule({ ...v2, list: async () => ({ items: [
    task("r", 5, { kind: "rrule", rrule: "DTSTART:20261205T150500Z\nRRULE:FREQ=DAILY", deliveryFloorEndsAt: at(6) }),
    { prompt: "没有编号", scheduledAt: at(7) },
    { id: "np", scheduledAt: at(7) },
    { id: 42, prompt: "数字编号", scheduledAt: at(8), status: "active", target: { kind: "new", create: {} } },
  ], shown: 4, total: 4 }) });
  const got = await extra.listTaskEntries(SID);
  check("listing (0.2.2): rrule and the interval end come along; no id or no prompt: left out; a numeric id becomes text",
    got.length === 2 && got[0].rrule?.startsWith("DTSTART") && got[0].deliveryFloorEndsAt === at(6) && got[1].id === "42" && got[1].target.kind === "new",
    JSON.stringify(got));
  let pages = 0;
  const noTotal = resolveHostSchedule({ ...v2, list: async () => { pages += 1; return { items: [task("a", 1)] }; } });
  await noTotal.listTaskEntries(SID);
  let zeroPages = 0;
  const zeroShown = resolveHostSchedule({ ...v2, list: async () => { zeroPages += 1; return { items: [], shown: 0, total: 9 }; } });
  await zeroShown.listTaskEntries(SID);
  check("listing (0.2.2): no total, or an empty page: one page and done", pages === 1 && zeroPages === 1, `${pages} ${zeroPages}`);

  // Before 0.2.2: the Session's own active tasks.
  const asked = [];
  const v1 = resolveHostSchedule({
    create: async () => ({}), catalog: async () => [],
    list: async (request) => { asked.push(request); return [
      { id: "s1", kind: "every", title: "喝水", prompt: "提醒：喝水", scheduledAt: at(15) },
      { id: "s2", kind: "at", prompt: "提醒：开会", scheduledAt: at(5) },
    ]; },
  });
  const old = await v1.listTaskEntries(SID);
  check("listing (before 0.2.2): this session's list, each one active and delivered to it",
    JSON.stringify(asked) === JSON.stringify([{ sessionId: SID }]) && old.length === 2
      && old.every((e) => e.status === "active" && e.target.kind === "session" && e.target.sessionId === SID)
      && old[1].title === undefined && old[0].kind === "every", JSON.stringify(old));
  check("listing (before 0.2.2): the next one comes out the same way (title from the prompt when it has none)",
    JSON.stringify(nextPlainReminder(old, SID, NOW)) === JSON.stringify({ id: "s2", at: at(5), title: "开会", repeat: false })
      && nextPlainReminder(old, SID, NOW + 6 * MIN)?.repeat === true);
}

/** A schedule service the bar lists, with the entries and the listing under the test's control. */
function fakeSchedule(entries, { delayMs = 0, failWith } = {}) {
  const state = { entries, delayMs, failWith, lists: 0, hang: false };
  const service = {
    generation: 2,
    async listSessionTasks() { return []; },
    async createTask() { return { id: "x", scheduledAt: at(1) }; },
    async listTaskEntries() {
      state.lists += 1;
      if (state.hang) return new Promise(() => {});
      if (state.delayMs > 0) await sleep(state.delayMs);
      if (state.failWith) throw new Error(state.failWith);
      return state.entries.map((e) => ({ ...e, target: { ...e.target } }));
    },
  };
  return { state, service };
}

/** One bar instance; its clock is the tasks' NOW unless the test runs on real time (`realClock`). */
function barWith(entries, opts = {}) {
  const { state, service } = fakeSchedule(entries, opts);
  const model = { provider: "opencode", model: "deepseek-v4.1-flash" };
  let current = true;
  const bar = startPetBar({
    sessionId: () => SID,
    schedule: () => (opts.noSchedule ? undefined : service),
    model: () => model,
    isCurrent: () => current,
    now: opts.now ?? (opts.realClock ? Date.now : () => NOW),
    graceMs: opts.graceMs ?? 65_000,
    everyMs: opts.everyMs ?? 600_000,
    listTimeoutMs: opts.listTimeoutMs ?? 15_000,
  });
  return { bar, state, model, retire: () => { current = false; } };
}

// ------------------------------------------------------------ the snapshot
{
  freshBar();
  const t0 = Date.now();
  const { bar, state, model } = barWith([task("a", 30), task("b", 60, { kind: "daily" })], { now: () => NOW });
  await bar.refresh();
  const snap = barSnapshot();
  check("snapshot: the shape, keys in this order: rev, at, next {id, at, title, repeat}, wechat {state, since, why}, model {provider, model}",
    Object.keys(snap).join() === "rev,at,next,wechat,model" && Object.keys(snap.next).join() === "id,at,title,repeat"
      && Object.keys(snap.wechat).join() === "state,since,why" && Object.keys(snap.model).join() === "provider,model",
    JSON.stringify(snap));
  check("snapshot: a new instance starts with the link unknown, since it started; the next reminder and the model",
    snap.rev === 1 && snap.at === new Date(NOW).toISOString() && snap.wechat.state === "unknown" && snap.wechat.why === null
      && snap.wechat.since === new Date(NOW).toISOString() && snap.next.id === "a" && snap.model.provider === "opencode" && snap.model.model === "deepseek-v4.1-flash",
    JSON.stringify(snap));
  const seen = [];
  const off = onBar((s) => seen.push(s));
  bar.changed(false);
  bar.changed(false);
  await bar.refresh();
  check("snapshot: nothing changed: nothing published, rev stays", seen.length === 0 && barSnapshot().rev === 1, JSON.stringify(seen));
  model.model = "glm-5.3-flash";
  bar.changed(false);
  check("snapshot: the model changed: one whole snapshot, rev + 1", seen.length === 1 && seen[0].rev === 2 && seen[0].model.model === "glm-5.3-flash"
    && seen[0].next?.id === "a" && seen[0].wechat.state === "unknown", JSON.stringify(seen));
  state.entries = [task("b", 60, { kind: "daily" })];
  bar.changed(true);
  await bar.refresh();
  check("snapshot: the reminders changed (schedule/changed relists): the next one moves on",
    seen.length === 2 && seen[1].rev === 3 && seen[1].next?.id === "b" && seen[1].next.repeat === true, JSON.stringify(seen.map((s) => s.next)));
  state.entries = [];
  bar.changed(true);
  await bar.refresh();
  check("snapshot: none left: next is null", seen.length === 3 && seen[2].next === null);
  off();
  bar.changed(false);
  check("snapshot: a watcher that left hears nothing more", seen.length === 3);
  check("snapshot: refreshBar answers the bar as of now", refreshBar(false).rev === barSnapshot().rev && Date.now() - t0 < 5_000);
  bar.release();
}
{
  freshBar();
  const { bar } = barWith([task("a", 30)], { noSchedule: true });
  await bar.refresh();
  check("no schedule service: next is null", barSnapshot().next === null && barSnapshot().rev === 1);
  bar.release();
}
{
  // Time passes: a stream connecting (refreshBar) gets the bar for this moment, before any listing.
  freshBar();
  let clock = NOW;
  const { bar, state } = barWith([task("a", 1), task("b", 2)], { now: () => clock });
  await bar.refresh();
  const lists = state.lists;
  clock = NOW + 1 * MIN + 1;
  const snap = refreshBar(false);
  check("time passing: rebuilt for the moment it is asked (the one just due drops out, nothing listed again)",
    snap.next?.id === "b" && state.lists === lists, JSON.stringify(snap.next));
  bar.release();
}

// ------------------------------------------------------------ the WeChat link
{
  freshBar();
  let clock = NOW;
  const { bar } = barWith([], { now: () => clock });
  await bar.refresh();
  const seen = [];
  onBar((s) => seen.push(s));
  const state = () => `${barSnapshot().wechat.state}/${barSnapshot().wechat.why}`;
  const link = bar.link;
  link.starting();
  check("link: starting while unknown changes nothing", seen.length === 0 && state() === "unknown/null");
  clock += 1000;
  link.poll("reply");
  check("link: iLink answered → up, since then", state() === "up/null" && barSnapshot().wechat.since === new Date(clock).toISOString() && seen.length === 1);
  link.poll("reply");
  link.poll("timeout");
  link.poll("timeout");
  check("link: another answer, or no answer in the client timeout: no change, nothing published", seen.length === 1 && state() === "up/null");
  link.poll("error");
  link.poll("ret");
  check("link: two failures in a row: still up", state() === "up/null" && seen.length === 1);
  clock += 1000;
  link.poll("error");
  check("link: the third failure in a row (errors and error codes alike) → down, failing", state() === "down/failing" && seen.length === 2
    && barSnapshot().wechat.since === new Date(clock).toISOString());
  link.poll("error");
  check("link: more failures: no change", seen.length === 2);
  link.poll("reply");
  check("link: the next answer → up again", state() === "up/null");
  link.poll("error");
  link.poll("error");
  link.poll("reply");
  link.poll("error");
  link.poll("timeout");
  link.poll("error");
  check("link: an answer resets the count; no answer does not end a run of failures, nor count as one", state() === "up/null");
  link.poll("error");
  check("link: …so the third failure since the answer brings it down", state() === "down/failing");
  const since = barSnapshot().wechat.since;
  clock += 5000;
  link.down("stopped");
  check("link: stopped while down: the reason changes, since stays", state() === "down/stopped" && barSnapshot().wechat.since === since);
  link.starting();
  check("link: the listener starts again → unknown", state() === "unknown/null");
  link.poll("stale");
  check("link: a stale login → down, stale-token", state() === "down/stale-token");
  link.down("stopped");
  check("link: the stop that follows never replaces stale-token", state() === "down/stale-token");
  link.down("no-account");
  check("link: logged out → down, no-account (over stale-token too)", state() === "down/no-account");
  link.down("off");
  check("link: listener not started (autoStart off) → down, off", state() === "down/off");
  link.starting();
  link.poll("reply");
  link.down("stopped");
  check("link: stopped from up → down, stopped", state() === "down/stopped");
  bar.release();
}

// ------------------------------------------------------------ timers
{
  freshBar();
  const { bar, state } = barWith([task("soon", 0, { scheduledAt: new Date(Date.now() + 150).toISOString() }),
    task("later", 0, { scheduledAt: new Date(Date.now() + 3600_000).toISOString() })], { graceMs: 60, realClock: true });
  await bar.refresh();
  const before = state.lists;
  check("timer: the soon one is next", barSnapshot().next?.id === "soon");
  const timers = [...globalThis[BAR_SLOT].timers];
  check("timer: the bar's timers do not keep the process alive", timers.length >= 2 && timers.every((t) => t.hasRef() === false), String(timers.length));
  await waitFor(() => state.lists > before && barSnapshot().next?.id === "later", 2000);
  check("timer: a little after the next one's time the bar lists again and moves on",
    state.lists > before && barSnapshot().next?.id === "later", `${before} → ${state.lists}, ${barSnapshot().next?.id}`);
  bar.release();
}
{
  freshBar();
  const { bar, state } = barWith([task("a", 0, { scheduledAt: new Date(Date.now() + 3600_000).toISOString() })], { everyMs: 60, realClock: true });
  await bar.refresh();
  const before = state.lists;
  await sleep(220);
  check("fallback: the bar lists again every so often whatever happens", state.lists >= before + 2, `${before} → ${state.lists}`);
  bar.release();
  const after = state.lists;
  await sleep(150);
  check("fallback: released, it stops", state.lists === after, `${after} → ${state.lists}`);
}
{
  freshBar();
  const far = [task("far", 0, { scheduledAt: new Date(Date.now() + 40 * 24 * 3600_000).toISOString() })];
  const { bar } = barWith(far, { realClock: true });
  await bar.refresh();
  const timers = [...globalThis[BAR_SLOT].timers];
  check("timer: a reminder weeks ahead arms no timer that setTimeout would fire at once (only the fallback runs)",
    barSnapshot().next?.id === "far" && timers.length === 1, String(timers.length));
  bar.release();
}
{
  // Listings that fail or never answer.
  freshBar();
  const { bar, state } = barWith([task("a", 30)], { listTimeoutMs: 80 });
  await bar.refresh();
  state.failWith = "the Host said no";
  state.entries = [task("b", 40)];
  await bar.refresh();
  check("listing fails: the bar keeps what it listed before", barSnapshot().next?.id === "a");
  state.failWith = undefined;
  state.hang = true;
  const t0 = Date.now();
  // The bar's timers are unref'd (they must not keep DSH alive); this one keeps the test's loop up meanwhile.
  const keepAlive = setInterval(() => {}, 1000);
  await bar.refresh();
  clearInterval(keepAlive);
  check("listing never answers: given up after the timeout", Date.now() - t0 < 1000 && barSnapshot().next?.id === "a", `${Date.now() - t0} ms`);
  state.hang = false;
  await bar.refresh();
  check("…and the next listing works again", barSnapshot().next?.id === "b");
  bar.release();
}
{
  // Several changes at once: one listing at a time, a last one after them.
  freshBar();
  const { bar, state } = barWith([task("a", 30)], { delayMs: 40 });
  await bar.refresh();
  const before = state.lists;
  state.entries = [task("c", 20)];
  bar.changed(true);
  bar.changed(true);
  bar.changed(true);
  await bar.refresh();
  check("listing: changes during a listing make one more listing, not one each", state.lists === before + 2 && barSnapshot().next?.id === "c",
    `${before} → ${state.lists}`);
  bar.release();
}
{
  // A change that lands just as a listing ends: k microtasks after the Host answered, the reminders change
  // and schedule/changed asks for a listing (changed(true)), or a caller awaits refresh(). Neither is lost,
  // whichever microtask it lands on, and the awaited refresh() settles only once that listing is in.
  const lost = [];
  const early = [];
  for (let k = 0; k <= 12; k += 1) {
    for (const how of ["changed", "refresh"]) {
      freshBar();
      let entries = [task("old", 30)];
      let hook;
      const service = {
        generation: 2,
        async listSessionTasks() { return []; },
        async createTask() { return { id: "x", scheduledAt: at(1) }; },
        listTaskEntries() {
          const listed = entries.map((e) => ({ ...e, target: { ...e.target } }));
          const after = hook;
          hook = undefined;
          return Promise.resolve(listed).then((value) => { after?.(); return value; });
        },
      };
      const bar = startPetBar({ sessionId: () => SID, schedule: () => service, model: () => ({ provider: "p", model: "m" }),
        isCurrent: () => true, now: () => NOW });
      await bar.refresh();
      let settled;
      hook = () => {
        let n = k;
        const step = () => {
          if (n > 0) { n -= 1; queueMicrotask(step); return; }
          entries = [task("new", 10)];
          if (how === "changed") bar.changed(true);
          else void bar.refresh().then(() => { settled = barSnapshot().next?.id; });
        };
        queueMicrotask(step);
      };
      bar.changed(true);
      await sleep(20);
      if (barSnapshot().next?.id !== "new") lost.push(`${how}@${k}`);
      if (how === "refresh" && settled !== "new") early.push(`${k}:${settled}`);
      bar.release();
    }
  }
  check("listing: a change asked for as a listing ends is listed too (0–12 microtasks after the Host answered)", lost.length === 0, lost.join(" "));
  check("listing: …and a refresh() asked for then settles only once that listing is in", early.length === 0, early.join(" "));
}

// ------------------------------------------------------------ instance hand-over
{
  freshBar();
  const A = barWith([task("a", 30)], { everyMs: 50 });
  await A.bar.refresh();
  A.bar.link.poll("reply");
  check("hand-over: the first instance shows the link up", barSnapshot().wechat.state === "up");
  const shownRev = barSnapshot().rev;
  // A newer instance claims; its listing takes a moment.
  A.retire();
  const B = barWith([task("b", 45)], { delayMs: 120 });
  const early = refreshBar(false);
  check("hand-over: until the new instance has listed, the bar keeps the reminder it showed; the link starts over, unknown",
    early.next?.id === "a" && early.wechat.state === "unknown" && early.rev === shownRev + 1, JSON.stringify(early));
  await B.bar.refresh();
  check("hand-over: …then the new instance's reminders", barSnapshot().next?.id === "b");
  const listsA = A.state.lists;
  const revB = barSnapshot().rev;
  A.bar.link.down("off");
  A.bar.link.poll("error");
  A.bar.link.poll("error");
  A.bar.link.poll("error");
  A.bar.changed(true);
  await A.bar.refresh();
  await sleep(150);
  check("hand-over: the superseded instance writes nothing and its timers are gone (even before it is told)",
    barSnapshot().rev === revB && barSnapshot().wechat.state === "unknown" && A.state.lists === listsA, `${listsA} → ${A.state.lists}`);
  const listsB = B.state.lists;
  refreshBar(true);
  await waitFor(() => B.state.lists > listsB, 1000);
  check("hand-over: refreshBar now asks the new instance", B.state.lists > listsB);
  A.bar.release();
  check("hand-over: releasing the old one later leaves the new one in charge",
    typeof globalThis[BAR_SLOT].update === "function" && globalThis[BAR_SLOT].timers.size >= 1);
  B.bar.release();
  check("release: the current instance releasing gives the bar up", globalThis[BAR_SLOT].update === undefined && globalThis[BAR_SLOT].timers.size === 0);
  const after = barSnapshot().rev;
  B.bar.link.poll("reply");
  B.bar.changed(false);
  check("release: …and writes nothing after", barSnapshot().rev === after);
}
{
  // A reload with another session: the shown reminder is not carried over.
  freshBar();
  const A = barWith([task("a", 30)]);
  await A.bar.refresh();
  A.retire();
  const { state, service } = fakeSchedule([], { delayMs: 100 });
  const B = startPetBar({ sessionId: () => "another-session", schedule: () => service, model: () => ({ provider: "p", model: "m" }), isCurrent: () => true });
  check("hand-over: another session's instance does not inherit the reminder", refreshBar(false).next === null && state.lists >= 1);
  await B.refresh();
  B.release();
  A.bar.release();
}

// ------------------------------------------------------------ titles and prompts stay out of the log
{
  freshBar();
  const captured = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { captured.push(String(chunk)); return true; };
  setLogLevel("debug");
  try {
    const { bar, state } = barWith([task("secret", 30, { title: "看牙医的秘密标题", prompt: "提醒：去看牙医的秘密内容" })], { listTimeoutMs: 50 });
    await bar.refresh();
    bar.link.poll("reply");
    bar.link.poll("error"); bar.link.poll("error"); bar.link.poll("error");
    bar.link.down("stopped");
    state.failWith = "boom";
    await bar.refresh();
    state.failWith = undefined;
    state.hang = true;
    const keepAlive = setInterval(() => {}, 1000);
    await bar.refresh();
    clearInterval(keepAlive);
    bar.release();
  } finally {
    setLogLevel("error");
    process.stderr.write = write;
  }
  const text = captured.join("");
  check("log: the bar logs the link going down, never a reminder's title or prompt",
    /WeChat link down \(failing/.test(text) && !text.includes("秘密") && !text.includes("牙医"), text.slice(0, 400));
}

// ------------------------------------------------------------ how a long poll is reported
{
  check("poll result: an answer (with or without messages) is a reply",
    pollResult({ ret: 0, msgs: [] }) === "reply" && pollResult({}) === "reply" && pollResult({ ret: 0, errcode: 0, msgs: [{}] }) === "reply");
  check("poll result: an error code is ret; -14 is stale",
    pollResult({ ret: -1 }) === "ret" && pollResult({ errcode: 5 }) === "ret" && pollResult({ ret: -14, errcode: -14 }) === "stale" && pollResult({ errcode: -14 }) === "stale");

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (!req.url.includes("/ilink/bot/getupdates")) { res.end('{"ret":0}'); return; }
      if (req.url.startsWith("/slow/")) { setTimeout(() => { try { res.end('{"ret":0,"msgs":[]}'); } catch { /* gone */ } }, 600); return; }
      res.end('{"ret":0,"msgs":[],"get_updates_buf":"b"}');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  // What the poll writes at ERROR: a stop from outside (a switch restarting the listener) must not read as a timeout.
  const errors = [];
  const origError = logger.error;
  logger.error = (...args) => { errors.push(args.map(String).join(" ")); };
  const timedOut = await getUpdates({ baseUrl: `${base}/slow`, token: "t", get_updates_buf: "c", timeoutMs: 80 });
  const timeoutErrors = errors.splice(0);
  check("getUpdates: iLink not answering in time gives the same empty response as before, marked as a timeout",
    isLongPollTimeout(timedOut) && JSON.stringify(timedOut) === JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "c" }) && Object.keys(timedOut).join() === "ret,msgs,get_updates_buf",
    JSON.stringify(timedOut));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  const aborted = await getUpdates({ baseUrl: `${base}/slow`, token: "t", get_updates_buf: "c", timeoutMs: 5_000, abortSignal: controller.signal });
  const abortErrors = errors.splice(0);
  logger.error = origError;
  check("getUpdates: a stop from outside is not a timeout", !isLongPollTimeout(aborted) && JSON.stringify(aborted) === JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "c" }));
  check("client tests B3: a stop from outside logs no ERROR; a real timeout still does",
    abortErrors.length === 0 && timeoutErrors.length === 1 && /getUpdates: POST fetch failed .*type=timeout/.test(timeoutErrors[0]),
    JSON.stringify({ abortErrors, timeoutErrors }));
  const answered = await getUpdates({ baseUrl: base, token: "t", get_updates_buf: "c", timeoutMs: 5_000 });
  check("getUpdates: a real answer is not a timeout", !isLongPollTimeout(answered) && pollResult(answered) === "reply");
  server.close();
}
{
  // runMonitor against a fake iLink server: each poll's outcome reaches onPoll. Each run has its own path and
  // script, so a poll the previous run had in flight when it stopped cannot take the next run's first answer.
  const scripts = new Map();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (!req.url.endsWith("/ilink/bot/getupdates")) { res.end('{"ret":0}'); return; }
      const step = scripts.get(req.url.split("/")[1])?.shift() ?? "idle";
      if (step === "reply") { res.end('{"ret":0,"msgs":[],"get_updates_buf":"x"}'); return; }
      if (step === "ret") { res.end('{"ret":-1,"errmsg":"busy"}'); return; }
      if (step === "stale") { res.end('{"ret":-14,"errcode":-14,"errmsg":"session timeout"}'); return; }
      if (step === "http500") { res.statusCode = 500; res.end("{}"); return; }
      if (step === "hold") { setTimeout(() => { try { res.end('{"ret":0,"msgs":[]}'); } catch { /* gone */ } }, 2000); return; }
      setTimeout(() => { try { res.end('{"ret":0,"msgs":[]}'); } catch { /* gone */ } }, 50);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const account = (id) => ({ accountId: id, baseUrl: `http://127.0.0.1:${server.address().port}/${id}`, cdnBaseUrl: "http://127.0.0.1:9", token: "t", enabled: true, configured: true });
  const run = async (id, steps, until) => {
    scripts.set(id, [...steps]);
    const controller = new AbortController();
    const polls = [];
    const stops = [];
    const done = runMonitor({ account: account(id), signal: controller.signal, onMessage: () => {},
      onPoll: (r) => polls.push(r), onStop: (reason) => { stops.push(reason); controller.abort(); } });
    await waitFor(() => until(polls, stops), 4000);
    controller.abort();
    await done.catch(() => {});
    return { polls, stops };
  };
  const a = await run("poll-a", ["reply", "ret", "reply"], (p) => p.length >= 3);
  check("monitor: an answer is reported as reply, an error code as ret", a.polls.slice(0, 3).join() === "reply,ret,reply", a.polls.join());
  const b = await run("poll-b", ["http500"], (p) => p.length >= 1);
  check("monitor: a failed request is reported as error", b.polls[0] === "error", b.polls.join());
  const c = await run("poll-c", ["reply", "stale"], (_p, s) => s.length >= 1);
  check("monitor: a stale login is reported as stale before the monitor stops", c.polls.join() === "reply,stale" && c.stops.length === 1, `${c.polls.join()} / ${c.stops.length}`);
  pauseSession("poll-d");
  const d = await run("poll-d", ["reply"], (_p, s) => s.length >= 1);
  check("monitor: a session still paused for a stale login reports stale and stops, without polling", d.polls.join() === "stale" && d.stops.length === 1, d.polls.join());
  {
    scripts.set("poll-e", ["hold"]);
    const controller = new AbortController();
    const polls = [];
    const done = runMonitor({ account: account("poll-e"), signal: controller.signal, onMessage: () => {}, onStop: () => {}, onPoll: (r) => polls.push(r) });
    await sleep(150);
    controller.abort();
    await done.catch(() => {});
    check("monitor: a poll cut short by the stop is not reported", polls.length === 0, polls.join());
  }
  let thrown = 0;
  scripts.set("poll-f", ["reply", "reply"]);
  const controller = new AbortController();
  const done = runMonitor({ account: account("poll-f"), signal: controller.signal, onMessage: () => {}, onStop: () => {},
    onPoll: () => { thrown += 1; throw new Error("watcher broke"); } });
  await waitFor(() => thrown >= 2, 3000);
  controller.abort();
  const settled = await Promise.race([done.then(() => "ok", () => "rejected"), sleep(3000).then(() => "hung")]);
  check("monitor: an onPoll that throws does not stop the loop", thrown >= 2 && settled === "ok", `${thrown} ${settled}`);
  server.close();
}

// ------------------------------------------------------------ the listener wiring in lib/index.js
{
  const src = readFileSync(join(ROOT, "lib/index.js"), "utf-8");
  const start = src.indexOf("let superseded = false;");
  const end = src.indexOf("// Approval questions for WeChat sessions arrive in WeChat.");
  if (start < 0 || end < 0) {
    check("wiring: the listener code was found in lib/index.js", false);
  } else {
    // The same region regression.mjs replays, with the link the instance would get from startPetBar.
    const harness = new Function("deps", `
      let { ctx, config, sendText, codexPeer, pending, backlog, calendarHelper, alarms, uploadFileTo, fs,
            pickAccount, WechatBridge, InboundRouter, runMonitor, logger, carryOverLegacyReminders, prewarmSpeechHelper, logVoiceSetup,
            MonitorLock, path, resolveStateDir } = deps;
      let bridge = null, router = null, monitorTask = null, currentAccount = null, warmSession, abort = new AbortController();
      // Declared above the replayed slice in lib/index.js: the cross-process lock and the MCP address.
      const monitorLock = new MonitorLock(path.join(resolveStateDir(), "monitor.lock"), "dsh web");
      let lockRetry, lockBeat, lockBlockedBy;
      const publishAddress = () => {};
      const removeMcpAddress = () => {};
      ${src.slice(start, end)}
      wechatLink = deps.link;
      return { startMonitor, stopMonitor };
    `);
    // The listener takes the cross-process lock (monitor-lock.ts) in a folder of its own here.
    const { MonitorLock } = await import(join(ROOT, "lib/monitor-lock.js"));
    const pathModule = (await import("node:path")).default;
    const lockDir = join(STATE, "lock");
    const make = (pickAccount, runMonitor) => {
      const calls = [];
      const bridgePolls = [];
      const link = { starting: () => calls.push("starting"), poll: (r) => calls.push(`poll:${r}`), down: (w) => calls.push(`down:${w}`) };
      const h = harness({
        ctx: { inject() {} }, config: {}, sendText: async () => {}, codexPeer: { close() {} },
        pending: { close() {}, reopen() {} }, backlog: {}, calendarHelper: {}, alarms: {}, uploadFileTo: async () => ({}), fs: {},
        pickAccount, WechatBridge: class { async dispose() {} ensureAgent() { return new Promise(() => {}); } notePoll(r) { bridgePolls.push(r); } }, InboundRouter: class { handle() {} },
        runMonitor, logger: { info() {}, warn() {}, error() {} }, carryOverLegacyReminders() {}, prewarmSpeechHelper() {}, logVoiceSetup: async () => {},
        MonitorLock, path: pathModule, resolveStateDir: () => lockDir,
        link,
      });
      return { h, calls, bridgePolls };
    };
    const idle = ({ signal }) => (async () => { while (!signal.aborted) await sleep(5); })();
    const none = make(() => null, idle);
    none.h.startMonitor();
    const noToken = make(() => ({ accountId: "a", configured: false }), idle);
    noToken.h.startMonitor();
    check("wiring: no bound account, or one without a token → down, no-account",
      none.calls.join() === "down:no-account" && noToken.calls.join() === "down:no-account", `${none.calls} / ${noToken.calls}`);
    let options;
    const live = make(() => ({ accountId: "a", configured: true, userId: "owner" }), (o) => { options = o; o.onPoll?.("reply"); return idle(o); });
    live.h.startMonitor();
    check("wiring: starting the listener → unknown first, then every poll reaches the bar",
      live.calls.join() === "starting,poll:reply" && typeof options?.onPoll === "function", live.calls.join());
    check("wiring: every poll reaches the bridge too (the network coming back sends what was kept, audit B2)",
      live.bridgePolls.join() === "reply", live.bridgePolls.join());
    await live.h.stopMonitor("test");
    check("wiring: stopping the listener → down, stopped", live.calls.at(-1) === "down:stopped", live.calls.join());
    let stop;
    const stale = make(() => ({ accountId: "a", configured: true, userId: "owner" }), (o) => { stop = o; return idle(o); });
    stale.h.startMonitor();
    stop.onPoll("stale");
    stop.onStop("session paused");
    await sleep(30);
    check("wiring: the monitor stopping itself goes through the same stop (stale first, then stopped, which the bar ignores)",
      stale.calls.join() === "starting,poll:stale,down:stopped", stale.calls.join());
  }
  const index = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("wiring: listener not started (autoStart off) → down, off",
    /if \(config\.autoStart\) \{\s*void claim\.ready\.then\(\(\) => \{\s*if \(claim\.isCurrent\(\)\) startMonitor\(\);\s*\}\);\s*\} else \{\s*wechatLink\.down\("off"\);/.test(index));
  check("wiring: logged out → down, no-account, once the stop is done (or failed)",
    /const loggedOut = \(\): void => wechatLink\.down\("no-account"\);\s*void stopMonitor\("account removed \(logout\)"\)\.then\(loggedOut, loggedOut\);/.test(index));
  check("wiring: the Host's schedule/changed lists the reminders again, on the schedule service's own context",
    /\(scoped\.on as unknown as [\s\S]{0,80}\)\("schedule\/changed", \(\) => barChanged\(true\)\);/.test(index)
      && /if \(hostSchedule === resolved\) \{\s*hostSchedule = undefined;\s*barChanged\(true\);/.test(index));
  check("wiring: a settings change of the session or the model rebuilds the bar",
    /changed\.some\(\(key\) => key === "sessionId" \|\| key === "provider" \|\| key === "model"\) && !superseded\) \{\s*barChanged\(changed\.includes\("sessionId"\)\);/.test(index));
  check("wiring: retired, the bar is released before the monitor stops; unloaded, a running listener is shown stopped, then the bar released before the slot is given up",
    /releaseInbox\(\);\s*releaseBar\(\);\s*watcher\.close\(\);/.test(index)
      && /superseded = true;[\s\S]{0,240}?if \(monitorTask\) wechatLink\.down\("stopped"\);\s*releaseBar\(\);\s*claim\.release\(\);/.test(index));
  check("wiring: after the claim the new instance lists the reminders again",
    /void claim\.ready\.then\(\(\) => \{\s*if \(claim\.isCurrent\(\)\) bar\.changed\(true\);/.test(index));
  check("wiring: the bar's model is the bridge's own selection, else the plugin's pin, else the web default (as bridge.ts desiredSelection)",
    /model: \(\) => bridge\?\.selectedModel\(\) \?\? barModel\(\),/.test(index)
      && /if \(config\.model !== undefined\) return \{ provider: config\.provider \?\? "deepseek-official", model: config\.model \};/.test(index)
      && /ctx\.get\("agentDefaultModel"\)/.test(index));
  check("wiring: once the bridge has taken (or refused) a model from the settings, the bar shows the model again",
    /void bridge\?\.refreshSelection\(\)\.catch\(\(err\) => \{[\s\S]{0,120}?\}\)\.finally\(\(\) => \{[\s\S]{0,200}?if \(!superseded\) barChanged\(false\);/.test(index));
  check("wiring: a model picked for the WeChat session (the bot's from its next step) shows on the bar",
    /bridge\?\.onSessionEvent\(session, event\);[\s\S]{0,240}?if \(\(event\.type as string\) === "model\/selection" && String\(session\.id\) === config\.sessionId\) barChanged\(false\);/.test(index));
}
{
  // Unloaded for good (switched off on the Plugins page): a running listener is shown stopped while the bar is
  // still this instance's. Replays the real unload from lib/index.js with the listener region and a real bar.
  const src = readFileSync(join(ROOT, "lib/index.js"), "utf-8");
  const start = src.indexOf("let superseded = false;");
  const end = src.indexOf("// Approval questions for WeChat sessions arrive in WeChat.");
  const said = src.indexOf("logger.info(`plugin unload: stopping clawbot");
  const from = said < 0 ? -1 : src.lastIndexOf("return async () => {", said);
  const last = said < 0 ? -1 : src.indexOf('await stopMonitor("plugin unload");', said);
  const to = last < 0 ? -1 : src.indexOf("};", last);
  if (start < 0 || end < 0 || from < 0 || to < 0) {
    check("unload: the unload code was found in lib/index.js", false);
  } else {
    const harness = new Function("deps", `
      let { ctx, config, sendText, codexPeer, pending, backlog, calendarHelper, alarms, uploadFileTo, fs,
            pickAccount, WechatBridge, InboundRouter, runMonitor, logger, carryOverLegacyReminders, prewarmSpeechHelper, logVoiceSetup,
            claim, releasePet, releaseInbox, watcher, releaseBar, MonitorLock, path, resolveStateDir } = deps;
      let bridge = null, router = null, monitorTask = null, currentAccount = null, warmSession, abort = new AbortController();
      // Declared above the replayed slice in lib/index.js: the cross-process lock and the MCP address.
      const monitorLock = new MonitorLock(path.join(resolveStateDir(), "monitor.lock"), "dsh web");
      let lockRetry, lockBeat, lockBlockedBy;
      const publishAddress = () => {};
      const removeMcpAddress = () => {};
      ${src.slice(start, end)}
      wechatLink = deps.link;
      const unload = ${src.slice(from + "return ".length, to + 1)};
      return { startMonitor, unload };
    `);
    const idle = ({ signal }) => (async () => { while (!signal.aborted) await sleep(5); })();
    const { MonitorLock: LockClass } = await import(join(ROOT, "lib/monitor-lock.js"));
    const pathModule = (await import("node:path")).default;
    /** An instance with a real bar; `running`: its listener is up (else it was never started, autoStart off). */
    const instance = (running) => {
      let current = true;
      const claim = { id: 9, isCurrent: () => current, release: () => { current = false; } };
      const bar = startPetBar({ sessionId: () => SID, schedule: () => undefined, model: () => ({ provider: "p", model: "m" }),
        isCurrent: () => claim.isCurrent() });
      const h = harness({
        ctx: { inject() {} }, config: { voiceTranscribe: false }, sendText: async () => {}, codexPeer: { close() {} },
        pending: { close() {}, reopen() {} }, backlog: {}, calendarHelper: {}, alarms: {}, uploadFileTo: async () => ({}), fs: {},
        pickAccount: () => ({ accountId: "a", configured: true, userId: "owner" }),
        WechatBridge: class { async dispose() {} ensureAgent() { return new Promise(() => {}); } }, InboundRouter: class { handle() {} },
        runMonitor: (o) => { o.onPoll?.("reply"); return idle(o); },
        logger: { info() {}, warn() {}, error() {} }, carryOverLegacyReminders() {}, prewarmSpeechHelper() {}, logVoiceSetup: async () => {},
        claim, releasePet() {}, releaseInbox() {}, watcher: { close() {} }, releaseBar: bar.release, link: bar.link,
        MonitorLock: LockClass, path: pathModule, resolveStateDir: () => join(STATE, "unload-lock"),
      });
      if (running) h.startMonitor();
      else bar.link.down("off");
      return { h, bar, retire: () => { current = false; } };
    };

    freshBar();
    const a = instance(true);
    await sleep(10);
    const before = barSnapshot();
    await a.h.unload();
    const after = barSnapshot();
    check("unload: a running listener is shown stopped before the instance lets the bar go",
      before.wechat.state === "up" && after.wechat.state === "down" && after.wechat.why === "stopped" && after.rev === before.rev + 1,
      `${before.wechat.state} → ${JSON.stringify(after.wechat)}`);
    check("unload: …and that is what the routes still read afterwards (nobody rebuilds it any more)",
      refreshBar(false).wechat.why === "stopped" && globalThis[BAR_SLOT].update === undefined);

    freshBar();
    const b = instance(false);
    await sleep(10);
    await b.h.unload();
    check("unload: a listener that never started (autoStart off) stays off", `${barSnapshot().wechat.state}/${barSnapshot().wechat.why}` === "down/off");

    // Retired first by a newer instance (the usual reload), then unloaded after all: the newer one's bar is left alone.
    freshBar();
    const c = instance(true);
    await sleep(10);
    c.retire();
    const { bar: newer } = barWith([]);
    await newer.refresh();
    const theirs = barSnapshot();
    await c.h.unload();
    check("unload: a retired instance unloaded later writes nothing on the newer one's bar",
      barSnapshot().rev === theirs.rev && barSnapshot().wechat.state === "unknown", JSON.stringify(barSnapshot().wechat));
    newer.release();
  }
}
{
  // The model on the bar is the one the bot's requests go to: the bridge's own selection (the plugin's pin it took,
  // or the WeChat session's own pick); only without one the pin, else the web default. Replays lib/index.js.
  const src = readFileSync(join(ROOT, "lib/index.js"), "utf-8");
  const from = src.indexOf("const barModel = ");
  const to = src.indexOf("// The inbox's rounds (inbox.ts)");
  if (from < 0 || to < 0 || to < from) {
    check("model: the bar's code was found in lib/index.js", false);
  } else {
    const harness = new Function("deps", `
      let { ctx, config, startPetBar, logger, claim, bridge } = deps;
      let hostSchedule, wechatLink, barChanged = () => {}, releaseBar = () => {};
      ${src.slice(from, to)}
      return { release: () => releaseBar() };
    `);
    const webDefault = { provider: "zhipu", model: "glm-5.3-flash" };
    const shown = async ({ pin, bridge }) => {
      freshBar();
      const ctx = { get: (name) => (name === "agentDefaultModel" ? { currentSelection: () => ({ ...webDefault }) } : undefined) };
      const h = harness({ ctx, config: { sessionId: SID, ...pin }, startPetBar, logger: { warn() {} },
        claim: { isCurrent: () => true, ready: Promise.resolve() }, bridge });
      await sleep(10);
      const { provider, model } = barSnapshot().model;
      h.release();
      return `${provider}/${model}`;
    };
    const on = (provider, model) => ({ selectedModel: () => ({ provider, model }) });
    const picked = await shown({ bridge: on("opencode-go", "deepseek-v4.1-flash") });
    check("model: nothing pinned: the bot's own route, not the web default (which another session's pick moves)",
      picked === "opencode-go/deepseek-v4.1-flash", picked);
    const refused = await shown({ pin: { provider: "opencode-go", model: "no-such-model" }, bridge: on("opencode-go", "deepseek-v4.1-flash") });
    check("model: a pin the bridge refused (a typo in the card) is not shown; the model the bot kept is",
      refused === "opencode-go/deepseek-v4.1-flash", refused);
    check("model: no listener (no bridge), or a bridge before the agent has a selection: the pin, else the web default",
      await shown({ bridge: null }) === "zhipu/glm-5.3-flash"
        && await shown({ pin: { provider: "opencode", model: "deepseek-v4.1-flash" }, bridge: null }) === "opencode/deepseek-v4.1-flash"
        && await shown({ bridge: { selectedModel: () => undefined } }) === "zhipu/glm-5.3-flash"
        && await shown({ pin: { model: "deepseek-flash" }, bridge: { selectedModel: () => undefined } }) === "deepseek-official/deepseek-flash");
  }
}
{
  // The bridge's selection itself (bridge.ts selectedModel): what installSelection put on the agent, moved by the
  // WeChat session's own pick and by a pin refreshSelection takes; not by the global default, nor by a refused pin.
  const { WechatBridge } = await import(lib("bridge.js"));
  const { PendingRegistry } = await import(lib("pending.js"));
  const { DEFAULT_CONFIG } = await import(lib("config.js"));
  let webDefault = { provider: "zhipu", model: "glm-5.3-flash" };
  const recorded = { current: undefined };
  const agent = { inject: () => {}, session: { requestHeader: () => undefined },
    model: { current: () => recorded.current, select: (sel) => { recorded.current = { ...sel }; } } };
  const ctx = { agents: { get: () => agent },
    get: (name) => (name === "agentDefaultModel" ? { currentSelection: () => ({ ...webDefault }) } : undefined) };
  const bridge = new WechatBridge(ctx, { ...DEFAULT_CONFIG, sessionId: SID, autoMemory: false, idleCompaction: false }, async () => {},
    { getAccount: () => ({ configured: true, userId: "o@im.wechat" }), getContextToken: () => "", pending: new PendingRegistry() });
  const quiet = new Proxy({}, { get: () => () => {} });
  bridge.typing = quiet;
  bridge.idleCompact = quiet;
  // The Host's llm service: a model id it does not know is refused.
  bridge.visionCtx = { llm: { resolveModelInfo: async (_provider, model) => {
    if (model === "no-such-model") throw new Error("unknown model");
    return { inputModalities: ["text"] };
  } } };
  const route = () => {
    const r = typeof bridge.selectedModel === "function" ? bridge.selectedModel() : "missing";
    return r === undefined ? "none" : r === "missing" ? r : `${r.provider}/${r.model}`;
  };
  const before = route();
  bridge.installSelection({ on: () => () => {}, get: () => undefined });
  check("bridge: no selection before the agent has one; then the one installSelection put on it",
    before === "none" && route() === "zhipu/glm-5.3-flash", `${before} → ${route()}`);
  webDefault = { provider: "openrouter", model: "qwen3.8-27b" };
  check("bridge: the web default moving on (another session's pick) does not move the bot", route() === "zhipu/glm-5.3-flash", route());
  bridge.onSessionEvent({ id: SID }, { type: "model/selection", data: { provider: "opencode-go", model: "deepseek-v4.1-flash" }, seq: 1, time: Date.now() });
  check("bridge: the WeChat session's own pick is the bot's from its next step", route() === "opencode-go/deepseek-v4.1-flash", route());
  bridge.config = { ...bridge.config, provider: "opencode-go", model: "no-such-model" };
  await bridge.refreshSelection();
  check("bridge: a pin refreshSelection refuses leaves the selection as it was", route() === "opencode-go/deepseek-v4.1-flash", route());
  bridge.config = { ...bridge.config, provider: "zhipu", model: "glm-5.3-flash" };
  await bridge.refreshSelection();
  check("bridge: a pin it takes is the selection from then on", route() === "zhipu/glm-5.3-flash", route());
  await sleep(10);
  await bridge.dispose();
}

// ------------------------------------------------------------ the pet's event stream and status
{
  const { PetHub } = await import(lib("pet-hub.js"));
  const { ChatLedger } = await import(lib("chat-ledger.js"));
  const { registerPetRoutes, ensurePetToken, endPetStreams, PET_ROUTES } = await import(lib("pet-route.js"));
  delete globalThis[Symbol.for("clawbot.pet-routes")];
  const routes = new Map();
  const ctx = {
    inject: (_names, cb) => cb({
      webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
      effect: (fn) => { fn(); },
    }),
    on: () => () => {},
  };
  const hub = new PetHub(new ChatLedger(join(STATE, "bar-ledger.jsonl")));
  registerPetRoutes(ctx, { config: { petBridge: true }, hub, deliver: async () => undefined, pingMs: 60_000 });
  const server = createServer((req, res) => {
    const route = routes.get(new URL(req.url, "http://x").pathname);
    if (route === undefined) { res.writeHead(404); res.end(); return; }
    Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: `Bearer ${ensurePetToken()}` };
  const openEvents = async (path) => {
    const abort = new AbortController();
    const res = await fetch(base + path, { headers: auth, signal: abort.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    void (async () => {
      try { for (;;) { const { value, done } = await reader.read(); if (done) break; raw += decoder.decode(value, { stream: true }); } } catch { /* aborted */ }
    })();
    const frames = () => raw.split("\n\n").slice(0, -1).filter((block) => !block.startsWith(":")).map((block) => {
      const frame = {};
      for (const line of block.split("\n")) {
        const i = line.indexOf(": ");
        if (line.slice(0, i) === "data") frame.data = JSON.parse(line.slice(i + 2));
        else frame[line.slice(0, i)] = line.slice(i + 2);
      }
      return frame;
    });
    return { frames, raw: () => raw, close: () => abort.abort() };
  };

  freshBar();
  let clock = Date.now();
  const soon = new Date(clock + 60_000).toISOString();
  const later = new Date(clock + 120_000).toISOString();
  const { state, service } = fakeSchedule([
    { id: "s1", kind: "at", title: "第一个", prompt: "提醒：第一个", scheduledAt: soon, status: "active", target: { kind: "session", sessionId: SID } },
    { id: "s2", kind: "daily", title: "第二个", prompt: "提醒：第二个", scheduledAt: later, status: "active", target: { kind: "session", sessionId: SID } },
  ]);
  const bar = startPetBar({ sessionId: () => SID, schedule: () => service, model: () => ({ provider: "p", model: "m" }), isCurrent: () => true, now: () => clock });
  await bar.refresh();
  bar.link.starting();
  bar.link.poll("reply");
  const listeners = globalThis[BAR_SLOT].listeners.size;
  // The first reminder's time has passed (the Host has not said anything yet): a client connecting now
  // must not be told it is still ahead.
  clock += 61_000;
  const lists = state.lists;
  const stream = await openEvents(PET_ROUTES.events);
  await waitFor(() => stream.frames().some((f) => f.event === "bar"));
  const frames = stream.frames();
  check("stream: hello says the server sends `event: bar`", frames[0]?.event === "hello" && frames[0].data.bar === true && frames[0].data.board === true,
    JSON.stringify(frames[0]));
  check("stream: hello, status, board, then the status bar",
    frames.map((f) => f.event).join() === "hello,status,board,bar", frames.map((f) => f.event).join());
  const first = frames.find((f) => f.event === "bar")?.data;
  check("stream: the bar is worked out for the moment the client connects (the reminder just due is gone)",
    first?.next?.id === "s2" && first.next.repeat === true && first.wechat.state === "up" && first.model.model === "m", JSON.stringify(first));
  await waitFor(() => state.lists > lists, 1000);
  check("stream: a client connecting also has the reminders listed again", state.lists > lists, `${lists} → ${state.lists}`);
  const firstRev = first?.rev ?? 0;
  bar.link.down("stopped");
  await waitFor(() => stream.frames().filter((f) => f.event === "bar").length >= 2);
  const second = stream.frames().filter((f) => f.event === "bar")[1]?.data;
  check("stream: each change comes as a whole `event: bar` snapshot",
    second?.rev === firstRev + 1 && second.wechat.state === "down" && second.wechat.why === "stopped" && second.next?.id === "s2"
      && Object.keys(second).join() === "rev,at,next,wechat,model", JSON.stringify(second));
  check("stream: the stream is one more bar watcher while open", globalThis[BAR_SLOT].listeners.size === listeners + 1);
  const status = await fetch(base + PET_ROUTES.status, { headers: auth }).then((r) => r.json());
  check("status: GET status carries the same bar", status.ok === true && JSON.stringify(status.bar) === JSON.stringify(barSnapshot())
    && status.bar.wechat.why === "stopped", JSON.stringify(status.bar));
  stream.close();
  await waitFor(() => globalThis[BAR_SLOT].listeners.size === listeners, 2000);
  check("stream: a client going away stops watching the bar", globalThis[BAR_SLOT].listeners.size === listeners,
    `${globalThis[BAR_SLOT].listeners.size} vs ${listeners}`);
  bar.release();
  // No instance at all (the routes of an older build, say): the stream still has a bar frame, blank.
  freshBar();
  const blank = await openEvents(PET_ROUTES.events);
  await waitFor(() => blank.frames().some((f) => f.event === "bar"));
  const empty = blank.frames().find((f) => f.event === "bar")?.data;
  check("stream: with no bar instance, a blank snapshot (rev 0, link unknown, nothing next)",
    empty?.rev === 0 && empty.next === null && empty.wechat.state === "unknown" && empty.model.provider === "", JSON.stringify(empty));
  blank.close();
  endPetStreams();
  server.closeAllConnections?.();
  server.close();
}

console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
