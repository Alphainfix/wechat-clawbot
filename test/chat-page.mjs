#!/usr/bin/env node
/**
 * Offline checks for the 微信 Bot page's chat view (src/chat-route.ts and
 * assets/chat/): who may load it, what it serves, and that the adapter runs
 * before the page. Real HTTP on 127.0.0.1, a fake host (web server and the
 * connection service's sign-in check).
 *
 *   npm run build && node test/chat-page.mjs
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}

const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
setLogLevel?.("ERROR");
const { registerChatRoutes, chatPage, CHAT_ROUTES } = await import(join(ROOT, "lib/chat-route.js"));

// ------------------------------------------------------------------ a fake host
const routes = new Map();
const services = {
  webServer: { register: (r) => { routes.set(r.path, r); return () => routes.delete(r.path); } },
  // The host's check: Host/Origin fence and the login cookie; here, a header says which.
  connection: { requestRejection: (req) => (req.headers["x-test-signed-in"] === "yes" ? undefined : 401) },
};
const ctx = { inject(names, cb) { cb({ ...services, effect: (fn) => { fn(); } }); } };
registerChatRoutes(ctx);
registerChatRoutes(ctx); // a plugin reload in the same process: no second registration
check("routes: the page and its adapter are registered, once", routes.size === 2 && routes.has(CHAT_ROUTES.page) && routes.has(CHAT_ROUTES.adapter));

const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url, "http://x").pathname);
  if (route === undefined) { res.writeHead(404); res.end(); return; }
  Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (path, { signedIn = true, method = "GET" } = {}) => {
  const res = await fetch(base + path, { method, headers: signedIn ? { "x-test-signed-in": "yes" } : {}, signal: AbortSignal.timeout(5000) });
  return { status: res.status, type: res.headers.get("content-type") ?? "", frame: res.headers.get("x-frame-options"), csp: res.headers.get("content-security-policy") ?? "", text: await res.text() };
};

{
  const stranger = await get(`${CHAT_ROUTES.page}?name=${encodeURIComponent("小助手")}`, { signedIn: false });
  const strangerJs = await get(CHAT_ROUTES.adapter, { signedIn: false });
  check("sign-in: a browser not signed in to DSH gets neither the page nor the adapter", stranger.status === 401 && strangerJs.status === 401);
  const page = await get(`${CHAT_ROUTES.page}?name=${encodeURIComponent("小助手")}`);
  check("page: HTML, only framed by DSH itself, never cached",
    page.status === 200 && /text\/html/.test(page.type) && page.frame === "SAMEORIGIN" && /frame-ancestors 'self'/.test(page.csp), `${page.status} ${page.type} ${page.frame}`);
  const adapterAt = page.text.indexOf('<script src="web.js"></script>');
  const headEnd = page.text.indexOf("</head>");
  const pageScript = page.text.indexOf("<script>");
  check("page: the adapter is loaded in the head, before the page's own script (which reads window.clawbotBridge)",
    adapterAt > 0 && adapterAt < headEnd && headEnd < pageScript && page.text.includes("window.clawbotBridge"), `${adapterAt} ${headEnd} ${pageScript}`);
  const js = await get(CHAT_ROUTES.adapter);
  check("adapter: served as JavaScript", js.status === 200 && /javascript/.test(js.type) && js.text.includes("window.clawbotBridge ="));
  const post = await get(CHAT_ROUTES.page, { method: "POST" });
  check("page: only GET", post.status === 405);
  const head = await get(CHAT_ROUTES.page, { method: "HEAD" });
  check("page: HEAD answers without a body", head.status === 200 && head.text === "");
}
{
  const html = "<html><head><title>x</title></head><body><script>1</script></body></html>";
  const out = chatPage(html);
  check("chatPage: the adapter goes right before </head>, once",
    out.indexOf('<script src="web.js"></script>') < out.indexOf("</head>") && out.split("web.js").length === 2);
  check("chatPage: a page without a head still gets it first", chatPage("<p>x</p>").startsWith('<script src="web.js"></script>'));
}
{
  // The page itself: the same page the desktop pets show, with the web hooks the adapter fills in.
  const page = readFileSync(join(ROOT, "assets/chat/index.html"), "utf-8");
  check("page: takes the web bridge, the photo URLs, the bot's name and a banner from the adapter",
    page.includes("window.clawbotBridge") && page.includes("window.clawbotMediaURL") && page.includes("window.clawbotBotName") && page.includes("window.clawbotBanner"));
  check("page: web mode (html.web) is laid out as one centred column and draws its colours from variables",
    /html\.web \.wx\{/.test(page) && /--accent:#ec5a2f/.test(page) && !/color:#111;\s*background:linear-gradient/.test(page));
  check("page: a message from the web page is labelled 网页", page.includes("web: '网页'"));
  const adapter = readFileSync(join(ROOT, "assets/chat/web.js"), "utf-8");
  check("adapter: a message typed here is a computer message from device web, with an id against double sends",
    /device: "web"/.test(adapter) && /clientId: newId\(\)/.test(adapter));
  // Option 1 of A2: the names are neutral; a pet app from before 2.0 (it ships its own copy of this page) still finds its own.
  {
    const { runInNewContext } = await import("node:vm");
    const start = page.indexOf("const HOST_PREFIX = 'clawbot'");
    const shim = start < 0 ? "" : page.slice(start, page.indexOf("\n}\n", start) + 3);
    const old = (/OLD_HOST_PREFIX = '([a-z]+)'/.exec(shim) ?? [])[1] ?? "";
    const win = { [`${old}Caps`]: { quote: true }, [`${old}BotName`]: "旧的名字" };
    win.window = win;
    let threw = false;
    try { runInNewContext(shim, win); } catch { threw = true; }
    const render = () => "drawn";
    win.clawbotRender = render;
    check("page: what an older pet app put under its own names before loading is read under the new ones, and the page's functions answer to the old names",
      !threw && old !== "" && win.clawbotCaps?.quote === true && win.clawbotBotName === "旧的名字" && win[`${old}Render`] === render
        && win[`${old}Caps`] === win.clawbotCaps, `${threw} ${old}`);
    const listed = [...shim.matchAll(/'([A-Z][A-Za-z]*)'/g)].map((m) => m[1]);
    const used = [...new Set([...(page + adapter).matchAll(/window\.clawbot([A-Z][A-Za-z]*)/g)].map((m) => m[1]))];
    check("page: every window.clawbot… name the page and the adapter use is in that list",
      used.length > 20 && used.every((n) => listed.includes(n)), used.filter((n) => !listed.includes(n)).join());
    check("page: the old prefix appears only in the two compatibility lines (PET_APP's channel and the prefix itself)",
      (page.match(new RegExp(`'${old}'`, "g")) ?? []).length === 2,
      String((page.match(new RegExp(`'${old}'`, "g")) ?? []).length));
  }
  check("adapter: the page follows the DSH theme (tokens read from the DSH page around it, again on a theme change)",
    adapter.includes("--dsw-alias-label-primary") && adapter.includes("MutationObserver") && adapter.includes("data-ds-dark-theme"));
  // A7: the page is built in; 「桌宠连接」 is for the pet apps only, so a 403 never sends the owner there.
  const why403 = (/if \(status === 403\) return "([^"]*)";/.exec(adapter) ?? [])[1] ?? "";
  check("adapter: a 403 says DSH refused the page and points to reloading or 完整会话, never to 「桌宠连接」",
    /刷新/.test(why403) && /完整会话/.test(why403) && !/桌宠/.test(why403), why403);
  check("adapter: an empty list is called empty only once the history came (not while it failed)",
    /empty: S\.loaded && S\.messages\.length === 0 && !hasMore\(\)/.test(adapter)
      && /S\.hub = true;\s*S\.loaded = true;/.test(adapter) && /S\.hub = true;\s*S\.loaded = false;/.test(adapter));
  check("page: with no chat yet it says how to start (还没有聊天，在这里打字，或者从微信发一条)",
    page.includes("还没有聊天，在这里打字，或者从微信发一条") && /else if \(EMPTY\) html = EMPTY_TEXT \? [^\n]* : EMPTY_NOTE;/.test(page) && /EMPTY = !!p\.empty;/.test(page));
  // The search field moved into the 微信 Bot page's bar; the page keeps the results.
  check("page: with the search field drawn outside (CAPS.hostSearch) its own row goes and the field drives it through window.clawbotSearchHost",
    /html\.hostsearch \.bar\{display:none\}/.test(page) && /window\.clawbotSearchHost = \{/.test(page)
      && ["input(q, mode)", "submit(q, mode)", "mode(m, q)", "close()", "reopen()"].every((f) => page.includes(f)));
  check("page: ⌘F goes out to the field when the host draws it, and still focuses the page's own field otherwise (the pets)",
    /if \(CAPS\.hostSearch\) \{ if \(bridge\) bridge\.postMessage\(\{ type: 'find' \}\); \}/.test(page) && /else \{ qin\.focus\(\); qin\.select\(\); \}/.test(page));
  check("page: 按意思 only when the app says search by meaning is set up (none by default; the browser demo shows both)",
    /html\.nosemantic \.seg\{display:none\}/.test(page) && page.includes("window.clawbotSetSemantic = on =>")
      && page.includes("typeof window.clawbotSemantic === 'boolean' ? window.clawbotSemantic : !bridge"));
  check("page: the input is a textarea that grows; Enter sends, ⌘ / Ctrl / ⇧ / ⌥ + Enter breaks the line",
    /<textarea id="in"/.test(page) && page.includes("if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) newline(); else send();"));
  check("adapter: hello's semantic goes to the page and out to the bar (clawbot:semantic)",
    adapter.includes("setSemantic(hello.semantic === true)") && adapter.includes('tellBar("semantic", on)'));
  check("adapter: the bar's events are clawbot:*, and also sent under the names a DSH page from before 2.0 listens for",
    /for \(const prefix of \["clawbot:", OLD_EVENT_PREFIX\]\)/.test(adapter) && /new CustomEvent\(prefix \+ name/.test(adapter)
      && /const OLD_EVENT_PREFIX = "[a-z]+:";/.test(adapter));
  check("page: the board's folded state is kept under clawbot.board.*, read from the names before 2.0 while the new ones are missing, never written there",
    /const BOARD_PREFIX = 'clawbot\.board\.', OLD_BOARD_PREFIX = '[a-z]+\.board\.';/.test(page)
      && page.includes("return v !== null ? v : localStorage.getItem(OLD_BOARD_PREFIX + k);")
      && page.includes("localStorage.setItem(BOARD_PREFIX + k, v)") && !/setItem\(OLD_BOARD_PREFIX/.test(page));
  check("page: neutral by default (title, placeholder, the bot's name, the bot's bubbles); the desktop apps' names are in one place (PET_APP)",
    page.includes("<title>聊天</title>") && page.includes('placeholder="说点什么…"') && page.includes("const BOT = window.clawbotBotName || '小bot';")
      && page.includes(".b.bot{") && page.includes("window.webkit.messageHandlers[PET_APP.handler]")
      && page.includes("`https://${PET_APP.host}/` : `${PET_APP.scheme}://`"));
  check("adapter: keeps as many messages as the pets (a jump far back used to page the photo in and trim it again)",
    /const KEEP = 10000;/.test(adapter));
  // The board's button row first reused .acts, which the chat rows hide until hover (opacity 0),
  // so its buttons took their room and could not be seen. Every class the board makes starts with b
  // (bh, bi, bops …) and no rule outside the board's own names one.
  const style = page.slice(page.indexOf("<style>"), page.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "");
  const boardJs = page.slice(page.indexOf("const board = $('board');"), page.indexOf("window.clawbotBoard = "));
  const boardClasses = [...new Set([
    ...[...boardJs.matchAll(/boardEl\('[a-z]+', [`']([a-z]+)/g)].map((m) => m[1]),
    ...[...boardJs.matchAll(/class="([a-z]+)"/g)].map((m) => m[1]),
    ...[...boardJs.matchAll(/' (b[a-z]+)'/g)].map((m) => m[1]),
  ])];
  const foreign = style.split("}").flatMap((seg) => (seg.split("{").at(-2) ?? "").split(","))
    .map((s) => s.trim()).filter((s) => s !== "" && !/^(html\.(web|boardonly) )?(\.board|#board)\b/.test(s)
      && boardClasses.some((c) => new RegExp(`\\.${c}(?![\\w-])`).test(s)));
  check("page: the board's classes are its own (all start with b, no chat rule styles them)",
    boardClasses.length >= 10 && ["bh", "bi", "bops", "bdone", "bspin"].every((c) => boardClasses.includes(c))
      && boardClasses.every((c) => c.startsWith("b")) && foreign.length === 0, `${boardClasses.join()} / ${foreign.join(" ; ")}`);
  // The board folds by itself once a wave of work is done (like Claude desktop's todo list), opens when
  // work starts again; the pets show it alone above the dialog (clawbotCaps.boardOnly), the DSH page never asks for that.
  check("page: the board opens when work starts and folds a moment after the wave is done; its top line says 公告板",
    page.includes("function boardFollow(list, seen)") && page.includes("const BOARD_SETTLE_MS = 3000;")
      && page.includes("head.append('公告板');") && page.includes("if (active) boardSetShut(false);"));
  check("page: board-only mode for the pets (caps boardOnly) draws nothing else and reports its size; the web adapter never turns it on",
    page.includes("if (CAPS.boardOnly) document.documentElement.classList.add('boardonly');") && page.includes("type: 'boardSize'")
      && !adapter.includes("boardOnly"));
  // A finished job leaves the board a day after its last change; 任务历史 lists every job, newest first.
  check("page: 任务历史 is on the board's top line when the board brought a history (never on the pets' panel) and opens over the chat like the search results",
    page.includes("const boardHistory = () => (!CAPS.boardOnly && boardSnap && Array.isArray(boardSnap.history)")
      && page.includes("hist.dataset.act = 'history';") && page.includes("if (act === 'history') { openTasks(); return; }")
      && /<div class="tasks" id="tasks"/.test(page) && /\.tasks\{position:absolute;inset:0;/.test(page)
      && page.includes("else if (e.key === 'Escape' && tasksOpen()) closeTasks();"));
  // From a review: the history windows are hidden, not closed, so the overlays outlive them; a jump from the pet or a
  // notification must not land behind them. A board push redraws the open history only when it changed, never under a
  // selection or a press, and puts the row you were reading back where it was.
  check("page: a jump (clawbotFocus) first closes the task history and the search results that may cover the chat",
    // (the pet's phone, clawbotCaps.phone, jumps its own way first; this page never sets it)
    /window\.clawbotFocus = id => \{\n(?:  if \(CAPS\.phone\) \{ phoneFocus\(id\); return; \}\n)?  closeTasks\(\); closeResults\(\);/.test(page));
  check("page: a board push redraws the open history only when it changed, and waits while text is selected or the mouse is down in it",
    /window\.clawbotBoard = snap => \{[\s\S]*?\n  tasksRefresh\(\);\n\};/.test(page) && !page.includes("if (tasksOpen()) drawTasks(true);")
      && page.includes("if (!tasksOpen() || tasksSigNow() === tasksSig) { tasksStale = false; return; }")
      && page.includes("if (tasksBusy()) { tasksStale = true; return; }") && page.includes("if (keepScroll && !tasksPutBack(anchor)) tasksEl.scrollTop = top;"));
  check("page: the history lists a result only once the task is done or while it asks (like the board), and no 划线 for an @ typed in the note",
    page.includes("if (typeof e.result === 'string' && e.result && (asking || !BOARD_LIVE.has(e.state)))")
      && page.includes("e.place !== 'body' && e.quote !== e.text"));
  const tasksJs = page.slice(page.indexOf("const tasksEl = $('tasks');"), page.indexOf("tasksEl.addEventListener('click'"));
  const taskClasses = [...new Set([...tasksJs.matchAll(/boardEl\('[a-z]+', [`']([a-z]+)/g)].map((m) => m[1]))];
  check("page: the history view's classes all start with tk (apart from the board's b… and the chat's)",
    taskClasses.length >= 6 && taskClasses.every((c) => c.startsWith("tk")), taskClasses.join());
  check("adapter: the search row is left out only when the frame says its bar draws the field (an older bar keeps it)",
    /hostSearch: !!\(frame && frame\.dataset && frame\.dataset\.hostSearch === "1"\)/.test(adapter) && adapter.includes('else if (m.type === "find") tellBar("find");'));
}

{
  // G4 review: WeChat not bound yet, or its login expired. The bot does not run then; the page used to say 「还没有聊天…从微信发一条」,
  // and a send got 「小bot 还没准备好，稍后再试」 (no wait helps). The adapter runs here as in a browser, against fake routes.
  const { runInNewContext } = await import("node:vm");
  const adapterSrc = readFileSync(join(ROOT, "assets/chat/web.js"), "utf-8");
  const scenario = async (wechat) => {
    const renders = [];
    const banners = [];
    const streams = [];
    class FakeEventSource {
      constructor(url) { this.url = url; this.listeners = {}; this.readyState = 1; streams.push(this); }
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
      emit(type, data) { for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data) }); }
      close() { this.readyState = 2; }
    }
    FakeEventSource.CLOSED = 2;
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
    const fakeFetch = async (url) => {
      const path = String(url);
      if (path.includes("history")) return reply(200, { ok: true, messages: [], firstId: null, epoch: "e1", status: null });
      if (path.includes("send")) return reply(503, { ok: false, error: "bot not running" });
      return reply(200, { ok: true });
    };
    const noop = () => {};
    const el = { classList: { add: noop, toggle: noop, remove: noop }, style: { setProperty: noop, removeProperty: noop } };
    const window = { clawbotRender: (p) => renders.push(p), clawbotBanner: (t) => banners.push(t), clawbotRestoreDraft: noop, addEventListener: noop, frameElement: null };
    window.parent = window;
    window.top = window;
    const document = { readyState: "complete", documentElement: el, body: el, head: el, visibilityState: "visible", addEventListener: noop, hasFocus: () => false };
    runInNewContext(adapterSrc, {
      window, document, location: { search: `?name=${encodeURIComponent("小助手")}` }, URLSearchParams, fetch: fakeFetch, EventSource: FakeEventSource,
      setTimeout, clearTimeout, CustomEvent: class {}, console,
    });
    for (let i = 0; i < 100 && streams.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    streams[0]?.emit("hello", { epoch: "e1", lastId: 0, semantic: false, readId: 0, bar: true });
    streams[0]?.emit("bar", { next: null, wechat, model: null });
    const note = renders.at(-1)?.emptyNote ?? null;
    const empty = renders.at(-1)?.empty === true;
    window.clawbotBridge.postMessage({ type: "send", text: "你好" });
    for (let i = 0; i < 100 && !banners.some((b) => b.startsWith("没发出去")); i++) await new Promise((r) => setTimeout(r, 5));
    return { note, empty, banner: banners.find((b) => b.startsWith("没发出去")) ?? "" };
  };
  const none = await scenario({ state: "down", since: 1, why: "no-account" });
  check("page (G4): WeChat not bound yet → the empty page says to scan with clawbot login in a terminal (安装说明第 3 节), not to send from WeChat",
    none.empty && /微信还没绑定/.test(none.note) && /npx -y -p wechat-clawbot clawbot login/.test(none.note) && /安装说明第 3 节/.test(none.note), JSON.stringify(none));
  check("page (G4): …and a send that cannot go says that step, not 「稍后再试」",
    /^没发出去：微信还没绑定/.test(none.banner) && /clawbot login/.test(none.banner) && !/稍后再试/.test(none.banner), none.banner);
  const stale = await scenario({ state: "down", since: 1, why: "stale-token" });
  check("page (G4): WeChat's login expired → the same step, said as an expired login",
    /微信登录过期了/.test(stale.note) && /clawbot login/.test(stale.note) && /微信登录过期了/.test(stale.banner) && !/稍后再试/.test(stale.banner), JSON.stringify(stale));
  const up = await scenario({ state: "up", since: 1, why: null });
  check("page (G4): WeChat connected → the usual empty note, and a bot not running yet is still 「稍后再试」",
    up.note === "" && /稍后再试/.test(up.banner), JSON.stringify(up));
  const install = readFileSync(join(ROOT, "wechat-clawbot-INSTALL.md"), "utf-8");
  const section = install.slice(install.indexOf("### 网页里的「微信 Bot」页"), install.indexOf("### 连着发的几条会一起回复"));
  check("INSTALL (G4): clearing the page's copy names every vector file (chat-vectors*), and the import format points at a file the package has",
    section.includes("`chat-vectors*`") && section.includes("chat-vectors.pieces.jsonl") && section.includes("`lib/chat-ledger.js`") && !section.includes("src/chat-ledger.ts")
      && /clawbot login/.test(section), section.slice(0, 120));
  const page = readFileSync(join(ROOT, "assets/chat/index.html"), "utf-8");
  check("page (G4): the page shows the adapter's empty note when it gives one, and the status bar no longer sends anyone to scan in the settings",
    /else if \(EMPTY\) html = EMPTY_TEXT \? `<div class="note empty">\$\{esc\(EMPTY_TEXT\)\}<\/div>` : EMPTY_NOTE;/.test(page)
      && page.includes("EMPTY_TEXT = typeof p.emptyNote === 'string' ? p.emptyNote : '';")
      && !/设置里扫码/.test(page) && /'stale-token': \['微信要重新登录', '终端运行 clawbot login 扫码'\]/.test(page)
      && /'no-account': \['还没绑微信', '终端运行 clawbot login 扫码'\]/.test(page));
}

server.close();
console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
