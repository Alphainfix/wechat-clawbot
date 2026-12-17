/**
 * One WeChat message to the owner, from something other than the WeChat
 * conversation: Claude Code or Codex through the MCP routes (mcp-route.ts), or
 * any DSH conversation through the `notify_wechat` tool registered here.
 *
 * ## The recipient is not a parameter
 *
 * It goes to `account.userId`, the id linked by QR login, and nothing takes a
 * `to`. That makes "message someone who isn't the owner" unrepresentable
 * rather than merely discouraged.
 *
 * ## `notify_wechat` is global
 *
 * The tool is registered on the plugin's root context, so every DSH
 * conversation gets it, in every working directory, with no per-folder setup.
 * Only the WeChat conversation itself is left out: it already talks to the
 * owner with send_wechat_text, and a second way would double-send.
 */
import type { Context } from "@deepseek-ai/cordis";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";

import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import { logger } from "./ilink/util/logger.js";
import { oneSentence, waitsForUser, type Backlog, type NoticeSource } from "./backlog.js";
import { keepWhy, sendFailure } from "./send-outcome.js";
import type { Origin } from "./chat-ledger.js";
import { noteDeferred, withOrigin } from "./delivery-tap.js";
import { listDshSessions } from "./dsh-sessions.js";

export type OwnerNotifyDeps = {
  /** Which session gets the mirrored copy of an outbound notify. */
  config: { sessionId: string };
  /** Send one plain-text WeChat message (applies the emoji policy). */
  sendText: (to: string, text: string) => Promise<void>;
  /** The currently bound account, or null before `clawbot login`. */
  getAccount: () => ResolvedWeixinAccount | null;
  /** Where a notification waits when it cannot go out now (see backlog.ts). */
  backlog?: Backlog;
  /** Why there is no account although one is bound: another DSH runs the bot (monitor-lock.ts). */
  unavailable?: () => string | undefined;
};

/** The name every DSH conversation sees. */
export const NOTIFY_TOOL = "notify_wechat";

/**
 * Put a copy of an outbound notify into the WeChat session's history.
 *
 * Without this the bot is blind to whatever another agent told the user: reply "那怎么办"
 * to one of these messages and the bot has no idea what "那" refers to.
 *
 * `session.append`, not `followup`: an inbox item starts a turn, and the bot
 * would answer a message that was already sent. `user/message`, not
 * `assistant/message`: the latter carries turn/step bookkeeping that cannot be
 * invented safely. The prefix is what makes it legible, and prompt rule C.6
 * tells the bot what to do with one: already delivered, do not repeat.
 *
 * Best effort: the WeChat message is already out, so a mirroring failure must
 * never turn a delivered notify into a reported failure.
 */
export function mirrorIntoSession(
  ctx: Context,
  sessionId: string,
  text: string,
  sender: string,
  note?: string,
  detail?: string,
): boolean {
  try {
    const agent = ctx.agents.get(SessionId(sessionId));
    if (agent === undefined) return false;
    // `detail`: what the user was spared (commands, error text), so the bot can answer a follow-up.
    const spared = detail === undefined || detail.trim() === "" ? "" : `\n（细节，用户那条里没有：${detail.trim()}）`;
    const message = createUserMessage({
      // "Claude 发给用户的", but "DSH 会话「X」发给用户的": no space after a closing bracket.
      content: [{ type: "text", text: `[${sender}${sender.endsWith("」") ? "" : " "}发给用户的${note === undefined ? "" : `，${note}`}] ${text}${spared}` }],
      // v4 refuses the retired `plugin` wrapper; this is the kind the v3→v4
      // converter assigns this producer, so migrated history matches.
      source: { kind: "plugin:clawbot-mcp" } as never,
    });
    agent.session.append("user/message", message, { surfaceOp: "append" });
    logger.info(`notify: mirrored ${text.length} chars into ${sessionId}`);
    return true;
  } catch (err) {
    logger.warn(`notify: mirror failed (message was still delivered): ${String(err).slice(0, 160)}`);
    return false;
  }
}

/**
 * WeChat shows Markdown as typed: `**` and backticks as symbols, a heading's `#` as a `#`. Another
 * conversation's notice is often written for a screen that renders it, so those marks come off
 * before it goes out. Lists and links stay (they still read); a masked address's `***` and a `#3`
 * stay too.
 */
export function plainForWechat(text: string): string {
  return text
    .replace(/^[ \t]*```.*$\n?/gm, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/(?<!\*)\*\*(?!\*)(?=\S)([^*\n]+?)(?<=\S)\*\*(?!\*)/g, "$1")
    .replace(/`/g, "")
    .trim();
}

export type NotifyOutcome =
  | { ok: true; to: string; chars: number; mirrored: boolean; deferred?: false }
  | { ok: true; to: string; chars: number; mirrored: boolean; deferred: true; summary: string; message: string }
  | { ok: false; status: number; message: string };

/**
 * Send `text` to the owner. When it does not go out (WeChat will not let the
 * bot write first, the computer is offline, nothing from the owner yet), keep
 * one sentence for the digest instead (audit A6: until 2.0 only WeChat's window
 * was kept and everything else was lost). It goes after the owner's next message,
 * or as soon as the network is back (backlog.ts KeepWhy). If it cannot be kept
 * either, the error is thrown and nobody is told it was kept.
 *
 * @param source - who is talking, for the digest ("Claude 的通知").
 * @param origin - which conversation, when there is one worth naming.
 * @param ledgerOrigin - what the chat ledger calls it (default `notify`; a task report, a recommendation).
 *   Either way the desktop pet shows it too, at once, even while WeChat keeps it for the digest.
 * @param detail - only for the bot's copy: what the owner is spared (commands, error text).
 */
export async function notifyOwner(
  ctx: Context,
  deps: OwnerNotifyDeps,
  input: { text: string; summary?: string; source: NoticeSource; origin?: string; ledgerOrigin?: Origin; detail?: string },
): Promise<NotifyOutcome> {
  const account = deps.getAccount();
  if (account === null || !account.configured) {
    return { ok: false, status: 503, message: deps.unavailable?.() ?? "no bound WeChat account — run `clawbot login` first" };
  }
  const owner = account.userId;
  if (owner === undefined || owner === "") {
    return { ok: false, status: 503, message: "the bound account has no linked userId; re-run the QR login so it is recorded" };
  }
  const { source, origin, detail } = input;
  const plain = plainForWechat(input.text);
  const text = plain === "" ? input.text : plain;
  const sender = origin === undefined ? source : `${source} 会话「${origin}」`;
  const ledgerOrigin = input.ledgerOrigin ?? "notify";
  try {
    await withOrigin(ledgerOrigin, () => deps.sendText(owner, text));
  } catch (err) {
    if (deps.backlog === undefined) throw err;
    const why = keepWhy(err);
    const given = (input.summary ?? "").trim();
    // In code points, as oneSentence cuts: half an emoji would not survive JSON.
    const summary = given !== "" ? [...given].slice(0, 120).join("") : oneSentence(text);
    // Kept first: if it cannot be, the caller hears the send failed and nothing claims it was kept.
    deps.backlog.add(owner, {
      kind: "notice", at: new Date().toISOString(), source, summary, why,
      ...(origin === undefined ? {} : { origin }),
    });
    // The whole text for the desktop now; the phone gets one sentence of it in the digest.
    noteDeferred(owner, { kind: "text", text, origin: ledgerOrigin });
    logger.info(`notify: not delivered now (${why}: ${String(err).slice(0, 120)}); kept "${summary}" for later`);
    const waits = waitsForUser(why);
    const mirrored = mirrorIntoSession(ctx, deps.config.sessionId, text, sender,
      waits ? "暂未送达，对方下次发消息后合并补发" : "暂未送达，网络恢复后合并补发", detail);
    const now = why === "window"
      ? "微信现在不让 bot 主动发消息（机主有一段时间没发消息了）"
      : why === "token" ? "还没收到过机主的消息，微信不让 bot 先发"
        : why === "offline" ? "电脑现在连不上微信的服务器（多半是没联网）" : `这次没发出去（${sendFailure(err).reason}）`;
    const when = waits ? "机主下次发消息、bot 回复之后" : "网络恢复后";
    return {
      ok: true,
      deferred: true,
      to: owner,
      chars: text.length,
      summary,
      mirrored,
      message: `${now}。这条已存下，${when}，会和其他没送达的消息按时间合并成一条补发，这条只保留一句：${summary}`,
    };
  }
  logger.info(`notify: sent ${text.length} chars to the owner (${sender})`);
  const mirrored = mirrorIntoSession(ctx, deps.config.sessionId, text, sender, undefined, detail);
  return { ok: true, to: owner, chars: text.length, mirrored };
}

/** A conversation's title, else its folder, else its short id: how the owner will recognise it. */
async function originOf(ctx: Context, sessionId: string): Promise<string> {
  try {
    const { rows } = await listDshSessions(ctx);
    const row = rows.find((r) => r.id === sessionId);
    if (row?.title !== undefined) return row.title;
    const folder = row?.cwd?.split(/[\\/]/).filter((s) => s !== "").pop();
    if (folder !== undefined) return folder;
  } catch {
    // fall through to the id
  }
  return sessionId.slice(0, 8);
}

/**
 * Who serves the tool. DSH re-applies this plugin on a hot reload without
 * disposing the old instance (instance-guard.ts), so the tool is registered
 * once per process and reads the NEWEST instance's dependencies from here; a
 * closure would keep sending through the superseded one.
 */
type NotifySlot = { ctx: Context; deps: OwnerNotifyDeps; registered: boolean };
const SLOT = Symbol.for("clawbot.notify-wechat");
const slots = globalThis as unknown as Record<symbol, NotifySlot | undefined>;

/**
 * Register `notify_wechat` for every DSH conversation.
 *
 * @param ctx - the plugin's ROOT context: a tool registered there is global.
 */
export function registerOwnerNotifyTool(ctx: Context, deps: OwnerNotifyDeps): void {
  const existing = slots[SLOT];
  if (existing?.registered === true) {
    existing.ctx = ctx;
    existing.deps = deps;
    logger.info(`${NOTIFY_TOOL}: already registered in this process; now served by the newest instance`);
    return;
  }
  const slot: NotifySlot = { ctx, deps, registered: false };
  slots[SLOT] = slot;
  const serving = (): NotifySlot => slots[SLOT] ?? slot;
  const tool = (
    defineTool({
      name: NOTIFY_TOOL,
      description:
        "Send a WeChat message to the owner of this computer (the person who linked the WeChat bot). "
        + "Use it when the owner asked to be told on WeChat, when a long task finishes or fails, or when it "
        + "needs a decision while they are away. Write it like a WeChat message: one or two plain sentences "
        + "in the owner's language, no lists, no Markdown (WeChat shows ** and # as they are). They read it on "
        + "their phone without this conversation in front of them, so say which task it is about. Do not use it for "
        + "ordinary replies — they are shown here. If it cannot go out now (WeChat will not let the bot write "
        + "first because the owner has been silent for about a day, or this computer is offline), the message is "
        + "kept: it goes after their next WeChat message, or as soon as the network is back; the result says so. "
        + "Do not send it again.",
      parameters: {
        text: { type: "string", required: true, description: "The message, as the owner should read it: one or two plain sentences." },
        summary: {
          type: "string",
          description: "Optional one-sentence version, used if the message has to wait and is folded into a digest.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            summary: { type: "string", required: true },
          },
        },
        render: (_args, value) => [{ type: "text", text: value.summary }],
      },
      async execute(args, exec) {
        const { ctx, deps } = serving();
        const { text, summary } = args as { text?: string; summary?: string };
        const body = (text ?? "").trim();
        if (body === "") return { ok: false, summary: "消息是空的,没有发送" };
        const caller = String((exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id ?? "");
        if (caller !== "" && caller === deps.config.sessionId) {
          return { ok: false, summary: "这是微信会话本身:直接用 send_wechat_text 回复。" };
        }
        const origin = caller === "" ? undefined : await originOf(ctx, caller);
        try {
          const outcome = await notifyOwner(ctx, deps, {
            text: body,
            ...(typeof summary === "string" ? { summary } : {}),
            source: "DSH",
            ...(origin === undefined ? {} : { origin }),
          });
          if (!outcome.ok) return { ok: false, summary: `没发出去:${outcome.message}` };
          if (outcome.deferred === true) return { ok: true, summary: outcome.message };
          return { ok: true, summary: `已发到机主微信(${outcome.chars} 字)。` };
        } catch (err) {
          logger.warn(`${NOTIFY_TOOL}: ${String(err).slice(0, 200)}`);
          return { ok: false, summary: `没发出去:${String(err).slice(0, 200)}` };
        }
      },
    })
  );
  const register = (): (() => void) => {
    const off = ctx.tools.register(tool);
    slot.registered = true;
    return () => {
      off();
      // If the host ever does dispose this instance, the next one registers again.
      if (slots[SLOT] === slot) slot.registered = false;
    };
  };
  const scoped = ctx as unknown as { effect?: (fn: () => () => void, label?: string) => void };
  if (typeof scoped.effect === "function") scoped.effect(register, `clawbot: ${NOTIFY_TOOL}`);
  else register();
  logger.info(`${NOTIFY_TOOL}: registered for every DSH conversation except ${deps.config.sessionId}`);
}
