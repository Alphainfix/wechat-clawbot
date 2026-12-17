/**
 * wechat-clawbot — browser half: the WeChat bot's card on 设置 → 插件, and its
 * row 「微信 Bot」 in the left column (beside 插件 / 自动化任务), which opens the
 * WeChat conversation.
 *
 * Plain hand-written JS on purpose. The client bundle is loaded by the host's
 * module loader (`window.__ModuleLoader__`), which hands `require` in, so there
 * is nothing here for tsc to resolve; the build simply copies this file to
 * `lib/client.js`.
 *
 * ## Looking like the built-in cards
 *
 * Every number and colour below was read out of
 * `@deepseek-ai/dsh-client-ui-settings-plugins`' own compiled stylesheet rather
 * than eyeballed, because eyeballing got it wrong the first time: the title was
 * 14px/400 against their 15px/600, descriptions 12px against 13px, hints 11px
 * and `label-dimmed` against their 12px and `label-tertiary`. Their structure is
 * also not what it looks like — a field is a COLUMN (label row, then the control
 * full width, then the hint), not a row with the control pushed to the right.
 * This file follows that structure so the card reads as one of theirs.
 *
 * If the host restyles those cards, re-read their rules and update here; there
 * is no shared stylesheet to inherit from.
 *
 * ## Where this card lives (DSH 0.1.7)
 *
 *   1. 0.1.7 moved plugin configuration out of Settings into the **Plugins**
 *      sidebar page. A bundle's own card is the `plugins.bundle.config` slot,
 *      keyed by the bundle's PACKAGE name (`PACKAGE` below — the npm publish
 *      rename rewrites it along with everything else). It is a KEYED slot:
 *      registering without `options.key` throws, and the client plugin tree has
 *      no isolation — one throw takes the whole page down.
 *
 *   2. Reads and writes go through `ctx.configForms.get(<entry id>)` — the
 *      Loader entry id `clawbot`, which 0.1.7 also uses as the settings form
 *      id. (0.1.5's `settingsScope` is gone; naming it in `inject` is exactly
 *      what left 0.1.7 stuck on "Failed to load plugins … waiting for service:
 *      settingsScope".) The snapshot keeps `status` / `value` / `user` /
 *      `writable`, so `snapshot.user` still says whether a field is overridden,
 *      which drives the 已覆盖 badge and the per-field 重置. Writes land in the
 *      profile's cordis patch, not a separate settings document.
 *
 * The fields shown here are the ones the running plugin adopts in place
 * (HOT_FIELDS in src/config.ts). Cold ones are deliberately absent rather than
 * shown-but-inert.
 */
window.__ModuleLoader__.load({
  id: "wechat-clawbot",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    // DSH 0.1.5 把 createSnapshotStore 从 `dsh-client-runtime/client` 挪到了
    // `dsh-client-store`,而**客户端模块表里查不到的名字会抛异常**,一抛就是
    // 「Failed to load plugins」整页白屏(不是这个插件不工作)。所以两个名字都试,
    // 回滚到旧版 DSH 也照样能用。
    const runtime = (() => {
      for (const id of ["@deepseek-ai/dsh-client-store", "@deepseek-ai/dsh-client-runtime/client"]) {
        try {
          const mod = require(id);
          if (mod && typeof mod.createSnapshotStore === "function") return mod;
        } catch { /* 这个名字这一版没有，试下一个 */ }
      }
      throw new Error("找不到 createSnapshotStore（宿主的客户端模块表变了？）");
    })();
    const react = require("react");
    const h = react.createElement;
    const { useState, useEffect, useRef } = react;

    /** Loader entry id; since DSH 0.1.7 also the settings form id. */
    const NAMESPACE = "clawbot";
    /** Package name: the key of this bundle's `plugins.bundle.config` card. */
    const PACKAGE = "wechat-clawbot";
    const MB = 1024 * 1024;
    const MODELS_URL = "/plugins/clawbot/models";
    // DSH Desktop shows this page from its own dsh-app:// scheme and forwards the plugin's
    // requests to its host, so the card works there as under `dsh web`.
    const IN_DESKTOP_APP = typeof location !== "undefined" && location.protocol === "dsh-app:";
    const BRIDGE_URL = "/plugins/clawbot/mcp/status";
    const CALENDAR_URL = "/plugins/clawbot/calendar/status";
    const MEMORY_OPEN_URL = "/plugins/clawbot/memory/open";
    const AUTHORIZE_URL = "/plugins/clawbot/secretary/authorize";
    const TEST_ALARM_URL = "/plugins/clawbot/secretary/test-alarm";
    const PERMISSIONS_URL = "/plugins/clawbot/permissions";
    const PERMISSIONS_SETTINGS_URL = "/plugins/clawbot/permissions/open-settings";
    const PERMISSIONS_REVEAL_URL = "/plugins/clawbot/permissions/reveal";
    const PERMISSIONS_RELAUNCH_URL = "/plugins/clawbot/permissions/relaunch";

    const cls = (n) => `clawbot-${n}`;
    const S = {
      card: cls("card"), cardOpen: cls("card-open"), header: cls("header"),
      headText: cls("head-text"), name: cls("name"), description: cls("description"),
      chevron: cls("chevron"), chevronOpen: cls("chevron-open"), body: cls("body"),
      field: cls("field"), head: cls("head"), label: cls("label"), badge: cls("badge"),
      reset: cls("reset"), input: cls("input"), area: cls("area"), hint: cls("hint"),
      switch: cls("switch"), switchOn: cls("switch-on"), knob: cls("knob"),
      footer: cls("footer"), note: cls("note"), button: cls("button"),
      failed: cls("failed"), actions: cls("actions"), attention: cls("attention"),
      page: cls("page"), pageTitle: cls("page-title"), pageText: cls("page-text"),
      botPage: cls("bot-page"), botBar: cls("bot-bar"), botTitle: cls("bot-title"), botFrame: cls("bot-frame"),
      botBusy: cls("bot-busy"), botBusyDot: cls("bot-busy-dot"),
      botSearch: cls("bot-search"), botSearchOpen: cls("bot-search-open"), botField: cls("bot-field"),
      botClear: cls("bot-clear"), botFind: cls("bot-find"), botCancel: cls("bot-cancel"), botModes: cls("bot-modes"),
      viewSwitch: cls("view-switch"), viewOn: cls("view-on"), viewOff: cls("view-off"),
    };

    let stylesInjected = false;
    /**
     * Inject the card's CSS once.
     *
     * These values mirror `.YyYd_a_*` (card/header) and `.At1oFq_*` (fields) in
     * the host's settings-plugins bundle. Colours are `--dsw-*` tokens only, so
     * light/dark follows the app.
     */
    function ensureStyles() {
      if (stylesInjected || typeof document === "undefined") return;
      stylesInjected = true;
      const el = document.createElement("style");
      el.dataset.clawbot = "settings-card";
      el.textContent = `
.${S.card} { border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3); border-radius: 12px; list-style: none;
  transition: border-color .16s, background .16s; }
.${S.card}:hover { border-color: var(--dsw-alias-label-dimmed); }
.${S.cardOpen} { background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-label-dimmed); }
.${S.header} { appearance: none; width: 100%; font: inherit; color: inherit;
  text-align: left; cursor: pointer; background: 0 0; border: 0; border-radius: 12px;
  align-items: center; gap: 12px; padding: 14px 16px; display: flex; }
.${S.header}:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: -2px; }
.${S.headText} { flex-direction: column; flex: 1; gap: 4px; min-width: 0; display: flex; }
.${S.name} { color: var(--dsw-alias-label-primary); font-size: 15px; font-weight: 600;
  line-height: 1.4; }
.${S.description} { color: var(--dsw-alias-label-tertiary); font-size: 13px;
  line-height: 1.5; }
.${S.chevron} { color: var(--dsw-alias-label-tertiary); flex: none;
  transition: transform .16s; }
.${S.chevronOpen} { transform: rotate(180deg); }
.${S.body} { border-top: 1px solid var(--dsw-alias-border-l2); margin: 0 16px;
  padding-bottom: 8px; }
.${S.field} { flex-direction: column; gap: 6px; padding: 12px 0; display: flex; }
.${S.field} + .${S.field} { border-top: 1px solid var(--dsw-alias-border-l2); }
.${S.head} { align-items: center; gap: 8px; display: flex; }
.${S.label} { min-width: 0; color: var(--dsw-alias-label-primary); flex: 1;
  font-size: 13px; font-weight: 500; line-height: 1.5; }
.${S.badge} { white-space: nowrap; background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary); border-radius: 999px; padding: 1px 8px;
  font-size: 11px; font-weight: 500; line-height: 17px; }
.${S.reset} { font: inherit; color: var(--dsw-alias-label-secondary); cursor: pointer;
  background: 0 0; border: none; padding: 0; font-size: 12px; line-height: 1.5; }
.${S.reset}:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.${S.reset}:disabled { cursor: default; }
.${S.input} { border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3); height: 34px; font: inherit;
  color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 0 12px;
  font-size: 13px; line-height: 1.5; width: 100%; box-sizing: border-box; }
.${S.input}:focus-visible { border-color: var(--dsw-alias-brand-primary); outline: none; }
.${S.input}:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.${S.area} { border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3); min-height: 56px; font: inherit;
  color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 7px 12px;
  font-size: 13px; line-height: 1.5; width: 100%; box-sizing: border-box;
  resize: vertical; }
.${S.area}:focus-visible { border-color: var(--dsw-alias-brand-primary); outline: none; }
.${S.hint} { color: var(--dsw-alias-label-tertiary); margin: 0; font-size: 12px;
  line-height: 1.5; }
.${S.switch} { position: relative; width: 38px; height: 22px; padding: 0; border: 0;
  border-radius: 999px; cursor: pointer; flex: none;
  background: var(--dsw-alias-border-l2); transition: background .16s; }
.${S.switch}:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px; }
.${S.switch}:disabled { cursor: default; opacity: .55; }
.${S.switchOn} { background: var(--dsw-alias-brand-primary); }
.${S.knob} { position: absolute; top: 3px; left: 3px; width: 16px; height: 16px;
  border-radius: 50%; background: #fff; transition: transform .16s;
  box-shadow: 0 1px 2px rgba(0, 0, 0, .28); }
.${S.switchOn} .${S.knob} { transform: translateX(16px); }
body:not([data-ds-dark-theme]) .${S.switch}:not(.${S.switchOn}) { box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .3); }
.${S.footer} { border-top: 1px solid var(--dsw-alias-border-l2); align-items: center;
  gap: 8px; padding: 12px 0 4px; display: flex; }
.${S.note} { min-width: 0; color: var(--dsw-alias-label-tertiary); flex: 1; margin: 0;
  font-size: 12px; line-height: 1.5; }
.${S.button} { appearance: none; font: inherit; cursor: pointer; flex: none;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 5px 14px;
  font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-secondary);
  background: 0 0; }
.${S.button}:hover:not(:disabled) { color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-dimmed); }
.${S.button}:disabled { opacity: .4; cursor: default; }
.${S.failed} { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.5; }
.${S.actions} { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.${S.attention} { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
  font-size: 12px; line-height: 1.5; }
body:not([data-ds-dark-theme]) .${S.attention} { color: color-mix(in srgb,
  var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)) 65%, var(--dsw-alias-label-primary)); }
.${S.page} { box-sizing: border-box; height: 100%; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 8px; padding: 24px; text-align: center; }
.${S.pageTitle} { color: var(--dsw-alias-label-primary); font-size: 15px; font-weight: 600;
  line-height: 1.5; }
.${S.pageText} { color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 1.6;
  max-width: 420px; }
.${S.botPage} { box-sizing: border-box; height: 100%; display: flex; flex-direction: column; min-height: 0; }
.${S.botBar} { flex: none; display: flex; align-items: center; gap: 10px; box-sizing: border-box; height: 50px;
  padding: 10px 28px 10px 20px; border-bottom: 0.5px solid var(--dsw-alias-border-l3, rgba(20,20,19,.16));
  position: relative; container-type: inline-size; }
.${S.botTitle} { color: var(--dsw-alias-label-primary); font-size: 14px; font-weight: 500; line-height: 20px; padding: 4px 8px;
  max-width: 220px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: default; }
.${S.botFrame} { flex: 1; min-height: 0; width: 100%; border: 0; display: block; background: transparent; }
.${S.botPage} > .${S.page} { flex: 1; min-height: 0; height: auto; }
.${S.viewSwitch} { flex: none; display: inline-flex; align-items: center; box-sizing: border-box; height: 28px;
  padding: 2px; border-radius: 8px; gap: 2px; background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.05)); }
.${S.viewOn}, .${S.viewOff} { border: 0; border-radius: 6px; height: 24px; padding: 0 10px; font: inherit; font-size: 12.5px;
  line-height: 24px; white-space: nowrap; cursor: pointer; background: transparent; color: var(--dsw-alias-label-secondary); }
.${S.viewOn} { cursor: default; background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary);
  box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l2, rgba(0,0,0,.08)), 0 1px 2px rgba(0,0,0,.06); }
.${S.viewOff}:hover { color: var(--dsw-alias-label-primary); }
.${S.viewOn}:focus-visible, .${S.viewOff}:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #ec5a2f); outline-offset: 1px; }
.${S.botSearch} { flex: 0 1 420px; min-width: 0; margin-left: auto; display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.${S.botField} { position: relative; flex: 1 1 auto; min-width: 0; }
.${S.botField} svg { position: absolute; left: 10px; top: 50%; width: 12px; height: 12px; margin-top: -6px;
  color: var(--dsw-alias-label-tertiary); pointer-events: none; }
.${S.botField} input { box-sizing: border-box; width: 100%; height: 28px; margin: 0; border: 0; border-radius: 8px;
  padding: 0 28px 0 28px; font: inherit; font-size: 12.5px; color: var(--dsw-alias-label-primary); outline: none;
  background: var(--dsw-alias-bg-layer-1, #fff); box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l2, rgba(0,0,0,.12)); }
.${S.botField} input::placeholder { color: var(--dsw-alias-label-tertiary); }
.${S.botField} input:focus { box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l2, rgba(0,0,0,.12)),
  0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #ec5a2f) 18%, transparent); }
.${S.botClear} { position: absolute; right: 4px; top: 50%; width: 20px; height: 20px; margin-top: -10px; padding: 0; border: 0;
  border-radius: 50%; background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 14px;
  line-height: 20px; cursor: pointer; }
.${S.botClear}:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.05)); }
.${S.botFind}, .${S.botCancel} { display: none; flex: none; align-items: center; justify-content: center; height: 28px;
  border: 0; border-radius: 8px; padding: 0 8px; font: inherit; font-size: 12.5px; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary); }
.${S.botFind} { width: 28px; padding: 0; }
.${S.botFind} svg { width: 14px; height: 14px; }
.${S.botFind}:hover, .${S.botCancel}:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2, rgba(0,0,0,.05)); }
.${S.botFind}:focus-visible, .${S.botCancel}:focus-visible, .${S.botClear}:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #ec5a2f); outline-offset: 1px; }
.${S.botBusy} { flex: none; display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; line-height: 20px;
  color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.${S.botBusyDot} { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-brand-primary, #ec5a2f);
  animation: clawbot-busy 1.2s ease-in-out infinite; }
@keyframes clawbot-busy { 0%, 100% { opacity: .25; transform: scale(.8); } 50% { opacity: 1; transform: scale(1); } }
@media (prefers-reduced-motion: reduce) { .${S.botBusyDot} { animation: none; } }
/* Narrower bars: the title goes first; then the field folds into a magnifier that opens over the whole bar. */
@container (max-width: 640px) { .${S.botTitle} { display: none; } }
@container (max-width: 520px) {
  .${S.botSearch}:not(.${S.botSearchOpen}) .${S.botField}, .${S.botSearch}:not(.${S.botSearchOpen}) .${S.botModes} { display: none; }
  .${S.botSearch}:not(.${S.botSearchOpen}) .${S.botFind} { display: inline-flex; }
  .${S.botSearchOpen} { position: absolute; inset: 0; z-index: 2; margin: 0; padding: 0 12px;
    background: var(--dsw-alias-bg-base, #f5f4ee); }
  .${S.botSearchOpen} .${S.botCancel} { display: inline-flex; }
}
`;
      document.head.appendChild(el);
    }

    /**
     * One field: a label row (label, 已覆盖 badge, 重置, plus inline controls such
     * as a switch), then an optional full-width control, then an optional hint.
     * Mirrors the built-in ValueField layout.
     */
    function Field(props) {
      const { label, hint, control, inline, overridden, onReset, disabled } = props;
      return h(
        "div",
        { className: S.field, key: label },
        h(
          "div",
          { className: S.head },
          h("span", { className: S.label }, label),
          overridden ? h("span", { className: S.badge }, "已覆盖") : null,
          overridden
            ? h("button", {
                type: "button", className: S.reset,
                disabled: disabled === true, onClick: onReset,
              }, "重置")
            : null,
          inline ?? null,
        ),
        control ?? null,
        hint ? h("p", { className: S.hint }, hint) : null,
      );
    }

    /** "3 分钟前" — relative beats an ISO stamp for "did it just happen". */
    function ago(iso) {
      const then = Date.parse(iso);
      if (!Number.isFinite(then)) return "";
      const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
      if (secs < 10) return "刚刚";
      if (secs < 60) return `${secs} 秒前`;
      if (secs < 3600) return `${Math.round(secs / 60)} 分钟前`;
      if (secs < 86400) return `${Math.round(secs / 3600)} 小时前`;
      return `${Math.round(secs / 86400)} 天前`;
    }

    /**
     * GET one of the card's status routes. With no answer to show it rejects
     * with { status, message, platform }; status is missing when DSH was not
     * reached at all, platform unless the route said which system DSH runs on.
     */
    function getStatus(url) {
      return fetch(url, { headers: { accept: "application/json" } }).then(async (r) => {
        const d = await r.json().catch(() => null);
        if (r.ok && d && d.ok) return d;
        throw {
          status: r.status,
          message: d && typeof d.message === "string" ? d.message : undefined,
          platform: d && typeof d.platform === "string" ? d.platform : undefined,
        };
      });
    }

    /**
     * What a status row keeps when getStatus has no answer (not `failed`: the card has a state by that name).
     * `hostPlatform`: the system DSH runs on, when a refusal said so — kept apart from `platform`, which is an answer's.
     */
    function noAnswer(e) {
      if (!e || typeof e.status !== "number") return { unreachable: true };
      return { unreachable: true, status: e.status, message: e.message, ...(e.platform ? { hostPlatform: e.platform } : {}) };
    }

    /**
     * A status row's words when there is no answer. 403 is not a missing route:
     * these routes name programs and paths, so they answer only a page opened on
     * DSH's own computer, and a restart changes nothing.
     */
    function unreachableText(s) {
      if (s.status === 403) return "这一项只在运行 DSH 的那台电脑上能看（在那台电脑上用 127.0.0.1 打开这个页面）";
      if (s.status >= 500 && s.message) return `状态读不到：${s.message}`;
      return "状态读不到（路由没注册？DSH 可能需要重启）";
    }

    /**
     * What the bridge row says under its switch.
     *
     * The useful distinction is not on/off but *has Claude actually called in* —
     * a bridge that is enabled, has a token, and has never been touched means
     * the MCP server is not registered on the Claude side, which looks identical
     * to "working" from inside DSH. So say it explicitly.
     */
    function bridgeHint(bridge) {
      if (bridge === null) return "读取状态…";
      if (bridge.unreachable === true) return unreachableText(bridge);
      if (bridge.enabled !== true) return "已关闭：Claude Code 和 Codex 连不进来。开关立刻生效，不用重启";
      if (bridge.tokenReady !== true) return `令牌还没生成（${bridge.tokenPath}）`;
      const rejected = bridge.rejected > 0 ? `；另有 ${bridge.rejected} 次令牌不对，被拒了` : "";
      if (!bridge.calls) {
        return `已就绪，但 Claude Code / Codex 还没连过。可以在终端跑 clawbot-mcp --check（插件带的连接程序）试一下${rejected}`;
      }
      return `Claude Code / Codex 已经用过 ${bridge.calls} 次，最近一次 ${ago(bridge.lastCallAt)}（${bridge.lastRoute}）${rejected}`;
    }

    /** One Mac permission as a short phrase. */
    function grant(state, what, app) {
      switch (state) {
        case "fullAccess": return `${what}已授权`;
        case "notDetermined": return `${what}还没授权`;
        // 隐私与安全: macOS 27's name, and the start of 隐私与安全性 (macOS 13–26).
        case "denied": return `${what}被拒绝了（系统设置 → 隐私与安全 → ${what} 里打开「${app}」）`;
        case "writeOnly": return `${what}只有「仅添加」（系统设置 → 隐私与安全 → ${what} 里改成完全访问）`;
        case "restricted": return `${what}被这台 Mac 的管理策略限制了`;
        case "outdated": return `${what}：要先更新小程序`;
        default: return `${what}：${state || "读取中"}`;
      }
    }

    /**
     * What the 全天候秘书 row says. The states that need the owner at the Mac
     * come first (a prompt on screen, an outdated helper, a refusal): that is
     * what has to be done before walking away from it.
     */
    function assistantHint(status, name, on) {
      const base = "打开后，bot 能读 Mac「日历」里所有账户的日程（含备注），在专用日历里自己安排，还能设闹钟（紧急提醒，到点像闹钟一样响，不靠微信）。"
        + "闹钟要 macOS 26.2 和 iOS 26.2 或更新。排日程、定闹钟的规则写在 memory.md 的「## 全天候秘书」一节，可以直接改。"
        + "仅 macOS，关着时不占 token。打开时（或之后点「一键授权」）Mac 上会弹出「日历」和「提醒事项」两个授权"
        + "（macOS 早于 26.2 时只有「日历」），要在 Mac 前点「允许」";
      if (status === null) return base;
      if (status.unreachable === true) return unreachableText(status);
      if (status.mac === false) return "只支持 macOS";
      if (!on) return name ? base : `先填专用日历的名字，再打开开关。${base}`;
      if (!name) return "先在上面填专用日历的名字（闹钟清单第一次也按它起名），bot 才能排日程、定闹钟";
      if (status.others > 0) return "白名单里还有别人：大家共用这一个对话，日历和闹钟会被看到，所以这些工具不开放";
      const app = status.helper || "Clawbot-Calendar";
      if (status.preparing && status.built === false && !status.stale) {
        return `正在准备「${app}」（第一次要编译，约一分钟），之后 Mac 上会弹出授权窗口`;
      }
      if (status.prompting) {
        const names = { calendar: "「日历」", reminders: "「提醒事项」" };
        const which = (status.waitingFor || []).map((k) => names[k]).join("、");
        return `等你在 Mac 上点「允许」：屏幕上有「${app}」的${which || ""}授权窗口（可能被别的窗口挡住）`;
      }
      if (status.preparing) return `正在准备「${app}」…`;
      if (status.error && status.authorization !== "fullAccess") return `还没就绪：${status.error}`;
      if (status.built === false && !status.stale) return `「${app}」还没编译：点「一键授权」`;
      const unsupported = status.alarms === "unsupported";
      const lines = [];
      if (status.updateError) lines.push(`小程序更新没成功（旧版照常能用）：${status.updateError}`);
      else if (status.outdated) {
        // Protocol 1 has no alarms at all; before 4 there are no calendar invitations.
        const p = status.protocol ?? 1;
        lines.push(`${p < 2 ? "小程序要更新才能用闹钟" : p < 4 ? "小程序要更新才能看参与者、发日历邀请" : "小程序有更新"}：到 Mac 前点「一键授权」`
          + "（更新后「日历」「提醒事项」都要在 Mac 上再点一次「允许」，不在 Mac 前就先别点，日历会停到点了「允许」为止）");
      }
      lines.push(unsupported
        ? `${grant(status.authorization, "日历", app)}；这台 Mac 的系统没有紧急提醒（要 macOS 26.2 或更新），闹钟用不了`
        : `${grant(status.authorization, "日历", app)}；${grant(status.reminders, "提醒事项", app)}`);
      if (status.authorization === "fullAccess") {
        lines.push(status.dedicated && status.dedicated.name === name
          ? `专用日历「${name}」在「${status.dedicated.account || "本机"}」，能看到 ${status.calendars ?? "?"} 个日历`
          : `专用日历「${name}」第一次用到时创建（优先建在 iCloud）`);
      }
      if (status.reminders === "fullAccess" && !unsupported) {
        lines.push(status.alarmList
          ? `闹钟清单「${status.alarmList.name}」在「${status.alarmList.account || "iCloud"}」（改了名字也继续用它）`
          : `闹钟清单「${name} 闹钟」第一次设闹钟时创建`);
      }
      if (status.secretaryOn === false) {
        lines.push("排日程的规则没开（配置里 secretary 是关的）：日历和闹钟照常能用；要那套规则，就把开关关掉再打开一次"
          + (status.outdated ? "（在 Mac 前做：重新打开会顺便更新小程序、弹出授权）" : ""));
      } else if (status.secretary === false) {
        lines.push("memory.md 里没找到「## 全天候秘书」一节：关掉再打开一次就会放回去");
      }
      const undecided = status.authorization === "notDetermined" || (!unsupported && status.reminders === "notDetermined");
      // Alarms need protocol 3; a helper from before invitations (3) still rings them.
      const ready = status.authorization === "fullAccess" && (status.protocol ?? 1) >= 3
        && (unsupported || status.reminders === "fullAccess");
      if (ready && !unsupported) {
        lines.push("闹钟只在「查找」里作为“我的位置”的那台设备上像闹钟一样响（一般是 iPhone）；iPhone 上还要先在「提醒事项」里"
          + "手动把一条提醒设成「紧急」一次、允许弹出的授权，闹钟才会响（之后在「设置 → App → 提醒事项」的「闹钟」里能看到它）。点「测试闹钟」试响一次");
      } else if (undecided) {
        lines.push("缺的授权到 Mac 前点「一键授权」补上；都允许之后点「测试闹钟」试响一次");
      }
      return lines.join("。");
    }

    /** What 一键授权 answered it is doing (the route's plan). */
    function authorizeText(d) {
      const p = (d && d.plan) || {};
      const names = { calendar: "「日历」", reminders: "「提醒事项」" };
      const list = (keys) => (keys || []).map((k) => names[k] || k).join("、");
      const parts = [];
      if (p.build === "first") parts.push("先编译小程序（第一次要一两分钟）");
      if (p.build === "update") parts.push("先更新小程序（更新后两个授权都要重新点）");
      if ((p.ask || []).length > 0) {
        parts.push(`Mac 屏幕上会弹出${list(p.ask)}的授权窗口（可能被别的窗口挡住），都点「允许」`);
      } else if (p.error) {
        parts.push(`小程序这次没有回应（${p.error}）：过一会儿再点一次「一键授权」`);
      }
      if ((p.denied || []).length > 0) {
        parts.push(`${list(p.denied)}之前被拒绝了，只能在 系统设置 → 隐私与安全 里打开「Clawbot-Calendar」`);
      }
      if (p.alarmsUnsupported) parts.push("这台 Mac 的系统没有紧急提醒，闹钟用不了（日历不受影响）");
      return parts.length > 0 ? parts.join("；") : "都已经授权了，不用再点";
    }

    /** Whether this page is open on the computer DSH runs on: the 电脑权限 buttons act on that computer. */
    function onThisComputer() {
      if (typeof location === "undefined" || location.protocol === "dsh-app:") return true;
      const host = location.hostname;
      return host === "localhost" || host === "[::1]" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
    }

    /**
     * How the card names what DSH's access is held against: 「终端」（Terminal）,
     * 「DSH小鲸鱼」（DSHWhale.app） — Finder lists a bundle by its file name, which
     * can differ from the app's own name — 「node」…, or null when it is not known.
     */
    function starterName(l) {
      if (!l || l.kind === "unknown") return null;
      if (l.kind !== "app") return `「${l.name}」`;
      const file = (l.file || "").replace(/\.app$/, "");
      const also = [];
      if (l.localName) also.push(l.name);
      if (file !== "" && file !== l.name && file !== l.localName) also.push(l.file);
      return `「${l.localName || l.name}」${also.length > 0 ? `（${also.join("，")}）` : ""}`;
    }

    /** The name Finder shows for it, for the 在访达中显示 button. */
    function finderName(l) {
      if (l.kind !== "app") return l.name;
      return l.localName || (l.file ? l.file.replace(/\.app$/, "") : l.name);
    }

    /**
     * The 电脑权限 row. On a Mac the bot's file access belongs to whatever started
     * DSH (or to DSH's own program), so the text names it; without Full Disk
     * Access every protected folder puts a dialog on the Mac's screen, and the bot
     * waits for someone to click. System Settings' words are quoted as they read
     * in Chinese (「完全磁盘访问权限」, 「以后」).
     */
    /**
     * Full Disk Access reaches a running process only once it starts again, so a DSH started
     * before the grant needs one restart — and the right one: DSH run by launchd is held against
     * DeepSeek Harness.app too, yet quitting the desktop app leaves it running as it was.
     */
    function restartHint(p) {
      const r = p.relaunch || { kind: "other" };
      const l = p.launcher || { kind: "unknown" };
      if (r.kind === "launchd") {
        return `DSH 是在开之前启动的，它自己的读文件工具要重启一次 DSH 才用得上（bot 跑的命令已经可以了）。`
          + `这个 DSH 是后台服务（launchd 的 ${r.label}），退出再打开 DSH 桌面版不会重启它：点下面「重启 DSH」，`
          + `网页会断开几秒，之后刷新这一页（也可以在终端运行 ${r.command}）`;
      }
      const how = r.kind === "desktop"
        ? "退出 DSH 桌面版（⌘Q）再打开"
        : l.kind === "app" && /小鲸鱼|Whale/i.test(`${l.name} ${l.file || ""}`)
          ? "在小鲸鱼的面板里点「重启服务」"
          : l.kind === "app" && l.dsh !== true
            ? `在${starterName(l) || "启动它的程序"}里停掉 DSH（Ctrl+C）再运行一次`
            : "停掉 DSH 再启动一次";
      return `DSH 是在开之前启动的，它自己的读文件工具要重启一次 DSH 才用得上（bot 跑的命令已经可以了）：${how}`;
    }

    function permissionHint(p, here) {
      if (p === null) return "读取中…";
      if (p.unreachable === true) return unreachableText(p);
      const away = here ? "" : "。下面的按钮在运行 DSH 的那台电脑上打开";
      if (p.platform === "win32") {
        const base = "Windows 不用单独授权：bot 能读你能读的所有文件，不会弹窗问";
        if (p.folderGuard !== "on") return base;
        // Windows Security has used both names over the years; English too, in case it renames them again.
        return `${base}。不过这台电脑开着「文件夹限制访问」（勒索软件防护，也叫「受控文件夹访问」，英文 Controlled folder access）：`
          + "bot 在文档、图片、视频、音乐这些受保护的文件夹（桌面通常也在内）里新建、修改文件会被拦（读不受影响），"
          + "Windows 安全中心会弹出「未经授权的更改被阻止」。"
          + `被拦的主要是两个程序：DSH 自己的读写工具算 ${p.program}，bot 跑的命令算 PowerShell（装了 PowerShell 7 是 pwsh.exe，否则是 powershell.exe）；`
          + "命令里再运行的其他程序也可能按它自己的名字被拦。"
          + "要放行，点「打开 Windows 安全中心」→「通过文件夹限制访问允许某个应用」→「添加允许的应用」→「最近阻止的应用」，把列出的这些加进去"
          + "（会弹出用户帐户控制，要管理员确认）；加好以后重启一次 DSH（桌面版退出再打开），DSH 自己的工具才放行。"
          // DSH's own program is node.exe under `dsh web`, the app itself under DSH Desktop.
          + `注意：放行 PowerShell 或 ${String(p.program || "node.exe").split(/[\\/]/).pop()}，等于让用它们运行的所有脚本都能改这些文件夹；`
          + `不想放行，就让 bot 把文件存到别处（「下载」默认不受保护）${away}`;
      }
      if (p.platform !== "darwin") return "这台电脑不用单独授权";
      const l = p.launcher || { kind: "unknown" };
      const who = starterName(l);
      const holder = l.kind === "program" && l.own ? ` DSH 自己的程序${who}` : `启动 DSH 的程序${who || ""}`;
      const unsigned = l.signing === "adhoc" || l.signing === "unsigned";
      const unstable = who !== null && unsigned ? `${who}没有正式签名：它每更新一次，macOS 就当它是新程序，要回这里再开一次` : null;
      if (p.fullDisk === "granted") {
        const lines = [`完全磁盘访问权限已开${who ? `（开给了${who}）` : ""}：bot 读下载、桌面、文稿、照片图库都不会再弹窗`];
        if (p.fullDiskHere === "denied") lines.push(restartHint(p));
        if (unstable) lines.push(unstable);
        return lines.join("。");
      }
      const lines = [p.fullDisk === "denied"
        ? `还没开「完全磁盘访问权限」：macOS 把 bot 读文件的授权算在${holder}头上。没开时 bot 每进一个受保护的文件夹`
          + "（下载、桌面、文稿、照片图库……），Mac 上都会弹窗，没人点「允许」它就一直卡着"
        : `查不出「完全磁盘访问权限」开没开（探测没有得到回答）${who ? `；要开就开给${holder}` : ""}`];
      const admin = "（要管理员确认一次：触控 ID 或登录密码）";
      if (l.kind === "app") {
        // "Quit & Reopen" on Terminal or DSH Desktop would take DSH down with it; the bot's
        // commands are new processes and have the access at once, so 以后 (Later) is enough.
        lines.push(`点「打开设置」，在列表里把它打开；列表里没有就点「+」添加，或者把访达里选中的它拖进去${admin}。`
          + "提示「…将无法完全访问磁盘，直至退出」时点「以后」（英文系统是 Later），不要点「退出并重新打开」。开好后这里会自动变成「已开」");
        if (!l.dsh) lines.push("注意：开了以后，在它里面运行的其他程序也都能读你的全部文件");
        if (unstable) lines.push(unstable);
      } else if (l.kind === "program") {
        // The card's own probe leaves it in the list, switched off — next to any other node of the same name.
        lines.push(`它是 ${l.path}${l.own ? "（macOS 没把它算在哪个 App 头上：DSH 由 launchd 直接运行，或者启动它的程序把授权交给了 DSH 自己，都是这样）" : ""}。`
          + `点「打开设置」：列表里多半已经有一个关着的「${l.name}」（同名的可能不止一个，要的是这个路径），把它打开；`
          + `没有就点「+」，按 ⌘⇧G 粘贴这个路径${admin}。`
          + (unsigned ? "它没有正式签名，每更新一次都要回来重新开" : "换了版本、路径变了要重新开"));
        lines.push(`注意：开了以后，不经过 App、直接用这个「${l.name}」运行的其他程序也都能读你的全部文件`);
      } else {
        lines.push(`没认出启动 DSH 的程序（${l.reason || "原因不明"}）：在终端里运行就给「终端」，用 DSH 桌面版就给「DeepSeek Harness」，`
          + `用小鲸鱼就给「DSH小鲸鱼」（DSHWhale.app）${p.own ? `，由 launchd 直接运行就给 DSH 自己的程序 ${p.own}` : ""}。点「打开设置」去开`);
      }
      return lines.join("。") + away;
    }

    function Switch(props) {
      return h(
        "button",
        {
          type: "button",
          role: "switch",
          "aria-checked": props.on === true,
          "aria-label": props.label,
          disabled: props.disabled === true,
          className: `${S.switch} ${props.on ? S.switchOn : ""}`,
          onClick: () => props.onChange(props.on !== true),
        },
        h("span", { className: S.knob }),
      );
    }

    function Card(props) {
      const state = props.useClawbot((snapshot) => snapshot);
      const [open, setOpen] = useState(false);
      const [restarting, setRestarting] = useState(false);
      const [failed, setFailed] = useState(false);
      const [catalogue, setCatalogue] = useState(null);
      const [bridge, setBridge] = useState(null);
      const [calendar, setCalendar] = useState(null);
      // What is typed in the calendar-name box; null = show the saved name.
      const [calName, setCalName] = useState(null);
      // The "打开 memory.md" button: null, "opening", "opened", or what went wrong.
      const [memoryOpen, setMemoryOpen] = useState(null);
      // 一键授权 / 测试闹钟: { busy, text, kind, at } while one runs and after it answered; cleared once stale.
      const [action, setAction] = useState(null);
      // Bumped to look at the calendar status again at once (after 一键授权).
      const [poke, setPoke] = useState(0);
      // The 电脑权限 row: what started DSH and whether it has Full Disk Access (macOS),
      // or Controlled folder access (Windows). null until the first answer.
      const [perm, setPerm] = useState(null);
      // 打开设置 / 在访达中显示: { busy, text, at } while one runs and for a while after.
      const [permAction, setPermAction] = useState(null);
      // Set at the click itself: two clicks before React re-renders would both still see permAction idle.
      const permPressing = useRef(false);
      // The switch, before the early return below: flipping it looks again at once
      // (the off state counts as settled, so the next look would be a minute away).
      const calendarOn = Boolean(state && state.value && state.value.macCalendar === true);

      // The model catalogue is a server fact, fetched the first time the card is
      // opened rather than on mount: it costs one resolveModelInfo per model, and
      // most visits to this page never expand this card.
      useEffect(() => {
        if (!open || catalogue !== null) return;
        let alive = true;
        fetch(MODELS_URL, { headers: { accept: "application/json" } })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
          .then((d) => { if (alive && d && d.ok) setCatalogue(d.providers || []); })
          .catch(() => { if (alive) setCatalogue([]); });
        return () => { alive = false; };
      }, [open, catalogue]);

      // Bridge status: cheap (no model round trips), and it answers a question
      // the settings schema cannot — whether Claude has actually called in.
      // Re-polled while the card is open so "刚刚" is true rather than stale.
      useEffect(() => {
        if (!open) return;
        let alive = true;
        const load = () => {
          getStatus(BRIDGE_URL)
            .then((d) => { if (alive) setBridge(d); })
            .catch((e) => { if (alive) setBridge(noAnswer(e)); });
        };
        load();
        const timer = setInterval(load, 5000);
        return () => { alive = false; clearInterval(timer); };
      }, [open]);

      // Calendar permission state. The server only asks the helper while the
      // switch is on, and caches the answer, so polling here launches nothing.
      useEffect(() => {
        if (!open) return;
        let alive = true;
        let timer = null;
        // Fast while the permission is still being decided, slow once it has
        // settled (or the switch is off): every look launches the helper app.
        const final = ["fullAccess", "denied", "restricted", "writeOnly"];
        const settled = (d) => d && (d.enabled !== true
          || (final.includes(d.authorization)
            && (final.includes(d.reminders) || d.reminders === "outdated" || d.alarms === "unsupported")
            && d.preparing !== true && d.prompting !== true));
        const next = (d) => { if (alive) timer = setTimeout(tick, settled(d) ? 60000 : 10000); };
        const tick = () => {
          getStatus(CALENDAR_URL)
            .then((d) => {
              if (!alive) return;
              setCalendar(d);
              // 一键授权's answer describes a round: once that round is over, the live hint says the rest.
              if (d.preparing !== true && d.prompting !== true) {
                setAction((a) => (a && !a.busy && a.kind === "authorize" && Date.now() - a.at > 3000 ? null : a));
              }
              next(d);
            })
            .catch((e) => { if (alive) { setCalendar(noAnswer(e)); next(null); } });
        };
        tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [open, poke, calendarOn]);

      // Full Disk Access is given in System Settings, outside this page. One look even
      // while the card is folded (the header says when it is missing); while open, a
      // look every few seconds until it is there, and whenever the window gets focus
      // back — so the row turns 已开 by itself once the owner has switched it on.
      useEffect(() => {
        let alive = true;
        let timer = null;
        // The pace an answer calls for: every few seconds while Full Disk Access is missing, else a minute.
        // A look that got nothing back (DSH restarting, a dropped connection) is tried again in a few
        // seconds, so the row does not say 状态读不到 for a minute after DSH is back; a refusal (403:
        // this page is not on DSH's computer) is an answer of its own and keeps the pace.
        let waiting = false;
        // Looks overlap (the timer and a focus); only an answer newer than the one shown counts.
        let asked = 0;
        let shown = 0;
        const next = (d, retry) => {
          if (!alive || !open) return;
          if (timer !== null) clearTimeout(timer);
          if (d !== null) waiting = d.platform === "darwin" && (d.fullDisk !== "granted" || d.fullDiskHere === "denied");
          timer = setTimeout(tick, retry ? 5000 : waiting ? 4000 : 60000);
        };
        const tick = () => {
          const n = ++asked;
          const fresh = () => {
            if (!alive || n <= shown) return false;
            shown = n;
            return true;
          };
          getStatus(PERMISSIONS_URL)
            .then((d) => {
              if (!fresh()) return;
              setPerm(d);
              // Done once it is there: what a button said is about the way there.
              if (d.platform === "darwin" && d.fullDisk === "granted" && d.fullDiskHere !== "denied") setPermAction((a) => (a && !a.busy ? null : a));
              next(d);
            })
            .catch((e) => {
              if (!fresh()) return;
              const lost = noAnswer(e);
              setPerm(lost);
              next(null, lost.status !== 403);
            });
        };
        tick();
        const onFocus = () => tick();
        if (typeof window !== "undefined") window.addEventListener("focus", onFocus);
        return () => {
          alive = false;
          if (timer !== null) clearTimeout(timer);
          if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
        };
      }, [open]);

      // Follow the saved name again once it changes (a save landed, or 重置).
      const savedName = state && state.value ? (state.value.macCalendarName || "") : "";
      useEffect(() => { setCalName(null); }, [savedName]);

      if (!state || state.available !== true) return null;

      const v = state.value || {};
      const user = state.user || {};
      const disabled = state.writable !== true;
      const set = props.set;
      const clear = props.clear;
      const isSet = (field) => Object.hasOwn(user, field);

      /** Commit a number, or clear the override when the box is emptied. */
      const num = (field, raw, scale) => {
        const text = String(raw).trim();
        if (text === "") return clear(field);
        const parsed = Number(text);
        if (Number.isFinite(parsed) && parsed >= 0) set(field, Math.round(parsed * (scale || 1)));
      };

      const providers = (catalogue || []).filter((p) => (p.models || []).length > 0);
      const provider = providers.find((p) => p.id === v.provider);
      const models = (provider && provider.models) || [];
      const model = models.find((m) => m.id === v.model);
      const efforts = (model && model.efforts) || [];
      // 派活 (dispatch_task, and the inbox's jobs) starts each task conversation on this model unless the
      // owner names another for that task; empty = the web UI's default model. One select over every
      // provider's models (a model id may hold a slash, so the value is the JSON pair).
      const taskPair = (p, m) => JSON.stringify([p, m]);
      const taskPicked = v.taskProvider && v.taskModel ? taskPair(v.taskProvider, v.taskModel) : "";
      const taskProviderRow = providers.find((p) => p.id === v.taskProvider);
      const taskModelRow = taskProviderRow ? (taskProviderRow.models || []).find((m) => m.id === v.taskModel) : undefined;
      const taskEfforts = (taskModelRow && taskModelRow.efforts) || [];

      const openMemory = async () => {
        if (memoryOpen === "opening") return;
        setMemoryOpen("opening");
        try {
          const res = await fetch(MEMORY_OPEN_URL, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          const d = await res.json().catch(() => null);
          if (res.ok && d && d.ok) {
            setMemoryOpen("opened");
            setTimeout(() => setMemoryOpen((now) => (now === "opened" ? null : now)), 3000);
          } else {
            setMemoryOpen((d && d.message) || `打不开（HTTP ${res.status}）`);
          }
        } catch {
          setMemoryOpen("打不开：路由读不到，DSH 可能需要重启");
        }
      };

      /** POST one of the 全天候秘书 buttons; the answer is shown under the row. */
      const press = async (url, running, done, kind) => {
        if (action !== null && action.busy) return;
        const at = Date.now();
        setAction({ busy: true, text: running, kind, at });
        try {
          const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          const d = await res.json().catch(() => null);
          setAction({ busy: false, text: res.ok && d && d.ok ? done(d) : ((d && d.message) || `没成功（HTTP ${res.status}）`), kind, at });
        } catch {
          setAction({ busy: false, text: "没成功：路由读不到，DSH 可能需要重启", kind, at });
        }
        // The test alarm's line is about the next few minutes only.
        if (kind === "test") setTimeout(() => setAction((a) => (a && a.at === at ? null : a)), 240000);
        setPoke((n) => n + 1);
      };
      const authorize = () => press(AUTHORIZE_URL, "正在看要做什么…", authorizeText, "authorize");
      const testAlarm = () => press(TEST_ALARM_URL, "正在设测试闹钟…",
        (d) => d.urgent === false
          ? `设上了（${d.at}），但没能设成紧急提醒，到点只会弹通知`
          : `已设：${d.at} 在「${d.list}」里响，看 iPhone 是不是像闹钟一样响（没响就看这条提醒的备注）`, "test");

      /** 打开设置 / 在访达中显示: the card's own JSON POST; the answer shows under the row for a while. */
      const pressPermission = async (url, done) => {
        if (permPressing.current) return;
        permPressing.current = true;
        const at = Date.now();
        setPermAction({ busy: true, text: "正在打开…", at });
        let text;
        try {
          const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          const d = await res.json().catch(() => null);
          text = res.ok && d && d.ok ? done : ((d && d.message) || `没打开（HTTP ${res.status}）`);
        } catch {
          text = "没打开：路由读不到，DSH 可能需要重启";
        } finally {
          permPressing.current = false;
        }
        setPermAction({ busy: false, text, at });
        setTimeout(() => setPermAction((a) => (a && a.at === at ? null : a)), 20000);
      };
      const permBusy = permAction !== null && permAction.busy;
      const starter = perm !== null && perm.platform === "darwin" ? starterName(perm.launcher) : null;
      const permButtons = [];
      if (perm !== null && perm.platform === "darwin" && perm.fullDisk !== "granted") {
        permButtons.push(h("button", {
          key: "settings", type: "button", className: S.button, disabled: permBusy,
          onClick: () => pressPermission(PERMISSIONS_SETTINGS_URL, "已打开「完全磁盘访问权限」那一页"),
        }, "打开设置"));
        if (starter !== null) {
          const short = finderName(perm.launcher);
          permButtons.push(h("button", {
            key: "reveal", type: "button", className: S.button, disabled: permBusy,
            onClick: () => pressPermission(PERMISSIONS_REVEAL_URL, `已在访达中选中「${short}」，把它拖进列表就行`),
          }, `在访达中显示「${short}」`));
        }
      }
      if (perm !== null && perm.platform === "darwin" && perm.fullDisk === "granted" && perm.fullDiskHere === "denied"
        && perm.relaunch && perm.relaunch.kind === "launchd") {
        permButtons.push(h("button", {
          key: "relaunch", type: "button", className: S.button, disabled: permBusy,
          onClick: () => pressPermission(PERMISSIONS_RELAUNCH_URL, "正在重启 DSH，几秒后刷新这一页"),
        }, "重启 DSH"));
      }
      if (perm !== null && perm.platform === "win32" && perm.folderGuard === "on") {
        permButtons.push(h("button", {
          key: "settings", type: "button", className: S.button, disabled: permBusy,
          onClick: () => pressPermission(PERMISSIONS_SETTINGS_URL, "已打开 Windows 安全中心的「勒索软件防护」"),
        }, "打开 Windows 安全中心"));
      }
      // Nothing to do on other computers (Windows without Controlled folder access, Linux): no row. Nor on a
      // page opened elsewhere when DSH's computer is not a Mac: a refusal cannot say whether Windows has
      // Controlled folder access on (it is off unless turned on), and the other rows already say where to look.
      const permRow = perm === null || perm.platform === "darwin" || (perm.platform === "win32" && perm.folderGuard === "on")
        || (perm.unreachable === true && (perm.hostPlatform === undefined || perm.hostPlatform === "darwin"));

      const restartNow = async () => {
        if (restarting) return;
        setRestarting(true);
        setFailed(false);
        try {
          const res = await fetch("/plugins/dsh-restart/restart", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } catch {
          setFailed(true);
          setRestarting(false);
        }
      };

      const select = (value, onChange, options, isDisabled) =>
        h(
          "select",
          {
            className: S.input,
            disabled: disabled || isDisabled === true,
            value,
            onChange: (e) => onChange(e.target.value),
          },
          options.map((opt) => h("option", { key: opt[0], value: opt[0] }, opt[1])),
        );

      // The calendar, alarm and rules rows need macOS; elsewhere only the 全天候秘书
      // row stays (it says so, and holds the 打开 memory.md button).
      const offMac = calendar !== null && calendar.mac === false;

      const fields = [
        // First, because it is what a new install trips over: on a Mac the bot's file
        // access is held against whatever started DSH, and until that has Full Disk
        // Access every protected folder brings up a dialog on the Mac's screen.
        // The words first, then the buttons: they are steps to read before pressing.
        // What a button answered shows only while there are buttons (nothing left to do, nothing to say).
        permRow ? Field({
          label: "电脑权限",
          control: h("div", null,
            h("p", { className: S.hint }, permissionHint(perm, onThisComputer())
              + (permButtons.length > 0 && permAction !== null && permAction.text ? `（${permAction.text}）` : "")),
            permButtons.length > 0 ? h("div", { className: S.actions }, permButtons) : null),
        }) : null,
        // Model next: it is the setting whose default surprises people, because
        // leaving it empty means the bot follows the deployment default — and the
        // web UI's model picker writes through to exactly that.
        Field({
          label: "模型服务商",
          hint: catalogue === null
            ? "读取模型清单…"
            : "留空 = 跟随全局默认（在网页里换模型时，bot 会跟着换）",
          overridden: isSet("provider"), disabled,
          onReset: () => { clear("provider"); clear("model"); clear("reasoningEffort"); },
          control: select(
            v.provider || "",
            (next) => {
              // A model belongs to its provider, so switching provider drops the
              // stale model and effort rather than leaving an impossible pair.
              clear("model");
              clear("reasoningEffort");
              if (next === "") clear("provider"); else set("provider", next);
            },
            [["", "跟随全局默认"]].concat(providers.map((p) => [p.id, `${p.name}（${p.id}）`])),
            catalogue === null,
          ),
        }),
        Field({
          label: "模型",
          hint: model === undefined
            ? "先选一个模型服务商"
            : model.takesImages ? "能直接看图" : "不能直接看图：收到图片时，先请识图工具描述给它",
          overridden: isSet("model"), disabled,
          onReset: () => { clear("model"); clear("reasoningEffort"); },
          control: select(
            v.model || "",
            (next) => {
              clear("reasoningEffort");
              if (next === "") clear("model"); else set("model", next);
            },
            [["", provider === undefined ? "跟随全局默认" : "选一个模型"]]
              .concat(models.map((m) => [m.id, m.name === m.id ? m.id : `${m.name}（${m.id}）`])),
            provider === undefined,
          ),
        }),
        Field({
          label: "思考等级",
          hint: model === undefined
            ? "先选模型"
            : efforts.length === 0
              ? "这个模型没有思考等级可选"
              : `留空 = 用该模型默认${model.defaultEffort ? `（${model.defaultEffort}）` : ""}`,
          overridden: isSet("reasoningEffort"), disabled,
          onReset: () => clear("reasoningEffort"),
          control: select(
            v.reasoningEffort || "",
            (next) => { if (next === "") clear("reasoningEffort"); else set("reasoningEffort", next); },
            [["", "用模型默认"]]
              .concat(efforts.map((e) => [e.id, e.name === e.id ? e.id : `${e.name}（${e.id}）`])),
            efforts.length === 0,
          ),
        }),
        Field({
          label: "派活默认模型",
          hint: catalogue === null
            ? "读取模型清单…"
            : "派活（还有收件箱的活）开新会话时用这个；派活时你说了别的模型，就用你说的那个。留空 = 网页的默认模型",
          overridden: isSet("taskProvider") || isSet("taskModel"), disabled,
          onReset: () => { clear("taskProvider"); clear("taskModel"); clear("taskEffort"); },
          control: h(
            "select",
            {
              className: S.input,
              disabled: disabled || catalogue === null,
              value: taskPicked,
              onChange: (e) => {
                // The depths belong to the model: a new model starts on its own default.
                clear("taskEffort");
                if (e.target.value === "") { clear("taskProvider"); clear("taskModel"); return; }
                const pair = JSON.parse(e.target.value);
                set("taskProvider", pair[0]);
                set("taskModel", pair[1]);
              },
            },
            h("option", { key: "default", value: "" }, "网页的默认模型"),
            taskPicked !== "" && taskModelRow === undefined
              ? h("option", { key: "unlisted", value: taskPicked }, `${v.taskProvider}/${v.taskModel}（不在模型清单里）`)
              : null,
            providers.map((p) => h(
              "optgroup",
              { key: p.id, label: `${p.name}（${p.id}）` },
              (p.models || []).map((m) => h("option", { key: m.id, value: taskPair(p.id, m.id) }, m.name === m.id ? m.id : `${m.name}（${m.id}）`)),
            )),
          ),
        }),
        Field({
          label: "派活思考等级",
          hint: taskModelRow === undefined
            ? "先选派活默认模型"
            : taskEfforts.length === 0
              ? "这个模型没有思考等级可选"
              : `留空 = 用该模型默认${taskModelRow.defaultEffort ? `（${taskModelRow.defaultEffort}）` : ""}`,
          overridden: isSet("taskEffort"), disabled,
          onReset: () => clear("taskEffort"),
          control: select(
            v.taskEffort || "",
            (next) => { if (next === "") clear("taskEffort"); else set("taskEffort", next); },
            [["", "用模型默认"]]
              .concat(v.taskEffort && !taskEfforts.some((e) => e.id === v.taskEffort) ? [[v.taskEffort, `${v.taskEffort}（不在这个模型的档位里）`]] : [])
              .concat(taskEfforts.map((e) => [e.id, e.name === e.id ? e.id : `${e.name}（${e.id}）`])),
            taskEfforts.length === 0 && !v.taskEffort,
          ),
        }),
        Field({
          label: "把图片直接给模型看",
          hint: "模型支持时最快。关掉会退回让它用视觉工具读路径，每张图多花约 40 秒",
          overridden: isSet("attachImages"), disabled,
          onReset: () => clear("attachImages"),
          inline: h(Switch, {
            on: v.attachImages !== false, disabled,
            label: "把图片直接给模型看",
            onChange: (next) => set("attachImages", next),
          }),
        }),
        Field({
          label: "语音没带文字时在本机转写",
          hint: "微信一般会把语音转成文字一起发来。哪次没带，就在这台电脑上转：先用 DSH 自带的「语音输入」（在左边「插件」里打开，各平台都能用），它没开时 Mac（macOS 26 及以上）用系统自带的听写。只用这台电脑上的识别，语音不出这台电脑；你在「语音输入」里自己选了云端识别的，照你的选：语音会上传到那边转文字，要花钱（记在你自己的账上）。关掉则这种语音只回一句「听不了」",
          overridden: isSet("voiceTranscribe"), disabled,
          onReset: () => clear("voiceTranscribe"),
          inline: h(Switch, {
            on: v.voiceTranscribe !== false, disabled,
            label: "语音没带文字时在本机转写",
            onChange: (next) => set("voiceTranscribe", next),
          }),
        }),
        Field({
          label: "空闲时整理对话",
          hint: "回复结束、安静 10 分钟后，上下文接近压缩阈值就趁空闲把旧对话整理成摘要。下一条消息来时不用再等压缩",
          overridden: isSet("idleCompaction"), disabled,
          onReset: () => clear("idleCompaction"),
          inline: h(Switch, {
            on: v.idleCompaction !== false, disabled,
            label: "空闲时整理对话",
            onChange: (next) => set("idleCompaction", next),
          }),
        }),
        Field({
          label: "空闲整理阈值",
          hint: "单位是万 token（模型算长度的单位，一个汉字大约一个）。上一次请求超过这个数，空闲时就整理。"
            + "留空 = DSH 自己压缩对话那条线的 85%。只管 bot，网页会话不受影响",
          overridden: isSet("idleCompactionTokens"), disabled,
          onReset: () => clear("idleCompactionTokens"),
          control: h("input", {
            type: "number", className: S.input, min: 1, step: 1, disabled,
            value: v.idleCompactionTokens === undefined ? "" : v.idleCompactionTokens / 10000,
            placeholder: "自动",
            onChange: (e) => num("idleCompactionTokens", e.target.value, 10000),
          }),
        }),
        Field({
          label: "把工作目录的说明文件交给 bot",
          hint: "AGENTS.md / CLAUDE.md。关掉则微信会话里不再自动塞这些文件（DSH 每次改动都会重发整份），需要时让 bot 自己去读",
          overridden: isSet("workspaceInstructions"), disabled,
          onReset: () => clear("workspaceInstructions"),
          inline: h(Switch, {
            on: v.workspaceInstructions !== false, disabled,
            label: "把工作目录的说明文件交给 bot",
            onChange: (next) => set("workspaceInstructions", next),
          }),
        }),
        Field({
          label: "允许回复里出现 emoji",
          hint: "关掉则剥掉 😊 这类符号。[捂脸] 这种方括号代码一律去掉，不受这个开关影响 —— 它们在微信里根本转换不出来",
          overridden: isSet("stripEmoji"), disabled,
          onReset: () => clear("stripEmoji"),
          inline: h(Switch, {
            on: v.stripEmoji === false, disabled,
            label: "允许回复里出现 emoji",
            onChange: (next) => set("stripEmoji", !next),
          }),
        }),
        Field({
          label: "图片长边上限", hint: "像素。相机原图几千万像素，必须缩",
          overridden: isSet("maxImageEdge"), disabled,
          onReset: () => clear("maxImageEdge"),
          control: h("input", {
            type: "number", className: S.input, min: 64, max: 8192, disabled,
            value: v.maxImageEdge === undefined ? "" : v.maxImageEdge,
            placeholder: "2048",
            onChange: (e) => num("maxImageEdge", e.target.value),
          }),
        }),
        Field({
          label: "JPEG 质量", hint: "10–100",
          overridden: isSet("imageQuality"), disabled,
          onReset: () => clear("imageQuality"),
          control: h("input", {
            type: "number", className: S.input, min: 10, max: 100, disabled,
            value: v.imageQuality === undefined ? "" : v.imageQuality,
            placeholder: "80",
            onChange: (e) => num("imageQuality", e.target.value),
          }),
        }),
        Field({
          label: "压缩阈值", hint: "MB。超过这个大小才压缩，以下的原样发",
          overridden: isSet("compressThresholdBytes"), disabled,
          onReset: () => clear("compressThresholdBytes"),
          control: h("input", {
            type: "number", className: S.input, min: 0, step: 0.5, disabled,
            value: v.compressThresholdBytes === undefined ? "" : v.compressThresholdBytes / MB,
            placeholder: "1",
            onChange: (e) => num("compressThresholdBytes", e.target.value, MB),
          }),
        }),
        Field({
          label: "发文件预告阈值",
          hint: "MB。超过这个大小才先发一条「正在发送」。0 = 每个文件都预告",
          overridden: isSet("noticeMinBytes"), disabled,
          onReset: () => clear("noticeMinBytes"),
          control: h("input", {
            type: "number", className: S.input, min: 0, step: 0.5, disabled,
            value: v.noticeMinBytes === undefined ? "" : v.noticeMinBytes / MB,
            placeholder: "2",
            onChange: (e) => num("noticeMinBytes", e.target.value, MB),
          }),
        }),
        Field({
          label: "审批等待超时", hint: "秒。默认 600（10 分钟），到点按拒绝处理；0 = 一直等",
          overridden: isSet("approvalTimeoutMs"), disabled,
          onReset: () => clear("approvalTimeoutMs"),
          control: h("input", {
            type: "number", className: S.input, min: 0, disabled,
            value: v.approvalTimeoutMs === undefined ? "" : v.approvalTimeoutMs / 1000,
            placeholder: "600", // the default: 10 minutes
            onChange: (e) => num("approvalTimeoutMs", e.target.value, 1000),
          }),
        }),
        Field({
          label: "日志级别", hint: "协议层日志的详细程度",
          overridden: isSet("logLevel"), disabled,
          onReset: () => clear("logLevel"),
          control: select(
            v.logLevel || "info",
            (next) => set("logLevel", next),
            ["debug", "info", "warn", "error"].map((lv) => [lv, lv]),
          ),
        }),
        Field({
          label: "允许给 bot 发消息的人",
          hint: "每行一个微信用户 id。留空 = 只有扫码登录的本人。白名单里的人和你共用同一个对话（模型看得到你之前的聊天）；他们那一轮只能聊天，要权限的事只问你",
          overridden: isSet("allowFrom"), disabled,
          onReset: () => clear("allowFrom"),
          control: h("textarea", {
            className: S.area, disabled,
            defaultValue: Array.isArray(v.allowFrom) ? v.allowFrom.join("\n") : "",
            placeholder: "留空即可",
            onBlur: (e) => {
              const ids = String(e.target.value).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
              if (ids.length === 0) clear("allowFrom"); else set("allowFrom", ids);
            },
          }),
        }),
        Field({
          label: "Claude Code 会话联动",
          hint: "默认开：这台电脑上有 Claude Code 时，bot 可以查看 Claude Code 会话、读取和转发消息，每次请求多带 3 个工具（约 1500 token）；"
            + "没装 Claude Code 就不带。关掉就一直不带。改动会重启微信监听",
          overridden: isSet("claudePeer"), disabled,
          onReset: () => clear("claudePeer"),
          inline: h(Switch, {
            label: "Claude Code 会话联动", on: v.claudePeer !== false, disabled,
            onChange: (next) => set("claudePeer", next),
          }),
        }),
        Field({
          label: "在后台打开 Claude 会话时",
          hint: "要转话的 Claude 会话没开着时，先在后台把它打开，再把话送进去。这里选打开时用什么审批模式。"
            + "默认沿用那个会话自己的；要人盯着批的几种（default、manual、plan）在后台没人批，"
            + "会改成「改文件直接过」，并在回复里说明",
          overridden: isSet("claudeResumePermissionMode"), disabled,
          onReset: () => clear("claudeResumePermissionMode"),
          control: select(
            v.claudeResumePermissionMode || "inherit",
            (next) => set("claudeResumePermissionMode", next),
            [
              ["inherit", "沿用该会话原本的权限（默认）"],
              ["acceptEdits", "改文件直接过，跑命令仍需批准"],
              ["bypassPermissions", "全部放行，不问（只给信得过的文件夹）"],
              ["auto", "自动模式（另一个模型把关，平常不问）"],
              ["dontAsk", "要问的一律拒绝（不打扰你）"],
              ["plan", "只出方案，不动手"],
              ["manual", "每步都要批准（后台等于不动手）"],
            ],
          ),
        }),
        Field({
          label: "让 Claude Code / Codex 连进来（MCP 桥）",
          hint: bridgeHint(bridge),
          overridden: isSet("mcpBridge"), disabled,
          onReset: () => clear("mcpBridge"),
          inline: h(Switch, {
            label: "让 Claude Code / Codex 连进来（MCP 桥）",
            on: v.mcpBridge !== false,
            disabled,
            // Always writes an explicit value, like the other switches on this
            // card: flipping back to the default still shows 已覆盖, and 重置 is
            // the one thing that clears it. Uniform beats clever here.
            onChange: (next) => set("mcpBridge", next),
          }),
        }),
        Field({
          label: "桌宠连接",
          hint: "让电脑上的桌宠 App 连上小bot：读聊天、收发消息（默认关）。左边的「微信 Bot」页是内置的，不用开它。",
          overridden: isSet("petBridge"), disabled,
          onReset: () => clear("petBridge"),
          // Hot: on, the pet apps' token is made; off, their requests get 403 and their open streams end.
          // Nothing else follows it (the 微信 Bot page and its ledger are built in), so the listener stays up.
          inline: h(Switch, {
            label: "桌宠连接", on: v.petBridge === true, disabled,
            onChange: (next) => set("petBridge", next),
          }),
        }),
        // Search by meaning is the user's own embeddings API. Nothing filled in
        // (the default): the chat pages search by words only; all three filled in: 按意思 appears.
        Field({
          label: "按意思搜（可选）",
          hint: "填一个嵌入接口，聊天记录的搜索就多一个「按意思」；不填就只有按字搜。"
            + "会把聊天的字发给这个接口（选 Gemini 时连照片的小图一起，按意思也能找照片）。"
            + "key 只写名字：DSH 里已经存着的那把（比如 设置 → 模型 里填过的），不写 key 本身。"
            + "用千问（阿里云百炼）：选 OpenAI 兼容，模型填 text-embedding-v4，地址填 https://dashscope.aliyuncs.com/compatible-mode/v1。",
          overridden: ["petSearchApi", "petSearchModel", "petSearchBaseURL", "petSearchKeyRef"].some(isSet), disabled,
          onReset: () => { clear("petSearchApi"); clear("petSearchModel"); clear("petSearchBaseURL"); clear("petSearchKeyRef"); },
          control: h("div", null,
            select(v.petSearchApi === "gemini" ? "gemini" : "openai", (value) => set("petSearchApi", value),
              [["openai", "OpenAI 兼容（/embeddings）"], ["gemini", "Gemini（batchEmbedContents，连照片）"]]),
            // Each box keeps a small label above it: once filled, the grey example text is gone.
            ...[
              ["petSearchModel", "模型", "例如 text-embedding-3-small 或 gemini-embedding-2"],
              ["petSearchBaseURL", "地址", "例如 https://api.openai.com/v1"],
              ["petSearchKeyRef", "key 的名字", "例如 OPENAI_API_KEY"],
            ].map(([name, title, placeholder]) => h("label", { key: name, style: { display: "block", marginTop: 6 } },
              h("span", { className: S.hint, style: { display: "block", marginBottom: 2 } }, title),
              h("input", {
                // Typed freely, saved on leaving the box; a reset or another writer remounts it with the new value.
                key: `${name}:${v[name] || ""}`, type: "text", className: S.input, disabled,
                defaultValue: v[name] || "", placeholder, spellCheck: false, autoComplete: "off",
                onBlur: (e) => {
                  const value = String(e.target.value).trim();
                  if (value === (v[name] || "").trim()) return;
                  if (value === "") clear(name); else set(name, value);
                },
              }))),
          ),
        }),
        // The inbox (inbox.ts). Other apps hand the bot jobs at /plugins/clawbot/inbox; every job
        // waits on the board until the round. Off by default: the route answers 403 and no token exists.
        Field({
          label: "收件箱",
          hint: "让别的 app 给 bot 投活：AlphainO 的评论里 @ 它，或者 Claude Code / Codex 通过上面的 MCP 桥投。"
            + "投进来的先上公告板（聊天页顶上），到点一轮交给 DSH 任务去做，结果写回评论或者发给你；"
            + "夜里 22 点到早上 8 点不发微信，早上第一轮补上。投递要用令牌：打开后，它在插件的状态文件夹里，文件名是 inbox-token。",
          overridden: ["inbox", "inboxName", "inboxVaults", "inboxEvery", "inboxParallel", "inboxPerRound"].some(isSet), disabled,
          onReset: () => { for (const f of ["inbox", "inboxName", "inboxVaults", "inboxEvery", "inboxParallel", "inboxPerRound"]) clear(f); },
          inline: h(Switch, {
            label: "收件箱", on: v.inbox === true, disabled,
            onChange: (next) => set("inbox", next),
          }),
          control: v.inbox !== true ? null : h("div", null,
            h("input", {
              // Typed freely, saved on leaving the box; a reset or another writer remounts it with the new value.
              key: `inboxName:${v.inboxName || ""}`, type: "text", className: S.input, disabled,
              defaultValue: v.inboxName || "", placeholder: "名字：评论里 @ 它用的名字，也是回复的署名（小写字母、数字和 -）",
              spellCheck: false, autoComplete: "off",
              onBlur: (e) => {
                const value = String(e.target.value).trim().toLowerCase();
                if (value === (v.inboxName || "").trim()) return;
                if (value === "") clear("inboxName"); else set("inboxName", value);
              },
            }),
            h("textarea", {
              key: `inboxVaults:${Array.isArray(v.inboxVaults) ? v.inboxVaults.join("|") : ""}`,
              className: S.area, disabled, style: { marginTop: 6 },
              defaultValue: Array.isArray(v.inboxVaults) ? v.inboxVaults.join("\n") : "",
              placeholder: "允许写回评论的 Obsidian 库，一行一个完整路径（不在这里的库，评论任务一律不收）",
              onBlur: (e) => {
                const folders = String(e.target.value).split("\n").map((x) => x.trim()).filter(Boolean);
                const before = Array.isArray(v.inboxVaults) ? v.inboxVaults.join("\n") : "";
                if (folders.join("\n") === before) return;
                if (folders.length === 0) clear("inboxVaults"); else set("inboxVaults", folders);
              },
            }),
            h("div", { style: { display: "flex", gap: 6, marginTop: 6 } },
              ...[
                ["inboxEvery", "每隔几分钟一轮（60）", 5, 1440],
                ["inboxParallel", "同时做几件（2）", 1, 5],
                ["inboxPerRound", "每轮最多几件（10）", 1, 50],
              ].map(([name, placeholder, min, max]) => h("input", {
                key: name, type: "number", className: S.input, min, max, step: 1, disabled, title: placeholder,
                value: v[name] === undefined || !isSet(name) ? "" : v[name], placeholder,
                onChange: (e) => num(name, e.target.value),
              })),
            ),
          ),
        }),
        Field({
          label: "全天候秘书",
          hint: assistantHint(calendar, (calName ?? v.macCalendarName ?? "").trim(), v.macCalendar === true)
            + (action !== null && action.text ? `（${action.text}）` : "")
            + (memoryOpen !== null && memoryOpen !== "opening" && memoryOpen !== "opened" ? `（${memoryOpen}）` : ""),
          overridden: isSet("macCalendar") || isSet("macCalendarName") || isSet("secretary"), disabled,
          onReset: () => { clear("macCalendar"); clear("macCalendarName"); clear("secretary"); setCalName(null); },
          inline: h(Switch, {
            label: "全天候秘书",
            on: v.macCalendar === true,
            // Turning it on needs a name first (the one being typed counts);
            // turning it off never does. Calendar, alarms and rules are one
            // feature: the switch sets both fields.
            disabled: disabled || (v.macCalendar !== true
              && (!(calName ?? v.macCalendarName ?? "").trim() || (calendar !== null && calendar.mac === false))),
            onChange: (next) => {
              const typed = (calName ?? v.macCalendarName ?? "").trim();
              if (next && typed !== (v.macCalendarName || "").trim()) set("macCalendarName", typed);
              set("macCalendar", next);
              set("secretary", next);
            },
          }),
          control: h("div", null,
            h("input", {
              type: "text", className: S.input, disabled,
              value: calName ?? (v.macCalendarName || ""),
              placeholder: "专用日历的名字（闹钟清单第一次也用它），例如 规划",
              maxLength: 60,
              onChange: (e) => setCalName(String(e.target.value)),
              onBlur: (e) => {
                const name = String(e.target.value).trim();
                if (name === (v.macCalendarName || "").trim()) return;
                if (name === "") clear("macCalendarName"); else set("macCalendarName", name);
              },
            }),
            h("div", { className: S.actions },
              h("button", {
                type: "button", className: S.button,
                disabled: disabled || v.macCalendar !== true || (action !== null && action.busy),
                onClick: authorize,
              }, "一键授权"),
              h("button", {
                type: "button", className: S.button,
                disabled: disabled || v.macCalendar !== true || (action !== null && action.busy)
                  || !(calendar && calendar.reminders === "fullAccess" && (calendar.protocol ?? 1) >= 3 && calendar.alarms !== "unsupported"),
                onClick: testAlarm,
              }, "测试闹钟"),
              h("button", {
                type: "button", className: S.button, disabled: disabled || memoryOpen === "opening", onClick: openMemory,
              }, memoryOpen === "opened" ? (offMac ? "已在电脑上打开" : "已在 Mac 上打开") : "打开 memory.md"),
            )),
        }),
        offMac ? null : Field({
          label: "日历提醒",
          hint: "bot 往日历里加日程时，默认带一个提前这么多分钟的日历提醒（手机上也会响）。"
            + "和 bot 的微信提醒重复没关系；全天日程不加；你在微信里说了要提前多久，就按你说的",
          overridden: isSet("macCalendarAlert") || isSet("macCalendarAlertMinutes"), disabled,
          onReset: () => { clear("macCalendarAlert"); clear("macCalendarAlertMinutes"); },
          inline: h(Switch, {
            label: "日历提醒", on: v.macCalendarAlert !== false, disabled,
            onChange: (next) => set("macCalendarAlert", next),
          }),
          control: h("input", {
            type: "number", className: S.input, min: 0, max: 10080, disabled: disabled || v.macCalendarAlert === false,
            value: v.macCalendarAlertMinutes === undefined ? "" : v.macCalendarAlertMinutes,
            placeholder: "提前几分钟，默认 10",
            onChange: (e) => num("macCalendarAlertMinutes", e.target.value),
          }),
        }),
        offMac ? null : Field({
          label: "改别的日历前先问我",
          hint: "bot 往专用日历以外的日历里加、改、删日程前，先在微信里问你、回「好」才动。"
            + "关掉就直接改（只读和订阅的日历本来就改不了）；会通知其他参与者的改动和发邀请仍会先问，要回「同意」才算",
          overridden: isSet("macCalendarAsk"), disabled,
          onReset: () => clear("macCalendarAsk"),
          inline: h(Switch, {
            label: "改别的日历前先问我", on: v.macCalendarAsk !== false, disabled,
            onChange: (next) => set("macCalendarAsk", next),
          }),
        }),
        Field({
          label: "Codex 会话联动",
          hint: "默认关。打开后 bot 可以选择 Codex 项目和会话、转发微信消息、查询进度，但每次请求要多带 5 个工具（约 1000 token）。"
            + "改动会重启微信监听。怎么连 Codex、Codex 程序在哪，在 DSH 的设置文件 cordis.patch.yml 里改",
          overridden: isSet("codexPeer"), disabled,
          onReset: () => clear("codexPeer"),
          inline: h(Switch, {
            label: "Codex 会话联动", on: v.codexPeer === true, disabled,
            onChange: (next) => set("codexPeer", next),
          }),
        }),
      ];

      return h(
        "li",
        { className: `${S.card} ${open ? S.cardOpen : ""}` },
        h(
          "button",
          {
            type: "button", className: S.header,
            "aria-expanded": open, onClick: () => setOpen(!open),
          },
          h(
            "span",
            { className: S.headText },
            h("span", { className: S.name }, "微信 Bot"),
            h("span", { className: S.description },
              "模型、图片、白名单、全天候秘书（日历和闹钟）。大多改完立刻生效，微信连接不中断"),
            // Shown folded: the one thing a new install has to do on the Mac itself (open, the row says it).
            !open && perm !== null && perm.platform === "darwin" && perm.fullDisk === "denied"
              ? h("span", { className: S.attention }, "还差一项电脑权限：完全磁盘访问权限（展开看怎么开）")
              : null,
          ),
          h(
            "svg",
            {
              className: `${S.chevron} ${open ? S.chevronOpen : ""}`,
              width: 14, height: 14, viewBox: "0 0 14 14", "aria-hidden": true,
            },
            h("path", {
              d: "M3 5l4 4 4-4", fill: "none", stroke: "currentColor",
              strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round",
            }),
          ),
        ),
        open
          ? h(
              "div",
              { className: S.body },
              fields,
              h(
                "div",
                { className: S.footer },
                h("p", { className: S.note },
                  disabled
                    ? "设置文件不可写，这里只能查看。"
                    : "会话 id、自动监听、iLink 地址这几项不在这里改：它们在 DSH 的设置文件 cordis.patch.yml 里，改完要重启。"
                      + (IN_DESKTOP_APP ? "要重启就退出 DSH 桌面版再打开。" : "")),
                failed ? h("span", { className: S.failed }, "重启没成功") : null,
                // The button asks the dsh-restart plugin, which serves `dsh web` only:
                // DSH Desktop restarts its own host by quitting and reopening the app.
                IN_DESKTOP_APP ? null : h("button",
                  { type: "button", className: S.button, disabled: restarting, onClick: restartNow },
                  restarting ? "重启中…" : "重启 DSH"),
              ),
            )
          : null,
      );
    }

    // ------------------------------------------------------------------
    // The row in the left column: 「微信 Bot」 beside 插件 / 自动化任务
    // ------------------------------------------------------------------

    /**
     * Id of this plugin's row in the left column's panel list (`sidebar.panellist`)
     * and key of its page in the main area (`main`). The host shows the page whose
     * key equals the selected row's id, and `layout.selectPanel` throws for a row
     * that has no page, so the two are always registered together.
     */
    const PANEL_ID = "wechat-clawbot";
    /** `sessionId` in src/config.ts: the conversation every WeChat message goes to unless the profile says otherwise. */
    const DEFAULT_SESSION_ID = "wechat-main";

    /** The row's glyph: a speech bubble in the host's outline style (currentColor, 16-unit box). */
    function PanelIcon({ size }) {
      const px = typeof size === "number" ? size : 16;
      return h("svg", { width: px, height: px, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
        h("path", {
          d: "M3.75 2.75h8.5A1.75 1.75 0 0 1 14 4.5v5a1.75 1.75 0 0 1-1.75 1.75H8.4L5.25 13.9v-2.65h-1.5A1.75 1.75 0 0 1 2 9.5v-5a1.75 1.75 0 0 1 1.75-1.75Z",
          stroke: "currentColor", strokeWidth: 1.3, strokeLinejoin: "round",
        }),
        h("circle", { cx: 6, cy: 7, r: 0.8, fill: "currentColor" }),
        h("circle", { cx: 10, cy: 7, r: 0.8, fill: "currentColor" }),
      );
    }

    /** What the page says when it could not open the conversation. */
    const PAGE_TEXT = {
      opening: "正在打开微信会话…",
      missing: "还没有微信会话。先在「插件」里给 wechat-clawbot 绑定微信，再从微信给 bot 发一条消息，会话就有了。",
      archived: "微信会话被归档了。在左边工作区的归档里把它恢复，再点这里。",
      failed: "这一版 DSH 里打不开会话。请在左边的会话列表里找微信会话。",
    };

    /**
     * 纯聊天 (the chat with the bot as on WeChat and the desktop pet, chat-route.ts) or
     * 完整会话 (the DSH conversation with its tool calls). The row always opens 纯聊天:
     * nothing is remembered between visits.
     */
    /** Fired by the conversation header's 纯聊天, for a page that stayed mounted in the other view. */
    const VIEW_EVENT = "wechat-clawbot-view";
    /**
     * 纯聊天 was on screen when this tab went away (a reload, a DSH restart): the host then reopens the
     * WeChat conversation, and its header switch turns back to 纯聊天 once (else it seemed to
     * jump to 完整会话 on its own). Per tab and only until the tab closes; the row still always opens 纯聊天.
     */
    const RELOAD_KEY = "wechat-clawbot:chat-on-reload";
    const remember = (on) => { try { if (on) sessionStorage.setItem(RELOAD_KEY, "1"); else sessionStorage.removeItem(RELOAD_KEY); } catch { /* no storage */ } };
    const remembered = () => { try { return sessionStorage.getItem(RELOAD_KEY) === "1"; } catch { return false; } };
    let reloadChecked = false;

    /** Read a host observable without letting a missing or changed service throw into a render. */
    function peek(source, pick, fallback) {
      try { return pick(source.getSnapshot()); } catch { return fallback; }
    }
    function watch(source, listener) {
      try { return source.subscribe(listener) || (() => {}); } catch { return () => {}; }
    }

    /**
     * The 纯聊天 / 完整会话 switch. The same control sits in the same place in both
     * views: right after the conversation's title, before the host's own header
     * buttons, so switching does not move it.
     */
    function ViewSwitch({ view, onChat, onSession }) {
      return h("div", { className: S.viewSwitch, role: "tablist", "aria-label": "微信 Bot 的视图" },
        h("button", {
          type: "button", role: "tab", "aria-selected": view === "chat", className: view === "chat" ? S.viewOn : S.viewOff,
          onClick: view === "chat" ? undefined : onChat, title: "只看聊天，像微信和桌宠上那样",
        }, "纯聊天"),
        h("button", {
          type: "button", role: "tab", "aria-selected": view === "session", className: view === "session" ? S.viewOn : S.viewOff,
          onClick: view === "session" ? undefined : onSession, title: "DSH 里的完整会话，带工具调用",
        }, "完整会话"),
      );
    }

    /**
     * 正在思考…, next to the switch, while the bot works on a turn it answers (a WeChat message or one
     * typed here; a reminder's quiet 任务 turn shows nothing): the chat's own ••• sits at the bottom of
     * the list and is out of sight when you have scrolled up. The page passes the bot's status out as
     * clawbot:status.
     */
    function BotStatus({ frameRef }) {
      const [thinking, setThinking] = useState(false);
      useEffect(() => {
        const frame = frameRef.current;
        if (!frame) return undefined;
        const follow = (event) => setThinking(!!(event && event.detail && event.detail.thinking === true));
        // The page reloaded: until it says otherwise, nothing is known.
        const reset = () => setThinking(false);
        frame.addEventListener("clawbot:status", follow);
        frame.addEventListener("load", reset);
        return () => { frame.removeEventListener("clawbot:status", follow); frame.removeEventListener("load", reset); };
      }, []);
      if (!thinking) return null;
      return h("span", { className: S.botBusy, role: "status" }, h("span", { className: S.botBusyDot, "aria-hidden": "true" }), "正在思考…");
    }

    /** How ⌘F is written here: nothing on a touch screen, ⌘F on a Mac, Ctrl+F elsewhere. */
    function findHint() {
      try { if (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) return ""; } catch { /* no media queries */ }
      return /Mac/.test(navigator.platform || "") ? "（⌘F）" : "（Ctrl+F）";
    }

    /**
     * The search over the chat, in the bar (the row it had at
     * the top of the chat was wasted space). The field is the bar's; the results
     * stay in the chat page, which the field drives through the page's
     * window.clawbotSearchHost (input / submit / mode / close / reopen). Searching
     * by words runs as you type, by meaning on Enter, as in the page. 按意思 is
     * offered only when the owner set up an embeddings API (the page hears it in
     * the event stream's hello and passes it out as clawbot:semantic). ⌘F, in the
     * page or anywhere on this page while the chat shows, comes here. On a narrow
     * bar the field folds into a magnifier that opens over the whole bar.
     */
    function BotSearch({ frameRef, barRef }) {
      const [q, setQ] = useState("");
      const [mode, setMode] = useState("keyword");
      const [open, setOpen] = useState(false);
      const [semantic, setSemantic] = useState(false);
      const inputRef = useRef(null);
      const composing = useRef(false);
      const latest = useRef({ q: "", mode: "keyword" });
      latest.current = { q, mode };
      const hint = findHint();
      const call = (fn, ...args) => {
        try {
          const page = frameRef.current && frameRef.current.contentWindow;
          const api = page && page.clawbotSearchHost;
          if (api && typeof api[fn] === "function") api[fn](...args);
        } catch { /* the page is (re)loading */ }
      };
      const focusField = () => {
        setOpen(true);
        setTimeout(() => { const input = inputRef.current; if (input) { input.focus(); input.select(); } }, 0);
      };
      const clear = () => {
        setQ("");
        setOpen(false);
        call("close");
      };
      useEffect(() => {
        const frame = frameRef.current;
        // ⌘F with the focus on this page (the bar, the sidebar): only while the chat is on screen.
        const onKey = (event) => {
          if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || (event.key !== "f" && event.key !== "F")) return;
          const bar = barRef.current;
          if (!bar || !bar.isConnected || bar.getClientRects().length === 0) return;
          event.preventDefault();
          event.stopPropagation();
          focusField();
        };
        // 按意思 set up or not (the page says so on every connect): without it, search by words only.
        const follow = (on) => {
          setSemantic(on);
          if (!on) setMode("keyword");
        };
        const onSemantic = (event) => follow(!!event && event.detail === true);
        // The page reloaded: it lost the search, so give it the field's words again.
        const onLoad = () => {
          try { const known = frame.contentWindow && frame.contentWindow.clawbotSemantic; if (typeof known === "boolean") follow(known); } catch { /* not ours */ }
          const { q: words, mode: how } = latest.current;
          if (words.trim() !== "") call("input", words, how);
        };
        window.addEventListener("keydown", onKey, true);
        if (frame) {
          frame.addEventListener("clawbot:find", focusField);
          frame.addEventListener("clawbot:semantic", onSemantic);
          frame.addEventListener("load", onLoad);
        }
        return () => {
          window.removeEventListener("keydown", onKey, true);
          if (frame) {
            frame.removeEventListener("clawbot:find", focusField);
            frame.removeEventListener("clawbot:semantic", onSemantic);
            frame.removeEventListener("load", onLoad);
          }
        };
      }, []);
      const pick = (next) => {
        if (next === mode) return;
        setMode(next);
        call("mode", next, q);
      };
      // Keep the focus in the field when a mode is picked (a narrow bar would fold under the pointer).
      const keepFocus = (event) => event.preventDefault();
      const modes = h("div", { className: `${S.viewSwitch} ${S.botModes}`, role: "group", "aria-label": "怎么搜" },
        h("button", {
          type: "button", className: mode === "keyword" ? S.viewOn : S.viewOff, "aria-pressed": mode === "keyword",
          onMouseDown: keepFocus, onClick: () => pick("keyword"), title: "找含有这些字的消息",
        }, "按字"),
        h("button", {
          type: "button", className: mode === "semantic" ? S.viewOn : S.viewOff, "aria-pressed": mode === "semantic",
          onMouseDown: keepFocus, onClick: () => pick("semantic"), title: "找意思相近的消息，按回车开始",
        }, "按意思"),
      );
      return h("div", { className: open ? `${S.botSearch} ${S.botSearchOpen}` : S.botSearch, role: "search" },
        h("button", { type: "button", className: S.botFind, onClick: focusField, title: `搜索聊天记录${hint}`, "aria-label": "搜索聊天记录" },
          h("svg", { viewBox: "0 0 14 14", fill: "none", stroke: "currentColor", strokeWidth: 1.6, "aria-hidden": "true" },
            h("circle", { cx: 6, cy: 6, r: 4.4 }), h("path", { d: "M9.4 9.4L13 13", strokeLinecap: "round" }))),
        h("div", { className: S.botField },
          h("svg", { viewBox: "0 0 12 12", fill: "none", stroke: "currentColor", strokeWidth: 1.6, "aria-hidden": "true" },
            h("circle", { cx: 5, cy: 5, r: 3.8 }), h("path", { d: "M8 8l3 3", strokeLinecap: "round" })),
          h("input", {
            ref: inputRef, type: "text", value: q, autoComplete: "off", spellCheck: false, enterKeyHint: "search",
            "aria-label": "搜索聊天记录",
            placeholder: mode === "semantic" ? `说说想找什么，按回车${hint}` : `搜索聊天记录${hint}`,
            onChange: (event) => {
              const words = event.target.value;
              setQ(words);
              if (!composing.current) call("input", words, mode);
            },
            onCompositionStart: () => { composing.current = true; },
            onCompositionEnd: (event) => { composing.current = false; call("input", event.target.value, mode); },
            onKeyDown: (event) => {
              if (event.key === "Enter") {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                call("submit", q, mode);
              } else if (event.key === "Escape") {
                event.preventDefault();
                clear();
                event.currentTarget.blur();
              }
            },
            onFocus: () => call("reopen"),
            onBlur: () => { if (latest.current.q === "") setOpen(false); },
          }),
          q === "" ? null : h("button", {
            type: "button", className: S.botClear, onMouseDown: keepFocus, title: "清空（Esc）", "aria-label": "清空搜索",
            onClick: () => { setQ(""); call("close"); const input = inputRef.current; if (input) input.focus(); },
          }, "×"),
        ),
        semantic ? modes : null,
        h("button", { type: "button", className: S.botCancel, onMouseDown: keepFocus, onClick: clear }, "取消"),
      );
    }

    /**
     * The page behind the row. 纯聊天 shows the chat in a frame under a bar laid out
     * like the conversation's own header (its title, then the switch); 完整会话 is a
     * doorway that opens the WeChat conversation as soon as the session list knows
     * it, staying on screen only when it could not.
     */
    function BotPage({ openBot, openPlugins, chatUrl, botTitle, panels }) {
      const [view, setView] = useState("chat");
      const frameRef = useRef(null);
      const barRef = useRef(null);
      const [state, setState] = useState("opening");
      const [round, setRound] = useState(0);
      const [title, setTitle] = useState(() => peek(botTitle, (t) => t, "微信 Bot"));
      useEffect(() => watch(botTitle, () => setTitle(peek(botTitle, (t) => t, "微信 Bot"))), [botTitle]);
      useEffect(() => {
        const follow = (event) => { if (event && (event.detail === "chat" || event.detail === "session")) setView(event.detail); };
        window.addEventListener(VIEW_EVENT, follow);
        return () => window.removeEventListener(VIEW_EVENT, follow);
      }, []);
      // Coming back to the row (a page the host kept mounted): 纯聊天 again.
      useEffect(() => {
        if (!panels) return undefined;
        let last = peek(panels, (p) => p.activePanelId, null);
        return watch(panels, () => {
          const now = peek(panels, (p) => p.activePanelId, null);
          if (now === PANEL_ID && last !== PANEL_ID) { setView("chat"); setState("opening"); }
          if (now !== PANEL_ID && last === PANEL_ID) remember(false);      // left for another page
          last = now;
        });
      }, [panels]);
      useEffect(() => {
        if (view !== "session") return undefined;
        let stopped = false;
        let timer;
        // The session list may still be loading when the page mounts: look again for a few seconds.
        const attempt = (left) => {
          if (stopped) return;
          const result = openBot();
          if (result === "opened") return;
          if (result === "loading" && left > 0) { timer = setTimeout(() => attempt(left - 1), 200); return; }
          setState(result === "loading" ? "failed" : result);
        };
        attempt(25);
        return () => { stopped = true; clearTimeout(timer); };
      }, [view, round]);
      const toChat = () => setView("chat");
      const toSession = () => { setState("opening"); setView("session"); setRound((n) => n + 1); };
      // 纯聊天 on screen → back to it after a reload; anything else forgets it.
      useEffect(() => { remember(view === "chat"); }, [view]);
      useEffect(() => () => remember(false), []);
      const bar = h("div", { className: S.botBar, ref: barRef },
        h("div", { className: S.botTitle, title }, title),
        h(ViewSwitch, { view, onChat: toChat, onSession: toSession }),
        view === "chat" ? h(BotStatus, { frameRef }) : null,
        view === "chat" ? h(BotSearch, { frameRef, barRef }) : null,
      );
      if (view === "chat") {
        return h("div", { className: S.botPage },
          bar,
          // data-host-search: the page leaves its search row to the field in this bar.
          h("iframe", { ref: frameRef, className: S.botFrame, src: chatUrl(), title: "和 bot 的聊天", "data-host-search": "1" }),
        );
      }
      return h("div", { className: S.botPage },
        bar,
        h("div", { className: S.page },
          h("div", { className: S.pageText }, PAGE_TEXT[state] || PAGE_TEXT.failed),
          state === "opening" ? null : h("div", { className: S.actions },
            h("button", {
              type: "button", className: S.button,
              onClick: () => { setState("opening"); setRound((n) => n + 1); },
            }, "再试一次"),
            state === "missing"
              ? h("button", { type: "button", className: S.button, onClick: openPlugins }, "打开插件页")
              : null,
          ),
        ),
      );
    }

    /**
     * The switch in the WeChat conversation's own header, 完整会话 selected: the
     * way back to 纯聊天. The host renders it in every conversation's header with
     * that conversation's id; it shows in the bot's only.
     */
    function HeaderSwitch({ sessionId, isBot, openChat }) {
      const bot = isBot(sessionId);
      // The first WeChat conversation shown after the tab loaded, with 纯聊天 remembered: back to it.
      useEffect(() => {
        if (!bot || reloadChecked) return;
        reloadChecked = true;
        if (remembered()) openChat();
      }, [bot]);
      if (!bot) return null;
      return h(ViewSwitch, { view: "session", onChat: openChat, onSession: () => {} });
    }

    const name = "wechat-clawbot-client";
    const inject = ["slots", "configForms"];

    function apply(ctx) {
      ensureStyles();
      const scope = ctx.configForms.get(NAMESPACE);
      const project = () => {
        const snap = scope.getSnapshot();
        return {
          available: snap.status === "ready",
          writable: snap.writable,
          value: snap.value || {},
          // The user layer distinguishes "you set this" from "inherited from the
          // profile" — the 已覆盖 badge and per-field 重置 both read it, same as
          // the built-in cards.
          user: snap.user || {},
        };
      };
      const store = runtime.createSnapshotStore(project());
      ctx.effect(() => scope.subscribe(() => {
        store.set(project());
      }), "clawbot: settings form subscription");

      // Only while the Host serves the entry's form — i.e. the server half is
      // up and declared its volatile fields — and withdrawn if it stops.
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () =>
        ctx.slots.inject("plugins.bundle.config", () =>
          ctx.slots.register(
            {
              name: "plugins.bundle.config",
              // Keyed slot: omitting `key` throws, and one throw here takes the
              // entire page down (no isolation in the client plugin tree).
              key: PACKAGE,
              id: NAMESPACE,
              order: 50,
              inject: () => ({
                hooks: { clawbot: store },
                set: (field, value) => scope.set(field, value),
                clear: (field) => scope.unset(field),
              }),
            },
            Card,
          ),
        ),
      ), "clawbot: plugins page card");

      // The row in the left column and its page. Everything it needs beyond
      // `slots` is looked up with `ctx.get` when used: a service missing from a
      // host must leave the row out, not leave the page waiting on `inject`.
      const botSessionId = () => {
        const value = scope.getSnapshot().value;
        const id = value && typeof value.sessionId === "string" ? value.sessionId.trim() : "";
        return id !== "" ? id : DEFAULT_SESSION_ID;
      };
      /** @returns "opened", or why not: "loading" | "missing" | "archived" | "failed". */
      const openBot = () => {
        try {
          const sessions = ctx.get("sessions");
          const workspace = ctx.get("uiWorkspace");
          if (!sessions || !sessions.list || !workspace || typeof workspace.openSession !== "function") return "failed";
          const list = sessions.list.getSnapshot() || {};
          if (list.phase === "pending") return "loading";
          const id = botSessionId();
          const workspaces = ctx.get("workspaces");
          const shelf = workspaces && workspaces.list ? workspaces.list.getSnapshot() : undefined;
          if (shelf && Array.isArray(shelf.archivedSessionIds) && shelf.archivedSessionIds.includes(id)) return "archived";
          const known = Array.isArray(list.ids) ? list.ids.includes(id) : Boolean(list.byId && list.byId[id]);
          if (!known) return "missing";
          workspace.openSession(id);
          return "opened";
        } catch (error) {
          console.warn("[wechat-clawbot] could not open the WeChat conversation", error);
          return "failed";
        }
      };
      const openPlugins = () => {
        try { ctx.get("layout").selectPanel("plugins"); } catch (error) {
          console.warn("[wechat-clawbot] could not open the plugins page", error);
        }
      };
      /** 纯聊天: the chat page (chat-route.ts), with what to call the bot (chatName; 小bot when unset). */
      const chatUrl = () => {
        const config = scope.getSnapshot().value; // read when the view opens: a hot field, live
        const name = config && typeof config.chatName === "string" ? config.chatName.trim() : "";
        return `/plugins/clawbot/chat/${name === "" ? "" : `?name=${encodeURIComponent(name)}`}`;
      };
      /**
       * The page's title: what the bot is called on the web (chatName), else 微信 Bot. Not the
       * session's own title: DSH names a new session after the folder it was started in.
       */
      const botTitle = {
        getSnapshot: () => {
          const config = scope.getSnapshot().value;
          const name = config && typeof config.chatName === "string" ? config.chatName.trim() : "";
          return name !== "" ? name : "微信 Bot";
        },
        subscribe: (listener) => scope.subscribe(listener),
      };
      /** Which page the main area shows (null: the conversation), to put the page back to 纯聊天 on return. */
      const panels = {
        getSnapshot: () => ctx.get("layout").panelInfo.getSnapshot(),
        subscribe: (listener) => ctx.get("layout").panelInfo.subscribe(listener),
      };
      /** From the conversation's header: the row's page, in the chat view. */
      const openChat = () => {
        try { window.dispatchEvent(new CustomEvent(VIEW_EVENT, { detail: "chat" })); } catch { /* old browser */ }
        try { ctx.get("layout").selectPanel(PANEL_ID); } catch (error) {
          console.warn("[wechat-clawbot] could not open the chat view", error);
        }
      };
      const isBot = (sessionId) => sessionId !== undefined && sessionId !== null && String(sessionId) === botSessionId();
      // A callback handed to `slots.inject` runs inside whoever declares the slot
      // when that happens later, so nothing may escape from it: a throw would land
      // in the host's own code, and the client plugin tree has no isolation.
      const contained = (what, run) => () => {
        try { return run(); } catch (error) {
          console.warn(`[wechat-clawbot] ${what}`, error);
          return () => {};
        }
      };
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], contained("the sidebar row was not added", () =>
        // The row is added only once its page exists, and leaves before it.
        ctx.slots.inject("main", contained("the sidebar row's page was not added", () => {
          const disposePage = ctx.slots.register(
            { name: "main", key: PANEL_ID, inject: () => ({ openBot, openPlugins, chatUrl, botTitle, panels }) },
            BotPage,
          );
          const disposeRow = contained("the sidebar row was not added", () =>
            ctx.slots.inject("sidebar.panellist", contained("the sidebar row was not added", () => ctx.slots.register(
              { name: "sidebar.panellist", id: PANEL_ID, order: 20, label: () => "微信 Bot" },
              PanelIcon,
            ))))();
          return () => { try { disposeRow(); } finally { disposePage(); } };
        })),
      )), "clawbot: sidebar row");

      // The switch in the WeChat conversation's header, right after its title (the host's own header
      // buttons are -20 智能体团队, -10 preset, 10 子智能体, 20 jobs), the way back from 完整会话.
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], contained("the header switch was not added", () =>
        ctx.slots.inject("conversation.session.header.actions", contained("the header switch was not added", () => ctx.slots.register(
          { name: "conversation.session.header.actions", id: `${PANEL_ID}-chat`, order: -30, inject: () => ({ isBot, openChat }) },
          HeaderSwitch,
        ))),
      )), "clawbot: header switch");

      // The WeChat conversation leaves the session list on the left: the 微信 Bot row opens it.
      // A rule on the row's own key (the host puts data-row-key="session:<id>" on each row), so
      // nothing in the conversation changes and it comes back when this plugin goes.
      ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], contained("the session row stays in the list", () => {
        if (typeof document === "undefined") return () => {};
        const el = document.createElement("style");
        el.setAttribute("data-wechat-clawbot", "hide-bot-row");
        const write = () => {
          const id = botSessionId().replace(/["\\\\]/g, "");
          el.textContent = `[data-row-key="session:${id}"] { display: none !important; }`;
        };
        write();
        document.head.appendChild(el);
        const unsubscribe = scope.subscribe(write);
        return () => { try { unsubscribe(); } finally { el.remove(); } };
      })), "clawbot: hide the bot's row");
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = name;
    return module.exports;
  },
});
