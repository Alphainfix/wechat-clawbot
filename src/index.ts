/**
 * wechat-clawbot — DeepSeek Harness ⇄ WeChat (official ClawBot bridge).
 *
 * A DSH plugin bundle that connects a profile to the user's WeChat through
 * Tencent's iLink API (the same protocol the official WeChat ClawBot channel
 * uses). Inbound WeChat messages are routed into one fixed agent session;
 * assistant replies and approval requests are sent back to WeChat.
 *
 * @module wechat-clawbot
 */
import fs from "node:fs";
import path from "node:path";

import type { Context } from "@deepseek-ai/cordis";

import { defaultSessionCwd, normalizeConfig, snapshotConfig, HOT_FIELDS, type ClawbotConfig } from "./config.js";
import { WechatBridge } from "./bridge.js";
import { InboundRouter } from "./inbound.js";
import { prewarmSpeechHelper } from "./voice.js";
import { hostSpeech, logVoiceSetup } from "./voice-setup.js";
import { ApprovalRelay } from "./approvals.js";
import { tryRegisterQuestionProvider } from "./questions.js";
import { runMonitor } from "./monitor.js";
import { PendingRegistry } from "./pending.js";
import { lockStateDir, watchAccountStore, type StateWatcher } from "./state.js";
import { registerWechatGuidanceGlobal } from "./prompt.js";
import { registerModelsRoute } from "./models-route.js";
import { registerMcpRoutes } from "./mcp-route.js";
import { registerOwnerNotifyTool } from "./owner-notify.js";
import { onTaskSessionEvent, registerReportTaskTool, REPORT_TOOL, resumeCodexTasks, resumeDshTasks, taskTable } from "./tasks.js";
import { installToolFences } from "./tool-fence.js";
import { CalendarHelper, HELPER_NAME, registerCalendarStatusRoute } from "./mac-calendar.js";
import { AlarmService, registerCardRoutes } from "./mac-alarms.js";
import { CodexPeer } from "./codex-peer.js";
import { claimInstance } from "./instance-guard.js";
import { MonitorLock } from "./monitor-lock.js";
import { removeMcpAddress, writeMcpAddress } from "./mcp-address.js";
import { CodexProgressStore } from "./codex-progress.js";
import { Backlog } from "./backlog.js";
import { uploadFileTo } from "./tool.js";
import { ensureMemoryFile } from "./memory.js";
import { addSecretaryRules, hasSecretaryRules, registerMemoryOpenRoute, removeSecretaryRules, upgradeSecretaryRules } from "./secretary.js";
import { registerPermissionRoutes } from "./permissions.js";
import { resolveHostSchedule, migrateLegacyReminders, type HostSchedule } from "./schedule-migrate.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import {
  resolveWeixinAccount,
  setBotAgent,
  listIndexedWeixinAccountIds,
  type ResolvedWeixinAccount,
} from "./ilink/auth/accounts.js";
import { sendMessageWeixin } from "./ilink/messaging/send.js";
import { raiseConnectAttemptTimeout } from "./ilink/api/api.js";
import { stripEmoji, stripWechatCodes } from "./emoji.js";
import { setLogLevel, logger } from "./ilink/util/logger.js";
import { registerWorkspaceInstructionsFilter } from "./workspace-instructions.js";
import { startPetBridge } from "./pet-route.js";
import { startPetBar, type WechatLink } from "./pet-bar.js";
import { startInbox } from "./inbox.js";
import { registerInboxRoute } from "./inbox-route.js";
import { registerChatRoutes } from "./chat-route.js";
import { SessionId } from "@deepseek-ai/dsh-session";

/** Stable Cordis plugin name for the clawbot row. */
export const name = "clawbot";

/**
 * Services the plugin uses directly. `agentPresets` and `userQuestions` are
 * deliberately NOT listed: they are optional (agent-presets only ships with
 * web/headless bundles) and are accessed defensively instead.
 */
export const inject = ["agents", "sessions", "tools", "systemPrompt"];

// Re-exported so cordis finds the schema on the plugin module: it is what the
// settings page renders as a form, and what validates a change before the
// update hook below ever sees it.
export { Config } from "./config.js";

export function apply(ctx: Context, rawConfig?: Partial<ClawbotConfig>): () => Promise<void> {
  // Since DSH 0.1.7 the hot fields of `rawConfig` are live `{ get() }`
  // references (they are `.volatile()` in `Config`), so the row must be
  // unwrapped BEFORE normalising: `normalizeConfig` checks `typeof … ===
  // "string"`, and a reference would silently fall back to every default —
  // the bot would boot on the harness default model with none of its settings.
  const config = normalizeConfig(snapshotConfig(rawConfig));
  setLogLevel(config.logLevel);
  setBotAgent(config.botAgent);
  // Chats, memory and tokens live in the state folder: only the owner may read it (audit SEC-08).
  lockStateDir();

  // Node gives up on each of a server's addresses after 250–500 ms while
  // connecting, and WeChat's server is often slower than that to answer: every
  // reply was lost on such networks (issue #10). Only ever raised.
  const attempt = raiseConnectAttemptTimeout();
  if (attempt !== undefined && attempt.after !== attempt.before) {
    logger.info(`network: connecting now waits up to ${attempt.after} ms per address (Node's default was ${attempt.before} ms)`);
  }

  // Mutating `config` in place is what makes adoption work at all: bridge,
  // inbound, approvals and the tools each hold a reference to this same object
  // and read the field at the moment they use it. Replacing the reference would
  // update nobody.

  /** The secretary needs the calendar, which is macOS only. Read live: both switches are hot. */
  const secretaryActive = (): boolean =>
    config.secretary === true && config.macCalendar === true && process.platform === "darwin";

  /** The pet apps' token and streams following a flip of 「桌宠连接」 (set by startPetBridge below). */
  let petSwitched: () => void = () => {};
  /** The inbox following a flip of `inbox` or `inboxEvery` (set by startInbox below). */
  let inboxSwitched: () => void = () => {};
  /** The pet's status bar following a change (set by startPetBar below); `relist` reads the reminders again. */
  let barChanged: (relist: boolean) => void = () => {};

  // Reads the running fiber's references on every call, so it always returns
  // the values the Loader last committed.
  const readSettings = (): Partial<ClawbotConfig> | undefined => snapshotConfig(rawConfig);
  const adoptSettings = (): void => {
    const incoming = normalizeConfig(readSettings());
    const changed = (Object.keys(incoming) as (keyof ClawbotConfig)[])
      .filter((key) => JSON.stringify(incoming[key]) !== JSON.stringify(config[key]));
    if (changed.length === 0) return;

    const hot = changed.filter((key) => HOT_FIELDS.has(key));
    const cold = changed.filter((key) => !HOT_FIELDS.has(key));

    // Copy the HOT fields only, one by one — never `Object.assign` the whole
    // incoming object. A cold field taking effect the instant it is typed is
    // exactly what this design promises not to do: `apiBaseUrl` would redirect
    // a connected client mid-flight, `sessionId` would point the bridge at a
    // session it is not bound to. They are stored, and the next start reads them.
    //
    // Cold fields are also deliberately not auto-restarted: reloading this fiber
    // from inside its own change hook is a re-entrancy hazard, and a WeChat
    // monitor that drops itself as each keystroke lands is worse than one that
    // waits to be told. The card says so, and /restart applies them.
    const secretaryWas = secretaryActive();
    for (const key of hot) (config as unknown as Record<string, unknown>)[key] = incoming[key];
    // The one hot field with a side effect beyond the config object: the logger
    // captured its level at startup, so an in-place change is invisible.
    if (hot.includes("logLevel")) setLogLevel(config.logLevel);
    if (hot.length > 0) logger.info(`设置已即时生效 [${hot.join(", ")}](没有重启,微信监听未中断)`);
    // Re-point the live model selection. Separate from the field copy above
    // because it validates the model id before switching — a typo in the
    // settings box must not brick the next message.
    if (hot.some((key) => key === "provider" || key === "model" || key === "reasoningEffort")) {
      void bridge?.refreshSelection().catch((err) => {
        logger.warn(`refreshSelection 失败: ${String(err)}`);
      }).finally(() => {
        // The pet's status bar shows the model the bridge took, or kept (a model it cannot resolve is refused).
        if (!superseded) barChanged(false);
      });
    }
    // The pet's status bar shows the model, and the next reminder of the session.
    if (changed.some((key) => key === "sessionId" || key === "provider" || key === "model") && !superseded) {
      barChanged(changed.includes("sessionId"));
    }
    // 「桌宠连接」 (petBridge) only lets the pet apps in: their token and open streams follow it; no tools change.
    if (hot.includes("petBridge") && !superseded) {
      try {
        petSwitched();
      } catch (err) {
        logger.warn(`pet: could not follow the switch: ${String((err as Error).message ?? err).slice(0, 200)}`);
      }
    }
    // The inbox's timer (and its token) follow its switch and its interval; no tools change.
    if (hot.some((key) => key === "inbox" || key === "inboxEvery") && !superseded) {
      try {
        inboxSwitched();
      } catch (err) {
        logger.warn(`inbox: could not follow the switch: ${String((err as Error).message ?? err).slice(0, 200)}`);
      }
    }
    // Switches that change WHICH tools the bot has. The tool list is fixed per
    // agent (and part of the prompt cache), so these restart the WeChat
    // listener in place: the old bridge takes its tools back (bridge.ts
    // releaseTools), the new one registers the new set. No plugin reload.
    const toolSwitches = hot.filter((key) => key === "macCalendar" || key === "codexPeer" || key === "claudePeer");
    if (toolSwitches.length > 0 && !superseded) {
      if (hot.includes("codexPeer") && config.codexPeer !== true) codexPeer.suspend();
      void (async () => {
        // Overlapping restarts share one stop (stopMonitor), then the first start
        // wins; it reads the config as it is by then, every flip included. The
        // cross-process lock stays this DSH's throughout: let go in between, another
        // DSH on this computer could take the bot over (monitor-lock.ts).
        await stopMonitor(`工具开关变了 [${toolSwitches.join(", ")}]`, { keepLock: true });
        if (!superseded) startMonitor();
        // Not started again (the account is gone, or this instance was retired): the lock goes back.
        releaseLock();
        if (hot.includes("macCalendar") && config.macCalendar === true && process.platform === "darwin" && !superseded) {
          // The owner is at the settings card right now: put the permission prompt up.
          // Its own catch: a failed build is not a failed listener restart.
          void calendarHelper.prepare(true).catch((err: unknown) =>
            logger.warn(`calendar: could not prepare ${HELPER_NAME}: ${String((err as Error).message ?? err).slice(0, 300)}`));
        }
      })().catch((err: unknown) => logger.warn(`重启微信监听失败: ${String((err as Error).message ?? err).slice(0, 200)}`));
    }
    // The secretary's rules live in memory.md; the switch (or the calendar it
    // leans on) going on or off is what adds or removes them — nothing else does.
    if (secretaryActive() !== secretaryWas && !superseded) {
      try {
        if (secretaryActive()) addSecretaryRules();
        else removeSecretaryRules();
      } catch (err) {
        logger.warn(`secretary: could not update memory.md: ${String((err as Error).message ?? err).slice(0, 200)}`);
      }
    }
    if (cold.length > 0) logger.info(`设置已保存 [${cold.join(", ")}],但要等重启才生效(/restart 或小鲸鱼的重启按钮)`);
  };

  // Adopt live edits without tearing anything down.
  //
  // DSH 0.1.7 removed `installSettingsSection`. The replacement is structural:
  // HOT fields are `.volatile()` in `Config`, the Plugins page edits exactly
  // those, and when an edit touches only volatile fields the Loader commits the
  // new values into this fiber's references in place — no restart — then emits
  // `loader/volatile-update` to this fiber alone. Any other field changing
  // restarts the fiber, which is what cold fields always needed anyway, and
  // those are not on the page at all.
  //
  // So the only job left here is the side effects: `adoptSettings` re-reads the
  // references, diffs against the plain `config` every other module holds,
  // copies the hot fields in place, re-points the model selection and the log
  // level, and logs what took effect. Unchanged logic, new trigger. The event
  // is a Loader event, absent from cordis's typed map, hence the cast.
  (ctx.on as unknown as (name: string, cb: () => void) => () => void)(
    "loader/volatile-update",
    () => adoptSettings(),
  );

  // This plugin ships its own card (the Plugins page, via the browser half), so
  // tell the settings service not to auto-generate a competing page. Optional
  // inject: naming `settings` in `inject` would make it a hard requirement, and
  // a bare `ctx.settings` read throws.
  ctx.inject(["settings"], (child) => {
    child.effect(() => (child as unknown as {
      settings: { configure(p: { auto: boolean }, owner: unknown): () => void };
    }).settings.configure({ auto: false }, ctx.fiber));
  });

  // Register the WeChat conversation guidance GLOBALLY with a dynamic text
  // provider: it yields the rules ONLY for the WeChat session (by session id),
  // and an empty string for every other DSH conversation, so unrelated GUI
  // sessions are never affected. This covers agents that the harness resumes
  // directly from GUI messages without running the bridge's agent setup.
  try {
    // DSH 0.2.2 changed how `schedule_create` takes its timing; the guidance
    // must describe whichever generation this Host runs. The service is
    // injected below, so pass a getter rather than a value.
    registerWechatGuidanceGlobal(ctx, config.sessionId, config, () => hostSchedule?.generation ?? 1);
    logger.info(`clawbot: wechat guidance registered globally (session=${config.sessionId})`);
  } catch (err) {
    logger.warn(`clawbot: global guidance registration failed: ${String(err)}`);
  }

  // The settings card's dropdowns need a model catalogue; publish one.
  registerModelsRoute(ctx);

  // Long-term user memory (Claude-Desktop style): seed the memory file so the
  // dynamic memory section (registered above, order 79) has content to inject.
  ensureMemoryFile();
  // The secretary switched on but its rules missing (first start after the
  // switch was set in the config file): put them in; present but still an
  // earlier default word for word: bring them up to date. Switched off,
  // nothing is removed here — only flipping the switch does that.
  if (secretaryActive()) {
    try {
      if (!hasSecretaryRules()) addSecretaryRules();
      else upgradeSecretaryRules();
    } catch (err) {
      logger.warn(`secretary: could not update the rules in memory.md: ${String((err as Error).message ?? err).slice(0, 200)}`);
    }
  }

  // Subagents of the WeChat session run on the bot's own model. Until 2.0 the plugin
  // pinned them to DeepSeek's own API at max effort; DSH 0.2.2 and later ignored that
  // (installModelSelection takes one argument there), and on 0.1.7–0.2.1 it sent a
  // subagent's whole conversation to DeepSeek whatever model the user had chosen.

  const pending = new PendingRegistry();

  let bridge: WechatBridge | null = null;
  const codexProgress = new CodexProgressStore();
  /** Messages WeChat would not take yet; shared by the bridge and the MCP notify route. */
  const backlog = new Backlog();
  /** The macOS Calendar helper (mac-calendar.ts); built and asked for permission only when switched on. */
  const calendarHelper = new CalendarHelper();
  /** Alarms (urgent reminders) in the list named after the bot's calendar; part of 全天候秘书. */
  const alarms = new AlarmService(calendarHelper, () => config.macCalendarName);
  if (config.macCalendar === true && process.platform === "darwin") {
    // Build the helper if it is missing and log its state — no prompt: a start
    // happens with nobody at the Mac (a crash, the menu-bar app, a 3 a.m.
    // restart). The prompts come from the settings card (the switch, 一键授权).
    void calendarHelper.prepare().catch((err: unknown) =>
      logger.warn(`calendar: could not prepare ${HELPER_NAME}: ${String((err as Error).message ?? err).slice(0, 300)}`));
  }
  const codexPeer = new CodexPeer(config, codexProgress, {
    // Codex's permission requests and questions are the owner's to answer, never whoever else the
    // allowlist lets chat with the bot: askOwner sends only to the account owner, and listens only
    // once the question was delivered. Always on WeChat: they come whenever Codex's work needs
    // them, not in a turn of the bot's, so a chat at the desktop pet earlier does not move them there.
    // A wait of 0 (approvalTimeoutMs set to no limit) waits as long as a timer can.
    askOwner: async (question, timeoutMs, signal) =>
      (await bridge?.askOwner(question, timeoutMs > 0 ? timeoutMs : 2_147_483_647, signal, { desktop: false })) ?? { status: "no_owner" },
    // What became of a permission request (已批准 / 已拒绝, or that time ran out), as for DSH's own (approvals.ts).
    tellOwner: (text) => {
      const owner = bridge?.ownerId();
      if (owner) void sendText(owner, text).catch(() => {});
    },
  });
  let router: InboundRouter | null = null;
  let monitorTask: Promise<void> | null = null;
  let currentAccount: ResolvedWeixinAccount | null = null;
  // One bot per state folder across processes (monitor-lock.ts): DSH Desktop and dsh web on one
  // computer, or a restarted host overlapping the old one, would otherwise both poll the account.
  const monitorLock = new MonitorLock(
    path.join(resolveStateDir(), "monitor.lock"),
    process.versions.electron === undefined ? "dsh web" : "DSH 桌面版",
  );
  let lockRetry: ReturnType<typeof setTimeout> | undefined;
  let lockBeat: ReturnType<typeof setInterval> | undefined;
  /** Who holds the lock while this host waits; logged once per holder. */
  let lockBlockedBy: string | undefined;
  // Where clawbot-mcp finds this DSH (mcp-address.ts). Recorded only while this
  // instance runs the bot, or when no account is bound at all (then there is no
  // bot anywhere and MCP only serves the DSH sessions).
  let hostOrigin: string | undefined;
  const publishAddress = (): void => {
    if (hostOrigin === undefined) return;
    if (monitorTask !== null || !pickAccount()?.configured) writeMcpAddress(hostOrigin, monitorLock.instance);
  };
  /** Why notifications fail here although an account is bound. */
  const unavailable = (): string | undefined => (lockBlockedBy === undefined
    ? undefined
    : `这台电脑上另一个 DSH（${lockBlockedBy}）正在运行这个微信 bot，通知要从那个 DSH 发；账号是绑着的，不用重新扫码`);
  /** Another live DSH on this computer that runs the bot right now, as the log names it. */
  const botElsewhere = (): string | undefined => {
    try {
      const holder = monitorLock.heldElsewhere();
      return holder === undefined ? undefined : `${holder.host} (pid ${holder.pid})`;
    } catch {
      return undefined;
    }
  };
  /** Fresh per monitor start (an aborted controller cannot be reused). */
  let abort = new AbortController();

  // DSH 0.1.7-rc.2 moved reminders into a Host table and leaves the old
  // session-log ones behind without a word (see schedule-migrate.ts), so every
  // reminder the bot had confirmed would silently never fire. Carry the
  // WeChat session's pending ones over once both halves exist: the host
  // `schedule` service (rc.1 has none, so this never runs there) and the
  // warmed agent whose session holds the legacy events.
  let hostSchedule: HostSchedule | undefined;
  let warmSession: { id: unknown; snapshotEvents(): readonly unknown[] } | undefined;
  let carryOver: Promise<void> | undefined;
  const carryOverLegacyReminders = (): void => {
    const schedule = hostSchedule;
    const session = warmSession;
    if (!schedule || !session || carryOver) return;
    carryOver = migrateLegacyReminders({
      schedule,
      sessionId: String(session.id),
      events: session.snapshotEvents() as Iterable<{ type: string; data?: unknown }>,
      markerPath: path.join(resolveStateDir(), "schedule-migration.json"),
    }).then((report) => {
      for (const item of report.created) {
        logger.info(`legacy reminder ${item.legacyId} carried over as ${item.hostId} (due ${item.scheduledAt})`);
      }
      for (const item of report.skipped) {
        logger.warn(`legacy reminder ${item.legacyId} not carried over: ${item.reason}`);
      }
      if (report.present.length > 0) {
        logger.info(`legacy reminders already in the task table: ${report.present.join(", ")}`);
      }
    }, (err) => {
      logger.warn(`legacy reminders: carry-over failed, retrying on next start: ${String(err)}`);
    }).finally(() => {
      carryOver = undefined;
    });
  };
  ctx.inject(["schedule"], (scoped) => {
    const service = (scoped as unknown as { schedule?: unknown }).schedule;
    const resolved = resolveHostSchedule(service);
    if (!resolved) return;
    hostSchedule = resolved;
    scoped.effect(() => () => {
      if (hostSchedule === resolved) {
        hostSchedule = undefined;
        barChanged(true);
      }
    });
    carryOverLegacyReminders();
    // The pet's status bar lists the reminders again after every stored change (pet-bar.ts).
    (scoped.on as unknown as (name: string, cb: () => void) => () => void)("schedule/changed", () => barChanged(true));
    barChanged(true);
  });

  // Session event feed: assistant replies for the WeChat session. Attached
  // once for the plugin lifetime; the bridge is looked up per event.
  ctx.on("session/event", (session, event) => {
    bridge?.onSessionEvent(session, event);
    // A model picked for the WeChat session is the bot's from its next step (bridge.ts): the pet's status bar shows it.
    if ((event.type as string) === "model/selection" && String(session.id) === config.sessionId) barChanged(false);
  });

  /** Send a text message back to one WeChat user through the bound account. */
  const sendText = async (to: string, text: string): Promise<void> => {
    if (!currentAccount?.configured) throw new Error("no bound WeChat account");
    // Bracket codes go either way — see src/emoji.ts.
    const finalText = config.stripEmoji ? stripEmoji(text) : stripWechatCodes(text);
    if (!finalText) return;
    await sendMessageWeixin({
      to,
      text: finalText,
      opts: {
        baseUrl: currentAccount.baseUrl,
        token: currentAccount.token,
        contextToken: router?.contextTokenFor(to) ?? undefined,
        timeoutMs: 15_000,
      },
    });
  };

  // Bridge routes for the local MCP server: list/read/drive sessions, and push
  // one WeChat message to the owner. Registered here rather than beside
  // registerModelsRoute because it needs `sendText` and the account getter,
  // both defined just above.
  registerMcpRoutes(ctx, {
    config, sendText, getAccount: () => currentAccount, codexProgress, backlog, unavailable,
    // Deferred: the route can report while apply() is still running (pickAccount is below).
    onOrigin: (origin) => {
      hostOrigin = origin;
      queueMicrotask(publishAddress);
    },
  });

  // notify_wechat for every other DSH conversation, in every working directory:
  // registered on the root context, so it is global (owner-notify.ts). The
  // WeChat conversation hides it (tool-fence.ts) and the tool refuses
  // it as well, because that conversation already has send_wechat_text.
  try {
    registerOwnerNotifyTool(ctx, { config, sendText, getAccount: () => currentAccount, backlog, unavailable });
  } catch (err) {
    logger.warn(`notify_wechat: registration failed: ${String(err).slice(0, 200)}`);
  }
  // report_task for the conversations dispatch_task starts (tasks.ts), global like notify_wechat.
  const taskDeps = { config, sendText, getAccount: () => currentAccount, backlog, unavailable, table: () => taskTable() };
  try {
    registerReportTaskTool(ctx, taskDeps);
    // Codex runs that were going when DSH stopped: looked at by the DSH that runs the bot (resumeCodex below).
    // DSH tasks a restart cut off (only right after DSH started; a plugin reload leaves them alone).
    resumeDshTasks(ctx, taskDeps, { botElsewhere });
  } catch (err) {
    logger.warn(`${REPORT_TOOL}: registration failed: ${String(err).slice(0, 200)}`);
  }
  // The inbox's route (inbox-route.ts): other apps hand the bot jobs. Off by default (403).
  try {
    registerInboxRoute(ctx, config);
  } catch (err) {
    logger.warn(`inbox: the route did not register: ${String(err).slice(0, 200)}`);
  }

  // What the settings card shows under the calendar switch. No event content —
  // only whether it is on, the permission, and how many calendars it sees — so,
  // like the MCP status route, it needs no token.
  registerCalendarStatusRoute(ctx, () => ({
    enabled: config.macCalendar === true,
    name: config.macCalendarName,
    // Others on the allow list share the conversation: the calendar tools refuse then.
    others: (config.allowFrom ?? []).filter((id) => id !== currentAccount?.userId).length,
    secretary: hasSecretaryRules(),
    secretaryOn: config.secretary === true,
  }), calendarHelper);
  // The card's "打开 memory.md" button (the secretary's rules live in that file).
  registerMemoryOpenRoute(ctx);
  // The card's 一键授权 (every Mac permission, while the owner is at the Mac) and 测试闹钟.
  registerCardRoutes(ctx, { helper: calendarHelper, alarms, enabled: () => config.macCalendar === true });
  // The card's 电脑权限 row: Full Disk Access for whatever started DSH (macOS), Controlled folder access (Windows).
  registerPermissionRoutes(ctx);

  /** Pick the first bound account (v1 supports a single account). */
  const pickAccount = (): ResolvedWeixinAccount | null => {
    const ids = listIndexedWeixinAccountIds();
    if (ids.length === 0) return null;
    try {
      return resolveWeixinAccount(ids[0]);
    } catch (err) {
      logger.warn(`pickAccount: ${String(err)}`);
      return null;
    }
  };

  /** Start the monitor for the current account (idempotent). */
  // Set once a newer instance has taken over (see instance-guard.ts) or we were
  // unloaded: from then on nothing here may start talking to WeChat again.
  let superseded = false;
  /** The WeChat link on the pet's status bar (pet-bar.ts); the real one once startPetBar runs below. */
  let wechatLink: WechatLink = { starting() {}, poll() {}, down() {} };
  /**
   * The bot's other work, taken on whenever the listener starts here (the inbox's rounds, Codex
   * runs a restart left going): set once those are up, below. Cheap and safe to repeat.
   */
  let onBotHere: () => void = () => {};

  const startMonitor = (): void => {
    if (monitorTask || superseded) return;
    const account = pickAccount();
    if (!account) {
      logger.info("startMonitor: no bound account; waiting for `clawbot login`");
      wechatLink.down("no-account");
      return;
    }
    if (!account.configured) {
      logger.info("startMonitor: account not configured (no token)");
      wechatLink.down("no-account");
      return;
    }
    let lock: ReturnType<MonitorLock["acquire"]>;
    try {
      lock = monitorLock.acquire();
    } catch (err) {
      // A lock that cannot be read or written must not keep the bot from running.
      logger.warn(`startMonitor: monitor.lock unusable, starting anyway: ${String(err)}`);
      lock = { ok: true };
    }
    if (!lock.ok) {
      const who = `${lock.holder.host} (pid ${lock.holder.pid})`;
      if (lockBlockedBy !== who) {
        logger.warn(`startMonitor: ${who} already runs this WeChat bot from the same folder; this DSH waits and looks again every 15 s`);
      }
      lockBlockedBy = who;
      lockRetry ??= setTimeout(() => {
        lockRetry = undefined;
        if (!superseded) startMonitor();
      }, 15_000);
      lockRetry.unref?.();
      return;
    }
    if (lockBlockedBy !== undefined) logger.info(`startMonitor: ${lockBlockedBy} no longer runs the WeChat bot; this DSH takes over`);
    lockBlockedBy = undefined;
    lockBeat ??= setInterval(() => {
      let ours = true;
      try {
        ours = !monitorTask || monitorLock.beat();
      } catch {
        // a failed touch is not a takeover
      }
      if (ours) return;
      logger.warn("startMonitor: another DSH on this computer took over the WeChat bot; stopping it here");
      void stopMonitor("another DSH took over the WeChat bot").then(() => {
        if (!superseded) startMonitor();
      });
    }, 30_000);
    lockBeat.unref?.();
    currentAccount = account;
    bridge = new WechatBridge(ctx, config, sendText, {
      codexPeer,
      getAccount: () => currentAccount,
      getContextToken: (sender) => router?.contextTokenFor(sender) ?? "",
      pending,
      backlog,
      calendarHelper,
      alarms,
      // A failed 「任务」's title and next time, and its quiet re-run (audit A4/B2).
      schedule: () => hostSchedule,
      // A kept file goes through the same compression and CDN checks as send_wechat_file.
      sendFile: async (to, file) => {
        const bound = currentAccount;
        if (!bound?.configured) return { ok: false, windowClosed: false, permanent: false, message: "no bound WeChat account" };
        return uploadFileTo({
          config,
          account: bound,
          to,
          contextToken: router?.contextTokenFor(to) ?? "",
          resolved: file.path,
          bytes: fs.statSync(file.path).size,
          caption: file.caption,
          original: file.original,
        });
      },
    });
    // The listener's stop: also ends a download under way (inbound.ts, audit B4).
    abort = new AbortController();
    router = new InboundRouter({
      config,
      account,
      bridge,
      pending,
      sendText,
      hostSpeech: () => hostSpeech(ctx),
      signal: abort.signal,
    });
    // A voice message WeChat sends without its transcript is transcribed on
    // this machine (voice.ts); have the helper compiled before the first one.
    if (config.voiceTranscribe !== false) prewarmSpeechHelper();
    // Where voice stands, once DSH's other plugins have had a moment to start.
    setTimeout(() => { void logVoiceSetup({ ctx, config }); }, 8000).unref?.();

    const signal = abort.signal;
    wechatLink.starting();
    const polledBridge = bridge;
    monitorTask = runMonitor({
      account,
      signal,
      onMessage: (msg) => router!.handle(msg),
      // A lone 「停」 or an answer does not wait behind their photo still downloading (G4 review).
      atOnce: (msg, ahead) => router!.handleAtOnce(msg, ahead),
      // The pet's status bar, and the bridge: the first answer after a failed poll means the network is back (audit B2).
      onPoll: (result) => {
        wechatLink.poll(result);
        try {
          polledBridge.notePoll(result);
        } catch (err) {
          logger.warn(`notePoll: ${String(err).slice(0, 160)}`);
        }
      },
      onStop: (reason) => {
        logger.warn(`monitor stopped: ${reason}`);
        void stopMonitor(reason);
      },
    });
    monitorTask.catch((err) => {
      logger.error(`monitor crashed: ${String(err)}`);
      void stopMonitor(`monitor crashed: ${String(err)}`);
    });
    publishAddress();
    // This DSH runs the bot now (it may have just taken it over from another one): its other work is done here too.
    try {
      onBotHere();
    } catch (err) {
      logger.warn(`startMonitor: could not take the bot's other work on: ${String(err).slice(0, 200)}`);
    }
    // 可选服务只能这样拿:回调只在真有这些服务的组合里触发,不会变成硬依赖。
    const boundBridge = bridge;
    if (boundBridge) {
      ctx.inject(["llm", "attachments"], (scoped) => { boundBridge.useVisionServices(scoped); });
    }

    logger.info(`startMonitor: monitoring account=${account.accountId}`);

    // 定时提醒是 session-local 的:dsh-schedule 的定时器只在这个会话的 agent
    // 活着的时候存在。而 agent 过去是懒创建的 —— 只有收到微信消息才建。于是
    // 每次重启都会静默解除所有待触发的提醒,直到下一条消息进来才重新武装:
    // 2026-08-21 那条设在 09:00 的提醒,因为 07:43 重启、而下一条消息是 11:03,
    // 就迟了两个多小时才以"逾期"的形式补发。
    // 所以启动时就把 agent 预热出来,让待触发的提醒从开机起就是武装状态。
    // (0.1.7-rc.2 起提醒进了宿主的任务表,到点时宿主自己会把冷会话拉起来,
    // 这一条对新宿主不再必需;预热保留,是因为旧提醒的迁移要读这个会话的日志。)
    void bridge?.ensureAgent().then(
      async (agent) => {
        logger.info("startMonitor: agent warmed at startup (pending reminders armed)");
        warmSession = agent.session;
        carryOverLegacyReminders();
        // 现在 installSelection() 已经跑过,路由才是真的,自检结果才可信。
        await boundBridge?.reportVisionReadiness();
        await boundBridge?.reportIdleCompactReadiness();
      },
      (err) => logger.warn(`startMonitor: agent warm-up failed: ${String(err)}`),
    );
  };

  /** The stop under way: a second stop joins it, and nothing starts until it is done. */
  let stopping: Promise<void> | null = null;

  /**
   * Stop the monitor and release the agent handle (idempotent).
   *
   * One at a time, and `monitorTask` stays set until the old bridge is fully
   * disposed: two tool switches flipped in quick succession each restart the
   * listener, and a start slipping in while the first stop still waited on
   * the bridge used to be wiped by that stop's cleanup — the monitor kept
   * polling with no bridge or router, so every message was lost until DSH
   * restarted. (The old bridge has to release its tools before a new one
   * registers the same names, so the two cannot overlap either.)
   *
   * The cross-process lock goes back once the stop is done, unless the caller
   * restarts the listener in place (`keepLock`): another DSH waiting for the bot
   * must not slip in between.
   */
  const stopMonitor = (reason: string, opts: { keepLock?: boolean } = {}): Promise<void> => {
    const done = (): void => {
      if (opts.keepLock !== true) releaseLock();
    };
    if (stopping !== null) return stopping.finally(done);
    if (!monitorTask) {
      done();
      return Promise.resolve();
    }
    const task = monitorTask;
    stopping = (async () => {
      logger.info(`stopMonitor: ${reason}`);
      wechatLink.down("stopped");
      abort.abort();
      // Nothing answers on WeChat from here on: a turn waiting on an approval or a question would
      // keep the bridge's dispose, and this stop, waiting for ever.
      pending.close();
      try {
        try {
          await task;
        } catch (err) {
          logger.warn(`stopMonitor: task error ${String(err)}`);
        }
        warmSession = undefined;
        await bridge?.dispose();
      } finally {
        monitorTask = null;
        bridge = null;
        router = null;
        currentAccount = null;
        pending.reopen();
        if (lockBeat !== undefined) clearInterval(lockBeat);
        lockBeat = undefined;
        removeMcpAddress(monitorLock.instance);
      }
    })().finally(() => {
      stopping = null;
    });
    return stopping.finally(done);
  };

  /** Give the cross-process lock back, unless a listener runs here again (a restart in place took it on). */
  const releaseLock = (): void => {
    if (monitorTask !== null || stopping !== null) return;
    try {
      monitorLock.release();
    } catch {
      // the next holder takes a stale lock over anyway
    }
  };

  // Approval questions for WeChat sessions arrive in WeChat.
  const relay = new ApprovalRelay({
    config,
    getBridge: () => bridge,
    pending,
    sendText,
  });
  relay.register(ctx);

  // Optionally keep AGENTS.md / CLAUDE.md out of the WeChat session (config
  // workspaceInstructions; read per step, so the switch is live).
  registerWorkspaceInstructionsFilter(
    ctx,
    (agentId) => config.workspaceInstructions === false && (bridge?.isWechatSession(agentId) ?? false),
  );

  // Optional ask_user_question / plan-review forwarding.
  tryRegisterQuestionProvider({
    ctx,
    config,
    pending,
    sendText,
    primaryUser: () => currentAccount?.userId,
  });

  // React to `clawbot login` / `clawbot logout` while the profile is running.
  const watcher: StateWatcher = watchAccountStore(() => {
    const ids = listIndexedWeixinAccountIds();
    if (ids.length === 0) {
      const loggedOut = (): void => wechatLink.down("no-account");
      void stopMonitor("account removed (logout)").then(loggedOut, loggedOut);
    } else if (stopping !== null) {
      // A stop under way (a switch flipped): start once it is done, or a fresh login is dropped.
      void stopping.then(() => { if (!monitorTask && !superseded) startMonitor(); });
    } else if (!monitorTask) {
      startMonitor();
    }
  });

  // One live instance per process. If the host reloaded us without disposing
  // the previous instance, retire it first, then start our own monitor.
  let releaseInbox: () => void = () => {};
  let releaseBar: () => void = () => {};
  const claim = claimInstance(async (reason) => {
    superseded = true;
    logger.warn(`clawbot instance: ${reason}; stopping this older one (the host did not dispose it)`);
    releaseInbox();
    releaseBar();
    watcher.close();
    codexPeer.close();
    await stopMonitor(reason);
    // A wait for another DSH's lock ends with it (superseded alone already keeps it from starting).
    if (lockRetry !== undefined) clearTimeout(lockRetry);
  });
  // Make the effective working directory visible. Without a configured `cwd` the
  // session records the host process's directory, which is not something the
  // settings show (an Electron host lands in its own profile directory), and a
  // typo in `cwd` used to be accepted silently.
  const effectiveCwd = config.cwd ?? defaultSessionCwd();
  if (config.cwd !== undefined && !fs.existsSync(config.cwd)) {
    logger.warn(`cwd: ${config.cwd} does not exist; the session will record it anyway`);
  }
  logger.info(
    `cwd: ${effectiveCwd} (${config.cwd !== undefined
      ? "from config"
      : effectiveCwd === process.cwd()
        ? "host process directory, cwd not configured"
        : "home folder: the host runs inside the DSH folder, cwd not configured"})`,
  );
  logger.info(`clawbot instance #${claim.id} active`);

  // The chat ledger, the 微信 Bot page's routes and the desktop pets (pet-route.ts startPetBridge):
  // the ledger and the page on every install, the pet apps only through 「桌宠连接」. One hub per
  // process; this instance takes the owner, the delivery tap (every WeChat message in and out,
  // delivery-tap.ts) and the routes over from any older one, and its turn events count only
  // while it is the current instance. Nothing in it may stop the WeChat bot.
  // A task's turn that ends without a report is reported anyway (tasks.ts), only by the current instance.
  (ctx.on as unknown as (name: string, cb: (session: { id: unknown }, event: { type: string; data?: unknown }) => void) => unknown)(
    "session/event",
    (session, event) => {
      if (!claim.isCurrent()) return;
      try {
        onTaskSessionEvent(ctx, taskDeps, session, event);
      } catch (err) {
        logger.warn(`tasks: session event: ${String(err).slice(0, 160)}`);
      }
    },
  );

  // The tools the conversations nobody watches do not get (tool-fence.ts): the WeChat session, the
  // task conversations and the subagents either starts, each fenced as its agent comes (agent/created,
  // before its queued input) and the live ones now. Only the current instance.
  try {
    installToolFences(ctx, {
      wechatSession: () => config.sessionId,
      isTaskSession: (id) => taskTable().isTaskSession(id),
      isCurrent: () => claim.isCurrent(),
    });
  } catch (err) {
    logger.warn(`tool fence: not installed: ${String(err).slice(0, 200)}`);
  }

  // The 微信 Bot page's chat view in the DSH web UI (chat-route.ts): a page for a signed-in browser,
  // talking to the bot over the pet's routes. Built in: 「桌宠连接」 does not matter to it.
  try {
    registerChatRoutes(ctx);
  } catch (err) {
    logger.warn(`chat: the chat page routes did not register: ${String(err).slice(0, 200)}`);
  }
  let releasePet: () => void = () => {};
  try {
    const pet = startPetBridge(ctx, {
      config,
      owner: () => currentAccount?.userId,
      running: () => ctx.agents.get(SessionId(config.sessionId))?.status === "running",
      isCurrent: () => claim.isCurrent(),
      deliver: async (text, extra) => (superseded || bridge === null ? undefined : bridge.deliverDesktop(text, extra)),
    });
    petSwitched = pet.switched;
    releasePet = pet.release;
  } catch (err) {
    logger.warn(`pet: could not start the desktop pet; the WeChat bot is unaffected: ${String((err as Error).message ?? err).slice(0, 200)}`);
  }

  // The pet's status bar (pet-bar.ts): the next plain reminder, the WeChat link, the model. One per
  // process like the hub; this instance takes it over. Nothing in it may stop the WeChat bot.
  /**
   * The model the bar shows when the listener has not put one on the agent yet (no bridge, or before
   * installSelection): the plugin's own pin, else the web default, which is what the bridge will take
   * (bridge.ts desiredSelection). Once it has one, the bar shows that (bridge.selectedModel).
   */
  const barModel = (): { provider: string; model: string } => {
    if (config.model !== undefined) return { provider: config.provider ?? "deepseek-official", model: config.model };
    try {
      const service = ctx.get("agentDefaultModel") as unknown as
        { currentSelection?(): { provider?: unknown; model?: unknown } | undefined } | undefined;
      const selection = service?.currentSelection?.();
      if (typeof selection?.provider === "string" && typeof selection.model === "string") {
        return { provider: selection.provider, model: selection.model };
      }
    } catch {
      // No default-model service on this host.
    }
    return { provider: "", model: "" };
  };
  try {
    const bar = startPetBar({
      sessionId: () => config.sessionId,
      schedule: () => hostSchedule,
      model: () => bridge?.selectedModel() ?? barModel(),
      isCurrent: () => claim.isCurrent(),
    });
    wechatLink = bar.link;
    barChanged = bar.changed;
    releaseBar = bar.release;
    // The instance before this one may have held the bar until now.
    void claim.ready.then(() => {
      if (claim.isCurrent()) bar.changed(true);
    });
  } catch (err) {
    logger.warn(`pet bar: could not start; the WeChat bot is unaffected: ${String((err as Error).message ?? err).slice(0, 200)}`);
  }

  // The inbox's rounds (inbox.ts), only while this is the current instance in the DSH that runs the bot.
  // Nothing in it may stop the bot.
  try {
    // Only in the DSH that runs the bot: with two DSH on one computer both would do every job.
    const inbox = startInbox(ctx, { config, report: taskDeps, isCurrent: () => claim.isCurrent() && botElsewhere() === undefined });
    inboxSwitched = inbox.switched;
    releaseInbox = inbox.release;
    // The instance before this one may have held the timer until now.
    void claim.ready.then(() => {
      if (claim.isCurrent()) inbox.switched();
    });
  } catch (err) {
    logger.warn(`inbox: could not start; the WeChat bot is unaffected: ${String((err as Error).message ?? err).slice(0, 200)}`);
  }

  // Codex runs that were going when DSH stopped (detached, so still going or ended meanwhile), watched
  // by the DSH that runs the bot; the other one takes them on if it takes the bot over (onBotHere).
  // Runs this process started itself report through their exit already (tasks.ts resumeCodexTasks).
  const resumeCodex = (): void => {
    if (!claim.isCurrent() || botElsewhere() !== undefined) return;
    try {
      resumeCodexTasks(taskTable(), 5000, { here: () => botElsewhere() === undefined });
    } catch (err) {
      logger.warn(`tasks: could not look at the Codex runs: ${String(err).slice(0, 200)}`);
    }
  };
  onBotHere = () => {
    if (!claim.isCurrent()) return;
    inboxSwitched();
    resumeCodex();
  };
  void claim.ready.then(resumeCodex);
  // A run the other DSH starts later (dispatched from its own session): the DSH that runs the bot takes
  // it on within a minute, since the other one leaves its end to this one (finishCodexRun). Each run is
  // watched once per process, so looking again costs a read of the table.
  const codexLook = setInterval(() => {
    if (superseded) {
      clearInterval(codexLook);
      return;
    }
    resumeCodex();
  }, 60_000);
  codexLook.unref?.();

  if (config.autoStart) {
    void claim.ready.then(() => {
      if (claim.isCurrent()) startMonitor();
    });
  } else {
    wechatLink.down("off");
  }

  return async () => {
    logger.info(`plugin unload: stopping clawbot (instance #${claim.id})`);
    superseded = true;
    // A running listener shows as stopped while the bar is still this instance's: stopMonitor below
    // comes after it is let go, and nothing rebuilds the bar after that.
    if (monitorTask) wechatLink.down("stopped");
    releaseBar();
    claim.release();
    // The pet's tap and hub, only while they are still this instance's (a newer one may hold them already).
    releasePet();
    releaseInbox();
    // No more waiting on another DSH's lock, and clawbot-mcp is no longer pointed here.
    if (lockRetry !== undefined) clearTimeout(lockRetry);
    removeMcpAddress(monitorLock.instance);
    watcher.close();
    codexPeer.close();
    await stopMonitor("plugin unload");
  };
}
