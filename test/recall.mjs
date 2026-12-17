#!/usr/bin/env node
/**
 * Offline checks for two changes:
 *
 * 1. search_chat_history (src/chat-recall.ts): the bot reads the chat ledger by
 *    meaning or by words, and around one message. A real ChatLedger in a fresh
 *    state folder, a fake search by meaning; no embeddings API, no WeChat.
 * 2. send_to_claude_session never holds the bot (src/claude-peer.ts): a relay
 *    that is not done within the quick window finishes in the background and
 *    reports to the owner. Fake relays only; no `claude` process is started.
 *
 *   npm run build && node test/recall.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-recall-"));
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
const lib = (f) => join(ROOT, "lib", f);
const unhandled = [];
process.on("unhandledRejection", (err) => unhandled.push(String(err)));

{
  const { resolveStateDir } = await import(lib("ilink/storage/state-dir.js"));
  if (resolveStateDir() !== STATE) {
    console.error(`refusing to run: the state folder resolves to ${resolveStateDir()}, not the test's own`);
    process.exit(2);
  }
}

const { ChatLedger, BOT_FROM } = await import(lib("chat-ledger.js"));
const recall = await import(lib("chat-recall.js"));
const peer = await import(lib("claude-peer.js"));

// ------------------------------------------------------------ a small ledger
const ledger = new ChatLedger(join(STATE, "chat-ledger.jsonl"));
const day = (d, h, m) => new Date(2026, 10, d, h, m).getTime(); // Nov, America/New_York
const add = (e) => ledger.append(e);
add({ from: "me", kind: "text", text: "小林那张电影票是 45 块", time: day(19, 21, 4), ch: "wechat" });
add({ from: BOT_FROM, kind: "text", text: "记下了：小林的票 45 块，你先垫的", time: day(19, 21, 5), ch: "wechat" });
const photo = add({ from: "me", kind: "photo", time: day(20, 9, 0), ch: "wechat" });
add({ from: "me", kind: "voice", text: "明天下午去中央公园", dur: 4, time: day(20, 9, 1), ch: "wechat" });
add({ from: "me", kind: "file", file: { name: "slides.pdf", size: "2 MB" }, time: day(21, 10, 0), ch: "desktop", dev: "mac" });
add({ from: BOT_FROM, kind: "text", text: "提醒：交报告啦", time: day(22, 8, 0), ch: "wechat", origin: "schedule" });
add({ from: "me", kind: "text", text: "好的", quote: "提醒：交报告啦", time: day(22, 8, 1), ch: "wechat" });
for (let i = 0; i < 12; i += 1) add({ from: i % 2 ? BOT_FROM : "me", kind: "text", text: `闲聊 ${i}`, time: day(23, 12, i), ch: "wechat" });
const lastId = ledger.lastId;

const hub = { ledger, media: { path: (id) => (id === photo.id ? "/state/inbound/p1.jpg" : undefined) } };
const OWNER = "owner@im.wechat";
let sender;
const semanticState = { available: true, throws: false, calls: [] };
const fakeIndex = {
  get available() { return semanticState.available; },
  async search(query, limit) {
    semanticState.calls.push({ query, limit });
    if (semanticState.throws) throw new Error("embeddings 502");
    const hits = ledger.entries().filter((e) => (e.text ?? "").includes("票")).map((e, i) => ({ ...e, score: 0.8 - i / 10 }));
    return { results: hits.slice(0, limit), photos: [], indexed: 10, indexable: 12 };
  },
};
const deps = {
  hub: () => hub,
  semantic: () => fakeIndex,
  getAccount: () => ({ userId: OWNER, configured: true }),
  activeSender: () => sender,
};
const run = (args) => recall.chatHistory(args, deps);

// ------------------------------------------------------------ who may read it
sender = "stranger@im.wechat";
{
  const r = await run({ query: "票" });
  check("someone else on WeChat is refused (the ledger is the owner's chat)", r.ok === false && /只对机主开放/.test(r.summary), r.summary);
}
sender = OWNER;
check("the owner's own WeChat turn may read it", (await run({ query: "票" })).ok === true);
sender = undefined;
check("a turn with no WeChat sender (desktop pet, reminder) may read it", (await run({ query: "票" })).ok === true);

// ------------------------------------------------------------ by meaning
{
  semanticState.calls.length = 0;
  const r = await run({ query: "小林 付了多少钱" });
  check("by meaning is the default when it is set up", semanticState.calls.length === 1 && /按意思找到的/.test(r.summary), r.summary);
  check("each hit carries its number, local time with weekday, who and where",
    /#1 11-19 周四 21:04 机主（微信）：小林那张电影票是 45 块/.test(r.summary) && /#2 11-19 周四 21:05 你（微信）：/.test(r.summary), r.summary);
  check("an index still filling up says so", /10\/12/.test(r.summary), r.summary);
  check("it says how to read around a hit", /around/.test(r.summary));
}
{
  semanticState.throws = true;
  const r = await run({ query: "票" });
  semanticState.throws = false;
  check("a failing search by meaning falls back to words, and says so", r.ok && /出错了/.test(r.summary) && /按字找到/.test(r.summary), r.summary);
}
{
  semanticState.available = false;
  const r = await run({ query: "票" });
  semanticState.available = true;
  check("no embeddings set up: by words, and says so", r.ok && /没有设置/.test(r.summary) && /按字找到 2 条/.test(r.summary), r.summary);
}

// ------------------------------------------------------------ by words
{
  semanticState.calls.length = 0;
  const r = await run({ query: "电影票 45", mode: "words" });
  check("mode=words does not touch the index", semanticState.calls.length === 0);
  check("by words: every word must be there", /按字找到 1 条/.test(r.summary) && /#1 /.test(r.summary) && !/#2 /.test(r.summary), r.summary);
}
{
  const r = await run({ query: "闲聊", mode: "words" });
  check("by words: newest first, capped, with the total", /按字找到 12 条，下面是最近的 10 条/.test(r.summary)
    && r.summary.indexOf(`#${lastId} `) < r.summary.indexOf(`#${lastId - 1} `), r.summary.slice(0, 200));
}
{
  const r = await run({ query: "根本没有这句话", mode: "words" });
  check("nothing found is said plainly", r.ok && /没有同时含有这些字的消息/.test(r.summary), r.summary);
  check("…with where the ledger starts, so a young one is not taken for \"never said\" (A7)",
    /（聊天记录从 \d\d-\d\d 周. \d\d:\d\d 开始，更早的查不到）$/.test(r.summary), r.summary);
}

// ------------------------------------------------------------ around
{
  const r = await run({ query: "", mode: "", around: `#${photo.id}` });
  check("around (#id) shows the messages before and after, marking the one asked about",
    r.ok && r.summary.includes(`→ #${photo.id} `) && /#1 /.test(r.summary) && /#4 /.test(r.summary), r.summary);
  check("a photo names its file, so the bot can look at it", r.summary.includes("[照片，文件 /state/inbound/p1.jpg]"), r.summary);
  check("a voice message shows its length and its text", /\[语音 4 秒\] 明天下午去中央公园/.test(r.summary), r.summary);
  check("a file shows its name and size, and the desktop it came from", /机主（电脑·mac）：\[文件 slides\.pdf（2 MB）\]/.test(r.summary), r.summary);
}
{
  const r = await run({ around: 7 });
  check("a reminder is labelled and a quote is shown", /你（微信·提醒）：提醒：交报告啦/.test(r.summary) && /（引用：提醒：交报告啦）/.test(r.summary), r.summary);
}
{
  const r = await run({ around: "999999" });
  check("an unknown number is an error, not an empty list", r.ok === false && /没有 #999999/.test(r.summary));
}
{
  semanticState.calls.length = 0;
  const r = await run({ query: "票", mode: "", around: "" });
  check("empty optional values change nothing (\"\" around = search)", r.ok && semanticState.calls.length === 1, r.summary);
}
{
  const r = await run({ query: "   ", around: "" });
  check("nothing to look for is a clear message", r.ok === false && /要查什么/.test(r.summary));
  const long = await run({ query: "长".repeat(201) });
  check("an over-long query is refused", long.ok === false && /太长/.test(long.summary));
}

// ------------------------------------------------------------ the registered tool
{
  let registered;
  const agentCtx = { tools: { register: (def) => { registered = def; return () => {}; } } };
  recall.registerChatHistoryTool(agentCtx, deps);
  check("the tool is named search_chat_history", registered?.name === "search_chat_history");
  const out = await registered.execute({ query: "票", mode: "words", around: "" }, { signal: new AbortController().signal });
  check("the tool runs the search", out.ok === true && /按字找到/.test(out.summary), JSON.stringify(out).slice(0, 200));
  const broken = { ...deps, hub: () => { throw new Error("ledger gone"); } };
  let broke;
  recall.registerChatHistoryTool({ tools: { register: (def) => { broke = def; return () => {}; } } }, broken);
  const err = await broke.execute({ query: "票" }, {});
  check("a failure inside comes back as a result, never as a throw", err.ok === false && /没查成/.test(err.summary));
}

// ------------------------------------------------------------ prompt and wiring
{
  const { buildWechatSystemPrompt } = await import(lib("prompt.js"));
  const on = buildWechatSystemPrompt(true);
  const off = buildWechatSystemPrompt(true, false);
  check("the bot's prompt tells it to look things up first (the ledger is kept on every install)", /规则 R/.test(on) && /search_chat_history/.test(on));
  check("the desktop = false prompt (the regression fixture's) does not mention the tool", !/search_chat_history/.test(off));
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("the bridge always registers it, whatever 「桌宠连接」 says (A7)",
    /\n      try \{\s*registerChatHistoryTool\(/.test(bridgeSrc) && !/petBridge === true\) \{\s*try \{\s*registerChatHistoryTool/.test(bridgeSrc));
  check("the bridge reports background relays to the owner as Claude, the details in the bot's copy only",
    /registerClaudePeerTools\(agentCtx, this\.config, \{\s*report: \(text, origin, detail\) => this\.tellOwner\(text, \{ source: "Claude", origin, \.\.\.\(detail === undefined \? \{\} : \{ detail \}\) \}\)/.test(bridgeSrc));
}

// ------------------------------------------------------------ relays never hold the bot
{
  const fast = await peer.settleOrBackground(Promise.resolve({ ok: true, summary: "已把消息送进 Claude 会话 x", via: "live" }), {
    quickMs: 200, label: "x", dormant: false,
  });
  check("a quick relay answers as before", fast.ok === true && fast.backgrounded === undefined && /已把消息送进/.test(fast.summary));
}
{
  const reports = [];
  const report = async (text, origin) => { reports.push({ text, origin }); };
  const slow = new Promise((resolve) => setTimeout(() => resolve({ ok: true, summary: "…", via: "resume", reply: "好的，已经记下这个 bug。" }), 120));
  const t0 = Date.now();
  const out = await peer.settleOrBackground(slow, { quickMs: 30, label: "DSH Plugin Design", dormant: true, report });
  const waited = Date.now() - t0;
  check("a slow relay returns after the quick window, not when it is done", out.backgrounded === true && waited < 100, `waited ${waited} ms`);
  check("the bot is told not to wait, not to retry, and where the answer will come",
    /你不用等它/.test(out.summary) && /别为同一条消息再调一次/.test(out.summary) && /\[Claude 会话「DSH Plugin Design」发给用户的\]/.test(out.summary), out.summary);
  check("nothing is reported before the relay is done", reports.length === 0);
  await sleep(200);
  check("when it is done, the closed session's reply goes to the owner", reports.length === 1
    && reports[0].origin === "DSH Plugin Design" && /回复了刚才转过去的话：\n好的，已经记下这个 bug。/.test(reports[0].text), JSON.stringify(reports));
}
{
  const reports = [];
  const failing = new Promise((_, reject) => setTimeout(() => reject(new Error("exit=143")), 60));
  await peer.settleOrBackground(failing, { quickMs: 10, label: "笔记", dormant: true, report: async (text, origin, detail) => { reports.push({ text, detail }); } });
  await sleep(120);
  check("a relay that fails later is reported as not delivered, in a sentence with a way out; the error text goes to the bot's copy only",
    reports.length === 1 && /^刚才转给 Claude 会话「笔记」的话没送到。Claude Code 那边没接住。/.test(reports[0].text) && !/exit=/.test(reports[0].text)
      && /exit=143/.test(reports[0].detail ?? ""), JSON.stringify(reports));
}
{
  const late = new Promise((resolve) => setTimeout(() => resolve({ ok: false, summary: "Workspace not trusted" }), 40));
  await peer.settleOrBackground(late, { quickMs: 5, label: "y", dormant: true, report: async () => { throw new Error("WeChat down"); } });
  await sleep(100);
  check("a report that throws does not become an unhandled rejection (DSH would exit)", unhandled.length === 0, unhandled.join("; "));
}
{
  const r = peer.backgroundReport;
  const woken = r({ ok: true, via: "revive", summary: "会话没开着…急着打开就在终端跑 `claude stop job1`" }, "z");
  check("a woken session's receipt is one plain sentence for the owner; the hand-back commands go to the bot's copy",
    woken?.text === "Claude 会话「z」当时没开着，我在后台叫醒了它，话已经送到；它做完会自己交还给桌面版。"
      && /claude stop job1/.test(woken.detail ?? ""), JSON.stringify(woken));
  const why = (o) => r({ ok: false, summary: "原文", ...o }, "z")?.text ?? "";
  check("a failure says one reason and one remedy, by what went wrong",
    /没登录。在电脑上打开 Claude Code 登录一次/.test(why({ why: "login" })) && /长期 token 失效了/.test(why({ why: "token" }))
      && /版本太旧。更新一下/.test(why({ why: "stale" })) && /桌面版暂时打不开它/.test(why({ why: "locked" }))
      && ![why({ why: "login" }), why({ why: "stale" }), why({})].some((t) => /`|claude (stop|update|setup-token)|exit=|stderr/.test(t)));
  check("…a folder Claude Code was never told to trust is named as such, with what to do",
    /文件夹还没被 Claude Code 信任。在电脑上用 Claude Code 打开那个文件夹，选信任/.test(r({ ok: false, summary: "exit=1 stderr: Workspace not trusted" }, "z")?.text ?? ""));
  check("a late delivery into an open session reports nothing", r({ ok: true, via: "live", summary: "已把消息送进" }, "z") === undefined);
  const long = r({ ok: true, via: "resume", reply: "长".repeat(2000), summary: "" }, "z")?.text ?? "";
  check("a long reply is capped, saying the rest is in the session", [...long].length < 1600 && /全文在那个会话里/.test(long));
  check("a resume with no reply text reports nothing", r({ ok: true, via: "resume", reply: "  ", summary: "" }, "z") === undefined);
}

// ------------------------------------------------------------ web routes on DSH 0.3 (web-auth.ts)
{
  const auth = await import(lib("web-auth.js"));
  check("a Bearer header lets a route check its own secret (plain headers)", auth.bearerOrSignIn({ headers: { authorization: "Bearer abc" } }) === "anonymous");
  check("a Bearer header in a Headers object counts too", auth.bearerOrSignIn({ headers: new Headers({ Authorization: "Bearer abc" }) }) === "anonymous");
  check("no Bearer: the host requires a signed-in browser", auth.bearerOrSignIn({ headers: {} }) === "required"
    && auth.bearerOrSignIn({ headers: { authorization: "Basic x" } }) === "required");
  check("a Peer from the host means signed in (0.3)", auth.signedInBrowser({}, { id: "p" }, undefined) === true);
  check("no Peer and no connection check: not signed in", auth.signedInBrowser({}, undefined, undefined) === false);
  check("0.2: the connection service decides", auth.signedInBrowser({}, undefined, { requestRejection: () => undefined }) === true
    && auth.signedInBrowser({}, undefined, { requestRejection: () => 401 }) === false
    && auth.signedInBrowser({}, undefined, { requestRejection: () => { throw new Error("x"); } }) === false);
  const src = (f) => readFileSync(join(ROOT, "src", f), "utf-8");
  check("the pet routes take their token or a signed-in browser", /auth: bearerOrSignIn,/.test(src("pet-route.ts")) && /handle\(serving\(\), route, req, res, peer\)/.test(src("pet-route.ts")));
  check("the MCP bridge and inbox routes check their own token (anonymous to the host)",
    /auth: "anonymous",\s*async handler/.test(src("mcp-route.ts")) && /auth: "anonymous", handler/.test(src("inbox-route.ts")));
  check("the chat page needs a signed-in browser", /auth: "required", handler/.test(src("chat-route.ts")) && /signedIn\(req, peer\)/.test(src("chat-route.ts")));
  check("the WeChat session hides the native Claude Code subagent and cordis_inspect",
    /"subagent_claude_code",/.test(src("tool-fence.ts")) && /"cordis_inspect",/.test(src("tool-fence.ts"))
      && /fenceAgent\(agent, WECHAT_HIDDEN_TOOLS, "WeChat session", String\(this\.sessionId\)\)/.test(src("bridge.ts")));
}

console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
