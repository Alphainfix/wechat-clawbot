/**
 * The 微信 Bot page's chat view, in the DSH web UI: the adapter between the
 * chat page (index.html, the same page the desktop pets show) and the bot.
 *
 * The page draws; this script, loaded before it, gives it:
 * - a bridge (window.clawbotBridge) that talks to the bot over the desktop pet's
 *   routes, /plugins/clawbot/pet/*. A signed-in DSH page needs no pet token:
 *   the routes take the host's own sign-in (its login cookie, Host/Origin
 *   fence). A message typed here is a computer message (device "web"): the bot
 *   answers it here, not on WeChat, like the pets;
 * - what the page may offer (window.clawbotCaps): quoting a message, sending
 *   photos and files (uploaded first, then named in the send), downloading files,
 *   and, when the frame around it says so (data-host-search="1"), leaving the
 *   search field to the 微信 Bot page's bar, which drives the page's search
 *   through window.clawbotSearchHost (⌘F in the page goes out to that field);
 * - the photo URLs (window.clawbotMediaURL) and the bot's name;
 * - the DSH theme: the page's colour variables are set from the DSH page around
 *   it (the same origin, so its computed tokens can be read), again whenever
 *   the theme changes.
 *
 * Plain browser JS, no build step: served as is from assets/chat/.
 */
(() => {
  "use strict";
  const API = "/plugins/clawbot/pet/";
  /**
   * Every request says this page reads the bot's messages as `from: "bot"` (pet-route.ts wantsNeutral);
   * without it the plugin answers with the value the desktop apps written before 2.0 compare with.
   */
  const NEUTRAL = "neutral=1";
  const withNeutral = (path) => `${path}${path.includes("?") ? "&" : "?"}${NEUTRAL}`;
  /** The prefix of the bar's events before 2.0 (tellBar). */
  const OLD_EVENT_PREFIX = "dimoo:";
  /**
   * Messages kept in the page (older ones are paged in on scroll or for a jump, and dropped again past
   * this), as many as the desktop pets keep. It was 1000: a jump to an older photo paged it in and the
   * trim dropped it again at once, so the page ended up somewhere else.
   */
  const KEEP = 10000;
  const params = new URLSearchParams(location.search);
  window.clawbotBotName = (params.get("name") || "").trim() || "小bot";
  /** The frame this page is in, when it is a same-origin one (the 微信 Bot page's), else null. */
  const frame = (() => { try { return window.frameElement; } catch { return null; } })();
  window.clawbotCaps = {
    quote: true, files: true, download: true,
    // The bar above draws the search field (an older bar does not: the page keeps its own).
    hostSearch: !!(frame && frame.dataset && frame.dataset.hostSearch === "1"),
  };
  window.clawbotMediaURL = (size, id) => `${API}media?id=${encodeURIComponent(String(id))}&size=${size === "full" || size === "file" ? size : "thumb"}`;
  document.documentElement.classList.add("web");

  // ------------------------------------------------------------------ the theme

  /** Page variable ← DSH tokens (the first one the host defines wins), else a fixed value. */
  const THEME = [
    ["--text", "--dsw-alias-label-primary"],
    ["--field-text", "--dsw-alias-label-primary"],
    ["--me-text", "--dsw-alias-label-primary"],
    ["--muted", "--dsw-alias-label-secondary"],
    ["--chip", "--dsw-alias-label-secondary"],
    ["--faint", "--dsw-alias-label-tertiary"],
    ["--placeholder", "--dsw-alias-label-tertiary"],
    ["--src", "--dsw-alias-label-tertiary"],
    ["--typing", "--dsw-alias-label-tertiary"],
    ["--bg", "--dsw-alias-bg-base"],
    ["--panel", "--dsw-alias-bg-base"],
    ["--surface", "--dsw-alias-bg-layer-1", "--dsw-alias-bg-base"],
    ["--bot", "--dsw-alias-bg-layer-1", "--dsw-alias-bg-base"],
    ["--field", "--dsw-alias-bg-layer-1", "--dsw-alias-bg-base"],
    ["--composer", "--dsw-alias-bg-layer-1", "--dsw-alias-bg-base"],
    ["--chip-bg", "--dsw-alias-bg-layer-1", "--dsw-alias-bg-base"],
    // Your messages in DSH's own user-message colour (its chat uses it), the bot's on white cards.
    ["--me", "--dsw-specific-bubble", "--dsw-alias-bg-layer-2", "--dsw-alias-bg-layer-1"],
    ["--quote-bg", "--dsw-alias-bg-layer-2", "--dsw-alias-bg-layer-1"],
    ["--img-bg", "--dsw-alias-bg-layer-2", "--dsw-alias-bg-layer-1"],
    ["--seg", "--dsw-alias-bg-layer-2", "--dsw-alias-bg-layer-1"],
    ["--hair", "--dsw-alias-border-l2", "--dsw-alias-border-l1"],
    ["--field-line", "--dsw-alias-border-l2", "--dsw-alias-border-l1"],
    ["--card-line", "--dsw-alias-border-l2", "--dsw-alias-border-l1"],
    ["--composer-line", "--dsw-alias-border-l2", "--dsw-alias-border-l1"],
    ["--seg-line", "--dsw-alias-border-l2", "--dsw-alias-border-l1"],
    ["--quote-line", "--dsw-alias-border-l1", "--dsw-alias-border-l2"],
    ["--accent", "--dsw-alias-brand-primary"],
    ["--accent-text", "--dsw-alias-brand-text", "--dsw-alias-brand-primary"],
    ["--on-accent", "--dsw-alias-label-primary-inverted", "--dsw-alias-brand-primary-invert"],
    ["--banner", "--dsw-alias-bg-layer-2", "--dsw-alias-bg-layer-1"],
    ["--banner-text", "--dsw-alias-label-secondary"],
  ];

  /** The DSH page around this one (same origin), or none (opened on its own). */
  function hostDocument() {
    try {
      return window.parent !== window && window.parent.document ? window.parent.document : undefined;
    } catch {
      return undefined;
    }
  }

  function applyTheme() {
    const doc = hostDocument();
    if (doc === undefined || doc.body === null) return;
    const host = getComputedStyle(doc.body);
    const root = document.documentElement.style;
    for (const [name, ...tokens] of THEME) {
      let value = "";
      for (const token of tokens) {
        value = host.getPropertyValue(token).trim();
        if (value !== "") break;
      }
      if (value !== "") root.setProperty(name, value);
      else root.removeProperty(name);
    }
    // The page background is the DSH page's own (a flat colour, no gradient), and its font.
    const bg = host.getPropertyValue("--dsw-alias-bg-base").trim() || host.backgroundColor;
    if (bg) root.setProperty("--bg", bg);
    if (host.fontFamily) document.body.style.fontFamily = host.fontFamily;
    const dark = doc.body.hasAttribute("data-ds-dark-theme");
    root.setProperty("color-scheme", dark ? "dark" : "light");
    document.documentElement.classList.toggle("dark", dark);
  }

  function watchTheme() {
    const doc = hostDocument();
    if (doc === undefined) return;
    let pending = 0;
    const later = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(applyTheme);
    };
    try {
      // Dark mode is an attribute on the body; a palette switch (dsh-theme-claude) adds or changes a style element.
      new MutationObserver(later).observe(doc.body, { attributes: true });
      new MutationObserver(later).observe(doc.head, { childList: true, subtree: true, characterData: true });
    } catch {
      // the host page went away: nothing to follow
    }
  }

  // ------------------------------------------------------------------ the chat

  const S = {
    messages: [],
    byId: new Map(),
    firstId: null,
    epoch: null,
    status: null,
    hub: false,
    /** The history came (the last load worked): only then is an empty list "no chat yet". */
    loaded: false,
    loadingOlder: false,
    olderWaiters: [],
    /** How far the owner has read, as the bot's side knows it (hello, `event: read`, our own reports). */
    readId: 0,
    reading: false,
    /** WeChat's link as the status bar has it (`event: bar`, pet-bar.ts): { state, why }, or null before it came. */
    wechat: null,
  };

  function banner(text) {
    if (typeof window.clawbotBanner === "function") window.clawbotBanner(text);
  }

  /** In time order (then id); the same id once. Past KEEP, the oldest go (they page back in). */
  function upsert(message) {
    if (!message || typeof message.id !== "number") return false;
    const known = S.byId.get(message.id);
    if (known !== undefined) {
      const i = S.messages.indexOf(known);
      if (i >= 0) S.messages[i] = message;
      S.byId.set(message.id, message);
      return false;
    }
    S.messages.push(message);
    S.byId.set(message.id, message);
    const n = S.messages.length;
    if (n > 1) {
      const prev = S.messages[n - 2];
      if (prev.time > message.time || (prev.time === message.time && prev.id > message.id)) {
        S.messages.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.id - b.id));
      }
    }
    while (S.messages.length > KEEP) S.byId.delete(S.messages.shift().id);
    return true;
  }

  function reset() {
    S.messages = [];
    S.byId = new Map();
    S.firstId = null;
  }

  const oldestId = () => (S.messages.length > 0 ? S.messages[0].id : null);
  const hasMore = () => S.firstId !== null && oldestId() !== null && oldestId() > S.firstId;
  /** 「正在输入」 while the bot works on a turn; a reminder's quiet 「任务」 turn shows nothing. */
  const typing = () => S.status !== null && S.status.state === "thinking" && S.status.ch !== "schedule";

  function render(scroll) {
    if (typeof window.clawbotRender !== "function") return;
    window.clawbotRender({
      messages: S.messages, typing: typing(), now: Date.now(), scroll: Boolean(scroll),
      hub: S.hub, hasMore: hasMore(), loadingOlder: S.loadingOlder,
      empty: S.loaded && S.messages.length === 0 && !hasMore(),
      // With no chat yet and WeChat not bound (or its login expired), the empty page says the one step that helps.
      emptyNote: loginStep(),
    });
  }

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  async function api(path, init) {
    let res;
    try {
      res = await fetch(API + withNeutral(path), { credentials: "same-origin", cache: "no-store", ...init });
    } catch (err) {
      throw new ApiError(0, String((err && err.message) || err));
    }
    let body = {};
    try {
      body = await res.json();
    } catch {
      body = {};
    }
    if (!res.ok || body.ok === false) throw new ApiError(res.status, typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
    return body;
  }

  /**
   * WeChat not bound yet, or its login expired (the status bar's wechat, pet-bar.ts): the bot does not run then,
   * and nothing sent here reaches it until the owner scans a QR code in a terminal (INSTALL, section 3). The one
   * step that helps, for the empty page and a send that did not go (G4 review: they said 稍后再试, and the status
   * bar said to scan in the bot's settings, which have no QR code). Empty when WeChat is not down for either.
   */
  function loginStep() {
    const w = S.wechat;
    if (!w || w.state !== "down") return "";
    const what = w.why === "no-account" ? "微信还没绑定" : w.why === "stale-token" ? "微信登录过期了" : "";
    if (what === "") return "";
    return `${what}，小bot 收不到消息。请在电脑的终端运行 npx -y -p wechat-clawbot clawbot login，用微信扫码（安装说明第 3 节）`;
  }

  /** Why the chat cannot be had, in words the owner can act on. */
  function why(err) {
    const status = err && err.status;
    // The page is built in (「桌宠连接」 is for the pet apps only): a 403 is DSH's own check refusing this page.
    if (status === 403) return "DSH 不让这一页读聊天（403）。刷新一下页面；还不行的话，点上面的「完整会话」。";
    if (status === 401) return "DSH 的登录过期了，刷新一下页面。";
    // The bot is not running: waiting helps only when WeChat is bound and its login good.
    if (status === 503) return loginStep() || "小bot 还没准备好，稍后再试。";
    if (status === 0) return "连不上 DSH，正在重试…";
    return `出错了：${(err && err.message) || "不知道为什么"}`;
  }

  /** Why one send did not go (nothing is retried on its own: the owner sends again). */
  function sendWhy(err) {
    const status = err && err.status;
    if (status === 413) return err.message;
    if (status === 0) return "连不上 DSH";
    if (status === 410) return "附件在 DSH 那边过期了，再发一次就好";
    return why(err);
  }

  // ------------------------------------------------------------------ read (like WeChat)
  // The chat counts as read while this page is on screen in the window you are using and you look at it:
  // it opens, a message arrives, you scroll, click or type here. The bot's side passes it on, and the
  // desktop pets drop their 有新消息 (and the system notifications of what was read).

  /** This page is on screen, in the window that has the focus (not a page DSH keeps but does not show). */
  function onScreen() {
    try {
      if (document.visibilityState !== "visible") return false;
      if (frame && frame.getClientRects().length === 0) return false;
      const top = window.top && window.top.document;
      return top ? top.hasFocus() : document.hasFocus();
    } catch {
      return document.visibilityState === "visible";
    }
  }

  let readTimer = 0;
  function markRead() {
    clearTimeout(readTimer);
    readTimer = setTimeout(() => {
      const newest = S.messages.length > 0 ? S.messages[S.messages.length - 1].id : 0;
      if (S.reading || newest <= S.readId || !onScreen()) return;
      S.reading = true;
      api("read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: newest }) })
        .then((r) => { if (typeof r.readId === "number") S.readId = Math.max(S.readId, r.readId); })
        .catch(() => { /* next look tries again */ })
        .finally(() => { S.reading = false; });
    }, 300);
  }
  for (const type of ["pointerdown", "keydown", "wheel"]) document.addEventListener(type, markRead, { capture: true, passive: true });
  document.addEventListener("scroll", markRead, { capture: true, passive: true });
  document.addEventListener("visibilitychange", markRead);
  window.addEventListener("focus", markRead);
  try {
    // The bar above and the rest of DSH: a click there while this page shows counts too
    // (let go when this page goes: switching to 完整会话 removes the frame).
    const top = window.top && window.top !== window ? window.top : null;
    if (top) {
      const types = ["pointerdown", "keydown", "focus"];
      for (const type of types) top.addEventListener(type, markRead, { capture: true, passive: true });
      window.addEventListener("pagehide", () => {
        try { for (const type of types) top.removeEventListener(type, markRead, { capture: true }); } catch { /* gone */ }
      });
    }
  } catch { /* not ours */ }

  /**
   * An event for the bar above (the 微信 Bot page around this frame): `clawbot:<name>`. Also sent under the
   * name a DSH page loaded before 2.0 listens for (OLD_EVENT_PREFIX), so a tab left open across the
   * upgrade keeps its bar working until it is reloaded.
   */
  function tellBar(name, detail) {
    if (!frame) return;
    for (const prefix of ["clawbot:", OLD_EVENT_PREFIX]) {
      try { frame.dispatchEvent(new CustomEvent(prefix + name, detail === undefined ? undefined : { detail })); } catch { /* the bar is gone */ }
    }
  }

  /** What the bot is doing, for the bar above (its 正在思考…): thinking on a turn it answers. */
  function tellStatus() {
    tellBar("status", { thinking: typing() });
  }

  /** Search by meaning is set up or not: the page shows 按意思 only then, and so does the bar above. */
  function setSemantic(on) {
    window.clawbotSemantic = on;
    if (typeof window.clawbotSetSemantic === "function") window.clawbotSetSemantic(on);
    tellBar("semantic", on);
  }

  // ------------------------------------------------------------------ the live stream

  let stream = null;
  let streamDownSince = 0;
  let streamTimer = 0;

  function openStream() {
    if (stream !== null) stream.close();
    const last = S.messages.length > 0 ? S.messages[S.messages.length - 1].id : 0;
    stream = new EventSource(`${API}events?after=${last}&${NEUTRAL}`, { withCredentials: true });
    stream.addEventListener("hello", (event) => {
      let hello = {};
      try { hello = JSON.parse(event.data); } catch { hello = {}; }
      streamDownSince = 0;
      banner("");
      // 按意思 only when the owner filled in an embeddings API: the page, and the bar's field.
      setSemantic(hello.semantic === true);
      if (typeof hello.readId === "number") S.readId = Math.max(S.readId, hello.readId);
      // The ledger was replaced (a history import): start over.
      if (S.epoch !== null && hello.epoch !== undefined && hello.epoch !== S.epoch) {
        S.epoch = hello.epoch;
        reset();
        void load();
      }
    });
    stream.addEventListener("message", (event) => {
      let m = null;
      try { m = JSON.parse(event.data); } catch { m = null; }
      if (m !== null && upsert(m)) { render(m.from === "me"); markRead(); }
    });
    stream.addEventListener("read", (event) => {
      let r = null;
      try { r = JSON.parse(event.data); } catch { r = null; }
      if (r !== null && typeof r.id === "number") S.readId = Math.max(S.readId, r.id);
    });
    stream.addEventListener("update", (event) => {
      let m = null;
      try { m = JSON.parse(event.data); } catch { m = null; }
      if (m !== null && S.byId.has(m.id)) {
        upsert(m);
        render(false);
      }
    });
    stream.addEventListener("status", (event) => {
      try { S.status = JSON.parse(event.data); } catch { /* keep the last */ }
      render(false);
      tellStatus();
    });
    // The status bar (pet-bar.ts), a whole snapshot now and after each change: this page reads WeChat's link from it.
    stream.addEventListener("bar", (event) => {
      let bar = null;
      try { bar = JSON.parse(event.data); } catch { bar = null; }
      if (bar === null || typeof bar !== "object") return;
      S.wechat = bar.wechat && typeof bar.wechat === "object" ? bar.wechat : null;
      render(false);
    });
    // The board (clawbot's inbox and the bot's own tasks, inbox.ts): a whole snapshot now and after each change.
    stream.addEventListener("board", (event) => {
      let snap = null;
      try { snap = JSON.parse(event.data); } catch { snap = null; }
      if (snap !== null && typeof window.clawbotBoard === "function") window.clawbotBoard(snap);
    });
    stream.onerror = () => {
      // EventSource reconnects on its own (with Last-Event-ID); say so if it takes a while.
      if (streamDownSince === 0) streamDownSince = Date.now();
      clearTimeout(streamTimer);
      streamTimer = setTimeout(() => {
        if (streamDownSince !== 0 && Date.now() - streamDownSince >= 8000) banner("连不上小bot，正在重连…（DSH 重启时会这样，过一会儿就好）");
      }, 8500);
      if (stream !== null && stream.readyState === EventSource.CLOSED) {
        // Closed for good (an HTTP error, e.g. the switch went off): look again later.
        stream = null;
        setTimeout(() => { void load(); }, 15000);
      }
    };
  }

  async function load() {
    try {
      const page = await api("history?limit=200");
      reset();
      S.epoch = page.epoch ?? null;
      S.firstId = typeof page.firstId === "number" ? page.firstId : null;
      S.status = page.status ?? null;
      tellStatus();
      for (const m of page.messages || []) upsert(m);
      S.hub = true;
      S.loaded = true;
      banner("");
      render(true);
      openStream();
      markRead();
    } catch (err) {
      S.hub = true;
      S.loaded = false;
      banner(why(err));
      render(true);
      if (err && (err.status === 0 || err.status >= 500 || err.status === 403)) setTimeout(() => { void load(); }, 15000);
    }
  }

  // ------------------------------------------------------------------ what the page asks for

  function loadOlder(limit, then) {
    if (S.loadingOlder) {
      if (then) S.olderWaiters.push(then);
      return;
    }
    const oldest = oldestId();
    if (oldest === null || !hasMore()) {
      if (then) then();
      return;
    }
    S.loadingOlder = true;
    render(false);
    api(`history?limit=${limit || 100}&before=${oldest}`)
      .then((page) => {
        if (typeof page.firstId === "number") S.firstId = page.firstId;
        for (const m of page.messages || []) upsert(m);
      })
      .catch((err) => { banner(why(err)); })
      .finally(() => {
        S.loadingOlder = false;
        render(false);
        if (then) then();
        const waiting = S.olderWaiters.splice(0);
        for (const w of waiting) w();
      });
  }

  function jumpTo(id, tries) {
    if (S.byId.has(id)) {
      render(false);
      if (typeof window.clawbotFocus === "function") window.clawbotFocus(id);
      return;
    }
    const oldest = oldestId();
    if (oldest === null || id >= oldest || (tries || 0) >= 12 || !hasMore()) return;
    loadOlder(Math.min(1000, Math.max(100, oldest - id + 30)), () => jumpTo(id, (tries || 0) + 1));
  }

  async function search(q, mode) {
    const out = { q, mode };
    try {
      const found = await api(`search?q=${encodeURIComponent(q)}&mode=${mode === "semantic" ? "semantic" : "keyword"}&limit=50`);
      for (const [k, v] of Object.entries(found)) if (k !== "q" && k !== "mode") out[k] = v;
      out.ok = true;
    } catch (err) {
      out.ok = false;
      out.status = err && err.status;
      out.error = (err && err.message) || "";
    }
    if (typeof window.clawbotSearchResults === "function") window.clawbotSearchResults(out);
  }

  const newId = () => (window.crypto && typeof window.crypto.randomUUID === "function"
    ? window.crypto.randomUUID()
    : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

  /** One photo or file, before the send that names it: its upload id. */
  async function upload(file) {
    let res;
    try {
      res = await fetch(`${API}upload?name=${encodeURIComponent(file.name || "file")}`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": file.type || "application/octet-stream" }, body: file,
      });
    } catch (err) {
      throw new ApiError(0, String((err && err.message) || err));
    }
    let body = {};
    try { body = await res.json(); } catch { body = {}; }
    if (!res.ok || body.ok === false || typeof body.upload !== "string") {
      throw new ApiError(res.status, res.status === 413 ? `${file.name} 太大了（最多 25 MB）` : (typeof body.error === "string" ? body.error : `HTTP ${res.status}`));
    }
    return body.upload;
  }

  async function send(m) {
    const text = typeof m.text === "string" ? m.text.trim() : "";
    const files = Array.isArray(m.files) ? m.files : [];
    const quote = typeof m.quote === "number" ? m.quote : undefined;
    try {
      const uploads = [];
      for (const [i, file] of files.entries()) {
        banner(files.length > 1 ? `正在发送第 ${i + 1}/${files.length} 个附件…` : "正在发送附件…");
        uploads.push(await upload(file));
      }
      const sent = await api("send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text, clientId: newId(), device: "web",
          ...(quote === undefined ? {} : { quote }),
          ...(uploads.length === 0 ? {} : { uploads }),
        }),
      });
      let fresh = false;
      for (const e of sent.messages || (sent.message ? [sent.message] : [])) if (upsert(e)) fresh = true;
      if (fresh) render(true);
      banner("");
    } catch (err) {
      // The words, the quote and the attachments go back, not lost.
      if (typeof window.clawbotRestoreDraft === "function") window.clawbotRestoreDraft({ text, quote, files });
      banner(`没发出去：${sendWhy(err)}（都放回输入框了）`);
    }
  }

  /** A button on the board: POST board, then tell the page how it went (its words, not just a status). */
  async function boardAct(key, act) {
    let ok = false;
    let message = "";
    try {
      const res = await fetch(`${API}board`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ key, do: act }),
      });
      const body = await res.json().catch(() => ({}));
      ok = res.ok && body.ok === true;
      message = typeof body.message === "string" ? body.message : ok ? "" : `HTTP ${res.status}`;
    } catch (err) {
      message = `连不上 DSH：${String((err && err.message) || err)}`;
    }
    if (typeof window.clawbotBoardResult === "function") window.clawbotBoardResult({ key, ok, message });
  }

  /** An obsidian:// link (a comment's thread in AlphainO): the browser hands it to Obsidian. Within the click, so it is allowed. */
  function openOutside(url) {
    const a = document.createElement("a");
    a.href = url;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  window.clawbotBridge = {
    postMessage(m) {
      if (!m || typeof m.type !== "string") return;
      if (m.type === "send" && ((typeof m.text === "string" && m.text.trim() !== "") || (Array.isArray(m.files) && m.files.length > 0))) void send(m);
      else if (m.type === "older") loadOlder(100);
      else if (m.type === "search" && typeof m.q === "string") void search(m.q, m.mode);
      else if (m.type === "jump" && typeof m.id === "number") jumpTo(m.id, 0);
      else if (m.type === "board" && typeof m.key === "string" && typeof m.do === "string") void boardAct(m.key, m.do);
      else if (m.type === "open" && typeof m.url === "string" && m.url.startsWith("obsidian://")) openOutside(m.url);
      // ⌘F in the page: to the search field in the bar above.
      else if (m.type === "find") tellBar("find");
    },
  };

  const start = () => {
    applyTheme();
    watchTheme();
    void load();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
