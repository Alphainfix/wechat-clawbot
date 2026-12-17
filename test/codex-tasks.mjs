#!/usr/bin/env node
/**
 * Offline checks for 派活给 Codex (src/codex-tasks.ts): the command line
 * (「approve for me」, resume), the environment Codex gets, starting a run
 * detached with its output in files, reading `codex exec --json` events (the
 * shapes are the real ones, from codex-cli 0.171 runs on this Mac, 11-21),
 * what a finished run reads to the owner, and stopping one.
 *
 * No Codex, no model: a fake `codex` (a small node script written into a temp
 * folder) prints events and writes its last message the way the CLI does.
 *
 *   npm run build && node test/codex-tasks.mjs
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const TMP = mkdtempSync(join(tmpdir(), "clawbot-codex-tasks-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
// The fake codex below is CommonJS: under a TMPDIR inside a "type": "module" package it would be read as ESM.
writeFileSync(join(TMP, "package.json"), '{ "type": "commonjs" }\n');

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
setLogLevel?.("ERROR");
const { codexArgs, codexEnv, startCodexRun, readRunEvents, runOutcome, checkRun, startedHere, stopRunChecked, runFiles, activeRun, codexFooter } =
  await import(join(ROOT, "lib/codex-tasks.js"));
/** The runs this process started and still holds (codex-tasks.ts); taking one out is what a DSH restart does. */
const liveRuns = () => globalThis[Symbol.for("clawbot.codex-live-runs")];

// ------------------------------------------------------------------ a fake codex
// Prints the same events as `codex exec --json`, writes -o, and records its argv next to -o.
const FAKE = join(TMP, "codex");
writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const last = at("-o");
const r = args.indexOf("resume");
const thread = r >= 0 ? args[r + 1] : "019a-fake-thread-" + process.pid;
let prompt = "";
try { prompt = fs.readFileSync(0, "utf-8"); } catch {}
fs.writeFileSync(last + ".argv.json", JSON.stringify({ args, cwd: process.cwd(), env: Object.keys(process.env) }));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "thread.started", thread_id: thread });
out({ type: "turn.started" });
const finish = () => {
  if (prompt.includes("FAKE:fail")) {
    out({ type: "error", message: "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue." });
    out({ type: "turn.failed", error: { message: "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue." } });
    process.exit(1);
  }
  out({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "/bin/zsh -lc 'ls | wc -l'", aggregated_output: "", exit_code: null, status: "in_progress" } });
  out({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "/bin/zsh -lc 'ls | wc -l'", aggregated_output: "3\\n", exit_code: 0, status: "completed" } });
  const text = prompt.includes("FAKE:question") ? "数到一半：有 2 个隐藏文件。\\n要不要连隐藏文件一起数？\\n\\n状态：要你决定"
    : prompt.includes("FAKE:nostatus") ? "数好了：3 个文件。"
    : r >= 0 ? "按你说的，不算隐藏文件：3 个。\\n状态：完成"
    : "数好了：3 个文件。\\n文件：/tmp/a.txt\\n状态：完成";
  out({ type: "item.completed", item: { id: "item_2", type: "agent_message", text } });
  fs.writeFileSync(last, text);
  out({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10 } });
  process.exit(0);
};
setTimeout(finish, prompt.includes("FAKE:slow") ? 1500 : 10);
`);
chmodSync(FAKE, 0o755);

// A run is unref'd (it must not hold DSH up); here a timer keeps the test alive until it exits.
const waitExit = (started) => new Promise((resolve) => {
  const keep = setInterval(() => {}, 50);
  started.onExit((code) => { clearInterval(keep); resolve(code); });
});

// ------------------------------------------------------------------ the command line
{
  const start = codexArgs({ cwd: "/work", last: "/s/run-1.last.txt" });
  check("args: a first run is `exec --json --skip-git-repo-check --approve-for-me -C <folder> -o <last> -` (instructions on stdin)",
    start.join(" ") === "exec --json --skip-git-repo-check --approve-for-me -C /work -o /s/run-1.last.txt -", start.join(" "));
  const resume = codexArgs({ cwd: "/work", last: "/s/run-2.last.txt", threadId: "019a-t" });
  check("args: a resume keeps the exec options (approve for me included) before `resume <thread> -`",
    resume.join(" ") === "exec --json --skip-git-repo-check --approve-for-me -C /work -o /s/run-2.last.txt resume 019a-t -", resume.join(" "));
  const tuned = codexArgs({ cwd: "/w", last: "/l", model: "vega-2", effort: "high" });
  check("args: a model and an effort go in as -m and model_reasoning_effort",
    tuned.includes("-m") && tuned[tuned.indexOf("-m") + 1] === "vega-2" && tuned.includes('model_reasoning_effort="high"'), tuned.join(" "));
  const odd = codexArgs({ cwd: "/w", last: "/l", model: 'x" ; rm -rf /', effort: 'high"\nsandbox_mode="danger-full-access' });
  check("args: a model or effort that is not plain is dropped (they end up in TOML)", !odd.includes("-m") && !odd.some((a) => a.includes("model_reasoning_effort")), odd.join(" "));
  check("args: never a sandbox bypass", ![start, resume, tuned].flat().some((a) => /dangerously|danger-full-access|bypass/.test(a)));
}

// ------------------------------------------------------------------ the environment
{
  const env = codexEnv({ PATH: "/usr/bin", HOME: "/home/x", OPENCODE_API_KEY: "k", GITHUB_TOKEN: "t", MY_SECRET: "s", DSH_PERMISSION_MODE: "danger-full-access", CLAWBOT_STATE_DIR: "/x", LANG: "zh_CN.UTF-8" });
  check("env: Codex gets PATH, HOME and the like, and no keys, tokens, secrets or DSH/clawbot settings",
    Object.keys(env).sort().join() === "HOME,LANG,PATH", Object.keys(env).join());
}

// ------------------------------------------------------------------ runs
const work = join(TMP, "work");
const dir = join(TMP, "tasks", "1");
{
  const s = startCodexRun({ dir, n: 1, cwd: TMP, prompt: `数一下文件。\n${codexFooter(1)}`, binary: FAKE });
  check("run: starts, with a pid", s.ok && Number.isSafeInteger(s.run.pid) && s.run.n === 1, JSON.stringify(s));
  const code = await waitExit(s);
  const files = runFiles(dir, 1);
  const argv = JSON.parse(readFileSync(`${files.last}.argv.json`, "utf-8"));
  check("run: the instructions went in on stdin and into run-1.prompt.txt; events into run-1.jsonl",
    readFileSync(files.prompt, "utf-8").includes("任务编号 #1") && existsSync(files.events) && code === 0);
  check("run: Codex ran with approve for me, in the task's folder, and without the parent's secrets",
    argv.args.includes("--approve-for-me") && argv.cwd === realpathSync(TMP) && !argv.env.some((n) => /KEY|TOKEN|SECRET/i.test(n)), JSON.stringify(argv.args));
  const sum = readRunEvents(files.events);
  check("events: the thread id, the last message, the steps and the usage are read",
    sum.threadId?.startsWith("019a-fake-thread-") && sum.completed && sum.lastMessage?.includes("数好了") && sum.steps.some((x) => x.includes("ls | wc -l")) && sum.usage?.output === 40,
    JSON.stringify(sum));
  const o = runOutcome(sum, files.last, code);
  check("outcome: 「状态：完成」 is done, and the status line is left out of what the owner reads",
    o.kind === "done" && o.text === "数好了：3 个文件。\n文件：/tmp/a.txt", JSON.stringify(o));
  check("run: once it exited it is no longer alive (gone), nor held as this process's own", await checkRun(s.run.pid, files.last) === "gone"
    && !startedHere(s.run.pid, files.last));

  const r = startCodexRun({ dir, n: 2, cwd: TMP, prompt: "[小bot 转达机主的话] 不算隐藏文件", threadId: sum.threadId, binary: FAKE });
  await waitExit(r);
  const f2 = runFiles(dir, 2);
  const argv2 = JSON.parse(readFileSync(`${f2.last}.argv.json`, "utf-8"));
  const o2 = runOutcome(readRunEvents(f2.events), f2.last, 0);
  check("resume: the follow-up goes to the same thread (resume <thread> -), with approve for me",
    argv2.args.join(" ").includes(`resume ${sum.threadId} -`) && argv2.args.indexOf("--approve-for-me") < argv2.args.indexOf("resume") && o2.kind === "done", argv2.args.join(" "));
}
{
  const q = startCodexRun({ dir: join(TMP, "tasks", "2"), n: 1, cwd: TMP, prompt: "FAKE:question", binary: FAKE });
  const code = await waitExit(q);
  const f = runFiles(join(TMP, "tasks", "2"), 1);
  const o = runOutcome(readRunEvents(f.events), f.last, code);
  check("outcome: 「状态：要你决定」 is a question, with the options it wrote", o.kind === "question" && o.text.endsWith("要不要连隐藏文件一起数？"), JSON.stringify(o));

  const x = startCodexRun({ dir: join(TMP, "tasks", "3"), n: 1, cwd: TMP, prompt: "FAKE:fail", binary: FAKE });
  const xcode = await waitExit(x);
  const fx = runFiles(join(TMP, "tasks", "3"), 1);
  const ox = runOutcome(readRunEvents(fx.events), fx.last, xcode);
  check("outcome: a turn that failed (the spend cap, 11-21) is failed, saying why", xcode === 1 && ox.kind === "failed" && ox.text.includes("spend cap"), JSON.stringify(ox));

  const n = startCodexRun({ dir: join(TMP, "tasks", "4"), n: 1, cwd: TMP, prompt: "FAKE:nostatus", binary: FAKE });
  await waitExit(n);
  const fn = runFiles(join(TMP, "tasks", "4"), 1);
  const on = runOutcome(readRunEvents(fn.events), fn.last, 0);
  check("outcome: no status line but a finished turn is done", on.kind === "done" && on.text === "数好了：3 个文件。", JSON.stringify(on));
}
{
  const slowDir = join(TMP, "tasks", "5");
  const s = startCodexRun({ dir: slowDir, n: 1, cwd: TMP, prompt: "FAKE:slow", binary: FAKE });
  await sleep(300);
  const f = runFiles(slowDir, 1);
  check("alive: a run this process started is its own until its exit is seen (no need to ask the system)",
    startedHere(s.run.pid, f.last) && await checkRun(s.run.pid, f.last) === "same");
  // As after a DSH restart: the run is no longer this process's child, only its pid and its command line tell.
  liveRuns().delete(s.run.pid);
  check("alive: after a restart a running run is known by its pid and its own output file in its command line",
    !startedHere(s.run.pid, f.last) && await checkRun(s.run.pid, f.last) === "same");
  check("alive: the same pid with another run's file is another program (a reused pid after a restart)",
    await checkRun(s.run.pid, join(TMP, "other.last.txt")) === "other");
  check("alive: our own process is not a run", await checkRun(process.pid, f.last) === "other");
  check("stop: a pid that is another program now is never stopped",
    await stopRunChecked(s.run.pid, join(TMP, "other.last.txt")) === "ended" && (() => { try { process.kill(s.run.pid, 0); return true; } catch { return false; } })());
  check("stop: a pid whose command line cannot be read (Windows without PowerShell here) is left alone, unsure",
    await stopRunChecked(s.run.pid, f.last, "win32") === "unsure" && (() => { try { process.kill(s.run.pid, 0); return true; } catch { return false; } })());
  const t0 = Date.now();
  check("stop: cancel stops the run's process group", await stopRunChecked(s.run.pid, f.last) === "stopped");
  const code = await waitExit(s);
  check("stop: it ends at once, by signal (no exit code), before it answered", code === null && Date.now() - t0 < 1000 && !existsSync(f.last), `${code} ${Date.now() - t0}ms`);
  const o = runOutcome(readRunEvents(f.events), f.last, code);
  check("outcome: a run stopped before answering reads as failed (cancel_task marks the task cancelled first)", o.kind === "failed", JSON.stringify(o));
}
{
  const missing = startCodexRun({ dir: join(TMP, "tasks", "6"), n: 1, cwd: TMP, prompt: "x", binary: join(TMP, "no-such-codex") });
  check("start: a missing Codex is a clear failure, not a crash", !missing.ok && /Codex/.test(missing.message), JSON.stringify(missing));
  check("active: the last run without an end is the active one",
    activeRun({ dir, runs: [{ n: 1, startedAt: 1, endedAt: 2 }, { n: 2, startedAt: 3 }] })?.n === 2 && activeRun({ dir, runs: [{ n: 1, startedAt: 1, endedAt: 2 }] }) === undefined);
  const footer = codexFooter(9);
  check("footer: the number, that nobody is there to answer, and the three status lines",
    footer.includes("任务编号 #9") && footer.includes("没人能当场回答") && ["状态：完成", "状态：没做成", "状态：要你决定"].every((s) => footer.includes(s)));
}
void work;

console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
