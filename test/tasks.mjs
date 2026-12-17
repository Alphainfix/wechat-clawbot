#!/usr/bin/env node
/**
 * Offline checks for 派活 (src/tasks.ts): the task table, the bot's tools
 * (dispatch_task, list_tasks, task_status, message_task, cancel_task), the
 * worker's report_task, the fallback that reports a task's turn that ended
 * without a report (and says when it was stopped, refused, or its conversation
 * archived), the model a task runs on (dispatch_task's model / effort, checked
 * with the host before anything starts), and how a follow-up marks the
 * owner's own words apart from the bot's.
 *
 * No model, no WeChat, no DSH: the host's session controller, agents, session
 * logs, model catalog (llm), default model and workspace registry are fakes
 * that record what they were asked; the owner's WeChat is a list. Everything
 * is written under a fresh state folder.
 *
 *   npm run build && node test/tasks.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-tasks-"));
process.env.CLAWBOT_STATE_DIR = STATE;
process.on("exit", () => rmSync(STATE, { recursive: true, force: true }));
// The fake codex further down is CommonJS: under a TMPDIR inside a "type": "module" package it would be read as ESM.
writeFileSync(join(STATE, "package.json"), '{ "type": "commonjs" }\n');

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lib = (p) => join(ROOT, "lib", p);

const { setLogLevel } = await import(lib("ilink/util/logger.js"));
setLogLevel?.("ERROR");
const FENCE = await import(join(ROOT, "lib/tool-fence.js"));
const { TaskTable, registerTaskTools, registerReportTaskTool, onTaskSessionEvent, taskFooter, taskNumber, taskFolder, REPORT_TOOL, TASK_SOURCE, TASK_HIDDEN_TOOLS,
  setFallbackDelay, openSubagentRuns, resumeDshTasks, relayText, highestEffort, modelLabel, taskArchived, startDshTask } = await import(lib("tasks.js"));
setFallbackDelay(5); // the plugin waits 1.5 s for a queued message to start the next turn

const OWNER = "owner@im.wechat";
const FRIEND = "friend@im.wechat";
const textOf = (message) => (message?.content ?? []).map((p) => p.text ?? "").join("");

// ------------------------------------------------------------------ a fake host
// The models the fake host knows, for its `llm` service (listProviders / listModels / resolveModelInfo /
// resolveCallConfig). `defaultEffort` is the depth a route uses when none is asked for: vega-2's is one the
// model refuses, so the host's own check (resolveCallConfig, as dsh-llm runs it) fails unless an effort is given.
const CATALOG = [
  { provider: "opencode-go", name: "OpenCode Go", models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", efforts: ["low", "high", "max"] },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", efforts: ["low", "high", "max"] },
  ] },
  { provider: "opencode", name: "OpenCode Go (bot line)", models: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", efforts: ["low", "high", "max"] },
  ] },
  { provider: "minimax-cn", name: "MiniMax", models: [
    { id: "MiniMax-M4", name: "MiniMax M4", efforts: ["low", "medium", "high", "xhigh", "max"] },
  ] },
  { provider: "gateway", name: "Gateway", models: [
    { id: "vega-2", name: "Vega 2", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "none" },
  ] },
  // No thinking at all.
  { provider: "openrouter", name: "OpenRouter", models: [
    { id: "qwen3.8-27b", name: "Qwen3.8 27B", efforts: [] },
  ] },
];

function fakeHost() {
  const made = [];
  const agents = new Map();
  // Each conversation's log, kept as the host keeps it (dsh-session append): every event gets the next place in
  // the log (seq) and the time it was written, is published as it is (session/event, which index.ts hands to
  // onTaskSessionEvent unchanged), and is what readSurface reads back.
  const surfaces = new Map();
  const append = (id, type, data = {}) => {
    const log = surfaces.get(String(id)) ?? [];
    surfaces.set(String(id), log);
    const event = { type, seq: log.length, time: Date.now(), data };
    log.push(event);
    return event;
  };
  // What each agent's scope was told to hide, and (with the messages) in which order.
  const restricts = [];
  const order = [];
  const unknownTools = new Set();
  // The web UI's default model (agentDefaultModel). oldAgents: agents of a host that cannot say their model.
  const state = { defaultSelection: { provider: "opencode-go", model: "glm-5.3-flash", reasoningEffort: "high" }, oldAgents: false };
  const agentFor = (id, cwd, parentSession) => {
    let selected;
    return {
      status: "idle",
      // A subagent's header names the session that started it (dsh-subagent childSessionMeta).
      session: { id, seq: 0, header: { cwd, ...(parentSession === undefined ? {} : { parentSession }) } },
      // DSH 0.2.2's agent.model (dsh-agent AgentModel): select records this conversation's own choice; current()
      // is the last one, else the web UI's default the agent was started with.
      model: state.oldAgents ? { select: (sel) => made.push(["model", id, sel]) } : {
        select: (sel) => { made.push(["model", id, sel]); selected = { ...sel }; },
        current: () => (selected === undefined ? { ...state.defaultSelection } : { ...selected }),
      },
      followup: (m) => { order.push(["message", id]); made.push(["followup", id, m]); },
      steer: (m) => { order.push(["message", id]); made.push(["steer", id, m]); },
      cancel: (reason) => made.push(["cancel", id, reason]),
      // The host's restrict() throws for a name it does not know (DSH 0.2; tool-fence.ts skips just that one).
      ctx: {
        // The agent's scope: subagent/start and subagent/end reach listeners here (lifecycle edges).
        listeners: [],
        on(name, cb) { this.listeners.push([name, cb]); return () => {}; },
        tools: {
          restrict: ({ deny }) => {
            for (const name of deny ?? []) if (unknownTools.has(name)) throw new Error(`unknown tool ${name}`);
            restricts.push([id, ...(deny ?? [])]);
            order.push(["restrict", id]);
            return () => {};
          },
        },
      },
    };
  };
  // Every new conversation gets its own id, as the host's do (counted, not agents.size + 1: once a test drops an
  // agent, that would hand the next conversations an id already in use).
  let created = 0;
  // The preset each new conversation was asked for (undefined: the host's default).
  const presetsUsed = [];
  const controller = {
    create: async ({ cwd, agentPreset }) => {
      created += 1;
      const id = `s-${created}`;
      made.push(["create", id, cwd]);
      presetsUsed.push(`${id}:${agentPreset ?? "default"}`);
      agents.set(id, agentFor(id, cwd));
      return { sessionId: id };
    },
    rename: async ({ sessionId, title }) => { made.push(["rename", String(sessionId), title]); return {}; },
    // Must never be called: it saves the web UI's default model.
    selectModel: async (r) => { made.push(["host-selectModel", r]); return {}; },
  };
  const sessionQuery = {
    listSessions: async () => [],
    readTitleSnapshots: async () => [],
    readSurface: async (id) => ({ capturedThroughSeq: 0, events: surfaces.get(String(id)) ?? [] }),
  };
  // The host's llm service over CATALOG; every call is recorded. resolveCallConfig checks the way dsh-llm does:
  // the effort asked for, else the model's default, must be one of its efforts; a model without efforts takes none.
  const llmCalls = [];
  const entry = (provider, model) => CATALOG.find((p) => p.provider === provider)?.models.find((m) => m.id === model);
  const unsupported = (c, effort) => new Error(`provider "${c.provider}" model "${c.model}" does not support reasoning effort "${effort}" [UNSUPPORTED_REASONING_EFFORT]`);
  const llm = {
    listProviders: () => { llmCalls.push(["listProviders"]); return CATALOG.map((p) => ({ id: p.provider, name: p.name })); },
    listModels: async (provider) => {
      llmCalls.push(["listModels", provider]);
      const p = CATALOG.find((x) => x.provider === provider);
      if (p === undefined) throw new Error(`unknown provider "${provider}"`);
      return p.models.map((m) => ({ provider, id: m.id, name: m.name }));
    },
    resolveModelInfo: async (provider, model) => {
      llmCalls.push(["resolveModelInfo", provider, model]);
      const m = entry(provider, model);
      if (m === undefined) throw new Error(`provider "${provider}" has no model "${model}" [UNKNOWN_MODEL]`);
      return {
        provider, id: m.id, name: m.name,
        ...(m.efforts.length === 0 ? {} : {
          reasoning: { efforts: m.efforts.map((e) => ({ id: e })), ...(m.defaultEffort === undefined ? {} : { defaultEffort: m.defaultEffort }) },
        }),
      };
    },
    resolveCallConfig: async (c) => {
      llmCalls.push(["resolveCallConfig", { ...c }]);
      const m = entry(c.provider, c.model);
      if (m === undefined) throw new Error(`provider "${c.provider}" has no model "${c.model}" [UNKNOWN_MODEL]`);
      if (m.efforts.length === 0) {
        if (c.reasoningEffort !== undefined) throw unsupported(c, c.reasoningEffort);
        return { ...c };
      }
      const effective = c.reasoningEffort ?? m.defaultEffort;
      if (effective !== undefined && !m.efforts.includes(effective)) throw unsupported(c, effective);
      return { ...c, ...(effective === undefined ? {} : { reasoningEffort: effective }) };
    },
  };
  // The conversations the owner archived in the web UI (the workspace registry's list).
  const archived = new Set();
  const workspaceRegistry = { get archivedSessionIds() { return [...archived]; } };
  const agentDefaultModel = { currentSelection: () => ({ ...state.defaultSelection }) };
  const services = new Map([
    ["sessionController", controller], ["sessionQuery", sessionQuery], ["llm", llm],
    ["workspaceRegistry", workspaceRegistry], ["agentDefaultModel", agentDefaultModel],
  ]);
  // Services an older host does not have.
  const without = new Set();
  const tools = new Map();
  const ctx = {
    get: (name) => (without.has(name) ? undefined : services.get(name)),
    agents: { get: (id) => agents.get(String(id)) },
    tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); } },
  };
  return { ctx, made, agents, surfaces, append, tools, restricts, order, unknownTools, agentFor, llmCalls, archived, without, state, services, presetsUsed };
}
const hiddenFor = (host, id) => host.restricts.filter(([s]) => s === id).map(([, name]) => name).sort().join();

// ------------------------------------------------------------------ the table
{
  const file = join(STATE, "table", "tasks.jsonl");
  const table = new TaskTable(file);
  check("table: empty to start, numbers start at 1", table.list().length === 0 && table.nextId() === 1);
  const now = Date.now();
  table.put({ id: 1, title: "任务 #1：甲", computer: "mac", cwd: "/tmp", sessionId: "s-1", status: "running", createdAt: now, updatedAt: now });
  table.put({ id: 2, title: "任务 #2：乙", computer: "mac", cwd: "/tmp", sessionId: "s-2", status: "running", createdAt: now, updatedAt: now });
  table.put({ ...table.get(1), status: "done", updatedAt: now + 1 });
  writeFileSync(file, `${readFileSync(file, "utf-8")}{"id":3,"title":"torn`, "utf-8");
  const again = new TaskTable(file);
  check("table: written as it goes, read back with the last line of each id winning; a torn line is skipped",
    again.list().map((t) => `${t.id}:${t.status}`).join() === "2:running,1:done" && again.nextId() === 3,
    again.list().map((t) => `${t.id}:${t.status}`).join());
  check("table: the file is 0600", (statSync(file).mode & 0o777) === 0o600);
  check("table: a task is found by its conversation", again.bySession("s-2")?.id === 2 && again.bySession("nope") === undefined);
  // Two DSH on one computer share the folder (monitor-lock.ts): what the other one wrote is read, and its
  // numbers are not handed out again (each used to go on from the copy it read at start).
  const shared = join(STATE, "table", "shared.jsonl");
  const mine = new TaskTable(shared);
  const theirs = new TaskTable(shared);
  mine.list();
  theirs.list();
  const at = Date.now();
  mine.put({ id: mine.nextId(), title: "任务 #1：这边派的", computer: "mac", cwd: "/tmp", sessionId: "s-a", status: "running", createdAt: at, updatedAt: at });
  const theirNext = theirs.nextId();
  theirs.put({ id: theirNext, title: `任务 #${theirNext}：那边派的`, computer: "mac", cwd: "/tmp", sessionId: "s-b", status: "running", createdAt: at, updatedAt: at });
  const myNext = mine.nextId();
  mine.put({ ...mine.get(2), status: "done", updatedAt: at + 1 });
  check("table: another process's writes are read: no task number is handed out twice, and its updates are seen",
    theirNext === 2 && myNext === 3 && mine.get(2)?.title === "任务 #2：那边派的" && theirs.get(2)?.status === "done" && theirs.get(1)?.sessionId === "s-a",
    JSON.stringify({ theirNext, myNext, theirs: theirs.list().map((t) => `${t.id}:${t.status}`) }));
}

// ------------------------------------------------------------------ helpers
check("numbers: 3, \"#3\", \"任务3\" all read as 3; nonsense is none",
  taskNumber(3) === 3 && taskNumber("#3") === 3 && taskNumber("任务3") === 3 && taskNumber("") === undefined && taskNumber("x") === undefined);
check("folders: empty and ~ are home, ~/x is under home, an absolute path stays",
  taskFolder("") === homedir() && taskFolder("~") === homedir() && taskFolder("~/Claude") === join(homedir(), "Claude") && taskFolder("/tmp") === "/tmp");
check("footer: names the task's number and report_task, and says not to message WeChat directly",
  taskFooter(7).includes("任务编号 #7") && taskFooter(7).includes(`${REPORT_TOOL}（task_id 填 7）`) && taskFooter(7).includes("不要用 notify_wechat"));
check("footer: says nobody watches it in the web UI, and that a question goes through report_task, then it stops and waits",
  taskFooter(7).includes("没人在网页上看着") && taskFooter(7).includes("status 填 question") && taskFooter(7).includes("问完就停下等"));
check("fence: a task's conversation gets the WeChat list (plugin_manager, computer use, present, goals, restart_harness, ...), keeps report_task, and goes without ask_user_question and notify_wechat (2.0.0, C4)",
  TASK_HIDDEN_TOOLS.join() === [...FENCE.WECHAT_HIDDEN_TOOLS.filter((n) => n !== REPORT_TOOL), "ask_user_question"].join()
    && !TASK_HIDDEN_TOOLS.includes(REPORT_TOOL)
    && ["ask_user_question", "notify_wechat", "cua_run_code", "cua", "plugin_manager", "cordis_inspect", "present", "create_goal", "update_goal", "get_goal", "restart_harness"].every((n) => TASK_HIDDEN_TOOLS.includes(n))
    && !["image_generate", "video_generate", "x_search", "bash", "subagent"].some((n) => TASK_HIDDEN_TOOLS.includes(n)),
  TASK_HIDDEN_TOOLS.join());
check("relay: the owner's words and the bot's addition together → 「[小bot 转来]」, the owner's quoted, the bot's marked as its own",
  relayText("要中文", "模板在 ~/模板.md") === "[小bot 转来]\n机主的原话：「要中文」\n小bot 的补充（小bot 自己的安排，不是机主的原话）：模板在 ~/模板.md",
  JSON.stringify(relayText("要中文", "模板在 ~/模板.md")));
check("relay: the owner's words alone → 「[小bot 转来机主的原话] 「…」」; the bot's alone → 「[小bot 的安排，不是机主的原话] …」; both trimmed",
  relayText("  中文 ", "  ") === "[小bot 转来机主的原话] 「中文」" && relayText("", " 先查一下目录 ") === "[小bot 的安排，不是机主的原话] 先查一下目录",
  `${relayText("  中文 ", "  ")} | ${relayText("", " 先查一下目录 ")}`);
check("highestEffort: the deepest a model offers, by minimal < low < medium < high < xhigh < max, in whatever order they come",
  highestEffort(["low", "high", "max"]) === "max" && highestEffort(["max", "low"]) === "max" && highestEffort(["low", "medium", "high", "xhigh"]) === "xhigh"
    && highestEffort(["minimal", "low"]) === "low");
check("highestEffort: off and none never count; with nothing else there is none",
  highestEffort(["off", "low"]) === "low" && highestEffort(["none", "minimal"]) === "minimal" && highestEffort(["off", "none"]) === undefined && highestEffort([]) === undefined);
check("highestEffort: an effort not in the order ranks below every one in it; with none of them ranked, the last",
  highestEffort(["low", "turbo"]) === "low" && highestEffort(["turbo", "low"]) === "low" && highestEffort(["fast", "deep"]) === "deep");
check("modelLabel: 「provider/model（思考 X）」, says when no depth was given, and 「网页的默认模型」 when the model is not known",
  modelLabel({ provider: "minimax-cn", model: "MiniMax-M4", effort: "max" }) === "minimax-cn/MiniMax-M4（思考 max）"
    && modelLabel({ provider: "minimax-cn", model: "MiniMax-M4" }) === "minimax-cn/MiniMax-M4（思考档位没指定，用默认）" && modelLabel(undefined) === "网页的默认模型");
{
  const registry = (ids) => ({ get: (name) => (name === "workspaceRegistry" ? { archivedSessionIds: ids } : undefined) });
  check("taskArchived: read from the host's workspace registry; a host without one, or one that throws, reads as not archived",
    taskArchived(registry(["s-9"]), "s-9") && !taskArchived(registry(["s-9"]), "s-8") && !taskArchived({ get: () => undefined }, "s-9")
      && !taskArchived({ get: () => { throw new Error("not injected"); } }, "s-9") && !taskArchived(registry(undefined), "s-9"));
}

// ------------------------------------------------------------------ dispatch and follow
const host = fakeHost();
const table = new TaskTable(join(STATE, "tasks.jsonl"));
const work = join(STATE, "work");
mkdirSync(work, { recursive: true });
let sender = OWNER;
const config = { taskProvider: "opencode-go", taskModel: "deepseek-v4.1-flash", taskEffort: "high", sessionId: "wechat-main" };
// The settings' task model as above, and none set.
const TASK_MODEL = { taskProvider: "opencode-go", taskModel: "deepseek-v4.1-flash", taskEffort: "high" };
const NO_TASK_MODEL = { taskProvider: "", taskModel: "", taskEffort: "" };
const botTools = new Map();
registerTaskTools({ tools: { register: (t) => { botTools.set(t.name, t); return () => botTools.delete(t.name); } } }, {
  ctx: host.ctx, config, getAccount: () => ({ configured: true, userId: OWNER }), activeSender: () => sender, table: () => table,
});
check("tools: the bot gets dispatch_task, list_tasks, task_status, message_task and cancel_task",
  ["dispatch_task", "list_tasks", "task_status", "message_task", "cancel_task"].every((n) => botTools.has(n)));
check("tools: 「派活」 always means dispatch_task, even for a small job (11-21 the bot counted folders itself instead)",
  /派个活/.test(botTools.get("dispatch_task").description) && /ALWAYS call/.test(botTools.get("dispatch_task").description)
    && /never do that job yourself/.test(botTools.get("dispatch_task").description));
{
  const dispatch = botTools.get("dispatch_task");
  const message = botTools.get("message_task");
  const props = (t) => t.parameters?.properties ?? {};
  check("tools: dispatch_task takes model and effort, both optional: only when the owner names them (highest for 最高), and the owner is told the model it really runs on",
    "model" in props(dispatch) && "effort" in props(dispatch) && (dispatch.parameters.required ?? []).join() === "title,instructions"
      && /pass model and\/or effort/.test(dispatch.description) && /really runs on: tell the owner that one/.test(dispatch.description)
      && /provider\/model/.test(props(dispatch).model.description) && /highest for 最高/.test(props(dispatch).effort.description) && /Not for Codex/.test(props(dispatch).model.description),
    JSON.stringify(dispatch.parameters));
  check("tools: message_task takes owner_words (the owner's words, copied exactly) and note (the bot's own), neither required; the bot's words never go in owner_words",
    "owner_words" in props(message) && "note" in props(message) && !("text" in props(message)) && (message.parameters.required ?? []).join() === "task_id"
      && /copied exactly/.test(message.description) && /never put your own words in owner_words/.test(message.description)
      && /marked as yours/.test(message.description) && /archived/.test(message.description),
    JSON.stringify(message.parameters));
  check("tools: list_tasks says it shows the model and an archived conversation",
    /会话已归档/.test(botTools.get("list_tasks").description) && /the model it runs on/.test(botTools.get("list_tasks").description));
}
const call = (name, args, exec = {}) => botTools.get(name).execute(args, exec);

// The owner's choice: while the default agent preset runs code (PTC), a task's conversation starts on standard.
{
  const ptcHost = fakeHost();
  const roster = (defaultId) => ({ compositionInventory: async () => [
    { id: "standard", isDefault: defaultId === "standard", rows: [{ moduleName: "@deepseek-ai/dsh-tool-fs", enabled: true }] },
    { id: "ptc", isDefault: defaultId === "ptc", rows: [{ moduleName: "@deepseek-ai/dsh-tool-registry-ptc", enabled: true }] },
  ] });
  const ptcWork = join(STATE, "work-ptc");
  mkdirSync(ptcWork, { recursive: true });
  ptcHost.services.set("agentPresets", roster("ptc"));
  const onPtc = await startDshTask(ptcHost.ctx, NO_TASK_MODEL, new TaskTable(join(STATE, "tasks-ptc.jsonl")), { name: "看看", body: "看一下", cwd: ptcWork });
  ptcHost.services.set("agentPresets", roster("standard"));
  const onStandard = await startDshTask(ptcHost.ctx, NO_TASK_MODEL, new TaskTable(join(STATE, "tasks-ptc.jsonl")), { name: "再看看", body: "再看一下", cwd: ptcWork });
  ptcHost.services.delete("agentPresets");
  const noRoster = await startDshTask(ptcHost.ctx, NO_TASK_MODEL, new TaskTable(join(STATE, "tasks-ptc.jsonl")), { name: "三看", body: "三看", cwd: ptcWork });
  check("preset: a PTC default → the task's conversation is created on standard; a standard default or no preset service → the host's default, as before",
    onPtc.ok && onStandard.ok && noRoster.ok && ptcHost.presetsUsed.join() === "s-1:standard,s-2:default,s-3:default", ptcHost.presetsUsed.join());
}

{
  const r = await call("dispatch_task", { title: "整理周报", instructions: "用户在微信里说：把这周的周报整理一下", folder: work });
  const steps = host.made.map(([step]) => step);
  const first = host.made.find(([step]) => step === "followup")?.[2];
  const task = table.get(1);
  check("dispatch: a new conversation in the folder, its own model (never the host's selectModel), titled 「任务 #1：…」, then the instructions",
    r.ok && steps.join() === "create,model,rename,followup" && host.made[0][2] === work
      && host.made[1][2].provider === "opencode-go" && host.made[1][2].reasoningEffort === "high"
      && host.made[2][2] === "任务 #1：整理周报", `${JSON.stringify(r)} ${steps.join()}`);
  check("dispatch: the first message is the instructions plus the footer, from the task source",
    textOf(first).startsWith("用户在微信里说：把这周的周报整理一下") && textOf(first).includes("任务编号 #1") && first?.source?.kind === TASK_SOURCE,
    textOf(first).slice(0, 120));
  check("dispatch: the task is on the table, running, with its conversation and folder",
    task?.status === "running" && task.sessionId === "s-1" && task.cwd === work && task.computer === "mac");
  check("dispatch: the record keeps what was asked (the board's task history shows it), without the footer",
    task?.ask === "用户在微信里说：把这周的周报整理一下", JSON.stringify(task?.ask));
  const firstHide = host.order.findIndex(([what, id]) => what === "restrict" && id === "s-1");
  const firstMessage = host.order.findIndex(([what, id]) => what === "message" && id === "s-1");
  check("dispatch: the new conversation hides TASK_HIDDEN_TOOLS (ask_user_question, notify_wechat, computer use), before its first message",
    hiddenFor(host, "s-1") === [...TASK_HIDDEN_TOOLS].sort().join() && firstHide >= 0 && firstHide < firstMessage,
    `${hiddenFor(host, "s-1")} ${firstHide} ${firstMessage}`);
  check("dispatch: the bot is told the number and where it runs", /#1/.test(r.summary) && /会回报/.test(r.summary), r.summary);

  host.made.length = 0;
  const home = await call("dispatch_task", { title: "查一下", instructions: "看看下载文件夹", folder: "" });
  check("dispatch: an empty folder is the home folder", home.ok && host.made[0][2] === homedir(), JSON.stringify(host.made[0]));
  const plainConfig = { taskProvider: "", taskModel: "", taskEffort: "" };
  Object.assign(config, plainConfig);
  host.made.length = 0;
  const plain = await call("dispatch_task", { title: "默认模型", instructions: "随便做点什么", folder: work });
  check("dispatch: with no task model set, the web UI's default is left alone (no model step)",
    plain.ok && host.made.map(([s]) => s).join() === "create,rename,followup");
  Object.assign(config, { taskProvider: "opencode-go", taskModel: "deepseek-v4.1-flash", taskEffort: "high" });

  host.made.length = 0;
  const missing = await call("dispatch_task", { title: "x", instructions: "y", folder: join(STATE, "no-such-folder") });
  sender = FRIEND;
  const friend = await call("dispatch_task", { title: "x", instructions: "y", folder: work });
  sender = undefined; // a desktop or reminder turn: no WeChat sender
  const desk = await call("dispatch_task", { title: "电脑上派的", instructions: "做点什么", folder: work });
  sender = OWNER;
  check("dispatch: refused for a folder that does not exist, and for anyone but the owner; nothing is made",
    !missing.ok && !friend.ok && /机主/.test(friend.summary) && host.made.filter(([s]) => s === "create").length === 1, `${missing.summary} | ${friend.summary}`);
  check("dispatch: a turn with no WeChat sender (the desktop pet, a reminder) may dispatch", desk.ok);
}

// ------------------------------------------------------------------ report_task
const sent = [];
let failSend;
const reportDeps = {
  config, getAccount: () => ({ configured: true, userId: OWNER }),
  sendText: async (to, text) => { if (failSend !== undefined) throw failSend; sent.push({ to, text }); },
  table: () => table,
};
registerReportTaskTool(host.ctx, reportDeps);
const report = host.tools.get(REPORT_TOOL);
// A session event as the host publishes it: written to that conversation's log first, so it carries its place
// there (seq) and the time it was written; index.ts passes it to onTaskSessionEvent as it is.
const ev = (sessionId, type, data = {}) => onTaskSessionEvent(host.ctx, reportDeps, { id: sessionId }, host.append(sessionId, type, data));
// What a conversation says (an assistant/message nests its content under `message`, the host's real shape; dsh-sessions.ts eventText).
const say = (sessionId, text) => ev(sessionId, "assistant/message", { message: { content: [{ type: "text", text }] } });
{
  check("report_task: registered on the root context (every conversation sees it)", report !== undefined);
  const r = await report.execute({ task_id: "1", status: "done", text: "周报写好了", files: "/tmp/周报.md" }, { agent: { session: { id: "s-1" } } });
  check("report_task: the owner gets 「〔任务 #1 做完了〕…」 with the files, on WeChat",
    r.ok && sent.at(-1)?.to === OWNER && sent.at(-1)?.text === "〔任务 #1 做完了〕整理周报：周报写好了\n文件：/tmp/周报.md", JSON.stringify(sent.at(-1)));
  check("report_task: the table says done, with the report", table.get(1)?.status === "done" && table.get(1)?.last?.kind === "done");
  const wrong = await report.execute({ task_id: "1", status: "done", text: "x" }, { agent: { session: { id: "s-2" } } });
  const unknown = await report.execute({ task_id: "99", status: "done", text: "x" }, { agent: { session: { id: "s-1" } } });
  // A made-up status never reaches the tool: the host checks the enum first (ToolArgsError).
  const bad = await report.execute({ task_id: "1", status: "maybe", text: "x" }, { agent: { session: { id: "s-1" } } })
    .catch((err) => ({ ok: false, summary: String(err.code ?? err) }));
  const empty = await report.execute({ task_id: "1", status: "done", text: "  " }, { agent: { session: { id: "s-1" } } });
  check("report_task: refused from another conversation, for an unknown number, a made-up status or no text; nothing sent",
    !wrong.ok && !unknown.ok && !bad.ok && !empty.ok && sent.length === 1, [wrong, unknown, bad, empty].map((x) => x.summary).join(" | "));
  await report.execute({ task_id: "2", status: "progress", text: "查到一半" }, { agent: { session: { id: "s-2" } } });
  check("report_task: progress keeps the task running", table.get(2)?.status === "running" && sent.at(-1)?.text.startsWith("〔任务 #2 进度〕"));
  // No backlog here: a report that does not go out cannot be kept either (audit A6).
  failSend = new Error("sendMessage ret=-14 errmsg=session timeout");
  const lost = await report.execute({ task_id: "2", status: "done", text: "写好了" }, { agent: { session: { id: "s-2" } } });
  failSend = undefined;
  check("report_task: a report that neither went out nor was kept says so, and the task is not marked done or reported (audit A6)",
    !lost.ok && /没发出去/.test(lost.summary) && table.get(2)?.status === "running" && table.get(2)?.last?.kind === "progress",
    JSON.stringify({ lost, task: table.get(2) }));
}

// ------------------------------------------------------------------ the fallback
{
  const before = sent.length;
  ev("s-3", "turn/start", { turn: 1 });
  say("s-3", "草稿放在 ~/draft.md 了");
  ev("s-3", "turn/end", { turn: 1, reason: { kind: "completed" } });
  await sleep(30);
  check("fallback: a task's turn that ends without a report is reported from its last reply, and the task is marked stopped",
    sent.length === before + 1 && sent.at(-1).text.startsWith("〔任务 #3 停了，没回报〕") && sent.at(-1).text.includes("草稿放在 ~/draft.md 了")
      && table.get(3)?.status === "stopped", JSON.stringify(sent.at(-1)));
  ev("s-2", "turn/start", { turn: 2 });
  await report.execute({ task_id: "2", status: "question", text: "要中文还是英文？" }, { agent: { session: { id: "s-2" } } });
  check("report_task: a question tells the owner to just reply (the bot relays the answer)",
    sent.at(-1)?.text === "〔任务 #2 等你决定〕查一下：要中文还是英文？（直接回我就行，我转给它）", JSON.stringify(sent.at(-1)));
  const afterQuestion = sent.length;
  ev("s-2", "turn/end", { turn: 2, reason: { kind: "completed" } });
  await sleep(30);
  check("fallback: a turn that did report is left alone", sent.length === afterQuestion && table.get(2)?.status === "question");
  ev("s-4", "turn/start", { turn: 1 });
  ev("s-4", "turn/end", { turn: 1, reason: { kind: "error", error: { message: "upstream 429" } } });
  await sleep(30);
  check("fallback: a turn that ended in an error makes the task failed, saying so in plain words (the host's error text stays out)",
    table.get(4)?.status === "failed" && sent.at(-1).text.startsWith("〔任务 #4 没做成〕")
      && /出错了，模型暂时出错。回我一句，我让它接着做。/.test(sent.at(-1).text) && !sent.at(-1).text.includes("upstream"), JSON.stringify(sent.at(-1)));
  // Task 1 reported done: a later turn there (the owner chatting with it in the web UI) is theirs, not reported.
  const afterDone = sent.length;
  ev("s-1", "turn/start", { turn: 5 });
  ev("s-1", "turn/end", { turn: 5, reason: { kind: "completed" } });
  await sleep(30);
  check("fallback: once a task reported done, later turns in its conversation are not reported", sent.length === afterDone && table.get(1)?.status === "done");
  const quiet = sent.length;
  ev("wechat-main", "turn/end", { turn: 9, reason: { kind: "completed" } });
  ev("some-web-session", "turn/end", { turn: 9, reason: { kind: "completed" } });
  await sleep(30);
  check("fallback: conversations that are not tasks are ignored", sent.length === quiet);
}

// ------------------------------------------------------------------ the fence on a woken conversation
{
  const before = host.restricts.length;
  ev("s-1", "user/message");
  ev("s-1", "tool/call", { name: "bash" });
  check("fence: an agent already fenced is not fenced again, whatever the event", host.restricts.length === before);
  // DSH restarted, or the web UI opened it: the conversation runs on a new agent, fenced at its first event, once.
  host.agents.set("s-1", host.agentFor("s-1", work));
  ev("s-1", "agent/inbox/claimed");
  ev("s-1", "turn/start", { turn: 7 });
  ev("s-1", "user/message");
  check("fence: a woken conversation's new agent is fenced at its first event, once",
    host.restricts.length === before + TASK_HIDDEN_TOOLS.length && host.restricts.slice(before).map(([s, n]) => `${s}:${n}`).sort().join() === TASK_HIDDEN_TOOLS.map((n) => `s-1:${n}`).sort().join(),
    JSON.stringify(host.restricts.slice(before)));
  host.agents.set("web-1", host.agentFor("web-1", work));
  ev("web-1", "turn/start", { turn: 1 });
  ev("wechat-main", "user/message");
  check("fence: conversations that are not tasks keep their tools", !host.restricts.some(([s]) => s === "web-1" || s === "wechat-main"));
  // A host that no longer knows one of the names: the other is still hidden.
  host.unknownTools.add("ask_user_question");
  host.agents.set("s-3", host.agentFor("s-3", work));
  const mark = host.restricts.length;
  ev("s-3", "turn/start", { turn: 2 });
  host.unknownTools.clear();
  check("fence: a name the host does not know is skipped, the others are still hidden",
    host.restricts.slice(mark).map(([s, n]) => `${s}:${n}`).join() === TASK_HIDDEN_TOOLS.filter((n) => n !== "ask_user_question").map((n) => `s-3:${n}`).join(), JSON.stringify(host.restricts.slice(mark)));
  // No live agent (closed, not woken yet): nothing to fence, and nothing breaks.
  host.agents.delete("s-4");
  let threw = false;
  try { ev("s-4", "turn/start", { turn: 3 }); } catch { threw = true; }
  check("fence: a task whose conversation is not live is left until it wakes", !threw);
  host.agents.set("s-4", host.agentFor("s-4", work));

  // Subagents: a task's own subagents, and theirs, get their tools from the preset, not from the
  // task's fenced scope, and nobody watches them either.
  const sub = host.restricts.length;
  host.agents.set("c-1", host.agentFor("c-1", work, "s-1"));
  host.agents.set("g-1", host.agentFor("g-1", work, "c-1"));
  host.agents.set("x-1", host.agentFor("x-1", work, "web-1"));
  ev("c-1", "turn/start", { turn: 1 });
  ev("g-1", "turn/start", { turn: 1 });
  ev("x-1", "turn/start", { turn: 1 });
  const subHidden = host.restricts.slice(sub).map(([s, n]) => `${s}:${n}`).sort().join();
  check("fence: a task's subagent, and the subagent's own, hide the subagent list (the WeChat list and ask_user_question, no report_task); someone else's subagent keeps them",
    subHidden === ["c-1", "g-1"].flatMap((s) => FENCE.SUBAGENT_HIDDEN_TOOLS.map((n) => `${s}:${n}`)).sort().join()
      && FENCE.SUBAGENT_HIDDEN_TOOLS.includes(REPORT_TOOL) && FENCE.SUBAGENT_HIDDEN_TOOLS.includes("ask_user_question"), subHidden);
  // A subagent whose agent is not registered yet: no decision until it is (nothing is cached).
  const early = host.restricts.length;
  ev("c-2", "turn/start", { turn: 1 });
  host.agents.set("c-2", host.agentFor("c-2", work, "s-1"));
  ev("c-2", "user/message");
  check("fence: a subagent seen before its agent is registered is fenced at its next event",
    host.restricts.slice(early).map(([s]) => s).join() === FENCE.SUBAGENT_HIDDEN_TOOLS.map(() => "c-2").join(), JSON.stringify(host.restricts.slice(early)));

  // The fallback while a subagent works: counted from the host's lifecycle edges, so an
  // out-of-process one (claude_code, subagent_codex: no child agent at all) counts too.
  const lifecycle = (agent, name, info) => { for (const [n, cb] of agent.ctx.listeners) if (n === name) cb(info); };
  const d = await call("dispatch_task", { title: "交给子代理", instructions: "让子代理去数文件", folder: work });
  const t = table.list()[0];
  const ta = host.agents.get(t.sessionId);
  check("fallback setup: a fresh running task, its agent followed for subagent runs",
    d.ok && t.status === "running" && ta.ctx.listeners.some(([n]) => n === "subagent/start") && ta.ctx.listeners.some(([n]) => n === "subagent/end"), JSON.stringify(d));
  lifecycle(ta, "subagent/start", { runId: "run-claude", provider: "claude-code", id: "acp-1", local: false });
  check("runs: an out-of-process subagent run is counted under its task", openSubagentRuns(t.sessionId) === 1);
  const quiet = sent.length;
  ev(t.sessionId, "turn/start", { turn: 1 });
  ev(t.sessionId, "turn/end", { turn: 1, reason: { kind: "completed" } });
  await sleep(40);
  check("fallback: a turn that ends while a subagent (here Claude Code over ACP) still works is not reported; the task says it waits",
    sent.length === quiet && table.get(t.id)?.status === "running" && table.get(t.id)?.last?.kind === "waiting", JSON.stringify(table.get(t.id)));
  // The host wakes the parent with the result, then ends the run (one synchronous step).
  lifecycle(ta, "subagent/end", { runId: "run-claude", provider: "claude-code", id: "acp-1", local: false, stopReason: "completed" });
  ta.status = "running";
  ev(t.sessionId, "turn/start", { turn: 2 });
  ev(t.sessionId, "turn/end", { turn: 2, reason: { kind: "completed" } });
  await sleep(40);
  check("fallback: a turn whose agent is already on its next turn (a message was waiting) is left to that turn",
    sent.length === quiet && table.get(t.id)?.status === "running");
  ta.status = "idle";
  ev(t.sessionId, "turn/start", { turn: 3 });
  ev(t.sessionId, "turn/end", { turn: 3, reason: { kind: "completed" } });
  await sleep(40);
  check("fallback: once the run ended, a turn that ends without a report is reported",
    openSubagentRuns(t.sessionId) === 0 && sent.length === quiet + 1 && sent.at(-1).text.startsWith(`〔任务 #${t.id} 停了，没回报〕`) && table.get(t.id)?.status === "stopped",
    JSON.stringify(sent.slice(quiet)));
  // An in-process subagent's own subagent is counted under the task too (its agent is fenced with the task as root).
  host.agents.set("k-1", host.agentFor("k-1", work, t.sessionId));
  ev("k-1", "turn/start", { turn: 1 });
  lifecycle(host.agents.get("k-1"), "subagent/start", { runId: "run-grandchild", provider: "fork", id: "k-2", local: true });
  check("runs: a subagent's own run counts under the task it works for", openSubagentRuns(t.sessionId) === 1);
  lifecycle(host.agents.get("k-1"), "subagent/end", { runId: "run-grandchild", provider: "fork", id: "k-2", local: true, stopReason: "completed" });

  // A failed turn is reported even while a subagent works.
  const d2 = await call("dispatch_task", { title: "出错", instructions: "x", folder: work });
  const t2 = table.list()[0];
  lifecycle(host.agents.get(t2.sessionId), "subagent/start", { runId: "run-x", provider: "fork", id: "c-x", local: true });
  ev(t2.sessionId, "turn/start", { turn: 1 });
  ev(t2.sessionId, "turn/end", { turn: 1, reason: { kind: "error", error: { message: "upstream 500" } } });
  await sleep(40);
  check("fallback: an error is reported even while a subagent works", d2.ok && table.get(t2.id)?.status === "failed");

  // Cancelled: its in-process subagents are stopped too, and a later report (a subagent's result woke it) is refused.
  const d3 = await call("dispatch_task", { title: "要取消的", instructions: "x", folder: work });
  const t3 = table.list()[0];
  host.agents.set("k-3", host.agentFor("k-3", work, t3.sessionId));
  ev("k-3", "turn/start", { turn: 1 });
  host.agents.get("k-3").status = "running";
  host.made.length = 0;
  const c3 = await call("cancel_task", { task_id: String(t3.id) });
  check("cancel_task: the task's running in-process subagents are stopped too",
    d3.ok && c3.ok && host.made.some(([s, id]) => s === "cancel" && id === "k-3") && /子代理也停了/.test(c3.summary), JSON.stringify(c3));
  const before3 = sent.length;
  const late = await report.execute({ task_id: String(t3.id), status: "done", text: "做完了" }, { agent: { session: { id: t3.sessionId } } });
  check("report_task: a cancelled task does not report (until message_task reopens it)",
    !late.ok && /已经取消/.test(late.summary) && sent.length === before3 && table.get(t3.id)?.status === "cancelled", JSON.stringify(late));

  // DSH restarted: a task still working then is reported (nothing else would), one still live is not.
  const d4 = await call("dispatch_task", { title: "重启时在跑", instructions: "x", folder: work });
  const t4 = table.list()[0];
  const d5 = await call("dispatch_task", { title: "重启后还活着", instructions: "x", folder: work });
  const t5 = table.list()[0];
  host.agents.delete(t4.sessionId);
  host.agents.get(t5.sessionId).status = "running";
  const before4 = sent.length;
  resumeDshTasks(host.ctx, reportDeps, { afterMs: 10, uptimeLimitS: 1e9 });
  await sleep(60);
  check("restart: a task cut off by a DSH restart is reported, saying one message starts it again",
    d4.ok && d5.ok && table.get(t4.id)?.status === "stopped" && sent.slice(before4).some((x) => x.text.startsWith(`〔任务 #${t4.id} 停了，没回报〕`) && x.text.includes("回我一句")),
    JSON.stringify(sent.slice(before4)));
  check("restart: a task whose conversation is live and working is left alone", table.get(t5.id)?.status === "running");
  host.agents.get(t5.sessionId).status = "idle";
  resumeDshTasks(host.ctx, reportDeps, { afterMs: 10, uptimeLimitS: 0 });
  await sleep(40);
  check("restart: a plugin reload in a running DSH leaves the tasks alone", table.get(t5.id)?.status === "running");
  // Another DSH on this computer runs the bot (monitor-lock.ts): the tasks' conversations are that DSH's.
  const before5 = sent.length;
  resumeDshTasks(host.ctx, reportDeps, { afterMs: 10, uptimeLimitS: 1e9, giveUpMs: 0, botElsewhere: () => "DSH 桌面版 (pid 4242)" });
  await sleep(40);
  check("restart: while another DSH on this computer runs the bot, none of its tasks is taken for cut off here",
    table.get(t5.id)?.status === "running" && sent.length === before5);
  // The holder lets go soon after (the lock the DSH before this one left behind, taken over): the tasks are
  // looked at then. They used to be looked at once, 30 s in, and never again.
  let holder = "DSH 桌面版 (pid 4242)";
  resumeDshTasks(host.ctx, reportDeps, { afterMs: 10, retryMs: 20, uptimeLimitS: 1e9, botElsewhere: () => holder });
  await sleep(60);
  const heldOff = table.get(t5.id)?.status === "running" && sent.length === before5;
  holder = undefined;
  await sleep(100);
  check("restart: …and looked at again once that settles: then a task cut off is reported",
    heldOff && table.get(t5.id)?.status === "stopped" && sent.slice(before5).some((x) => x.text.startsWith(`〔任务 #${t5.id} 停了，没回报〕`)),
    JSON.stringify(sent.slice(before5)));
}

// ------------------------------------------------------------------ follow up, cancel, list
{
  host.made.length = 0;
  const r = await call("message_task", { task_id: "2", owner_words: "中文" });
  const msg = host.made.find(([s]) => s === "followup")?.[2];
  check("message_task: the owner's words go in quoted and marked as theirs, and the task runs again",
    r.ok && textOf(msg) === "[小bot 转来机主的原话] 「中文」" && msg?.source?.kind === TASK_SOURCE && table.get(2)?.status === "running", JSON.stringify(r));
  // 12-04: the bot's own plan went in as 「[小bot 转达机主的话]」 and the task took it for the owner's.
  const relayed = async (args) => {
    const mark = host.made.length;
    const out = await call("message_task", { task_id: "2", ...args });
    return { out, text: textOf(host.made.slice(mark).find(([s, id]) => s === "followup" && id === "s-2")?.[2]) };
  };
  const both = await relayed({ owner_words: "要中文", note: "模板在 ~/模板.md，我刚查过" });
  check("message_task: the owner's words and the bot's own addition go in together, marked apart",
    both.out.ok && both.text === "[小bot 转来]\n机主的原话：「要中文」\n小bot 的补充（小bot 自己的安排，不是机主的原话）：模板在 ~/模板.md，我刚查过", both.text);
  const mine = await relayed({ note: "先别动原文件" });
  const legacy = await relayed({ text: "顺便看一下格式" });
  check("message_task: the bot's own words alone are marked as not the owner's; the old `text` field counts as the bot's",
    mine.out.ok && mine.text === "[小bot 的安排，不是机主的原话] 先别动原文件" && legacy.out.ok && legacy.text === "[小bot 的安排，不是机主的原话] 顺便看一下格式",
    `${mine.text} | ${legacy.text}`);
  const empty = await relayed({ owner_words: "  ", note: "" });
  check("message_task: owner_words and note both empty: refused, nothing sent",
    !empty.out.ok && empty.out.summary === "owner_words 和 note 都是空的，没有转。" && empty.text === "", JSON.stringify(empty.out));
  host.agents.get("s-2").status = "running";
  const c = await call("cancel_task", { task_id: "#2" });
  const cancelled = host.made.find(([s]) => s === "cancel");
  check("cancel_task: the running turn is cancelled and the task marked cancelled",
    c.ok && cancelled?.[1] === "s-2" && table.get(2)?.status === "cancelled", JSON.stringify(c));
  const quiet = sent.length;
  ev("s-2", "turn/end", { turn: 3, reason: { kind: "aborted" } });
  await sleep(30);
  check("cancel_task: the turn that ends because of it is not reported as stopped", sent.length === quiet && table.get(2)?.status === "cancelled");
  const list = await call("list_tasks", {});
  check("list_tasks: newest first, each with number, title and state",
    list.ok && list.summary.split("\n")[0].startsWith(`#${table.nextId() - 1} `) && /#1 任务 #1：整理周报（做完了/.test(list.summary) && /#2 .*已取消/.test(list.summary), list.summary);
  host.surfaces.set("s-1", [
    { type: "user/message", time: Date.now(), seq: 1, data: { content: [{ type: "text", text: "把周报整理一下" }] } },
    { type: "assistant/message", time: Date.now(), seq: 2, data: { message: { content: [{ type: "text", text: "好了，在 /tmp/周报.md" }] } } },
  ]);
  const st = await call("task_status", { task_id: "1" });
  check("task_status: the task's line and the tail of its conversation", st.ok && st.summary.includes("#1 任务 #1：整理周报") && st.summary.includes("好了，在 /tmp/周报.md"), st.summary);
  const none = await call("task_status", { task_id: "42" });
  check("task_status: an unknown number points to list_tasks", !none.ok && /list_tasks/.test(none.summary));
}

// ------------------------------------------------------------------ choosing a model (dispatch_task model / effort)
{
  check("model: dispatches that name no model or effort never ask the host about models", host.llmCalls.length === 0, JSON.stringify(host.llmCalls));
  const selectedFor = (sid) => host.made.filter(([s, id]) => s === "model" && id === sid).map(([, , sel]) => sel).at(-1);
  // One dispatch and what came of it: the receipt, the task, the model selected for its conversation, the host steps.
  const dispatchWith = async (title, extra) => {
    const mark = host.made.length;
    const next = table.nextId();
    const r = await call("dispatch_task", { title, instructions: `用户在微信里说：${title}`, folder: work, ...extra });
    const task = r.ok ? table.list()[0] : undefined;
    return {
      r, task, next, nextAfter: table.nextId(),
      sel: task === undefined ? undefined : selectedFor(task.sessionId),
      steps: host.made.slice(mark).map(([s]) => s),
    };
  };
  // Refused before anything started: no conversation, and no task number used up.
  const nothingStarted = (x) => !x.r.ok && x.r.summary.startsWith("没派出去：") && x.steps.length === 0 && x.nextAfter === x.next;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const m4 = await dispatchWith("用 M4 最高档", { model: "MiniMax-M4", effort: "max" });
  check("model: MiniMax-M4 with max: its conversation alone is put on minimax-cn/MiniMax-M4 thinking max, before its first message",
    m4.r.ok && same(m4.sel, { provider: "minimax-cn", model: "MiniMax-M4", reasoningEffort: "max" }) && m4.steps.join() === "create,model,rename,followup",
    `${JSON.stringify(m4.r)} ${JSON.stringify(m4.sel)} ${m4.steps.join()}`);
  check("model: the receipt names the model it really runs on: 「用 minimax-cn/MiniMax-M4（思考 max）」",
    m4.r.summary.includes(`已派出 #${m4.task?.id}「用 M4 最高档」`) && m4.r.summary.includes("用 minimax-cn/MiniMax-M4（思考 max），在网页里做"), m4.r.summary);
  const reread = new TaskTable(table.file).get(m4.task?.id);
  const m4Line = (await call("list_tasks", {})).summary.split("\n").find((l) => l.startsWith(`#${m4.task?.id} `)) ?? "";
  check("model: the task's record keeps that model (on disk too), and list_tasks shows it",
    same(m4.task?.model, { provider: "minimax-cn", model: "MiniMax-M4", effort: "max" }) && same(reread?.model, m4.task?.model) && m4Line.includes("，MiniMax-M4 max）"),
    `${JSON.stringify(m4.task?.model)} ${JSON.stringify(reread?.model)} ${m4Line}`);

  const short = await dispatchWith("M4 最深", { model: "M4", effort: "最高" });
  check("model: 「M4」 (a unique part of a name) with 「最高」 is MiniMax-M4 at its deepest, max",
    short.r.ok && same(short.sel, { provider: "minimax-cn", model: "MiniMax-M4", reasoningEffort: "max" }) && short.r.summary.includes("用 minimax-cn/MiniMax-M4（思考 max）"),
    `${short.r.summary} ${JSON.stringify(short.sel)}`);

  const deepest = await dispatchWith("M4 说最深", { model: "MiniMax-M4", effort: "最深" });
  check("model: 「最深」 is read like 「最高」 (the tool description offers both)",
    deepest.r.ok && same(deepest.sel, { provider: "minimax-cn", model: "MiniMax-M4", reasoningEffort: "max" }), `${deepest.r.summary} ${JSON.stringify(deepest.sel)}`);

  const noDepth = await dispatchWith("M4 不给档位", { model: "MiniMax-M4" });
  check("model: MiniMax-M4 with no effort: none is set, and the receipt says no depth was given (「思考档位没指定，用默认」)",
    noDepth.r.ok && same(noDepth.sel, { provider: "minimax-cn", model: "MiniMax-M4" }) && noDepth.r.summary.includes("用 minimax-cn/MiniMax-M4（思考档位没指定，用默认）")
      && same(noDepth.task?.model, { provider: "minimax-cn", model: "MiniMax-M4" }),
    `${noDepth.r.summary} ${JSON.stringify(noDepth.sel)}`);

  const twice = await dispatchWith("同名的模型", { model: "deepseek-v4.1-flash" });
  check("model: deepseek-v4.1-flash is on two providers: the one the settings use for tasks (opencode-go) wins, with the settings' effort (high)",
    twice.r.ok && same(twice.sel, { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" })
      && twice.r.summary.includes("用 opencode-go/deepseek-v4.1-flash（思考 high）"),
    `${twice.r.summary} ${JSON.stringify(twice.sel)}`);

  const routed = await dispatchWith("走专线", { model: "opencode/deepseek-v4.1-flash" });
  check("model: provider/model picks that provider (opencode, not the settings' opencode-go); the settings' effort does not carry over",
    routed.r.ok && same(routed.sel, { provider: "opencode", model: "deepseek-v4.1-flash" }) && routed.r.summary.includes("用 opencode/deepseek-v4.1-flash（思考档位没指定，用默认）"),
    `${routed.r.summary} ${JSON.stringify(routed.sel)}`);

  Object.assign(config, NO_TASK_MODEL);
  const twiceBare = await dispatchWith("同名，没设置", { model: "deepseek-v4.1-flash" });
  Object.assign(config, TASK_MODEL);
  check("model: the same id on two providers and no task model set: refused, naming both and asking for provider/model; nothing started",
    nothingStarted(twiceBare) && twiceBare.r.summary.includes("「deepseek-v4.1-flash」有好几个") && twiceBare.r.summary.includes("opencode-go/deepseek-v4.1-flash")
      && twiceBare.r.summary.includes("opencode/deepseek-v4.1-flash") && twiceBare.r.summary.includes("写成 provider/model 再派"),
    `${twiceBare.r.summary} ${twiceBare.steps.join()}`);

  const loose = await dispatchWith("太模糊", { model: "flash" });
  check("model: a part that fits several models: refused, listing them; nothing started",
    nothingStarted(loose) && loose.r.summary.includes("「flash」对得上好几个") && loose.r.summary.includes("opencode-go/glm-5.3-flash"), loose.r.summary);

  const unknown = await dispatchWith("没这个模型", { model: "gpt-9" });
  check("model: a model the host does not have: refused, listing the ones it has; nothing started, the next task number still free",
    nothingStarted(unknown) && unknown.r.summary.includes("没有叫「gpt-9」的模型。能用的有：") && unknown.r.summary.includes("minimax-cn/MiniMax-M4（MiniMax M4）")
      && unknown.r.summary.includes("openrouter/qwen3.8-27b"),
    `${unknown.r.summary} [${unknown.steps.join()}] ${unknown.next}→${unknown.nextAfter}`);

  const m9 = await dispatchWith("M9", { model: "minimax-cn/MiniMax-M9" });
  check("model: provider/model that provider does not list: the host's own lookup refuses it; nothing started",
    nothingStarted(m9) && m9.r.summary.includes("minimax-cn/MiniMax-M9 用不了") && m9.r.summary.includes("UNKNOWN_MODEL"), m9.r.summary);

  const badDepth = await dispatchWith("乱写档位", { model: "MiniMax-M4", effort: "ultra" });
  check("model: an effort the model does not have: refused, listing its efforts and the deepest; nothing started",
    nothingStarted(badDepth) && badDepth.r.summary.includes("minimax-cn/MiniMax-M4 的思考档位只有 low、medium、high、xhigh、max（最高是 max）"), badDepth.r.summary);

  const depthOnly = await dispatchWith("只给档位", { effort: "max" });
  check("model: only an effort: the settings' task model with that effort; it gets the number the refused ones left free",
    depthOnly.r.ok && same(depthOnly.sel, { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "max" })
      && depthOnly.r.summary.includes("用 opencode-go/deepseek-v4.1-flash（思考 max）") && depthOnly.task?.id === unknown.next,
    `${depthOnly.r.summary} ${JSON.stringify(depthOnly.sel)} #${depthOnly.task?.id} vs ${unknown.next}`);

  Object.assign(config, NO_TASK_MODEL);
  const depthDefault = await dispatchWith("只给档位，没设置", { effort: "low" });
  host.without.add("agentDefaultModel");
  const depthBlind = await dispatchWith("只给档位，不知道默认", { effort: "low" });
  host.without.delete("agentDefaultModel");
  Object.assign(config, TASK_MODEL);
  check("model: only an effort and no task model set: the web UI's default model (opencode-go/glm-5.3-flash) with that effort",
    depthDefault.r.ok && same(depthDefault.sel, { provider: "opencode-go", model: "glm-5.3-flash", reasoningEffort: "low" })
      && depthDefault.r.summary.includes("用 opencode-go/glm-5.3-flash（思考 low）"),
    `${depthDefault.r.summary} ${JSON.stringify(depthDefault.sel)}`);
  check("model: only an effort, no task model set and no default to read: refused, asking for the model too; nothing started",
    nothingStarted(depthBlind) && depthBlind.r.summary.includes("把 model 也写上"), depthBlind.r.summary);

  const vegaBare = await dispatchWith("vega 不给档位", { model: "vega-2" });
  check("model: vega-2 with no effort: the host's own check refuses its route's default (none) before anything starts",
    nothingStarted(vegaBare) && vegaBare.r.summary.includes("gateway/vega-2 用不了") && vegaBare.r.summary.includes('reasoning effort "none"')
      && host.llmCalls.some(([n, c]) => n === "resolveCallConfig" && c.model === "vega-2" && !("reasoningEffort" in c)),
    vegaBare.r.summary);
  const vegaDeep = await dispatchWith("vega 最高", { model: "gateway/vega-2", effort: "highest" });
  check("model: vega-2 with highest: its deepest effort (xhigh), which passes the host's check",
    vegaDeep.r.ok && same(vegaDeep.sel, { provider: "gateway", model: "vega-2", reasoningEffort: "xhigh" }) && vegaDeep.r.summary.includes("用 gateway/vega-2（思考 xhigh）"),
    `${vegaDeep.r.summary} ${JSON.stringify(vegaDeep.sel)}`);

  const qwenDepth = await dispatchWith("qwen 给档位", { model: "qwen3.8-27b", effort: "high" });
  const qwenBare = await dispatchWith("qwen 不给档位", { model: "qwen3.8-27b" });
  check("model: an effort for a model that has none: refused (effort 留空); without one it is dispatched",
    nothingStarted(qwenDepth) && qwenDepth.r.summary.includes("openrouter/qwen3.8-27b 没有思考档位，effort 留空")
      && qwenBare.r.ok && same(qwenBare.sel, { provider: "openrouter", model: "qwen3.8-27b" }),
    `${qwenDepth.r.summary} | ${qwenBare.r.summary}`);

  // Nothing named and no task model set: the conversation runs on the web UI's default, as its agent reports it.
  Object.assign(config, NO_TASK_MODEL);
  const webDefault = await dispatchWith("网页默认", {});
  host.state.oldAgents = true;
  const oldPlain = await dispatchWith("老 DSH，不点名", {});
  const oldNamed = await dispatchWith("老 DSH，点名", { model: "MiniMax-M4", effort: "high" });
  host.state.oldAgents = false;
  Object.assign(config, TASK_MODEL);
  check("model: nothing named and no task model set: no model is set on it, and the receipt names the web UI's default it really got (read back from it)",
    webDefault.r.ok && webDefault.sel === undefined && webDefault.r.summary.includes("用 opencode-go/glm-5.3-flash（思考 high）")
      && same(webDefault.task?.model, { provider: "opencode-go", model: "glm-5.3-flash", effort: "high" }),
    `${webDefault.r.summary} ${JSON.stringify(webDefault.task?.model)}`);
  check("model: a host whose conversations cannot say their model: the receipt names the model chosen, else 「网页的默认模型」",
    oldPlain.r.ok && oldPlain.r.summary.includes("用 网页的默认模型，") && oldPlain.task?.model === undefined
      && oldNamed.r.ok && oldNamed.r.summary.includes("用 minimax-cn/MiniMax-M4（思考 high）"),
    `${oldPlain.r.summary} | ${oldNamed.r.summary}`);

  const llm = host.ctx.get("llm");
  const listing = llm.listProviders;
  llm.listProviders = () => { throw new Error("provider registry not ready"); };
  const throwing = await dispatchWith("列不出 provider", { model: "M4" });
  llm.listProviders = listing;
  check("model: a host whose provider listing throws: refused in words (「没派出去：查不了模型…」), not a tool error; nothing started",
    nothingStarted(throwing) && throwing.r.summary.includes("查不了模型：DSH 列 provider 时出错") && throwing.r.summary.includes("provider registry not ready"), throwing.r.summary);

  host.without.add("llm");
  const noLlm = await dispatchWith("查不了模型", { model: "M4" });
  const noLlmPlain = await dispatchWith("查不了模型也能派", {});
  host.without.delete("llm");
  check("model: a host without the llm service: naming a model is refused (nothing started); naming none still dispatches",
    nothingStarted(noLlm) && noLlm.r.summary.includes("这个 DSH 查不了模型") && noLlmPlain.r.ok, `${noLlm.r.summary} | ${noLlmPlain.r.summary}`);
}

// ------------------------------------------------------------------ stopped, refused, archived
{
  const lifecycle = (agent, name, info) => { for (const [n, cb] of agent.ctx.listeners) if (n === name) cb(info); };
  const toOwner = (t, from) => sent.slice(from).filter((x) => x.text.startsWith(`〔任务 #${t.id} `)).map((x) => x.text);
  const dispatchOne = async (title) => {
    const r = await call("dispatch_task", { title, instructions: `用户在微信里说：${title}`, folder: work });
    return { r, t: table.list()[0] };
  };

  // Stopped (the stop button in the web UI, or anything else), its conversation not archived.
  const stopped = await dispatchOne("被停下的");
  let from = sent.length;
  ev(stopped.t.sessionId, "turn/start", { turn: 1 });
  say(stopped.t.sessionId, "做到一半：读了 3 个文件");
  ev(stopped.t.sessionId, "turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } });
  await sleep(40);
  const stoppedSaid = toOwner(stopped.t, from);
  check("fallback: a turn stopped (aborted), its conversation not archived: 「〔任务 #N 被停下了〕」 with what it said this turn; the task stopped",
    stopped.r.ok && stoppedSaid.length === 1 && stoppedSaid[0].startsWith(`〔任务 #${stopped.t.id} 被停下了〕被停下的：这一轮被停下了`)
      && stoppedSaid[0].endsWith("它最后说：做到一半：读了 3 个文件") && table.get(stopped.t.id)?.status === "stopped",
    JSON.stringify(stoppedSaid));

  // Refused by the host (blocked), not archived. What the turn before said is not what this one said.
  const blocked = await dispatchOne("被拦下的");
  ev(blocked.t.sessionId, "turn/start", { turn: 1 });
  say(blocked.t.sessionId, "目录我看过了，下一步整理");
  await report.execute({ task_id: String(blocked.t.id), status: "progress", text: "看了一半" }, { agent: { session: { id: blocked.t.sessionId } } });
  ev(blocked.t.sessionId, "turn/end", { turn: 1, reason: { kind: "completed" } });
  await sleep(20);
  from = sent.length;
  ev(blocked.t.sessionId, "turn/start", { turn: 2 });
  ev(blocked.t.sessionId, "turn/end", { turn: 2, reason: { kind: "blocked" } });
  await sleep(40);
  const blockedSaid = toOwner(blocked.t, from);
  check("fallback: a turn the host refused (blocked), not archived: 「〔任务 #N 没做成〕…DSH 没让它开始，什么都没做。」 and no 「回我一句」 (it would be refused again), the task failed; an earlier turn's reply is not quoted",
    blocked.r.ok && blockedSaid.length === 1 && blockedSaid[0] === `〔任务 #${blocked.t.id} 没做成〕被拦下的：DSH 没让它开始，什么都没做。再让它做多半还是一样；可以在网页里打开它的会话看看原因，或者让我重新派一个。`
      && table.get(blocked.t.id)?.status === "failed",
    JSON.stringify(blockedSaid));

  // Blocked at a later step, after it already said something this turn: it did do something.
  const midway = await dispatchOne("中途被拦下的");
  from = sent.length;
  ev(midway.t.sessionId, "turn/start", { turn: 1 });
  say(midway.t.sessionId, "先把目录列出来了");
  ev(midway.t.sessionId, "turn/end", { turn: 1, reason: { kind: "blocked" } });
  await sleep(40);
  const midwaySaid = toOwner(midway.t, from);
  check("fallback: blocked after it already said something this turn: 「DSH 中途没让它继续」 with what it said, never 「什么都没做」",
    midway.r.ok && midwaySaid.length === 1
      && midwaySaid[0] === `〔任务 #${midway.t.id} 没做成〕中途被拦下的：DSH 中途没让它继续。再让它做多半还是一样；可以在网页里打开它的会话看看原因，或者让我重新派一个。它最后说：先把目录列出来了`
      && table.get(midway.t.id)?.status === "failed",
    JSON.stringify(midwaySaid));

  // A used-up quota or a key that does not work: running it again fails the same way, so no 「回我一句」.
  for (const [code, label, next] of [
    ["ACCOUNT_QUOTA", "模型额度用完了", "要接着做，先给这个模型充值，或者让我换个模型重新派。"],
    ["QUOTA", "模型额度用完了", "要接着做，先给这个模型充值，或者让我换个模型重新派。"],
    ["INVALID_CREDENTIAL", "模型的 key 不能用", "要接着做，先在 DSH 里换一个能用的 key，或者让我换个模型重新派。"],
    ["TIMEOUT", "模型响应超时", "回我一句，我让它接着做。"],
  ]) {
    const one = await dispatchOne(`出错的 ${code}`);
    from = sent.length;
    ev(one.t.sessionId, "turn/start", { turn: 1 });
    ev(one.t.sessionId, "turn/end", { turn: 1, reason: { kind: "error", error: { code, message: `${code} from upstream` } } });
    await sleep(40);
    const said = toOwner(one.t, from);
    check(`fallback: an error ${code} says 「${label}」 and offers ${next.startsWith("回我一句") ? "「回我一句」 (it may pass)" : "what would help instead of 「回我一句」"}`,
      one.r.ok && said.length === 1 && said[0] === `〔任务 #${one.t.id} 没做成〕出错的 ${code}：出错了，${label}。${next}`
        && table.get(one.t.id)?.status === "failed", JSON.stringify(said));
  }

  // Archived in the web UI while it worked: the host stops the turn (aborted) and will not run the conversation again.
  const arch = await dispatchOne("被归档的");
  const archAgent = host.agents.get(arch.t.sessionId);
  lifecycle(archAgent, "subagent/start", { runId: "run-archived", provider: "fork", id: "c-arch", local: true });
  from = sent.length;
  ev(arch.t.sessionId, "turn/start", { turn: 1 });
  say(arch.t.sessionId, "正在整理第二章");
  host.archived.add(arch.t.sessionId);
  ev(arch.t.sessionId, "turn/end", { turn: 1, reason: { kind: "aborted" } });
  await sleep(40);
  const archSaid = toOwner(arch.t, from);
  check("fallback: archived (the host stopped its turn): 「〔任务 #N 停了：会话被归档〕」, saying to unarchive it first (取消归档); the task stopped",
    arch.r.ok && archSaid.length === 1 && archSaid[0].startsWith(`〔任务 #${arch.t.id} 停了：会话被归档〕被归档的：它的会话被归档了`)
      && archSaid[0].includes("先在网页里取消归档") && table.get(arch.t.id)?.status === "stopped" && table.get(arch.t.id)?.last?.kind === "stopped",
    JSON.stringify(archSaid));
  check("fallback: archived: reported at once, though a subagent run is still open (nothing will wake it again)",
    openSubagentRuns(arch.t.sessionId) === 1 && archSaid.length === 1 && table.get(arch.t.id)?.last?.kind !== "waiting");
  lifecycle(archAgent, "subagent/end", { runId: "run-archived", provider: "fork", id: "c-arch", local: true, stopReason: "aborted" });

  const woken = await dispatchOne("归档后被叫醒");
  host.archived.add(woken.t.sessionId);
  from = sent.length;
  ev(woken.t.sessionId, "turn/start", { turn: 1 });
  ev(woken.t.sessionId, "turn/end", { turn: 1, reason: { kind: "blocked" } });
  await sleep(40);
  const wokenSaid = toOwner(woken.t, from);
  check("fallback: archived and woken by a late message (the host refuses the turn, blocked): the same 「停了：会话被归档」, stopped rather than failed",
    woken.r.ok && wokenSaid.length === 1 && wokenSaid[0].startsWith(`〔任务 #${woken.t.id} 停了：会话被归档〕`) && table.get(woken.t.id)?.status === "stopped",
    JSON.stringify(wokenSaid));
  host.archived.delete(woken.t.sessionId);

  // Following up an archived task.
  const mark = host.made.length;
  const refused = await call("message_task", { task_id: String(arch.t.id), owner_words: "接着整理" });
  check("message_task: an archived task's conversation is sent nothing (the host would drop it); the bot is told it must be unarchived first",
    !refused.ok && refused.summary.startsWith("没转进去：它的会话被机主在网页里归档了") && refused.summary.includes("取消归档")
      && !host.made.slice(mark).some(([s, id]) => (s === "followup" || s === "steer") && id === arch.t.sessionId) && table.get(arch.t.id)?.status === "stopped",
    JSON.stringify(refused));
  const lineOf = async (t) => (await call("list_tasks", {})).summary.split("\n").find((l) => l.startsWith(`#${t.id} `)) ?? "";
  const archLine = await lineOf(arch.t);
  check("list_tasks: an archived task's conversation shows 会话已归档", archLine.includes("（会话已归档，"), archLine);
  const archStatus = await call("task_status", { task_id: String(arch.t.id) });
  check("task_status: …and so does task_status", archStatus.ok && archStatus.summary.split("\n")[0].includes("（会话已归档，"), archStatus.summary);
  host.archived.delete(arch.t.sessionId);
  const back = await call("message_task", { task_id: String(arch.t.id), owner_words: "接着整理" });
  const backText = textOf(host.made.slice(mark).find(([s, id]) => s === "followup" && id === arch.t.sessionId)?.[2]);
  const backLine = await lineOf(arch.t);
  check("message_task: once unarchived, the owner's words go in and the task runs again (no longer shown as archived)",
    back.ok && backText === "[小bot 转来机主的原话] 「接着整理」" && table.get(arch.t.id)?.status === "running" && !backLine.includes("会话已归档"),
    `${JSON.stringify(back)} ${backText} ${backLine}`);

  // A host whose events carry no place in the log: what this turn said is told by time.
  const early = await dispatchOne("按时间：只有旧话");
  const later = await dispatchOne("按时间：有新话");
  const t0 = Date.now();
  const reply = (time, text) => ({ type: "assistant/message", time, data: { message: { content: [{ type: "text", text }] } } });
  host.surfaces.set(early.t.sessionId, [reply(t0 - 60_000, "上一轮说的")]);
  host.surfaces.set(later.t.sessionId, [reply(t0 - 60_000, "上一轮说的"), reply(t0 + 5, "这一轮说的")]);
  from = sent.length;
  for (const { t } of [early, later]) {
    onTaskSessionEvent(host.ctx, reportDeps, { id: t.sessionId }, { type: "turn/start", time: t0, data: { turn: 1 } });
    onTaskSessionEvent(host.ctx, reportDeps, { id: t.sessionId }, { type: "turn/end", time: t0 + 10, data: { turn: 1, reason: { kind: "completed" } } });
  }
  await sleep(40);
  const [earlySaid] = toOwner(early.t, from);
  const [laterSaid] = toOwner(later.t, from);
  check("fallback: events with no place in the log are matched to the turn by time: a reply from before it started is not quoted, one after it is",
    early.r.ok && later.r.ok && earlySaid?.endsWith("这一轮做完了，但它没给我回话。回我一句，我让它接着做。") === true && laterSaid?.endsWith("它最后说：这一轮说的") === true,
    `${earlySaid} | ${laterSaid}`);

  // The host can write the last turn's reply and this turn's start in the same millisecond: the log's order tells them apart.
  const tied = await dispatchOne("同一毫秒");
  const T = Date.now();
  host.surfaces.set(tied.t.sessionId, [{ ...reply(T, "上一轮最后一句"), seq: 4 }]);
  from = sent.length;
  onTaskSessionEvent(host.ctx, reportDeps, { id: tied.t.sessionId }, { type: "turn/start", seq: 5, time: T, data: { turn: 2 } });
  onTaskSessionEvent(host.ctx, reportDeps, { id: tied.t.sessionId }, { type: "turn/end", seq: 6, time: T, data: { turn: 2, reason: { kind: "completed" } } });
  await sleep(40);
  const [tiedSaid] = toOwner(tied.t, from);
  check("fallback: a reply logged in the same millisecond as the turn's start, but before it, is not quoted (the log's order decides, not the clock)",
    tied.r.ok && tiedSaid === `〔任务 #${tied.t.id} 停了，没回报〕同一毫秒：这一轮做完了，但它没给我回话。回我一句，我让它接着做。`, String(tiedSaid));
}

// ------------------------------------------------------------------ wiring
{
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("wiring: the WeChat conversation hides report_task (it reports with send_wechat_text)",
    FENCE.WECHAT_HIDDEN_TOOLS.includes(REPORT_TOOL) && /fenceAgent\(agent, WECHAT_HIDDEN_TOOLS, "WeChat session", String\(this\.sessionId\)\)/.test(bridgeSrc));
  check("wiring: the bot's agent gets the task tools", /registerTaskTools\(agentCtx,/.test(bridgeSrc));
  const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("wiring: report_task is registered globally and the fallback hears session events, only in the current instance",
    /registerReportTaskTool\(ctx, taskDeps\)/.test(indexSrc) && /if \(!claim\.isCurrent\(\)\) return;\s*try \{\s*onTaskSessionEvent/.test(indexSrc));
  check("wiring: the session event reaches the fallback as the host published it (its seq and time tell this turn's replies from older ones)",
    /onTaskSessionEvent\(ctx, taskDeps, session, event\)/.test(indexSrc));
  check("wiring: Codex runs left going are looked at only by the DSH that runs the bot (with two DSH on one computer), and taken on by one that takes the bot over",
    /const resumeCodex = \(\): void => \{\n\s+if \(!claim\.isCurrent\(\) \|\| botElsewhere\(\) !== undefined\) return;[\s\S]{0,120}resumeCodexTasks\(taskTable\(\), 5000, \{ here: \(\) => botElsewhere\(\) === undefined \}\);/.test(indexSrc)
      && /onBotHere = \(\) => \{[\s\S]{0,120}resumeCodex\(\);/.test(indexSrc) && /void claim\.ready\.then\(resumeCodex\);/.test(indexSrc)
      && !/resumeCodexTasks\(taskTable\(\)\);/.test(indexSrc));
  check("wiring: the DSH that runs the bot looks again every minute, so a run the other DSH starts later is taken on (that one leaves its end here); a replaced instance stops looking",
    /const codexLook = setInterval\(\(\) => \{\s*if \(superseded\) \{\s*clearInterval\(codexLook\);\s*return;\s*\}\s*resumeCodex\(\);\s*\}, 60_000\);\s*codexLook\.unref\?\.\(\);/.test(indexSrc));
  check("wiring: the host's selectModel was never called (it would change the web UI's default model)",
    !host.made.some(([s]) => s === "host-selectModel"));
}

// ------------------------------------------------------------------ 派给 Codex (agent: codex)
// A fake `codex` (the shapes of `codex exec --json` from real 0.171 runs) answers by what the instructions say.
{
  const { chmodSync } = await import("node:fs");
  const { resumeCodexTasks, finishCodexRun } = await import(lib("tasks.js"));
  const { startCodexRun, runFiles } = await import(lib("codex-tasks.js"));
  /** The runs this process started and still holds; taking one out is what a DSH restart does (codex-tasks.ts). */
  const liveRuns = () => globalThis[Symbol.for("clawbot.codex-live-runs")];
  const FAKE = join(STATE, "fake-codex");
  writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const last = at("-o");
const r = args.indexOf("resume");
const thread = r >= 0 ? args[r + 1] : "019a-thread-" + process.pid;
let prompt = "";
try { prompt = fs.readFileSync(0, "utf-8"); } catch {}
fs.writeFileSync(last + ".argv.json", JSON.stringify(args));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "thread.started", thread_id: thread });
out({ type: "turn.started" });
setTimeout(() => {
  if (prompt.includes("FAKE:fail")) {
    out({ type: "turn.failed", error: { message: "You hit your spend cap set by the owner of your workspace." } });
    process.exit(1);
  }
  out({ type: "item.completed", item: { id: "i1", type: "command_execution", command: "/bin/zsh -lc 'ls | wc -l'", aggregated_output: "3\\n", exit_code: 0, status: "completed" } });
  const text = r >= 0 ? "好的，不数隐藏的：3 个。\\n状态：完成"
    : prompt.includes("FAKE:question") ? "有 2 个隐藏文件，要一起数吗？\\n状态：要你决定"
    : "数好了：3 个文件。\\n状态：完成";
  out({ type: "item.completed", item: { id: "i2", type: "agent_message", text } });
  fs.writeFileSync(last, text);
  out({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } });
  process.exit(0);
}, prompt.includes("FAKE:slow") ? 1500 : 20);
`);
  chmodSync(FAKE, 0o755);
  Object.assign(config, { codexBinary: FAKE, taskCodexModel: "", taskCodexEffort: "" });
  const keep = setInterval(() => {}, 50); // the runs are unref'd; keep the test alive while they work
  const until = async (pred, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(25); } return pred(); };
  const sentBefore = sent.length;
  host.made.length = 0;

  const d = await call("dispatch_task", { title: "数文件", instructions: "用户说：数一下文件", folder: work, agent: "codex" });
  const t1 = table.list()[0];
  check("codex: dispatched to Codex, no DSH conversation; on the table as a Codex task with its run",
    d.ok && /Codex/.test(d.summary) && /approve for me/.test(d.summary) && !host.made.some(([s]) => s === "create")
      && t1.agent === "codex" && t1.sessionId === `codex:${t1.id}` && t1.codex?.runs.length === 1 && Number.isSafeInteger(t1.codex.runs[0].pid),
    `${JSON.stringify(d)} ${JSON.stringify(t1)}`);
  check("codex: the record keeps what was asked, for the task history", t1.ask === "用户说：数一下文件", JSON.stringify(t1.ask));
  await until(() => table.get(t1.id)?.status === "done");
  const done1 = table.get(t1.id);
  check("codex: when the run ends the task is done, the thread is kept, and the owner gets the answer without the status line",
    done1?.status === "done" && done1.codex?.threadId?.startsWith("019a-thread-") && done1.codex.runs[0].endedAt !== undefined
      && sent.at(-1)?.text === `〔任务 #${t1.id} 做完了〕数文件：数好了：3 个文件。`, `${JSON.stringify(done1)} ${JSON.stringify(sent.at(-1))}`);
  const firstArgs = JSON.parse(readFileSync(`${runFiles(done1.codex.dir, 1).last}.argv.json`, "utf-8"));
  check("codex: the run used approve for me, in the task's folder", firstArgs.includes("--approve-for-me") && firstArgs[firstArgs.indexOf("-C") + 1] === work, firstArgs.join(" "));

  const q = await call("dispatch_task", { title: "问一下", instructions: "FAKE:question 数文件", folder: work, agent: "codex" });
  const t2 = table.list()[0];
  await until(() => table.get(t2.id)?.status === "question");
  check("codex: 「状态：要你决定」 makes it a question, and the owner is told to just reply",
    q.ok && table.get(t2.id)?.status === "question" && sent.at(-1)?.text.endsWith("要一起数吗？（直接回我就行，我转给它）"), JSON.stringify(sent.at(-1)));
  const m = await call("message_task", { task_id: String(t2.id), owner_words: "不用" });
  check("codex: the answer resumes the same Codex thread", m.ok && /原来的对话/.test(m.summary) && table.get(t2.id)?.status === "running", JSON.stringify(m));
  await until(() => table.get(t2.id)?.status === "done");
  const t2done = table.get(t2.id);
  const resumeArgs = JSON.parse(readFileSync(`${runFiles(t2done.codex.dir, 2).last}.argv.json`, "utf-8"));
  check("codex: run 2 is `resume <the same thread>` with approve for me, and its answer is reported",
    resumeArgs.join(" ").includes(`resume ${t2done.codex.threadId} -`) && resumeArgs.includes("--approve-for-me")
      && t2done.status === "done" && sent.at(-1)?.text.includes("不数隐藏的：3 个"), `${resumeArgs.join(" ")} ${JSON.stringify(sent.at(-1))}`);
  const resumePrompt = readFileSync(runFiles(t2done.codex.dir, 2).prompt, "utf-8");
  check("codex: run 2 gets the owner's answer marked as the owner's own words (「机主的原话」), as a DSH task would",
    resumePrompt === "[小bot 转来机主的原话] 「不用」", JSON.stringify(resumePrompt));

  const s = await call("dispatch_task", { title: "慢的", instructions: "FAKE:slow", folder: work, agent: "codex" });
  const t3 = table.list()[0];
  const busy = await call("message_task", { task_id: String(t3.id), text: "再加一句" });
  check("codex: while a run is going, a follow-up waits (it is refused, saying why)", s.ok && !busy.ok && /还在做上一轮/.test(busy.summary), JSON.stringify(busy));
  const st = await call("task_status", { task_id: String(t3.id) });
  check("codex: task_status says it is Codex, running, and where its record is", st.ok && /Codex，正在跑/.test(st.summary) && /完整记录/.test(st.summary), st.summary);
  const quietBefore = sent.length;
  const c = await call("cancel_task", { task_id: String(t3.id) });
  await until(() => table.get(t3.id)?.codex?.runs[0].endedAt !== undefined);
  check("codex: cancel stops the run; the task stays cancelled and nothing is reported",
    c.ok && /停了/.test(c.summary) && table.get(t3.id)?.status === "cancelled" && sent.length === quietBefore, `${JSON.stringify(c)} ${JSON.stringify(sent.slice(quietBefore))}`);

  await call("dispatch_task", { title: "撞上限", instructions: "FAKE:fail", folder: work, agent: "codex" });
  const t4 = table.list()[0];
  await until(() => table.get(t4.id)?.status === "failed");
  check("codex: a failed turn (the spend cap) makes the task failed, saying why", table.get(t4.id)?.status === "failed" && sent.at(-1)?.text.includes("spend cap"), JSON.stringify(sent.at(-1)));

  const nowhere = await call("dispatch_task", { title: "x", instructions: "y", folder: join(STATE, "nope"), agent: "codex" });
  check("codex: a folder that does not exist is refused", !nowhere.ok && /不是一个已有的文件夹/.test(nowhere.summary), JSON.stringify(nowhere));

  const list = await call("list_tasks", {});
  check("codex: list_tasks marks Codex tasks", list.ok && list.summary.includes(`#${t4.id} 任务 #${t4.id}：撞上限（Codex，没做成`), list.summary);

  // DSH restarted while Codex worked: the runs are detached, so one is still going and one ended meanwhile.
  const id5 = table.nextId();
  const dir5 = join(STATE, "tasks", String(id5));
  const still = startCodexRun({ dir: dir5, n: 1, cwd: work, prompt: "FAKE:slow", binary: FAKE });
  liveRuns().delete(still.run.pid);
  const now = Date.now();
  table.put({ id: id5, title: `任务 #${id5}：重启时还在跑`, computer: "mac", agent: "codex", cwd: work, sessionId: `codex:${id5}`, status: "running", createdAt: now, updatedAt: now, codex: { dir: dir5, runs: [still.run] } });
  const id6 = id5 + 1;
  const dir6 = join(STATE, "tasks", String(id6));
  const gone = startCodexRun({ dir: dir6, n: 1, cwd: work, prompt: "数", binary: FAKE });
  await new Promise((resolve) => gone.onExit(resolve));
  table.put({ id: id6, title: `任务 #${id6}：重启时已经做完`, computer: "mac", agent: "codex", cwd: work, sessionId: `codex:${id6}`, status: "running", createdAt: now, updatedAt: now, codex: { dir: dir6, runs: [gone.run] } });
  resumeCodexTasks(table, 100);
  await until(() => table.get(id6)?.status === "done", 2000);
  check("restart: a run that ended while DSH was down is reported at start", table.get(id6)?.status === "done" && sent.some((x) => x.text.startsWith(`〔任务 #${id6} 做完了〕`)));
  check("restart: one still going is watched, not reported yet", table.get(id5)?.status === "running");
  await until(() => table.get(id5)?.status === "done", 5000);
  check("restart: …and reported when it ends", table.get(id5)?.status === "done" && sent.some((x) => x.text.startsWith(`〔任务 #${id5} 做完了〕`)));
  const reports5 = sent.filter((x) => x.text.startsWith(`〔任务 #${id5} `)).length;
  resumeCodexTasks(table, 100);
  await sleep(300);
  check("restart: each run is reported once", sent.filter((x) => x.text.startsWith(`〔任务 #${id5} `)).length === reports5 && reports5 === 1);

  // Another DSH takes the bot over while a run goes on: this one stops watching; the one running the bot takes it on.
  const id7 = table.nextId();
  const dir7 = join(STATE, "tasks", String(id7));
  const run7 = startCodexRun({ dir: dir7, n: 1, cwd: work, prompt: "FAKE:slow", binary: FAKE });
  liveRuns().delete(run7.run.pid);
  const ended7 = new Promise((resolve) => run7.onExit(resolve));
  table.put({ id: id7, title: `任务 #${id7}：中途换了 DSH`, computer: "mac", agent: "codex", cwd: work, sessionId: `codex:${id7}`, status: "running", createdAt: now, updatedAt: now, codex: { dir: dir7, runs: [run7.run] } });
  let here7 = true;
  resumeCodexTasks(table, 50, { here: () => here7 });
  await sleep(150);
  here7 = false;
  await ended7;
  await sleep(200);
  const leftAlone7 = table.get(id7)?.status === "running" && !sent.some((x) => x.text.startsWith(`〔任务 #${id7} `));
  resumeCodexTasks(table, 50, { here: () => true });
  await until(() => table.get(id7)?.status === "done", 2000);
  check("takeover: a DSH that no longer runs the bot stops watching a Codex run; the one that takes the bot over reports it, once",
    leftAlone7 && table.get(id7)?.status === "done" && sent.filter((x) => x.text.startsWith(`〔任务 #${id7} `)).length === 1,
    JSON.stringify(sent.filter((x) => x.text.includes(`#${id7}`))));

  // A run ending in a DSH that waits while another one runs the bot is left to that one (it watches it as well).
  const id8 = table.nextId();
  const dir8 = join(STATE, "tasks", String(id8));
  const run8 = startCodexRun({ dir: dir8, n: 1, cwd: work, prompt: "数", binary: FAKE });
  await new Promise((resolve) => run8.onExit(resolve));
  table.put({ id: id8, title: `任务 #${id8}：在另一个 DSH 做完`, computer: "mac", agent: "codex", cwd: work, sessionId: `codex:${id8}`, status: "running", createdAt: now, updatedAt: now, codex: { dir: dir8, runs: [run8.run] } });
  reportDeps.unavailable = () => "这台电脑上另一个 DSH（DSH 桌面版 (pid 4242)）正在运行这个微信 bot";
  await finishCodexRun(id8, 1, 0);
  const waited8 = table.get(id8)?.status === "running" && table.get(id8)?.codex?.runs[0].endedAt === undefined && !sent.some((x) => x.text.startsWith(`〔任务 #${id8} `));
  delete reportDeps.unavailable;
  // The bot's DSH: its next look (resumeCodexTasks, every minute in index.ts) finds the run ended and reports it.
  resumeCodexTasks(table, 50);
  await until(() => table.get(id8)?.status === "done", 2000);
  check("gate: while another DSH runs the bot, a Codex run that ends here is not reported or marked from here; the bot's DSH reports it on its next look, once",
    waited8 && table.get(id8)?.status === "done" && sent.filter((x) => x.text.startsWith(`〔任务 #${id8} `)).length === 1);

  // cancel_task on a run from before a restart whose pid is another program now: that program is never stopped.
  const { spawn } = await import("node:child_process");
  const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  stranger.unref();
  const id9 = table.nextId();
  table.put({ id: id9, title: `任务 #${id9}：进程号换了人`, computer: "mac", agent: "codex", cwd: work, sessionId: `codex:${id9}`, status: "running", createdAt: now, updatedAt: now,
    codex: { dir: join(STATE, "tasks", String(id9)), runs: [{ n: 1, pid: stranger.pid, startedAt: now }] } });
  const c9 = await call("cancel_task", { task_id: String(id9) });
  let strangerAlive = false;
  try { process.kill(stranger.pid, 0); strangerAlive = true; } catch { strangerAlive = false; }
  try { process.kill(stranger.pid, "SIGKILL"); } catch { /* already gone */ }
  check("cancel_task: a pid that is another program now (not the run's command line) is never stopped; the task is cancelled",
    strangerAlive && c9.ok && table.get(id9)?.status === "cancelled" && /Codex 这会儿没在跑/.test(c9.summary), JSON.stringify(c9));

  // Codex runs on its own model settings: a model or effort named for it is not looked up and not passed on, and the bot is told.
  const asked = host.llmCalls.length;
  const named = await call("dispatch_task", { title: "Codex 带模型", instructions: "数一下", folder: work, agent: "codex", model: "M4", effort: "max" });
  const tc = table.list()[0];
  await until(() => table.get(tc.id)?.status === "done");
  const namedArgs = JSON.parse(readFileSync(`${runFiles(table.get(tc.id).codex.dir, 1).last}.argv.json`, "utf-8"));
  check("codex: a model and effort named for Codex: dispatched on Codex's own settings (no -m, no effort, no model lookup), the receipt says so",
    named.ok && named.summary.includes("（Codex 用它自己的模型设置，model 和 effort 没用上。）") && host.llmCalls.length === asked
      && !namedArgs.includes("-m") && !namedArgs.some((a) => String(a).startsWith("model_reasoning_effort")) && table.get(tc.id)?.status === "done",
    `${JSON.stringify(named)} ${namedArgs.join(" ")}`);
  check("codex: with no model or effort named, the receipt says nothing about models", d.ok && !d.summary.includes("模型设置"), d.summary);
  void sentBefore;
  clearInterval(keep);
}

console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
