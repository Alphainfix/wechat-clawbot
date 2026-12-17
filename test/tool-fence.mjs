#!/usr/bin/env node
// The tool fence (src/tool-fence.ts): which tools the WeChat session, task conversations and their
// subagents do not get, and that they are really gone from the model's tool list.
//   node test/tool-fence.mjs            (against the DSH whose .bin/dsh is newest, or DSH_NPX=<bucket>/node_modules)
// The host part builds the host's own ToolsService from the bucket (no DSH process, no network): the
// fake hosts elsewhere hide whatever they are told, which is how 2.0.0-pre's deny list looked fine
// while DSH 0.3 still sent cua_run_code to the model (audit A3).
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NPX = (() => {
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
})();
const HOST_VERSION = (() => {
  try { return JSON.parse(readFileSync(join(NPX, "@deepseek-ai/dsh/package.json"), "utf-8")).version; } catch { return "?"; }
})();

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};
/** A part that cannot run on this host, said out loud (not a pass). */
const note = (msg) => console.log(`  - ${msg}`);

const logs = [];
const { logger, setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
setLogLevel?.("error");
const origInfo = logger.info.bind(logger);
logger.info = (msg, ...rest) => { logs.push(String(msg)); return origInfo(msg, ...rest); };
const warns = [];
const origWarn = logger.warn.bind(logger);
logger.warn = (msg, ...rest) => { warns.push(String(msg)); return origWarn(msg, ...rest); };
const F = await import(join(ROOT, "lib/tool-fence.js"));
const { NOTIFY_TOOL } = await import(join(ROOT, "lib/owner-notify.js"));
const { REPORT_TOOL } = await import(join(ROOT, "lib/tasks.js"));

// ------------------------------------------------------------------ the lists
{
  const W = F.WECHAT_HIDDEN_TOOLS;
  check("lists: the WeChat list keeps notify_wechat and report_task away (the names the tools really have)",
    W.includes(NOTIFY_TOOL) && W.includes(REPORT_TOOL));
  check("lists: the WeChat list still has the old names (orchestration, Claude/Codex subagents, cordis_inspect, plugin_manager, computer use)",
    ["send_message", "subagent_fork", "list_agents", "ralph", "workflow", "claude_code", "subagent_codex", "subagent_claude_code", "cordis_inspect", "plugin_manager", "cua_run_code", "cua"].every((n) => W.includes(n)));
  check("lists: C4 adds present, create_goal / update_goal / get_goal and restart_harness to the WeChat list",
    ["present", "create_goal", "update_goal", "get_goal", "restart_harness"].every((n) => W.includes(n)));
  check("lists: image_generate, video_generate, x_search stay (and bash, web_search, subagent, the bot's own ask_user_question)",
    !["image_generate", "video_generate", "x_search", "bash", "web_search", "subagent", "ask_user_question"].some((n) => W.includes(n)));
  // The owner's choice: job_kill, apply_patch, enter_worktree and exit_worktree go too; subagent and wait_agent stay.
  const later = ["job_kill", "apply_patch", "enter_worktree", "exit_worktree"];
  check("lists: job_kill, apply_patch, enter_worktree, exit_worktree are hidden from the bot, its tasks and every subagent",
    later.every((n) => W.includes(n) && F.TASK_HIDDEN_TOOLS.includes(n) && F.SUBAGENT_HIDDEN_TOOLS.includes(n)));
  check("lists: subagent, wait_agent, job_list, job_output, write and edit stay for all three",
    !["subagent", "wait_agent", "job_list", "job_output", "write", "edit"].some((n) =>
      W.includes(n) || F.TASK_HIDDEN_TOOLS.includes(n) || F.SUBAGENT_HIDDEN_TOOLS.includes(n)));
  check("lists: a task gets the WeChat list, keeps report_task, and goes without ask_user_question and notify_wechat",
    F.TASK_HIDDEN_TOOLS.join() === [...W.filter((n) => n !== REPORT_TOOL), "ask_user_question"].join()
      && !F.TASK_HIDDEN_TOOLS.includes(REPORT_TOOL) && F.TASK_HIDDEN_TOOLS.includes(NOTIFY_TOOL));
  check("lists: a subagent gets the WeChat list and ask_user_question (its question would wait in the web UI)",
    F.SUBAGENT_HIDDEN_TOOLS.join() === [...W, "ask_user_question"].join());
  check("lists: no name twice", new Set(W).size === W.length && new Set(F.SUBAGENT_HIDDEN_TOOLS).size === F.SUBAGENT_HIDDEN_TOOLS.length);
}

// ------------------------------------------------------------------ the preset a PTC default is swapped for (the owner's choice)
{
  const presetsCtx = (roster) => ({ get: (name) => (name !== "agentPresets" || roster === undefined ? undefined
    : { compositionInventory: async () => { if (roster instanceof Error) throw roster; return roster; } }) });
  const row = (moduleName, enabled = true) => ({ entryId: null, moduleName, enabled });
  const standard = (isDefault = false, extra = {}) => ({ id: "standard", isDefault, rows: [row("@deepseek-ai/dsh-tool-fs"), row("@deepseek-ai/dsh-workflow-ptc")], ...extra });
  const ptc = (moduleName, enabled = true) => ({ id: "ptc", isDefault: true, rows: [row("@deepseek-ai/dsh-tool-fs"), row(moduleName, enabled)] });
  check("preset: the default is standard → nothing pinned (the default, as before)",
    await F.fencedPreset(presetsCtx([standard(true), { ...ptc("@deepseek-ai/dsh-tool-registry-ptc"), isDefault: false }]), "t") === undefined);
  check("preset: a default on DSH 0.3's PTC registry → standard",
    await F.fencedPreset(presetsCtx([standard(), ptc("@deepseek-ai/dsh-tool-registry-ptc")]), "t") === F.PINNED_PRESET && F.PINNED_PRESET === "standard");
  check("preset: …and on DSH 0.2.2's PTC executor",
    await F.fencedPreset(presetsCtx([standard(), ptc("@deepseek-ai/dsh-tool-executor-ptc")]), "t") === "standard");
  check("preset: a PTC row that depends on a condition counts as mounted",
    await F.fencedPreset(presetsCtx([standard(), ptc("@deepseek-ai/dsh-tool-registry-ptc", "conditional")]), "t") === "standard");
  check("preset: a disabled PTC row, or only the workflow tool's PTC package (standard has it), is no PTC default",
    await F.fencedPreset(presetsCtx([standard(), ptc("@deepseek-ai/dsh-tool-registry-ptc", false)]), "t") === undefined
      && await F.fencedPreset(presetsCtx([standard(), ptc("@deepseek-ai/dsh-workflow-ptc")]), "t") === undefined);
  check("preset: standard missing or broken → the default (with a warning), never a preset that cannot mount",
    await F.fencedPreset(presetsCtx([ptc("@deepseek-ai/dsh-tool-registry-ptc")]), "t") === undefined
      && await F.fencedPreset(presetsCtx([standard(false, { broken: "bad row" }), ptc("@deepseek-ai/dsh-tool-registry-ptc")]), "t") === undefined);
  check("preset: no preset service, no inventory, or one that throws → the default",
    await F.fencedPreset(presetsCtx(undefined), "t") === undefined
      && await F.fencedPreset({ get: () => ({}) }, "t") === undefined
      && await F.fencedPreset(presetsCtx(new Error("registry down")), "t") === undefined
      && await F.fencedPreset({ get: () => { throw new Error("no get"); } }, "t") === undefined);
}

// ------------------------------------------------------------------ fake hosts: the parts a real one cannot show
function fakeAgent(id, opts = {}) {
  const restricts = [];
  const guards = [];
  const listeners = [];
  let root;
  const offered = new Set(opts.offered ?? []);
  const tools = {
    restrict: ({ deny }) => {
      for (const n of deny) if (opts.unknown?.has(n)) throw new Error(`unknown global tool "${n}"`);
      restricts.push(...deny);
      return () => { for (const n of deny) restricts.splice(restricts.indexOf(n), 1); };
    },
    guard: (g) => { guards.push(g); return () => {}; },
    ...(opts.roots === false ? {} : {
      setRoot: (r) => {
        if (root) throw new Error("Only one root tool registry may be installed in each scope");
        root = r;
        r.include({ get: (n) => (offered.has(n) && !restricts.includes(n) ? { name: n } : undefined), getAll: () => [...offered].filter((n) => !restricts.includes(n)).map((name) => ({ name })) });
        return () => {};
      },
    }),
    getAll: () => (root ? root.getAll() : [...offered].filter((n) => !restricts.includes(n)).map((name) => ({ name }))),
  };
  const agent = {
    id, session: { header: opts.parent ? { parentSession: opts.parent } : {} },
    ctx: {
      tools,
      ...(opts.events === false ? {} : { on: (name, cb, prepend) => { listeners.push([name, cb, prepend === true]); return () => {}; } }),
      // The host's services as the agent's scope resolves them: here only the schedule service, when given.
      get: (name) => (name === "schedule" ? opts.schedule : undefined),
    },
  };
  return { agent, restricts, guards, listeners, offered, rootOf: () => root };
}
/** One scheduled task as the host's schedule service answers it (dsh-schedule's catalog entry, DSH 0.2.2 and 0.3). */
const scheduled = (id, sessionId, involved = [sessionId], status = "active") => ({
  id, title: `title of ${id}`, prompt: `prompt of ${id}`, kind: "rrule", rrule: "DTSTART;TZID=America/New_York:20261216T090000\nRRULE:FREQ=DAILY",
  scheduledAt: "2026-12-17T14:00:00.000Z", target: { kind: "session", sessionId }, involvedSessionIds: involved, status,
  createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z",
});
/** A schedule service over the test's own tasks: what the fence reads (view, catalog). `broken` makes both fail. */
function fakeSchedules(entries, opts = {}) {
  const tasks = new Map(entries.map((e) => [e.id, e]));
  const looked = [];
  return {
    tasks, looked,
    view: async ({ id }) => {
      looked.push(id);
      if (opts.broken) throw new Error("the schedule storage is not loaded");
      return tasks.get(id) ?? { id, code: "schedule_not_found" };
    },
    catalog: async () => {
      if (opts.broken || opts.noCatalog) throw new Error("the schedule storage is not loaded");
      return [...tasks.values()];
    },
  };
}
{
  const a = fakeAgent("wechat-main", { offered: ["bash", "present", "cua_run_code"] });
  check("fence: returns false for nothing to fence (no agent, no tools)", !F.fenceAgent(undefined, ["x"], "t") && !F.fenceAgent({ id: "a" }, ["x"], "t"));
  check("fence: fences an agent", F.fenceAgent(a.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session"));
  check("fence: one restriction per name", a.restricts.length === F.WECHAT_HIDDEN_TOOLS.length);
  check("fence: a root of our own, a guard, and the guard for schedule calls (G1c)", a.rootOf() !== undefined && a.guards.length === 2);
  check("fence: the listed tools leave out the hidden ones", a.agent.ctx.tools.getAll().map((d) => d.name).join() === "bash");
  check("fence: the guard refuses a hidden name and lets others through",
    /not available/.test(a.guards[0]({ name: "cua_run_code" }) ?? "") && a.guards[0]({ name: "bash" }) === undefined);
  F.fenceAgent(a.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  check("fence: again with the same list changes nothing", a.restricts.length === F.WECHAT_HIDDEN_TOOLS.length && a.guards.length === 2);
  F.fenceAgent(a.agent, ["present"], "WeChat session");
  check("fence: a shorter list lifts the other restrictions and the root follows it",
    a.restricts.join() === "present" && a.agent.ctx.tools.getAll().map((d) => d.name).sort().join() === "bash,cua_run_code"
      && a.guards[0]({ name: "cua_run_code" }) === undefined && a.guards.length === 2);
  check("fence: fencedNames reads the list", F.fencedNames(a.agent)?.join() === "present" && F.fencedNames({}) === undefined);

  // A PTC agent: its root lists run_code only; ours would turn it native.
  const p = fakeAgent("s-ptc", { offered: ["run_code"] });
  logs.length = 0;
  F.fenceAgent(p.agent, F.TASK_HIDDEN_TOOLS, "task s-ptc");
  check("fence: no root of our own on a PTC agent (restrictions and the guards still)", p.rootOf() === undefined && p.guards.length === 2 && p.restricts.length > 0);
  check("fence: …and the log says so", logs.some((l) => /no root of our own \(it runs on a PTC root\)/.test(l)), logs.join(" | "));

  // An older host: no roots; restrict throws for a name it does not know.
  const o = fakeAgent("s-old", { roots: false, offered: ["bash", "plugin_manager", "send_message"], unknown: new Set(["cua_run_code", "cua", "present"]) });
  o.agent.ctx.tools.getAll = undefined;
  o.agent.ctx.tools.definitions = () => [...o.offered].filter((n) => !o.restricts.includes(n) || n === "send_message").map((name) => ({ name }));
  logs.length = 0;
  F.fenceAgent(o.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  check("fence (older host): an unknown name is skipped, the rest still restricted",
    !o.restricts.includes("cua_run_code") && o.restricts.includes("plugin_manager") && o.restricts.includes("notify_wechat"));
  const line = logs.find((l) => /WeChat session hides/.test(l)) ?? "";
  check("fence (older host): the log claims only what left the list, and names what is still there",
    /hides -> plugin_manager;/.test(line) && /STILL LISTED -> send_message \(refused when called\)/.test(line) && /the host does not know cua_run_code, cua, present/.test(line), line);

  // A host whose tool list cannot be read: the log says what was asked, not that it worked.
  const u = fakeAgent("s-u", { roots: false });
  u.agent.ctx.tools.getAll = undefined;
  logs.length = 0;
  F.fenceAgent(u.agent, ["present"], "task s-u");
  check("fence: no tool list to read → \"asked the host\", no \"hides\"", logs.some((l) => /asked the host to hide present/.test(l)) && !logs.some((l) => / hides -> /.test(l)), logs.join(" | "));

  // Computer use's prompt section is withdrawn while its tools are hidden (empty text withdraws; leaving it out would not).
  const c = fakeAgent("wechat-2", { offered: ["bash"] });
  F.fenceAgent(c.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  const assemble = c.listeners.find(([n]) => n === "system-prompt/assemble")?.[1];
  const assembly = { sections: [{ name: "persona", text: "be nice" }, { name: "computer-use:dsh-cua", text: "use cua_run_code like this" }], contexts: [] };
  const out = assemble ? await assemble(assembly, {}, async () => assembly) : undefined;
  check("prompt: the computer-use section is withdrawn (empty text), the rest untouched",
    out?.sections?.[1]?.text === "" && out?.sections?.[0]?.text === "be nice" && out.sections.length === 2, JSON.stringify(out?.sections));
  const goal = { sections: [{ name: "tool:goal", text: "create goals unasked" }], contexts: [] };
  const outGoal = await assemble(goal, {}, async () => goal);
  check("prompt: the goals' section is withdrawn with their tools",
    outGoal?.sections?.[0]?.text === "", JSON.stringify(outGoal?.sections));
  // G1b F2: a round for someone else does not carry the owner's long-term memory; the owner's next round does.
  const mem = { sections: [{ name: "wechat-memory", text: "## 用户记忆（长期）\n- 机主的事" }, { name: "wechat-guidance", text: "rules" }], contexts: [] };
  const ownerMem = await assemble(mem, {}, async () => mem);
  F.setGuestRound(c.agent, "friend-1");
  const guestMem = await assemble(mem, {}, async () => mem);
  F.setGuestRound(c.agent, undefined);
  const backMem = await assemble(mem, {}, async () => mem);
  check("prompt: a guest round withdraws the owner's memory section (wechat-memory) and keeps the bot's rules; the owner's rounds keep it",
    F.GUEST_WITHDRAWN_SECTIONS.includes("wechat-memory") && ownerMem === mem && guestMem?.sections?.[0]?.text === "" && guestMem?.sections?.[1]?.text === "rules"
      && backMem === mem, JSON.stringify({ owner: ownerMem?.sections, guest: guestMem?.sections, back: backMem?.sections }));
  const refuse = c.listeners.find(([n]) => n === "tools/pre-execute");
  const passed = [];
  const nextOk = () => { passed.push(1); return Promise.resolve({ kind: "allow" }); };
  const deny = refuse ? await refuse[1]({ name: "cua_run_code" }, nextOk) : undefined;
  const allow = refuse ? await refuse[1]({ name: "bash" }, nextOk) : undefined;
  check("refusal: first in tools/pre-execute (prepended), denies a hidden name before anything else runs, passes the rest on",
    refuse?.[2] === true && deny?.kind === "deny" && /cua_run_code" is not available/.test(deny?.reason ?? "") && allow?.kind === "allow" && passed.length === 1,
    JSON.stringify({ prepend: refuse?.[2], deny, allow }));
  F.fenceAgent(c.agent, ["present"], "WeChat session");
  const out2 = await assemble(assembly, {}, async () => assembly);
  const allow2 = await refuse[1]({ name: "cua_run_code" }, nextOk);
  check("prompt and refusal: …and all stays when those tools are not hidden", out2 === assembly && allow2?.kind === "allow");
  check("fence: a fence that fails is a warning and false, never a throw",
    F.fenceAgent({ get ctx() { throw new Error("inactive context"); } }, ["x"], "t") === false);
}

// ------------------------------------------------------------------ G1a: schedules, sections, the identity note, PTC, late names
{
  // F1: a schedule that would open a session of its own is turned down; this_session goes on.
  const s = fakeAgent("wechat-s", { offered: ["bash", "schedule_create", "schedule_edit"], schedule: fakeSchedules([scheduled("x", "wechat-s")]) });
  F.fenceAgent(s.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  const pre = s.listeners.find(([n]) => n === "tools/pre-execute")?.[1];
  const nextOk = () => Promise.resolve({ kind: "allow" });
  const decide = async (name, args) => (await pre({ name, arguments: args }, nextOk))?.kind;
  const refused = [];
  for (const name of ["schedule_create", "schedule_edit"]) {
    for (const target of ["new", "new_once"]) {
      refused.push(await decide(name, { title: "t", prompt: "p", rrule: "RRULE:FREQ=DAILY", target }) === "deny");
      refused.push(/not available in this conversation: use target "this_session"/.test(s.guards[0]({ name, arguments: { target } }) ?? ""));
    }
  }
  check("schedules: schedule_create / schedule_edit with target new or new_once are refused (pre-execute and guard)", refused.every(Boolean), refused.join());
  check("schedules: …also when the host kept the arguments as text",
    await decide("schedule_create", JSON.stringify({ target: "new_once" })) === "deny" && /schedule_edit with target "new" /.test(s.guards[0]({ name: "schedule_edit", arguments: '{"target":"new"}' }) ?? ""));
  check("schedules: this_session, an edit without a target (of a reminder of its own), and other tools go on",
    await decide("schedule_create", { target: "this_session" }) === "allow" && await decide("schedule_edit", { id: "x", active: false }) === "allow"
      && await decide("bash", { target: "new" }) === "allow" && s.guards[0]({ name: "schedule_create", arguments: { target: "this_session" } }) === undefined);
  // A task's and a subagent's lists get the same rule (it belongs to every fence, not to a list).
  const t = fakeAgent("task-s", { offered: ["schedule_create"] });
  F.fenceAgent(t.agent, F.TASK_HIDDEN_TOOLS, "task task-s");
  const sub = fakeAgent("sub-s", { offered: ["schedule_create"] });
  F.fenceAgent(sub.agent, F.SUBAGENT_HIDDEN_TOOLS, "subagent sub-s (of wechat-s)");
  check("schedules: a task and a subagent are refused the same way",
    [t, sub].every((x) => /target "new"/.test(x.guards[0]({ name: "schedule_create", arguments: { target: "new" } }) ?? "")));

  // F3: sections named after a hidden tool are withdrawn; the rest stay.
  const assemble = s.listeners.find(([n]) => n === "system-prompt/assemble")?.[1];
  const assembly = { sections: ["tool:ralph", "tool:workflow", "tool:bash", "tool:schedule", "tool:subagent", "persona"].map((name) => ({ name, text: `about ${name}` })), contexts: [] };
  const out = await assemble(assembly, {}, async () => assembly);
  const text = Object.fromEntries(out.sections.map((x) => [x.name, x.text]));
  check("prompt: tool:ralph and tool:workflow are withdrawn with their tools; tool:bash, tool:schedule, tool:subagent stay",
    text["tool:ralph"] === "" && text["tool:workflow"] === "" && text["tool:bash"] === "about tool:bash" && text["tool:schedule"] === "about tool:schedule"
      && text["tool:subagent"] === "about tool:subagent" && text.persona === "about persona", JSON.stringify(text));

  // F3: the identity note (DSH 0.3) gets the agent's own copy without the tool names.
  const contexts = [];
  const disposed = [];
  const promptService = {
    context: (c) => { contexts.push(c); return () => { disposed.push(c.name); }; },
    getContextOrder: (name) => (name === "SUBAGENT_DELEGATION" ? 120 : undefined),
  };
  let names = { self: "child-1", parent: "lead" };
  const subagentsService = { namesOf: () => { if (names instanceof Error) throw names; return names; } };
  const withServices = (f, services) => { f.agent.ctx.get = (name) => services[name]; return f; };
  const i = withServices(fakeAgent("sub-i", { offered: ["bash"] }), { systemPrompt: promptService, subagents: subagentsService });
  F.fenceAgent(i.agent, F.SUBAGENT_HIDDEN_TOOLS, "subagent sub-i (of wechat-main)");
  const c = contexts[0];
  const childText = c?.text({ agent: i.agent }) ?? "";
  names = { self: "lead" };
  const rootText = c?.text({ agent: i.agent }) ?? "";
  names = Object.assign(new Error("no active root"), { name: "SubagentError", code: "UNAUTHORIZED" });
  const failedText = c?.text({ agent: i.agent });
  check("identity: one copy of subagent:identity on the agent's scope, at the host's order, required, not interpolated",
    contexts.length === 1 && c.name === "subagent:identity" && c.order === 120 && c.required === true && c.interpolate === false, JSON.stringify(contexts.map((x) => ({ ...x, text: typeof x.text }))));
  check("identity: it says who the agent is and names no tool (send_message, list_agents)",
    childText === 'You are a subagent delegated by agent "lead".\nYour name is "child-1".' && rootText === 'You are the root agent. Your name is "lead".'
      && failedText === "" && c.text({}) === "", JSON.stringify({ childText, rootText, failedText }));
  F.fenceAgent(i.agent, F.SUBAGENT_HIDDEN_TOOLS, "subagent sub-i (of wechat-main)");
  F.fenceAgent(i.agent, F.WECHAT_HIDDEN_TOOLS, "subagent sub-i (of wechat-main)");
  check("identity: fencing again keeps the one copy", contexts.length === 1 && disposed.length === 0);
  F.fenceAgent(i.agent, ["present"], "subagent sub-i (of wechat-main)");
  check("identity: a list that hides neither tool takes the copy back", disposed.join() === "subagent:identity");
  const old = withServices(fakeAgent("sub-old", { offered: ["bash"] }), { systemPrompt: promptService, subagents: {} });
  contexts.length = 0;
  F.fenceAgent(old.agent, F.SUBAGENT_HIDDEN_TOOLS, "subagent sub-old (of wechat-main)");
  check("identity: no copy where the host does not compose the note (DSH 0.2.2: no namesOf)", contexts.length === 0);

  // F4: a PTC agent: what its programs can call counts as listed, so the log does not call it absent.
  const p = fakeAgent("s-ptc2", { offered: ["run_code"] });
  const own = new Set(["cua_run_code", "bash"]);
  const inherited = new Set(["present", "plugin_manager"]);
  p.agent.ctx.tools.registered = (name) => (own.has(name) || (inherited.has(name) && !p.restricts.includes(name)) ? { name } : undefined);
  logs.length = 0;
  F.fenceAgent(p.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  const ptcLine = logs.find((l) => /WeChat session hides/.test(l)) ?? "";
  check("PTC: restricted inherited tools leave its programs' SDK (hides -> present, plugin_manager); own-scope cua_run_code is STILL LISTED in run_code's SDK",
    /hides -> plugin_manager, present;/.test(ptcLine) && /STILL LISTED -> cua_run_code \(in run_code's SDK\) \(refused when called\)/.test(ptcLine)
      && !/not offered right now -> [^;]*cua_run_code/.test(ptcLine) && /no root of our own \(it runs on a PTC root\): its programs can still call/.test(ptcLine), ptcLine);

  // F5: an older host refuses to restrict a name it does not know; once it offers it, the name is restricted.
  const notYet = new Set(["cua_run_code", "cua", "present"]);
  const o = fakeAgent("s-late", { roots: false, offered: ["bash"], unknown: notYet });
  o.agent.ctx.tools.getAll = undefined;
  o.agent.ctx.tools.definitions = () => [...o.offered].filter((n) => !o.restricts.includes(n)).map((name) => ({ name }));
  F.fenceAgent(o.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  for (const n of ["cua_run_code", "present"]) { o.offered.add(n); notYet.delete(n); }
  logs.length = 0;
  F.fenceAgent(o.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session"); // what bridge.ts does at each message
  const lateLine = logs.find((l) => /offered only after the fence/.test(l)) ?? "";
  check("late names (older host): fenced again, a name the host learnt meanwhile is restricted and logged as hidden",
    o.restricts.includes("cua_run_code") && o.restricts.includes("present") && !o.restricts.includes("cua")
      && /WeChat session hides -> cua_run_code, present; offered only after the fence was set/.test(lateLine), lateLine || logs.join(" | "));
  logs.length = 0;
  F.fenceAgent(o.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  check("late names: nothing new, nothing tried twice, nothing logged", logs.length === 0 && o.restricts.filter((n) => n === "cua_run_code").length === 1);
  // …and through the host's tools/change event, for an agent nobody fences again.
  const qNotYet = new Set(["cua"]);
  const q = fakeAgent("wechat-main", { roots: false, offered: ["bash"], unknown: qNotYet });
  q.agent.ctx.tools.getAll = undefined;
  q.agent.ctx.tools.definitions = () => [...q.offered].filter((n) => !q.restricts.includes(n)).map((name) => ({ name }));
  const handlers = [];
  const qctx = { agents: { get: (id) => (String(id) === "wechat-main" ? q.agent : undefined), list: () => [q.agent] }, on: (name, cb) => { handlers.push([name, cb]); return () => {}; } };
  F.installToolFences(qctx, { wechatSession: () => "wechat-main", isTaskSession: () => false, isCurrent: () => true });
  const change = handlers.find(([n]) => n === "tools/change")?.[1];
  check("late names: fenced at install, cua not restricted yet (the host does not know it)", F.fencedNames(q.agent)?.includes("cua") && !q.restricts.includes("cua"));
  q.offered.add("cua");
  qNotYet.delete("cua");
  change?.(); change?.(); // a burst of changes: one pass after it
  await new Promise((r) => setTimeout(r, 400));
  check("late names: the host's tools/change brings a restriction for a name it did not know at the fence", typeof change === "function" && q.restricts.includes("cua"), q.restricts.join());
  // Client tests B5: DSH shutting down unregisters tools (tools/change) and stops this plugin's context before
  // the pass runs; the agents are then out of reach, which is no reason for a WARN on every exit.
  let active = true;
  const stopping = [];
  const sctx = {
    get agents() {
      if (!active) throw new Error('cannot get required service "agents" in inactive context');
      return { get: () => undefined, list: () => [] };
    },
    on: (name, cb) => { stopping.push([name, cb]); return () => {}; },
  };
  F.installToolFences(sctx, { wechatSession: () => "wechat-main", isTaskSession: () => false, isCurrent: () => true });
  const before = warns.length;
  stopping.find(([n]) => n === "tools/change")?.[1]?.();
  active = false;
  await new Promise((r) => setTimeout(r, 400));
  check("client tests B5: a pass after DSH stopped the plugin's context logs no WARN", warns.length === before, warns.slice(before).join(" | "));
}

// ------------------------------------------------------------------ G1c: the scheduled tasks of other conversations
{
  // The host lets any conversation read, rewrite or delete any scheduled task. In a fenced conversation
  // only its own are within reach: those that deliver into it (view, change, cancel), and those it made
  // that deliver elsewhere now (view, pause, delete). "other-1" is a separate session the owner runs on a
  // schedule; its task must stay as it is.
  const wid = "wechat-c";
  const tasks = fakeSchedules([
    scheduled("own-1", wid),
    scheduled("own-2", wid, [wid], "paused"),
    scheduled("made-1", "other-1", [wid, "other-1"]),
    scheduled("other-1", "other-1"),
    scheduled("task-own", "task-c"),
  ]);
  const w = fakeAgent(wid, { offered: ["bash", "schedule_create", "schedule_list", "schedule_view", "schedule_edit"], schedule: tasks });
  F.fenceAgent(w.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", wid);
  const listenersOf = (f, event) => f.listeners.filter(([n]) => n === event).map(([, cb]) => cb);
  // One call as the host makes it: pre-execute (ours first, the policies after it), then the guards, all
  // with the same exec object.
  const call = async (f, name, args) => {
    const exec = { name, arguments: args };
    let policies = false;
    const decision = await listenersOf(f, "tools/pre-execute")[0](exec, () => { policies = true; return Promise.resolve({ kind: "allow" }); });
    const guarded = decision?.kind === "allow" ? f.guards.map((g) => g(exec)).find((r) => r !== undefined) : undefined;
    return { allowed: decision?.kind === "allow" && guarded === undefined, policies, reason: decision?.reason ?? guarded ?? "" };
  };
  const allowedAll = async (f, list) => (await Promise.all(list.map(([name, args]) => call(f, name, args)))).map((r, i) => (r.allowed && r.policies ? "" : `${list[i][0]} ${JSON.stringify(list[i][1])}: ${r.reason}`)).filter(Boolean);
  const refusedAll = async (f, list, pattern) => (await Promise.all(list.map(([name, args]) => call(f, name, args)))).map((r, i) => (!r.allowed && !r.policies && pattern.test(r.reason) ? "" : `${list[i][0]} ${JSON.stringify(list[i][1])}: ${r.allowed ? "allowed" : r.reason}`)).filter(Boolean);

  const ownCalls = [
    ["schedule_view", { id: "own-1" }],
    ["schedule_edit", { id: "own-1", action: "update", prompt: "new words", rrule: "DTSTART:20261218T150000Z\nRRULE:FREQ=DAILY;COUNT=1" }],
    ["schedule_edit", { id: "own-2", action: "update", active: true }],
    ["schedule_edit", { id: "own-1", action: "delete" }],
  ];
  const ownMiss = await allowedAll(w, ownCalls);
  check("schedules (G1c): the conversation's own reminders can be viewed, changed, resumed and cancelled (the policies and the guard see them)",
    ownMiss.length === 0, ownMiss.join(" | "));
  logs.length = 0;
  const foreign = await refusedAll(w, [
    ["schedule_view", { id: "other-1" }],
    ["schedule_edit", { id: "other-1", action: "update", prompt: "do something else" }],
    ["schedule_edit", { id: "other-1", action: "update", active: false }],
    ["schedule_edit", { id: "other-1", action: "update", target: "this_session" }],
    ["schedule_edit", { id: "other-1", action: "delete" }],
    ["schedule_view", { id: "task-own" }],
  ], /^The scheduled task "(other-1|task-own)" belongs to another conversation: this conversation can only view, change or cancel its own reminders \(the ones that come back here\)\. The owner can change that one in the DSH web UI\.$/);
  check("schedules (G1c): another conversation's task is refused (view, new prompt, pause, retarget, delete), before any policy, with a plain reason",
    foreign.length === 0, foreign.join(" | "));
  check("schedules (G1c): …and the log names the call and the task",
    logs.some((l) => l === "tool fence: WeChat session: schedule_edit of other-1 refused: it belongs to another conversation")
      && logs.some((l) => l === "tool fence: WeChat session: schedule_view of other-1 refused: it belongs to another conversation"), logs.join(" | "));
  const madeOk = await allowedAll(w, [
    ["schedule_view", { id: "made-1" }],
    ["schedule_edit", { id: "made-1", action: "update", active: false }],
    ["schedule_edit", { id: "made-1", action: "update", active: false, expectedUpdatedAt: "2026-12-16T00:00:00.000Z" }],
    ["schedule_edit", { id: "made-1", action: "delete" }],
  ]);
  const madeNo = await refusedAll(w, [
    ["schedule_edit", { id: "made-1", action: "update", prompt: "do something else" }],
    ["schedule_edit", { id: "made-1", action: "update", rrule: "DTSTART:20261218T150000Z\nRRULE:FREQ=HOURLY" }],
    ["schedule_edit", { id: "made-1", action: "update", title: "another title" }],
    ["schedule_edit", { id: "made-1", action: "update", target: "this_session" }],
    ["schedule_edit", { id: "made-1", action: "update", active: true }],
    ["schedule_edit", { id: "made-1", action: "update", active: false, prompt: "and new words" }],
  ], /^The scheduled task "made-1" now delivers to another conversation: here it can only be viewed, paused \(active false\) or deleted, not changed\. The owner can change it in the DSH web UI\.$/);
  check("schedules (G1c): a task made here that delivers elsewhere now can be viewed, paused and deleted, never rewritten, retargeted or resumed",
    madeOk.length === 0 && madeNo.length === 0, [...madeOk, ...madeNo].join(" | "));
  const noId = await call(w, "schedule_edit", { action: "delete" });
  const unknownId = await call(w, "schedule_view", { id: "gone-1" });
  const asTextForeign = await call(w, "schedule_edit", JSON.stringify({ id: "other-1", action: "delete" }));
  const asTextOwn = await call(w, "schedule_edit", JSON.stringify({ id: "own-1", action: "delete" }));
  check("schedules (G1c): a call without an id is refused; an id the host does not know goes on (the host answers it); arguments kept as text are read",
    !noId.allowed && /^schedule_edit needs the id of one of this conversation's scheduled tasks\.$/.test(noId.reason) && unknownId.allowed
      && !asTextForeign.allowed && /belongs to another conversation/.test(asTextForeign.reason) && asTextOwn.allowed,
    JSON.stringify({ noId, unknownId, asTextForeign, asTextOwn }));
  warns.length = 0;
  const blind = fakeAgent("wechat-blind", { offered: ["schedule_edit"] });
  F.fenceAgent(blind.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", "wechat-blind");
  const broken = fakeAgent("wechat-broken", { offered: ["schedule_edit"], schedule: fakeSchedules([scheduled("own-b", "wechat-broken")], { broken: true }) });
  F.fenceAgent(broken.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", "wechat-broken");
  const lookupFailed = await refusedAll(blind, [["schedule_view", { id: "own-b" }]], /^Could not check which conversation the scheduled task "own-b" belongs to, so it was left alone\. Try again later\.$/);
  lookupFailed.push(...await refusedAll(broken, [["schedule_edit", { id: "own-b", action: "delete" }]], /^Could not check which conversation/));
  check("schedules (G1c): when the task cannot be looked up (no schedule service, or it fails) the call is refused, and the log says why",
    lookupFailed.length === 0 && warns.some((l) => /schedule_view of own-b: could not look the task up \(Error: no schedule service on this agent\); refused/.test(l))
      && warns.some((l) => /schedule_edit of own-b: could not look the task up \(Error: the schedule storage is not loaded\); refused/.test(l)),
    `${lookupFailed.join(" | ")} || ${warns.join(" | ")}`);
  // The guard: a schedule_view / schedule_edit our refusal did not look at (another listener's copy, a
  // host path around pre-execute) is refused; the one it let through is not.
  const scheduleGuard = (f, exec) => f.guards.map((g) => g(exec)).find((r) => r !== undefined);
  const vetted = { name: "schedule_edit", arguments: { id: "own-1", action: "delete" } };
  await listenersOf(w, "tools/pre-execute")[0](vetted, () => Promise.resolve({ kind: "allow" }));
  check("schedules (G1c): the guard refuses a schedule_view / schedule_edit the refusal did not look at, even with the same words, and lets the looked-at one go on",
    scheduleGuard(w, vetted) === undefined
      && /^schedule_edit is not available in this conversation right now: which conversation the task belongs to could not be checked\.$/.test(scheduleGuard(w, { ...vetted }) ?? "")
      && /could not be checked/.test(scheduleGuard(w, { name: "schedule_view", arguments: { id: "own-1" } }) ?? ""),
    String(scheduleGuard(w, { ...vetted })));

  // schedule_list: the host lists every task; the fence keeps the conversation's own and counts again, around
  // the call itself (tools/execute): the host renders the model's text from the filtered value, and its spill
  // policy (tools/post-execute) bounds and saves only that (G1c-R1).
  const executeListeners = w.listeners.filter(([n]) => n === "tools/execute");
  check("schedules (G1c-R1): the schedule_list filter sits in tools/execute, prepended (outside the host's wrappers); nothing of ours in tools/post-execute",
    executeListeners.length === 1 && executeListeners[0][2] === true && listenersOf(w, "tools/post-execute").length === 0,
    JSON.stringify(w.listeners.map(([n, , p]) => `${n}${p ? " (prepended)" : ""}`)));
  // (Missing: every check below fails instead of the suite stopping.)
  const around = executeListeners[0]?.[1] ?? (async () => undefined);
  const entry = (id) => tasks.tasks.get(id);
  const page = (ids, total, extra = {}) => ({ items: ids.map(entry), shown: ids.length, total, limit: 100, offset: 0, ...extra });
  /** One schedule_list call as the host makes it: the result `next()` (the wrappers inside ours and the tool) returns. */
  const listed = async (value, args = {}, result = { isError: false, value }) => around({ name: "schedule_list", arguments: args }, () => Promise.resolve(result));
  logs.length = 0;
  const all = await listed(page(["own-1", "made-1", "other-1", "task-own", "own-2"], 5));
  check("schedules (G1c): schedule_list keeps the tasks that come back here and the ones made here (in the host's order), shown and total counted again; the log says so",
    all?.isError === false && all.value.items.map((i) => i.id).join() === "own-1,made-1,own-2" && all.value.shown === 3 && all.value.total === 3
      && all.value.limit === 100 && all.value.offset === 0 && logs.includes("tool fence: WeChat session: schedule_list shows its own 3 of 5 on this page (3 in all)"),
    `${JSON.stringify(all?.value?.items?.map((i) => i.id))} ${JSON.stringify({ shown: all?.value?.shown, total: all?.value?.total })} | ${logs.join(" | ")}`);
  const activeOnly = await listed(page(["own-1", "made-1", "other-1", "task-own"], 4), { active: true });
  const inactiveIn = { isError: false, value: page(["own-2"], 1) };
  const inactiveOnly = await listed(undefined, { active: false }, inactiveIn);
  check("schedules (G1c): …with the active filter, total counts the conversation's own active (or inactive) tasks only",
    activeOnly?.value?.items.map((i) => i.id).join() === "own-1,made-1" && activeOnly.value.total === 2 && inactiveOnly === inactiveIn,
    JSON.stringify({ active: activeOnly?.value, inactive: inactiveOnly }));
  const rendered = { isError: false, value: page(["other-1", "own-1"], 2), content: [{ type: "text", text: "other-1 and own-1" }], meta: { shown: 2 }, additionalContexts: ["an inner wrapper's note"] };
  const replaced = await listed(undefined, {}, rendered);
  check("schedules (G1c-R1): …the result the tool (or a wrapper inside ours) returned is filtered with its contexts kept, and carries none of the unfiltered text: the host renders the model's text from the filtered value",
    replaced?.isError === false && replaced.value?.items.map((i) => i.id).join() === "own-1" && replaced.value.total === 3 && replaced.additionalContexts?.[0] === "an inner wrapper's note"
      && !("content" in replaced) && !("meta" in replaced) && !JSON.stringify(replaced).includes("other-1"),
    String(JSON.stringify(replaced)).slice(0, 400));
  const ownOnly = { isError: false, value: page(["own-1", "made-1", "own-2"], 3) };
  const failed = { isError: true, error: { message: "boom" }, content: [{ type: "text", text: "other-1 failed" }] };
  const errorValue = { isError: false, value: { code: "internal_error", message: "The schedule operation failed." } };
  const olderList = { isError: false, value: [entry("other-1")] };
  const otherIn = { isError: false, value: page(["other-1"], 1) };
  const left = [await listed(undefined, {}, ownOnly), await listed(undefined, {}, failed), await listed(undefined, {}, errorValue), await listed(undefined, {}, olderList),
    await around({ name: "schedule_view", arguments: { id: "own-1" } }, () => Promise.resolve(otherIn))];
  check("schedules (G1c): …a page of its own only, a failed call, an error value, an older host's list shape and other tools are left as they are",
    [ownOnly, failed, errorValue, olderList, otherIn].every((r, i) => left[i] === r), JSON.stringify(left).slice(0, 300));
  const noCatalog = fakeAgent("wechat-nc", { offered: ["schedule_list"], schedule: fakeSchedules([scheduled("own-n", "wechat-nc"), scheduled("other-n", "other-1")], { noCatalog: true }) });
  F.fenceAgent(noCatalog.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", "wechat-nc");
  const nc = await listenersOf(noCatalog, "tools/execute")[0]?.({ name: "schedule_list", arguments: {} },
    () => Promise.resolve({ isError: false, value: { items: [scheduled("other-n", "other-1"), scheduled("own-n", "wechat-nc")], shown: 2, total: 2, limit: 100, offset: 0 } }));
  check("schedules (G1c): …when the host's catalog cannot be read, the page's own targets decide and total counts what is left",
    nc?.value?.items.map((i) => i.id).join() === "own-n" && nc.value.total === 1, JSON.stringify(nc?.value));
  const deaf = fakeAgent("wechat-deaf", { offered: ["schedule_list", "schedule_view"], events: false, schedule: tasks });
  F.fenceAgent(deaf.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", "wechat-deaf");
  check("schedules (G1c): an agent without events (nothing can look up or filter) has schedule_list and schedule_view refused by the guard",
    /^schedule_list is not available in this conversation: it could not be limited to this conversation's own tasks\.$/.test(scheduleGuard(deaf, { name: "schedule_list", arguments: {} }) ?? "")
      && /could not be checked/.test(scheduleGuard(deaf, { name: "schedule_view", arguments: { id: "own-1" } }) ?? ""),
    String(scheduleGuard(deaf, { name: "schedule_list", arguments: {} })));

  // A task conversation and the WeChat session's subagent: each conversation's own.
  const t = fakeAgent("task-c", { offered: ["schedule_view", "schedule_edit"], schedule: tasks });
  F.fenceAgent(t.agent, F.TASK_HIDDEN_TOOLS, "task task-c", "task-c");
  const taskOwn = await allowedAll(t, [["schedule_view", { id: "task-own" }], ["schedule_edit", { id: "task-own", action: "update", prompt: "new words" }]]);
  const taskNo = await refusedAll(t, [["schedule_edit", { id: "own-1", action: "delete" }], ["schedule_edit", { id: "other-1", action: "update", prompt: "x" }]], /belongs to another conversation/);
  check("schedules (G1c): a task conversation reaches its own reminders and neither the WeChat session's nor anyone else's",
    taskOwn.length === 0 && taskNo.length === 0, [...taskOwn, ...taskNo].join(" | "));
  const sub = fakeAgent("sub-c", { parent: wid, offered: ["schedule_view"], schedule: tasks });
  F.fenceAgent(sub.agent, F.SUBAGENT_HIDDEN_TOOLS, `subagent sub-c (of ${wid})`, wid);
  const subOwn = await allowedAll(sub, [["schedule_view", { id: "own-1" }]]);
  const subNo = await refusedAll(sub, [["schedule_view", { id: "other-1" }]], /belongs to another conversation/);
  check("schedules (G1c): a subagent counts the conversation it works for as its own (the host turns subagents away from schedules by itself)",
    subOwn.length === 0 && subNo.length === 0, [...subOwn, ...subNo].join(" | "));

  // Fenced again at each message: nothing is added twice. An agent an older instance of the plugin fenced
  // (no schedule parts yet) gets them when this one fences it.
  F.fenceAgent(w.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", wid);
  check("schedules (G1c): fencing the agent again adds no second refusal, filter or guard",
    listenersOf(w, "tools/pre-execute").length === 1 && listenersOf(w, "tools/execute").length === 1 && w.guards.length === 2,
    `${listenersOf(w, "tools/pre-execute").length} / ${listenersOf(w, "tools/execute").length} / ${w.guards.length}`);
  const old = fakeAgent("wechat-old", { offered: ["schedule_edit"], schedule: fakeSchedules([scheduled("other-o", "other-1")]) });
  F.fenceAgent(old.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
  const state = globalThis[Symbol.for("clawbot.tool-fence.v1")]?.get(old.agent);
  for (const key of ["own", "vetted", "scheduleChecked", "scheduleFiltered", "scheduleGuarded"]) delete state?.[key];
  F.fenceAgent(old.agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session", "wechat-old");
  const lastRefusal = listenersOf(old, "tools/pre-execute").at(-1);
  const exec = { name: "schedule_edit", arguments: { id: "other-o", action: "delete" } };
  const d = await lastRefusal?.(exec, () => Promise.resolve({ kind: "allow" }));
  check("schedules (G1c): an agent fenced before the schedule parts existed gets them the next time it is fenced",
    state !== undefined && listenersOf(old, "tools/pre-execute").length === 2 && listenersOf(old, "tools/execute").length === 2 && old.guards.length === 3
      && d?.kind === "deny" && /belongs to another conversation/.test(d.reason ?? ""),
    `${listenersOf(old, "tools/pre-execute").length} / ${listenersOf(old, "tools/execute").length} / ${old.guards.length} / ${JSON.stringify(d)}`);
}

// ------------------------------------------------------------------ which agents get which list
{
  const agents = new Map();
  const add = (id, parent) => { const f = fakeAgent(id, { parent, offered: ["bash", "present", "ask_user_question"] }); agents.set(id, f.agent); return f; };
  const listeners = [];
  const ctx = { agents: { get: (id) => agents.get(String(id)), list: () => [...agents.values()] }, on: (name, cb) => { listeners.push([name, cb]); return () => {}; } };
  const deps = { wechatSession: () => "wechat-main", isTaskSession: (id) => id.startsWith("task-") };
  add("wechat-main"); add("c-1", "wechat-main"); add("g-1", "c-1"); add("task-1"); add("tc-1", "task-1"); add("web-1"); add("wc-1", "web-1");
  const kinds = ["wechat-main", "c-1", "g-1", "task-1", "tc-1", "web-1", "wc-1"].map((id) => { const k = F.fenceKindOf(ctx, id, deps); return k ? `${k.kind}:${k.root}` : "-"; });
  check("kinds: WeChat, its subagent and theirs, a task and its subagent; the web UI's and its subagent are not ours",
    kinds.join() === "wechat:wechat-main,subagent:wechat-main,subagent:wechat-main,task:task-1,subagent:task-1,-,-", kinds.join());
  agents.delete("c-1");
  add("g-2", "c-1");
  check("kinds: a grandchild whose parent is gone is still known by the lineage kept", F.fenceKindOf(ctx, "g-2", deps)?.root === "wechat-main");
  check("kinds: hiddenToolsFor", F.hiddenToolsFor("wechat") === F.WECHAT_HIDDEN_TOOLS && F.hiddenToolsFor("task") === F.TASK_HIDDEN_TOOLS && F.hiddenToolsFor("subagent") === F.SUBAGENT_HIDDEN_TOOLS);
  check("labels: one way to name each kind", F.fenceLabel("wechat", "wechat-main") === "WeChat session" && F.fenceLabel("task", "task-1") === "task task-1"
    && F.fenceLabel("subagent", "c-1", "wechat-main") === "subagent c-1 (of wechat-main)");

  // installToolFences: agent/created, session events, the live ones now; only the current instance.
  const fresh = new Map();
  const ctx2 = { agents: { get: (id) => fresh.get(String(id)), list: () => [...fresh.values()] }, on: (name, cb) => { listeners.push([name, cb]); return () => {}; } };
  const mk = (id, parent) => { const f = fakeAgent(id, { parent, offered: ["bash", "present", "ask_user_question", "report_task"] }); fresh.set(id, f.agent); return f; };
  const live = mk("wechat-main");
  let current = true;
  listeners.length = 0;
  F.installToolFences(ctx2, { ...deps, isCurrent: () => current });
  check("install: a live WeChat agent is fenced at once", F.fencedNames(live.agent)?.join() === F.WECHAT_HIDDEN_TOOLS.join());
  const created = listeners.find(([n]) => n === "agent/created")?.[1];
  const event = listeners.find(([n]) => n === "session/event")?.[1];
  const sub = mk("sub-1", "wechat-main");
  await created?.({ agent: sub.agent, source: "fresh" });
  check("install: a subagent of the WeChat session gets the subagent list at agent/created",
    F.fencedNames(sub.agent)?.join() === F.SUBAGENT_HIDDEN_TOOLS.join() && sub.agent.ctx.tools.getAll().map((d) => d.name).join() === "bash",
    String(F.fencedNames(sub.agent)));
  const task = mk("task-9");
  await created?.({ agent: task.agent, source: "resume" });
  check("install: a resumed task keeps report_task and loses ask_user_question",
    task.agent.ctx.tools.getAll().map((d) => d.name).sort().join() === "bash,report_task");
  const web = mk("web-9");
  await created?.({ agent: web.agent, source: "fresh" });
  check("install: the web UI's conversations keep their tools", F.fencedNames(web.agent) === undefined && web.restricts.length === 0);
  const late = mk("sub-2", "task-9");
  event?.({ id: "sub-2" }, { type: "turn/start" });
  check("install: a subagent first seen by its session events is fenced there", F.fencedNames(late.agent)?.join() === F.SUBAGENT_HIDDEN_TOOLS.join());
  const { fenceTaskAgent } = await import(join(ROOT, "lib/tasks.js"));
  logs.length = 0;
  fenceTaskAgent(ctx2, "sub-2", "task-9");
  fenceTaskAgent(ctx2, "task-9");
  check("install: tasks.ts fencing the same task and subagent again names them alike, so nothing is redone or logged",
    logs.length === 0 && F.fencedNames(late.agent)?.join() === F.SUBAGENT_HIDDEN_TOOLS.join(), logs.join(" | "));
  current = false;
  const ignored = mk("sub-3", "wechat-main");
  await created?.({ agent: ignored.agent, source: "fresh" });
  event?.({ id: "sub-3" }, { type: "turn/start" });
  check("install: an older instance of the plugin does nothing", F.fencedNames(ignored.agent) === undefined);
}

// ------------------------------------------------------------------ the real host's ToolsService
console.log(`\n  host: ${HOST_VERSION} (${NPX})`);
{
  const hostFile = (p) => join(NPX, "@deepseek-ai", p);
  if (!existsSync(hostFile("dsh-tools/lib/index.js")) || !existsSync(hostFile("dsh-scope/lib/index.js"))) {
    check(`host: DSH ${HOST_VERSION} has dsh-tools and dsh-scope to build a ToolsService from`, false, "this part did not run");
  } else {
    const { Context } = await import(hostFile("cordis/lib/index.js"));
    const T = await import(hostFile("dsh-tools/lib/index.js"));
    const S = await import(hostFile("dsh-scope/lib/index.js"));
    const P = await import(hostFile("dsh-tools/lib/pipeline.js")).catch(() => ({}));
    const ctx = new Context();
    ctx.provide("systemPrompt");
    ctx.set("systemPrompt", { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 });
    ctx.plugin(T.ToolsService);
    await new Promise((r) => setTimeout(r, 20));
    const tools = ctx.tools;
    const roots = typeof tools.setRoot === "function";
    if (roots && P.NativeToolRegistry) tools.setRoot(new P.NativeToolRegistry());
    const def = (name) => T.defineTool({ name, description: name, parameters: {}, output: { schema: { type: "object", additionalProperties: false, properties: {} }, render: () => [] }, execute: async () => ({}) });
    for (const n of ["bash", "present", "plugin_manager", "image_generate", "ask_user_question"]) tools.register(def(n));
    const makeAgent = async (id) => {
      const agent = { id, session: { header: {} } };
      const sc = S.createScope(ctx, agent);
      agent.ctx = await new Promise((resolve) => sc.ctx.inject(["tools"], (c) => resolve(c)));
      return agent;
    };
    const names = (agent) => (typeof tools.getAll === "function" ? tools.getAll(agent) : tools.definitions(agent)).map((d) => d.name).sort().join();
    const wechat = await makeAgent("wechat-main");
    wechat.ctx.tools.register(def("cua_run_code")); // on the agent's own scope, as dsh-cua does
    const before = names(wechat);
    logs.length = 0;
    F.fenceAgent(wechat, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
    const after = names(wechat);
    const line = logs.find((l) => /WeChat session hides/.test(l)) ?? "";
    check(`host ${HOST_VERSION}: inherited names leave the tool list (present, plugin_manager); the rest stay (bash, image_generate, ask_user_question)`,
      before.includes("present") && !after.split(",").includes("present") && !after.split(",").includes("plugin_manager")
        && ["bash", "image_generate", "ask_user_question"].every((n) => after.split(",").includes(n)), `${before} → ${after}`);
    const guard = tools.checkGuards?.({ name: "cua_run_code", agent: wechat });
    check(`host ${HOST_VERSION}: a call to a hidden name is refused by the guard, whoever lists it`,
      /not available/.test(typeof guard === "string" ? guard : guard?.reason ?? ""), JSON.stringify(guard));
    // Real calls through the host's own pipeline. A policy that asks for an approval for everything shows
    // what got as far as the policies: on 0.3 the hidden own-scope name fails as an unknown tool before any
    // of them; where it is still listed (0.2.2) our refusal, first in line, answers before that policy.
    const asked = [];
    ctx.on("tools/pre-execute", (exec, next) => { asked.push(exec.name); return Promise.resolve({ kind: "ask", reason: "test policy" }); });
    if (!roots) {
      const N = await import(hostFile("dsh-tool-executor-native/lib/index.js"));
      tools.setExecutor(new N.NativeToolExecutor(ctx));
    }
    const run = async (agent, name) => {
      try {
        return JSON.stringify(await tools.execute({ calls: [{ id: `c-${name}`, name, arguments: "{}" }], agent, signal: new AbortController().signal }));
      } catch (err) {
        return `threw: ${String(err)}`;
      }
    };
    const called = await run(wechat, "cua_run_code");
    check(`host ${HOST_VERSION}: a real call to the hidden cua_run_code is refused before any policy or approval`
      + (roots ? " (unknown tool: our root does not offer it)" : " (our refusal, first in tools/pre-execute)"),
      asked.length === 0 && (roots ? /UNKNOWN_TOOL|unknown tool|not found/i.test(called) : /cua_run_code\\" is not available in this conversation/.test(called)),
      `${called.slice(0, 300)}; the policies saw: ${asked.join(",") || "nothing"}`);
    const visible = await run(wechat, "bash");
    check(`host ${HOST_VERSION}: …while a visible tool still goes on to the policies`, asked.includes("bash"), `${visible.slice(0, 200)}; the policies saw: ${asked.join(",")}`);
    // G1a F1: a schedule into a new session is turned down before any policy; this_session goes on.
    const targets = ["this_session", "new_once", "new"];
    tools.register(T.defineTool({
      name: "schedule_create", description: "schedule", host: "independent",
      parameters: { title: { type: "string", required: true }, prompt: { type: "string", required: true }, rrule: { type: "string", required: true }, target: { type: "string", required: true, enum: targets } },
      output: { schema: { type: "object", additionalProperties: false, properties: {} }, render: () => [] }, execute: async () => ({}),
    }));
    const schedule = async (target) => {
      try {
        return JSON.stringify(await tools.execute({ calls: [{ id: `s-${target}`, name: "schedule_create", arguments: JSON.stringify({ title: "e2e", prompt: "x", rrule: "RRULE:FREQ=DAILY", target }) }], agent: wechat, signal: new AbortController().signal }));
      } catch (err) {
        return `threw: ${String(err)}`;
      }
    };
    asked.length = 0;
    const toNew = await schedule("new");
    const toNewOnce = await schedule("new_once");
    const seenNew = asked.length;
    const toThis = await schedule("this_session");
    check(`host ${HOST_VERSION}: schedule_create with target new / new_once is refused before any policy; this_session goes on to them`,
      seenNew === 0 && /use target \\"this_session\\"/.test(toNew) && /new_once/.test(toNewOnce) && asked.includes("schedule_create"),
      `${toNew.slice(0, 200)} | ${toThis.slice(0, 120)}; the policies saw: ${asked.join(",") || "nothing"} (${seenNew} before this_session)`);
    if (roots) {
      check("host 0.3: the own-scope cua_run_code is gone from the tool list too (the root of our own)",
        before.split(",").includes("cua_run_code") && !after.split(",").includes("cua_run_code"), `${before} → ${after}`);
      check("host 0.3: …and the host resolves no entry for it (a call fails as UNKNOWN_TOOL)", tools.get("cua_run_code", wechat) === undefined && tools.get("bash", wechat)?.name === "bash");
      check("host 0.3: the log claims cua_run_code as hidden only now that it is", /hides -> [^;]*cua_run_code/.test(line) && !/STILL LISTED/.test(line), line);
      wechat.ctx.tools.register(def("create_goal"));
      tools.register(def("restart_harness"));
      check("host 0.3: names that come later stay out (own scope and inherited)", !/create_goal|restart_harness/.test(names(wechat)), names(wechat));
      const other = await makeAgent("web-1");
      other.ctx.tools.register(def("cua_run_code"));
      check("host 0.3: another agent keeps everything", ["present", "plugin_manager", "cua_run_code", "restart_harness"].every((n) => names(other).split(",").includes(n)), names(other));
      const sub = await makeAgent("sub-1");
      F.fenceAgent(sub, F.SUBAGENT_HIDDEN_TOOLS, "subagent sub-1 (of wechat-main)");
      check("host 0.3: a subagent loses ask_user_question too", !names(sub).split(",").includes("ask_user_question") && names(sub).split(",").includes("bash"), names(sub));
      // A plugin reload brings a shorter list: the root and the guard follow it; the root is never taken back.
      F.fenceAgent(wechat, ["present"], "WeChat session");
      check("host 0.3: an updated list is followed by the same root", names(wechat).split(",").includes("cua_run_code") && !names(wechat).split(",").includes("present"), names(wechat));
    } else {
      check(`host ${HOST_VERSION} (no roots): an own-scope name stays listed and the log says so, not "hides"`,
        after.split(",").includes("cua_run_code") && /STILL LISTED -> cua_run_code \(refused when called\)/.test(line) && !/hides -> [^;]*cua_run_code/.test(line), line);
    }
    // G1b C5: a round for someone other than the owner is chat only. The same fence, narrowed for the round:
    // inherited tools are restricted; the bot's own carry the bridge's per-step gate (\`when\`, DSH 0.2.2) or
    // are left out by the root (0.3). A call is refused before any policy; lifting it brings everything back.
    {
      const g = await makeAgent("guest-1");
      const gate = (name) => ({ when: async (context) => F.fenceAdmits(context?.agent, name) });
      for (const n of ["send_wechat_text", "send_wechat_file", "dispatch_task"]) g.ctx.tools.register(def(n), gate(n));
      F.fenceAgent(g, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
      // What a model step lists: 0.3 reads the root; 0.2.2 resolves the step's conditions first.
      const step = async (agent) => {
        if (roots) return names(agent).split(",");
        const set = await tools.resolve({ agent, signal: new AbortController().signal });
        try { return tools.definitions(agent, set).map((d) => d.name).sort(); } finally { set.dispose(); }
      };
      const runStep = async (agent, name) => {
        if (roots) return run(agent, name);
        const set = await tools.resolve({ agent, signal: new AbortController().signal });
        try {
          return JSON.stringify(await tools.execute({ calls: [{ id: `g-${name}`, name, arguments: "{}" }], agent, signal: new AbortController().signal, toolSet: set }));
        } catch (err) {
          return `threw: ${String(err)}`;
        } finally { set.dispose(); }
      };
      const owner = await step(g);
      asked.length = 0;
      await runStep(g, "send_wechat_file");
      check(`host ${HOST_VERSION}: in the owner's round the bot's own gated tools are listed and reach the policies`,
        ["bash", "send_wechat_file", "dispatch_task", "send_wechat_text"].every((n) => owner.includes(n)) && asked.includes("send_wechat_file"),
        `${owner}; the policies saw: ${asked.join(",") || "nothing"}`);
      logs.length = 0;
      F.setGuestRound(g, "friend-1");
      const guest = await step(g);
      const narrowed = logs.find((l) => /not the owner: chat only/.test(l)) ?? "";
      check(`host ${HOST_VERSION}: a guest round's step lists chat tools only (send_wechat_text, ask_user_question); bash, image_generate, send_wechat_file, dispatch_task leave`,
        guest.includes("send_wechat_text") && guest.includes("ask_user_question") && guest.every((n) => F.GUEST_TOOLS.includes(n))
          && F.guestRoundOf(g) === "friend-1" && /friend-1/.test(narrowed), `${owner} → ${guest} | ${narrowed || logs.join(" | ")}`);
      asked.length = 0;
      const refusedShell = await runStep(g, "bash");
      const refusedFile = await runStep(g, "send_wechat_file");
      const refused = (out) => /UNKNOWN_TOOL|unknown tool|not found|chat only|not available/i.test(out);
      check(`host ${HOST_VERSION}: in a guest round a real call to bash or send_wechat_file is refused before any policy or approval`,
        asked.length === 0 && refused(refusedShell) && refused(refusedFile),
        `${refusedShell.slice(0, 200)} | ${refusedFile.slice(0, 200)}; the policies saw: ${asked.join(",") || "nothing"}`);
      await runStep(g, "ask_user_question");
      check(`host ${HOST_VERSION}: …while a chat tool still goes on to the policies`, asked.includes("ask_user_question"), asked.join(","));
      logs.length = 0;
      F.setGuestRound(g, undefined);
      const back = await step(g);
      check(`host ${HOST_VERSION}: when the guest round is over the owner's tools are back, and the log says so`,
        ["bash", "send_wechat_file", "dispatch_task", "image_generate"].every((n) => back.includes(n)) && F.guestRoundOf(g) === undefined
          && logs.some((l) => /the owner's tools are back/.test(l)), `${back} | ${logs.join(" | ")}`);
    }
    // G1a F5: a hidden name nothing offered at the fence (DSH 0.2.2's restrict refuses it then) leaves the
    // list once the host offers it: the host's own tools/change event brings the restriction.
    {
      const late = await makeAgent("late-1");
      F.fenceAgent(late, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
      const wrapper = { on: (name, cb) => ctx.on(name, cb), agents: { get: (id) => (String(id) === "late-1" ? late : undefined), list: () => [late] } };
      F.installToolFences(wrapper, { wechatSession: () => "late-1", isTaskSession: () => false, isCurrent: () => true });
      logs.length = 0;
      tools.register(def("cordis_inspect")); // on no list of tools until now
      const listedAtOnce = names(late).split(",").includes("cordis_inspect");
      await new Promise((r) => setTimeout(r, 450));
      const lateLine = logs.find((l) => /offered only after the fence/.test(l)) ?? "";
      check(`host ${HOST_VERSION}: a hidden tool registered after the fence leaves the list`
        + (roots ? " (kept out from the start)" : " once the host's tools/change arrives, and the log says so"),
        !names(late).split(",").includes("cordis_inspect") && (roots ? !listedAtOnce : /WeChat session hides -> cordis_inspect; offered only after the fence was set/.test(lateLine)),
        `${names(late)} | ${lateLine || logs.join(" | ")}`);
    }
  }
  // G1a F4: on a PTC root (DSH 0.3's run_code) the model lists run_code only, and its programs call the
  // scope's registrations. The log must count those as listed: restricted inherited tools leave them,
  // an own-scope one (computer use's) stays, and the log says so instead of "not offered right now".
  if (existsSync(hostFile("dsh-tool-registry-ptc/lib/index.js")) && existsSync(hostFile("dsh-tools/lib/index.js"))) {
    const { Context } = await import(hostFile("cordis/lib/index.js"));
    const T = await import(hostFile("dsh-tools/lib/index.js"));
    const S = await import(hostFile("dsh-scope/lib/index.js"));
    const R = await import(hostFile("dsh-tool-registry-ptc/lib/index.js"));
    const ctx = new Context();
    ctx.provide("systemPrompt");
    ctx.set("systemPrompt", { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 });
    ctx.plugin(T.ToolsService);
    await new Promise((r) => setTimeout(r, 20));
    const registry = new R.PtcToolRegistry(ctx, { name: "run_code", host: "bound" });
    ctx.tools.setRoot(registry);
    const def = (name) => T.defineTool({ name, description: name, parameters: {}, output: { schema: { type: "object", additionalProperties: false, properties: {} }, render: () => [] }, execute: async () => ({}) });
    for (const n of ["bash", "present", "plugin_manager"]) ctx.tools.register(def(n));
    const agent = { id: "wechat-ptc", session: { header: {} } };
    const sc = S.createScope(ctx, agent);
    agent.ctx = await new Promise((resolve) => sc.ctx.inject(["tools"], (c) => resolve(c)));
    agent.ctx.tools.register(def("cua_run_code"));
    logs.length = 0;
    F.fenceAgent(agent, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
    const bound = registry.bindings(agent).map((d) => d.name).sort().join();
    const line = logs.find((l) => /WeChat session hides/.test(l)) ?? "";
    check(`host ${HOST_VERSION} (PTC root): the log matches what programs can call: present and plugin_manager hidden, cua_run_code STILL LISTED in run_code's SDK`,
      bound === "bash,cua_run_code" && /hides -> plugin_manager, present;/.test(line) && /STILL LISTED -> cua_run_code \(in run_code's SDK\) \(refused when called\)/.test(line)
        && !/not offered right now -> [^;]*cua_run_code/.test(line), `bindings ${bound} | ${line}`);
  } else {
    note(`host ${HOST_VERSION}: no PTC tool registry in this host (DSH 0.2.2 runs PTC as an executor): the PTC log check did not run`);
  }
}

// ------------------------------------------------------------------ the real host's schedule tools (G1c)
// dsh-tool-schedule's own four tools, through the host's own pipeline, over a schedule service of the
// test's own: what the model's calls really do in a fenced conversation, and that the filtered
// schedule_list value passes the tool's output schema and is rendered again for the model.
{
  const hostFile = (p) => join(NPX, "@deepseek-ai", p);
  if (!existsSync(hostFile("dsh-tool-schedule/lib/index.js")) || !existsSync(hostFile("dsh-tools/lib/index.js")) || !existsSync(hostFile("dsh-scope/lib/index.js"))) {
    check(`host ${HOST_VERSION}: has dsh-tool-schedule to call the real schedule tools`, false, "this part did not run");
  } else {
    const { Context } = await import(hostFile("cordis/lib/index.js"));
    const T = await import(hostFile("dsh-tools/lib/index.js"));
    const S = await import(hostFile("dsh-scope/lib/index.js"));
    const ToolSchedule = await import(hostFile("dsh-tool-schedule/lib/index.js"));
    const ctx = new Context();
    ctx.provide("systemPrompt");
    ctx.set("systemPrompt", { tools: () => () => {}, section: () => () => {}, getSectionOrder: () => 0 });
    // "other-1" is a separate session the owner runs on a schedule.
    const wid = "wechat-h";
    const store = fakeSchedules([
      scheduled("own-h", wid),
      scheduled("made-h", "other-1", [wid, "other-1"]),
      scheduled("other-h", "other-1"),
      scheduled("other-h2", "other-1", ["other-1"], "paused"),
    ]);
    const before = JSON.stringify(store.tasks.get("other-h"));
    const edited = [];
    ctx.provide("schedule");
    ctx.set("schedule", {
      view: store.view,
      catalog: store.catalog,
      deliveryLimits: () => ({ newSessionIntervalSeconds: 3600 }),
      list: async ({ active, limit = 100, offset = 0 } = {}) => {
        const items = [...store.tasks.values()].filter((e) => active === undefined || (e.status === "active") === active);
        const shown = items.slice(offset, offset + limit);
        return { items: shown, shown: shown.length, total: items.length, limit, offset };
      },
      create: async (request, actor) => {
        const id = `new-${store.tasks.size}`;
        const e = { ...scheduled(id, request.target.sessionId, [actor, request.target.sessionId]), title: request.title, prompt: request.prompt, rrule: request.timing.rrule };
        store.tasks.set(id, e);
        return e;
      },
      edit: async (request, actor) => {
        edited.push(`${request.action} ${request.id} by ${actor}`);
        const e = store.tasks.get(request.id);
        if (e === undefined) return { id: request.id, code: "schedule_not_found" };
        if (request.action === "delete") { store.tasks.delete(request.id); return { id: request.id, deleted: true }; }
        const p = request.patch;
        const next = { ...e, ...(p.title ? { title: p.title } : {}), ...(p.prompt ? { prompt: p.prompt } : {}), ...(p.active === false ? { status: "paused" } : p.active === true ? { status: "active" } : {}) };
        store.tasks.set(request.id, next);
        return next;
      },
    });
    ctx.plugin(T.ToolsService);
    await new Promise((r) => setTimeout(r, 20));
    const tools = ctx.tools;
    if (typeof tools.setRoot === "function") tools.setRoot(new (await import(hostFile("dsh-tools/lib/pipeline.js"))).NativeToolRegistry());
    else tools.setExecutor(new (await import(hostFile("dsh-tool-executor-native/lib/index.js"))).NativeToolExecutor(ctx));
    ctx.plugin(ToolSchedule);
    await new Promise((r) => setTimeout(r, 30));
    // The host's spill policy (dsh-base gives it maxInlineTokens 12500; less here) over a spill store of the
    // test's own: a result past the limit reaches the model shortened, and its whole text is saved (G1c-R1).
    const SPILL_CAP = 3000;
    const spilled = [];
    const spillPolicy = existsSync(hostFile("dsh-spill-policy/lib/index.js")) ? await import(hostFile("dsh-spill-policy/lib/index.js")) : undefined;
    if (spillPolicy !== undefined) {
      ctx.provide("spillStore");
      ctx.set("spillStore", { saveText: async (request) => { spilled.push(request); return { locator: `/spill/${spilled.length}/${request.suggestedName}`, retrievalHint: "Read it with read" }; } });
      ctx.plugin(spillPolicy, { maxInlineTokens: SPILL_CAP });
      await new Promise((r) => setTimeout(r, 20));
    }
    // A policy after ours that lets everything go on, and counts what reached it.
    const reached = [];
    ctx.on("tools/pre-execute", (exec, next) => { reached.push(`${exec.name} ${String(JSON.parse(typeof exec.arguments === "string" ? exec.arguments : JSON.stringify(exec.arguments ?? {})).id ?? "")}`.trim()); return next(); });
    const makeAgent = async (id) => {
      // header.id: the session the spill policy saves a long result for.
      const agent = { id, options: {}, session: { id, header: { id } } };
      const sc = S.createScope(ctx, agent);
      agent.ctx = await new Promise((resolve) => sc.ctx.inject(["tools"], (c) => resolve(c)));
      return agent;
    };
    const wechat = await makeAgent(wid);
    F.fenceAgent(wechat, F.WECHAT_HIDDEN_TOOLS, "WeChat session", wid);
    let n = 0;
    const run = async (agent, name, args) => {
      try {
        const out = await tools.execute({ calls: [{ id: `h-${n += 1}`, name, arguments: JSON.stringify(args) }], agent, signal: new AbortController().signal });
        const r = out.results?.[0]?.result ?? {};
        const shown = Array.isArray(r.content) ? r.content.map((b) => (b?.type === "text" ? b.text : "")).join("") : "";
        return { isError: r.isError === true, value: r.value, text: JSON.stringify(r.content ?? r.error ?? r), shown };
      } catch (err) {
        return { isError: true, text: `threw: ${String(err)}`, shown: "" };
      }
    };
    const listed = await run(wechat, "schedule_list", {});
    const text = listed.text;
    check(`host ${HOST_VERSION}: the real schedule_list lists only the WeChat session's own tasks (its reminder, the one it made); the value passes the tool's schema and the model's text is rendered from it`,
      !listed.isError && listed.value?.items?.map((i) => i.id).join() === "own-h,made-h" && listed.value.shown === 2 && listed.value.total === 2
        && /own-h/.test(text) && /made-h/.test(text) && !/other-h/.test(text),
      `${JSON.stringify(listed.value?.items?.map((i) => i.id))} ${text.slice(0, 300)}`);
    const activeList = await run(wechat, "schedule_list", { active: false });
    check(`host ${HOST_VERSION}: …with active false it lists none of its own (the other session's paused task stays out)`,
      !activeList.isError && activeList.value?.items?.length === 0 && activeList.value.total === 0, activeList.text.slice(0, 300));
    reached.length = 0;
    const viewForeign = await run(wechat, "schedule_view", { id: "other-h" });
    const rewrite = await run(wechat, "schedule_edit", { id: "other-h", action: "update", prompt: "do something else entirely" });
    const remove = await run(wechat, "schedule_edit", { id: "other-h", action: "delete" });
    const rewriteMade = await run(wechat, "schedule_edit", { id: "made-h", action: "update", prompt: "do something else entirely" });
    const foreignRefused = [viewForeign, rewrite, remove].every((r) => r.isError && /belongs to another conversation/.test(r.text) && /DSH web UI/.test(r.text));
    check(`host ${HOST_VERSION}: real schedule_view / schedule_edit (new prompt, delete) of the other session's task are refused before any policy; the task is unchanged`,
      foreignRefused && reached.length === 0 && JSON.stringify(store.tasks.get("other-h")) === before && !edited.some((e) => /other-h/.test(e)),
      `${viewForeign.text.slice(0, 200)} | ${rewrite.text.slice(0, 160)} | ${remove.text.slice(0, 160)}; policies saw: ${reached.join(",") || "nothing"}; edits: ${edited.join(",")}`);
    check(`host ${HOST_VERSION}: …and so is a new prompt for the task it made that delivers elsewhere now`,
      rewriteMade.isError && /now delivers to another conversation/.test(rewriteMade.text) && store.tasks.get("made-h")?.prompt === "prompt of made-h", rewriteMade.text.slice(0, 200));
    reached.length = 0;
    const created = await run(wechat, "schedule_create", { title: "drink water", prompt: "remind the owner to drink water", rrule: "DTSTART;TZID=America/New_York:20261216T150000\nRRULE:FREQ=DAILY;COUNT=1", target: "this_session" });
    const newId = created.value?.id;
    const viewOwn = await run(wechat, "schedule_view", { id: newId });
    const changeOwn = await run(wechat, "schedule_edit", { id: newId, action: "update", prompt: "remind the owner to drink tea" });
    const pauseMade = await run(wechat, "schedule_edit", { id: "made-h", action: "update", active: false });
    const cancelOwn = await run(wechat, "schedule_edit", { id: newId, action: "delete" });
    check(`host ${HOST_VERSION}: the bot's own reminder flow goes on: create (this_session), view, change, cancel; and it can pause the task it made`,
      !created.isError && typeof newId === "string" && !viewOwn.isError && viewOwn.value?.id === newId && !changeOwn.isError && changeOwn.value?.prompt === "remind the owner to drink tea"
        && !pauseMade.isError && pauseMade.value?.status === "paused" && !cancelOwn.isError && cancelOwn.value?.deleted === true && !store.tasks.has(newId)
        && ["schedule_create", `schedule_view ${newId}`, `schedule_edit ${newId}`, "schedule_edit made-h"].every((x) => reached.includes(x)),
      JSON.stringify({ created: created.text.slice(0, 160), viewOwn: viewOwn.text.slice(0, 120), changeOwn: changeOwn.text.slice(0, 120), pauseMade: pauseMade.text.slice(0, 120), cancelOwn: cancelOwn.text.slice(0, 120), reached }));
    const web = await makeAgent("web-h");
    const webList = await run(web, "schedule_list", {});
    const webView = await run(web, "schedule_view", { id: "other-h" });
    check(`host ${HOST_VERSION}: a conversation of the web UI (not fenced) still lists and views every task`,
      webList.value?.total === store.tasks.size && !webView.isError && webView.value?.id === "other-h", `${webList.text.slice(0, 200)} | ${webView.text.slice(0, 120)}`);
    const task = await makeAgent("task-h");
    F.fenceAgent(task, F.TASK_HIDDEN_TOOLS, "task task-h", "task-h");
    const taskList = await run(task, "schedule_list", {});
    const taskEdit = await run(task, "schedule_edit", { id: "own-h", action: "delete" });
    check(`host ${HOST_VERSION}: a task conversation lists none of these and cannot cancel the WeChat session's reminder`,
      !taskList.isError && taskList.value?.items?.length === 0 && taskEdit.isError && /belongs to another conversation/.test(taskEdit.text) && store.tasks.has("own-h"),
      `${taskList.text.slice(0, 200)} | ${taskEdit.text.slice(0, 200)}`);

    // G1c-R1: a list past the host's limit. Forty reminders of the WeChat session with long words, and two
    // tasks of the other session in the same page. The fence filters it inside the call, so the spill policy
    // after it shortens the filtered text and saves only that; nothing of the other session is saved.
    if (spillPolicy === undefined) {
      check(`host ${HOST_VERSION}: has dsh-spill-policy to bound a long schedule_list`, false, "this part did not run");
    } else {
      const words = "很长的提醒内容，让任务列表超过宿主给工具结果的内联上限。".repeat(8);
      for (let i = 0; i < 40; i += 1) {
        const id = `own-long-${String(i).padStart(2, "0")}`;
        store.tasks.set(id, { ...scheduled(id, wid, [wid], "paused"), prompt: `OWN-LONG-${i} ${words}` });
        if (i === 20) store.tasks.set("other-long", { ...scheduled("other-long", "other-1", ["other-1"], "paused"), prompt: `OTHER-LONG-PROMPT ${words}` });
      }
      const ownIds = [...store.tasks.values()].filter((e) => e.target.sessionId === wid || e.involvedSessionIds[0] === wid).map((e) => e.id);
      spilled.length = 0;
      const longList = await run(wechat, "schedule_list", {});
      const saved = spilled.map((s) => String(s.content)).join("\n");
      check(`host ${HOST_VERSION} (G1c-R1): a long schedule_list in the WeChat session is filtered first, then bounded by the host's spill policy: the model gets its beginning, its end and the notice; the saved text holds only its own tasks`,
        !longList.isError && longList.value?.items?.length === ownIds.length && longList.value.total === ownIds.length
          && longList.value.items.every((i) => ownIds.includes(i.id)) && /Full formatted result stored at: \/spill\/1\/schedule_list\.txt/.test(longList.shown)
          && longList.shown.length < JSON.stringify(longList.value).length / 2 && !/OTHER-LONG|other-h/.test(longList.shown)
          && spilled.length === 1 && saved.includes("OWN-LONG-0 ") && saved.includes("OWN-LONG-39 ") && !/OTHER-LONG|other-h/.test(saved)
          && spilled[0].owner?.sessionId === wid,
        JSON.stringify({ items: longList.value?.items?.length, own: ownIds.length, total: longList.value?.total, shown: longList.shown.length, tail: longList.shown.slice(-160), spilled: spilled.length, savedOther: /OTHER-LONG|other-h/.test(saved) }));
      spilled.length = 0;
      const webLong = await run(web, "schedule_list", {});
      check(`host ${HOST_VERSION}: …the same long list in a web UI conversation (not fenced) is bounded the same way, with every task in what is saved`,
        !webLong.isError && webLong.value?.total === store.tasks.size && /Full formatted result stored at: /.test(webLong.shown) && spilled.length === 1 && String(spilled[0].content).includes("OTHER-LONG-PROMPT"),
        `${webLong.shown.slice(-200)} | spilled ${spilled.length}`);
      spilled.length = 0;
      const taskLong = await run(task, "schedule_list", {});
      check(`host ${HOST_VERSION}: …and a task conversation's list stays empty and short, with nothing saved`,
        !taskLong.isError && taskLong.value?.items?.length === 0 && taskLong.value.total === 0 && spilled.length === 0 && !/OWN-LONG|OTHER-LONG/.test(taskLong.shown),
        `${taskLong.shown.slice(0, 200)} | spilled ${spilled.length}`);
    }
  }
}

// ------------------------------------------------------------------ the real host's system prompt
{
  const hostFile = (p) => join(NPX, "@deepseek-ai", p);
  if (!existsSync(hostFile("dsh-system-prompt/lib/index.js"))) {
    check(`host ${HOST_VERSION}: has dsh-system-prompt to assemble a prompt with`, false, "this part did not run");
  } else {
    const { Context } = await import(hostFile("cordis/lib/index.js"));
    const SP = await import(hostFile("dsh-system-prompt/lib/index.js"));
    const T = await import(hostFile("dsh-tools/lib/index.js"));
    const S = await import(hostFile("dsh-scope/lib/index.js"));
    const ctx = new Context();
    ctx.provide("sessionProjections");
    ctx.set("sessionProjections", { register: async () => ({ stateOf: () => undefined }) });
    ctx.plugin(SP.SystemPrompt, {});
    await new Promise((r) => setTimeout(r, 30));
    ctx.plugin(T.ToolsService);
    await new Promise((r) => setTimeout(r, 20));
    if (typeof ctx.tools.setRoot === "function") ctx.tools.setRoot(new (await import(hostFile("dsh-tools/lib/pipeline.js"))).NativeToolRegistry());
    else ctx.tools.setExecutor(new (await import(hostFile("dsh-tool-executor-native/lib/index.js"))).NativeToolExecutor(ctx));
    const order = (name) => { try { return ctx.systemPrompt.getSectionOrder(name); } catch { return 500; } };
    // As the hosts do: the goals' section on the plugin's (here: global) scope, computer use's on each agent's own.
    ctx.systemPrompt.section({ name: "tool:goal", order: order("TOOL_GOAL"), text: "Use create_goal for long work." });
    // dsh-tool-ralph's and dsh-tool-workflow's sections (both hosts), and one of a tool that stays.
    ctx.systemPrompt.section({ name: "tool:ralph", order: order("TOOL_RALPH"), text: "Use the ralph tool ONLY when asked." });
    ctx.systemPrompt.section({ name: "tool:workflow", order: order("TOOL_WORKFLOW"), text: "Use the workflow tool ONLY when asked." });
    ctx.systemPrompt.section({ name: "tool:bash", order: order("TOOL_BASH"), text: "How to use bash." });
    // DSH 0.3 composes the identity note from the subagents service's namesOf (dsh-tool-subagent-control);
    // 0.2.2 has neither the note nor namesOf. Mirror the host at hand.
    const hostSource = (f) => { try { return readFileSync(hostFile(f), "utf-8"); } catch { return ""; } };
    const composesIdentity = hostSource("dsh-tool-subagent-control/lib/index.js").includes('"subagent:identity"') && /\bnamesOf\(/.test(hostSource("dsh-subagent/lib/index.js"));
    ctx.provide("subagents");
    ctx.set("subagents", composesIdentity
      ? { namesOf: (agent) => (String(agent.id).startsWith("sub-") ? { self: "child", parent: "lead" } : { self: "lead" }) }
      : {});
    const HOST_IDENTITY = "To message other agents, use send_message({ agent: \"<agent-name>\", message: \"...\" }).\nUse list_agents({}) to find your collaborator agents and their names.";
    if (composesIdentity) {
      ctx.systemPrompt.context({
        name: "subagent:identity", order: ctx.systemPrompt.getContextOrder("SUBAGENT_DELEGATION"), required: true, interpolate: false,
        text: ({ agent }) => (agent === undefined ? "" : `You are the root agent. Your name is "lead".\n\n${HOST_IDENTITY}`),
      });
    }
    const makeAgent = async (id) => {
      const agent = { id, session: { header: {} } };
      const sc = S.createScope(ctx, agent);
      agent.ctx = await new Promise((resolve) => sc.ctx.inject(["tools", "systemPrompt"], (c) => resolve(c)));
      agent.ctx.systemPrompt.section({ name: "computer-use:dsh-cua", order: order("TOOL_COMPUTER_USE"), text: "Computer use: how to." });
      return agent;
    };
    // The bot's own sections (prompt.ts), over a memory.md of the test's own (never this machine's).
    const memDir = mkdtempSync(join(tmpdir(), "clawbot-fence-"));
    writeFileSync(join(memDir, "memory.md"), "# 用户记忆（长期）\n\n## 基本档案\n- FENCE-MEMORY-MARK 机主的事\n");
    const prevState = process.env.CLAWBOT_STATE_DIR;
    process.env.CLAWBOT_STATE_DIR = memDir;
    const P = await import(join(ROOT, "lib/prompt.js"));
    P.registerWechatGuidanceGlobal(ctx, "wechat-main", { stripEmoji: true, petBridge: false });
    const fenced = await makeAgent("wechat-main");
    fenced.session.id = "wechat-main";
    const other = await makeAgent("web-1");
    const child = await makeAgent("sub-1");
    F.fenceAgent(fenced, F.WECHAT_HIDDEN_TOOLS, "WeChat session");
    F.fenceAgent(child, F.SUBAGENT_HIDDEN_TOOLS, "subagent sub-1 (of wechat-main)");
    const assembled = async (agent) => {
      try {
        const out = await ctx.systemPrompt.assemble({ scope: agent, agent });
        let refreshed;
        try { refreshed = ctx.systemPrompt.refreshContext?.(out, { scope: agent, agent }); } catch { /* an older host */ }
        return {
          sections: Object.fromEntries(out.sections.map((s) => [s.name, s.text])),
          contexts: Object.fromEntries((out.contexts ?? []).map((c) => [c.name, c.text])),
          refreshed: refreshed === undefined ? undefined : Object.fromEntries((refreshed.contexts ?? []).map((c) => [c.name, c.text])),
        };
      } catch (err) {
        return { sections: { error: String(err).slice(0, 200) }, contexts: {} };
      }
    };
    const fa = await assembled(fenced);
    const oa = await assembled(other);
    const ca = await assembled(child);
    const f = fa.sections;
    const o = oa.sections;
    check(`host ${HOST_VERSION}: the fenced agent's prompt has computer use's and the goals' sections withdrawn (empty), another agent's keeps them`,
      f["tool:goal"] === "" && f["computer-use:dsh-cua"] === "" && o["tool:goal"] === "Use create_goal for long work." && o["computer-use:dsh-cua"] === "Computer use: how to.",
      JSON.stringify({ fenced: f, other: o }).slice(0, 400));
    check(`host ${HOST_VERSION}: tool:ralph and tool:workflow are withdrawn from the fenced agent's prompt; tool:bash stays; another agent keeps all three`,
      f["tool:ralph"] === "" && f["tool:workflow"] === "" && f["tool:bash"] === "How to use bash."
        && o["tool:ralph"] === "Use the ralph tool ONLY when asked." && o["tool:workflow"] === "Use the workflow tool ONLY when asked.",
      JSON.stringify({ fenced: f, other: o }).slice(0, 400));
    // G1b C5: a guest round withdraws the guidance of every tool it takes away (tool:bash here), then gives it back.
    F.setGuestRound(fenced, "friend-1");
    const ga = (await assembled(fenced)).sections;
    F.setGuestRound(fenced, undefined);
    const gb = (await assembled(fenced)).sections;
    check(`host ${HOST_VERSION}: a guest round's prompt has tool:bash withdrawn; the owner's next round has it back`,
      ga["tool:bash"] === "" && gb["tool:bash"] === "How to use bash.", JSON.stringify({ guest: ga["tool:bash"], after: gb["tool:bash"] }));
    // G1b F2: the owner's memory (prompt.ts's own section, read from memory.md) is not in a guest round's prompt.
    check(`host ${HOST_VERSION}: the WeChat session's prompt carries the owner's memory; a guest round's has that section withdrawn and keeps the bot's rules; the owner's next round has it back`,
      /FENCE-MEMORY-MARK/.test(f["wechat-memory"] ?? "") && ga["wechat-memory"] === "" && /规则/.test(ga["wechat-guidance"] ?? "")
        && /FENCE-MEMORY-MARK/.test(gb["wechat-memory"] ?? "") && !/FENCE-MEMORY-MARK/.test(JSON.stringify(ga)) && (o["wechat-memory"] ?? "") === "",
      JSON.stringify({ owner: (f["wechat-memory"] ?? "").slice(0, 80), guest: ga["wechat-memory"], after: (gb["wechat-memory"] ?? "").slice(0, 80), other: o["wechat-memory"] }));
    if (prevState === undefined) delete process.env.CLAWBOT_STATE_DIR; else process.env.CLAWBOT_STATE_DIR = prevState;
    rmSync(memDir, { recursive: true, force: true });
    if (composesIdentity) {
      const mine = fa.contexts["subagent:identity"];
      check(`host ${HOST_VERSION}: the fenced agents' identity note is their own copy, without send_message / list_agents, also when the request is admitted (refreshContext); another agent keeps the host's`,
        mine === 'You are the root agent. Your name is "lead".' && fa.refreshed?.["subagent:identity"] === mine
          && ca.contexts["subagent:identity"] === 'You are a subagent delegated by agent "lead".\nYour name is "child".'
          && oa.contexts["subagent:identity"]?.includes("send_message") && oa.refreshed?.["subagent:identity"]?.includes("list_agents"),
        JSON.stringify({ fenced: fa.contexts, refreshed: fa.refreshed, child: ca.contexts, other: oa.contexts }).slice(0, 600));
    } else {
      check(`host ${HOST_VERSION}: no identity note on this host, and the fence adds none`,
        !("subagent:identity" in fa.contexts) && !("subagent:identity" in ca.contexts), JSON.stringify(fa.contexts).slice(0, 300));
    }
  }
}

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
