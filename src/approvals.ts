/**
 * Approval relay: forwards `approval/request` questions for WeChat-owned
 * agents into WeChat and maps the owner's reply back to an approval outcome.
 *
 * Follows the ACP-bridge pattern: the listener only answers requests whose
 * agent belongs to the WeChat session and delegates everything else with
 * `next()`.
 *
 * - Only the account owner is asked, whoever the round answers (audit C5): a
 *   round for someone else on the allow list is chat only, and a permission
 *   request raised in it still goes to the owner, saying whose round it is.
 * - The question says what will run: the tool and a readable summary of the
 *   call's command or arguments (audit A5), on one line with line breaks and
 *   hidden characters shown; a long one keeps its beginning and its end.
 *   Without one it says so and suggests 拒绝. Only an explicit 同意 (or the
 *   like) allows.
 * - It waits `approvalTimeoutMs` (10 minutes by default); time running out
 *   counts as a no, and the owner is told (audit C7).
 * - A round nobody is chatting in (a reminder, a 「任务」) waits for nobody:
 *   the owner is told in plain words that it needs their confirmation and
 *   will be done when they are back, and the request ends at once (C7).
 * - A turn typed in the web UI is passed on (`next`): the web page asks.
 */
import type { Context } from "@deepseek-ai/cordis";
import type { ApprovalOutcome, ApprovalRequest } from "@deepseek-ai/dsh-user-approval";

import type { ClawbotConfig } from "./config.js";
import type { OwnerAnswer } from "./mac-calendar.js";
import { PendingRegistry } from "./pending.js";
import { logger } from "./ilink/util/logger.js";

// NOTE: no \b word boundaries here — JS \b does not match CJK text, so
// "同意" would never match a pattern like /^同意\b/.
// Only an explicit yes allows (audit A5): not 好 / 是 / 可以 / ok / y, which are
// often just "I see" and here would run a command.
const YES_RE = /^(同意|允许|批准|确认|同意执行|允许执行|确认执行|yes|allow|approve)$/i;
const NO_RE = /^(拒绝|不同意|不允许|不行|不要|否|no|n|reject|deny)$/i;

export function parseApprovalReply(text: string): "yes" | "no" {
  // Trim and strip trailing punctuation before matching.
  const trimmed = text.trim().replace(/[\s，。！!？?,.、；;：:]+$/g, "");
  if (YES_RE.test(trimmed)) return "yes";
  if (NO_RE.test(trimmed)) return "no";
  // Anything else is treated as a rejection (fail closed).
  return "no";
}

/** A backslash, to write a hidden character out as \u{202E}. */
const BACKSLASH = String.fromCharCode(92);
/** Line breaks of every kind: shown as ⏎. */
const LINE_BREAK = /\r\n|[\r\n\p{Zl}\p{Zp}]/gu;
/** Other runs of whitespace (tabs, odd spaces): shown as one space. */
const SPACE_RUN = /[\t\v\f\p{Zs}]+/gu;
/** Control and format characters (U+202E turns the text after it around, zero-width ones hide), lone surrogates. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}]/u;
/** The longest command shown whole; a longer one keeps its beginning and its end. */
const COMMAND_MAX = 600;

/**
 * Model-written text as what it shows on one line (audit A5), one piece per character so a cut never
 * splits one: a line break is ⏎, so a command after it cannot pass for part of the one before and no
 * line can pose as one of the question's own; other whitespace runs are one space; control and format
 * characters are written out (\u{202E}), so none can turn the text around or hide part of it.
 */
function pieces(text: string): string[] {
  const flat = text.trim().replace(LINE_BREAK, " ⏎ ").replace(SPACE_RUN, " ");
  return Array.from(flat, (c) => (HIDDEN.test(c) ? `${BACKSLASH}u{${c.codePointAt(0)!.toString(16).toUpperCase()}}` : c));
}

/**
 * Model-written text on one line, at most about `max` characters (pieces). A longer one keeps its
 * beginning and its end, where a command's `| sh` or `; rm …` tends to be, and says how long it was, how
 * much in between is not shown, and `advice` if given.
 */
function oneLine(text: string, max = 200, advice?: string): string {
  const all = pieces(text);
  const width = (list: readonly string[]): number => list.reduce((n, piece) => n + piece.length, 0);
  if (width(all) <= max) return all.join("");
  const tailMax = Math.floor(max / 3);
  const head: string[] = [];
  let used = 0;
  for (const piece of all) {
    if (used + piece.length > max - tailMax) break;
    head.push(piece);
    used += piece.length;
  }
  const tail: string[] = [];
  used = 0;
  for (let i = all.length - 1; i >= head.length; i -= 1) {
    if (used + all[i]!.length > tailMax) break;
    tail.unshift(all[i]!);
    used += all[i]!.length;
  }
  const left = all.length - head.length - tail.length;
  return `${head.join("").trimEnd()} … ${tail.join("").trimStart()}`
    + `（共 ${Array.from(text.trim()).length} 字，中间 ${left} 字没显示${advice === undefined ? "" : `，${advice}`}）`;
}

/** How many characters (code points, as 「共 N 字」 counts them) a text argument has; 0 for anything else. */
function chars(value: unknown): number {
  return typeof value === "string" ? Array.from(value).length : 0;
}

/** The files a change touches, each 「新建 / 改 / 删除 <path>」: the first five shown, cleaned and shortened. */
function changedFiles(files: readonly string[]): string {
  const shown = files.slice(0, 5).map((f) => oneLine(f, 120)).join("、");
  return `改文件：${shown}${files.length > 5 ? ` 等 ${files.length} 个` : ""}`;
}

/**
 * str_replace_editor's commands (dsh-tool-str-replace-editor, DSH 0.2.2 and 0.3; the same name and shape
 * elsewhere): its `command` names an edit, not a shell command, so the call is told as the file it reads
 * or writes and how much (audit A5, G1c), never as 「运行命令：create」.
 */
const EDITOR_COMMANDS: ReadonlySet<string> = new Set(["view", "create", "str_replace", "insert", "undo_edit"]);

/**
 * What a tool call will do, in a few readable words (audit A5): the command for a shell, the files for a
 * write, an edit or a patch, the address for a fetch, else the arguments themselves; shortened. Arguments
 * come parsed or as the model's JSON text. Undefined when there is nothing to show.
 */
export function describeCall(name: string, rawArgs: unknown): string | undefined {
  let args: unknown = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return rawArgs.trim() === "" ? undefined : `参数：${oneLine(rawArgs)}`;
    }
  }
  if (args === null || typeof args !== "object") return undefined;
  const a = args as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const value = a[key];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };
  const edit = text("command");
  if (/str_replace|text_editor/.test(name) && edit !== undefined && EDITOR_COMMANDS.has(edit)) {
    const file = text("path") ?? text("file_path");
    const where = file === undefined ? "（没有写是哪个文件）" : oneLine(file, 160);
    if (edit === "create") return `写文件：${where}（${chars(a.file_text)} 字）`;
    if (edit === "str_replace") return `改文件：${where}（把一段 ${chars(a.old_str)} 字换成 ${chars(a.new_str)} 字）`;
    if (edit === "insert") {
      const line = typeof a.insert_line === "number" && Number.isFinite(a.insert_line) ? a.insert_line : "?";
      return `改文件：${where}（在第 ${line} 行后插入 ${chars(a.new_str)} 字）`;
    }
    if (edit === "undo_edit") return `改文件：${where}（撤销上一次修改）`;
    return `读文件：${where}`;
  }
  const command = text("command") ?? text("cmd") ?? text("script") ?? text("code");
  if (command !== undefined) {
    const where = text("workdir") ?? text("cwd") ?? text("directory");
    return `运行命令：${oneLine(command, COMMAND_MAX, "拿不准就回「拒绝」")}${where === undefined ? "" : `（在 ${oneLine(where, 120)} 里）`}`;
  }
  const patch = text("patch") ?? text("input");
  if (patch !== undefined && /\*\*\* (?:Add|Update|Delete) File: /.test(patch)) {
    // An update followed by 「*** Move to: <path>」 moves the file (dsh-fs-patch, as Codex's apply_patch): both paths show.
    return changedFiles([...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$(?:\r?\n\*\*\* Move to: (.+)$)?/gm)].map((m) =>
      (m[1] === "Update" && m[3] !== undefined && m[3].trim() !== "" ? `改名 ${m[2]!.trim()} → ${m[3].trim()}`
        : `${m[1] === "Add" ? "新建" : m[1] === "Delete" ? "删除" : "改"} ${m[2]!.trim()}`)));
  }
  const file = text("path") ?? text("file_path") ?? text("filePath") ?? text("file");
  if (file !== undefined) {
    const verb = name === "write" ? "写文件" : /edit|patch/.test(name) ? "改文件" : /read|view|image/.test(name) ? "读文件" : "文件";
    const size = typeof a.content === "string" ? `（${chars(a.content)} 字）` : "";
    return `${verb}：${oneLine(file, 160)}${size}`;
  }
  const url = text("url") ?? text("uri");
  if (url !== undefined) return `打开网址：${oneLine(url)}`;
  let json: string;
  try {
    json = JSON.stringify(args);
  } catch {
    return undefined;
  }
  return json === "{}" || json === "[]" ? "（没有参数）" : `参数：${oneLine(json)}`;
}

/** How long, in words: 「10 分钟」, 「45 秒」. */
function duration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

/** What the owner is asked (audit A5): the tool, what it will do, the reason given, whose round it is. */
export function approvalQuestion(input: {
  toolName: string;
  reason?: string | undefined;
  /** The tool call the request is about, when it was found (its name and arguments). */
  call?: { name: string; args: unknown } | undefined;
  /** What will run, when the asker worked it out itself (Codex's requests, codexApprovalQuestion); cleaned already. */
  what?: string | undefined;
  /** Lines after 要做的事 (cleaned already): what else the request asks for. */
  notes?: readonly string[] | undefined;
  /** Whose round it is, when that is not the owner's (C5). */
  guest?: string | undefined;
  timeoutMs: number;
  /** Who asks (default DSH) and where the owner can look when nothing can be shown (default the web page). */
  asker?: string | undefined;
  lookIn?: string | undefined;
}): string {
  const what = input.what ?? (input.call === undefined ? undefined : describeCall(input.call.name, input.call.args));
  const lines = [
    `【${input.asker ?? "DSH"} 权限请求】`,
    `工具：${oneLine(input.toolName, 80)}`,
    what === undefined ? `要做的事：看不到具体命令，建议回「拒绝」，或者去${input.lookIn ?? "网页上"}看。` : `要做的事：${what}`,
    ...(input.notes ?? []),
    `原因：${input.reason === undefined || input.reason.trim() === "" ? "（没有给）" : oneLine(input.reason)}`,
  ];
  if (input.guest !== undefined) lines.push(`（这一轮在回复白名单里的 ${oneLine(input.guest, 80)}，不是你本人；只有你能批。）`);
  lines.push(input.timeoutMs > 0 ? `请回复：同意 / 拒绝（${duration(input.timeoutMs)}内不回就按拒绝）` : "请回复：同意 / 拒绝");
  return lines.join("\n");
}

/**
 * One file a Codex fileChange item announced (its `changes`): the path, add / delete / update, and for an
 * update that moves the file (`kind.move_path`) the path it moves to.
 */
export type CodexFileChange = { path: string; kind?: string; movePath?: string };

/**
 * What the owner is asked when Codex wants to run a command or change files (codex-peer.ts, the app-server's
 * item/commandExecution/requestApproval and item/fileChange/requestApproval): the same readable, cleaned
 * question as DSH's own (audit A5). A command shows as a shell call does (its beginning and end when long,
 * line breaks as ⏎, hidden characters written out), with the host it wants to reach when the request is
 * about the network (networkApprovalContext); input for a command that is already running (kind
 * writeStdin) says so and that the input cannot be seen; a kind this does not know is not passed off as a
 * command. A file change shows the files Codex last listed for that item (a move as its old and new path),
 * when it did, and a wider write root it asks for. Everything in it comes from Codex: none of it is sent as
 * it is.
 */
export function codexApprovalQuestion(input: {
  method: string;
  params: Record<string, unknown>;
  /** The files Codex listed for the item (item/started, then item/fileChange/patchUpdated), when it did. */
  files?: readonly CodexFileChange[] | undefined;
  timeoutMs: number;
}): string {
  const p = input.params;
  const textOf = (value: unknown): string | undefined => {
    const joined = Array.isArray(value) ? value.filter((v) => typeof v === "string").join(" ") : value;
    return typeof joined === "string" && joined.trim() !== "" ? joined : undefined;
  };
  const reason = textOf(p.reason);
  const ask = { asker: "Codex", lookIn: " Codex 里", reason, timeoutMs: input.timeoutMs };
  if (input.method === "item/fileChange/requestApproval") {
    const files = (input.files ?? []).filter((f) => typeof f?.path === "string" && f.path.trim() !== "");
    const verb = (kind: string | undefined): string => (kind === "add" ? "新建" : kind === "delete" ? "删除" : "改");
    const line = (f: CodexFileChange): string => {
      const to = f.movePath?.trim();
      return to !== undefined && to !== "" && to !== f.path.trim() ? `改名 ${f.path.trim()} → ${to}` : `${verb(f.kind)} ${f.path.trim()}`;
    };
    const root = textOf(p.grantRoot);
    return approvalQuestion({
      ...ask, toolName: "Codex（改文件）",
      what: files.length === 0 ? "改文件，但看不到是哪些文件，建议回「拒绝」，或者去 Codex 里看。" : changedFiles(files.map(line)),
      notes: root === undefined ? [] : [`还要放开写入的目录：${oneLine(root, 160)}`],
    });
  }
  const command = textOf(p.command);
  const cwd = textOf(p.cwd);
  const network = p.networkApprovalContext;
  const notes: string[] = [];
  if (network !== null && typeof network === "object") {
    const host = textOf((network as { host?: unknown }).host);
    const protocol = textOf((network as { protocol?: unknown }).protocol);
    notes.push(`还要联网：${host === undefined ? "（没写连到哪里）" : oneLine(host, 160)}${protocol === undefined ? "" : `（${oneLine(protocol, 40)}）`}`);
  }
  const kind = textOf(p.kind);
  if (kind === "writeStdin") {
    return approvalQuestion({
      ...ask, toolName: "Codex（往运行中的命令输入）", notes,
      what: `往正在运行的命令${command === undefined ? "" : `（${oneLine(command, 200)}）`}里输入内容，看不到具体输入，建议回「拒绝」，或者去 Codex 里看。`,
    });
  }
  if (kind !== undefined && kind !== "command" && kind !== "humanCommand") {
    return approvalQuestion({
      ...ask, toolName: "Codex", notes: [...(command === undefined ? [] : [`相关的命令：${oneLine(command, COMMAND_MAX)}`]), ...notes],
      what: `Codex 说这一项是「${oneLine(kind, 40)}」，不知道具体要做什么，建议回「拒绝」，或者去 Codex 里看。`,
    });
  }
  return approvalQuestion({
    ...ask, toolName: "Codex（运行命令）", notes,
    what: command === undefined ? undefined : describeCall("bash", { command, ...(cwd === undefined ? {} : { cwd }) }),
  });
}

/** What the approval relay needs from the bridge (bridge.ts); a test hands in a stand-in. */
export type ApprovalBridge = {
  isWechatSession(sessionId: string): boolean;
  /** Whom the running round's replies go to; undefined for a web-UI turn. */
  readonly activeSender: string | undefined;
  /** The account owner's WeChat id. */
  ownerId?(): string | undefined;
  /**
   * Who the round answers: the owner, someone else on the allow list, or nobody (a reminder, a 「任务」);
   * `web` when it was decided from a message typed in the web UI.
   */
  round?(): { kind: "owner" | "guest" | "nobody"; who?: string; web?: boolean } | undefined;
  /** One of the session's latest tool calls by its id (A5). */
  callOf?(callId: unknown): { name: string; args: unknown } | undefined;
  /** Nobody is chatting: tell the owner it waits for them (C7). */
  deferToOwner?(what: string): boolean;
  /** A desktop turn's approvals are asked in the desktop pet. */
  desktopApproval?(): { ask: (question: string, timeoutMs: number, signal?: AbortSignal) => Promise<OwnerAnswer>; say: (text: string) => void } | undefined;
};

/** Timers, injectable for tests. */
export type ApprovalClock = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  now: () => number;
};
const SYSTEM_CLOCK: ApprovalClock = {
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export class ApprovalRelay {
  private readonly config: Pick<ClawbotConfig, "approvalTimeoutMs">;
  private readonly getBridge: () => ApprovalBridge | null;
  private readonly pending: PendingRegistry;
  private readonly sendText: (to: string, text: string) => Promise<void>;
  private readonly clock: ApprovalClock;

  constructor(deps: {
    config: Pick<ClawbotConfig, "approvalTimeoutMs">;
    /** Returns the live bridge, or null while the monitor is not running. */
    getBridge: () => ApprovalBridge | null;
    pending: PendingRegistry;
    sendText: (to: string, text: string) => Promise<void>;
    clock?: ApprovalClock;
  }) {
    this.config = deps.config;
    this.getBridge = deps.getBridge;
    this.pending = deps.pending;
    this.sendText = deps.sendText;
    this.clock = deps.clock ?? SYSTEM_CLOCK;
  }

  /**
   * Register the `approval/request` waterfall listener on the root context, first in line. DSH 0.3's web
   * gateway answers the same waterfall by holding the request for a browser, with no deadline and whether
   * or not a page is open; listening after it, the WeChat session's questions never reached the owner and
   * nothing timed out. Other sessions are passed on (`next`) untouched.
   */
  register(ctx: Context): void {
    ctx.on(
      "approval/request",
      (req: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => this.answer(req, next),
      true,
    );
  }

  private async answer(
    req: ApprovalRequest,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const bridge = this.getBridge();
    if (!bridge || !bridge.isWechatSession(req.agent.id)) {
      return next();
    }

    const timeoutMs = this.config.approvalTimeoutMs;
    const call = bridge.callOf?.(req.callId);
    const round = bridge.round?.();
    const question = approvalQuestion({
      toolName: req.toolName,
      reason: req.reason,
      call,
      guest: round?.kind === "guest" ? round.who ?? "别人" : undefined,
      timeoutMs,
    });

    // Answering the owner at the computer (a [电脑消息] turn): ask in the desktop
    // pet, where their answer comes in. Same reading of the answer and the same
    // timeout; withdrawn when the turn stops, so no later message is taken as it.
    const desktop = bridge.desktopApproval?.();
    if (desktop !== undefined) {
      const answer = await desktop.ask(question, timeoutMs, req.signal);
      if (answer.status === "timeout") {
        desktop.say(timedOut(timeoutMs));
        return "rejected";
      }
      if (answer.status !== "answered") return "cancelled";
      const decision = parseApprovalReply(answer.reply);
      desktop.say(decision === "yes" ? "已批准。" : "已拒绝。");
      return decision === "yes" ? "allowed-once" : "rejected";
    }

    // A round nobody is chatting in (a reminder, a 「任务」) waits for nobody (audit C7): the owner is told
    // in plain words that this waits for them, the bot is told it was said, and the request ends now.
    if (round?.kind === "nobody") {
      const what = call === undefined ? undefined : describeCall(call.name, call.args);
      bridge.deferToOwner?.(`用 ${req.toolName}${what === undefined ? "" : ` ${what}`}`);
      logger.info(`approval: ${req.toolName} in a round nobody is chatting in; the owner was told it waits for them`);
      return "unavailable";
    }

    // A turn typed in the web UI, with nobody on WeChat in it: the owner is at the web page, and its
    // question is the web page's to ask (the host's web gateway on DSH 0.3, the web client on 0.2.2), as
    // before this relay went first in line. Not a turn whose origin nothing says: that one still fails closed.
    if (!bridge.activeSender && round?.web === true && round.kind === "owner") {
      logger.info(`approval: ${req.toolName} in a turn typed in the web UI; the web page asks`);
      return next();
    }

    // Only the owner answers (audit C5), whoever the round answers.
    const owner = bridge.ownerId?.();
    if (!owner) {
      logger.warn(`approval: no owner known for agent ${req.agent.id}; failing closed`);
      return "unavailable";
    }
    if (!bridge.activeSender) {
      logger.warn(`approval: no active WeChat sender for agent ${req.agent.id}; failing closed`);
      return "unavailable";
    }

    try {
      await this.sendText(owner, question);
    } catch (err) {
      logger.error(`approval: failed to send question to the owner: ${String(err)}`);
      return "unavailable";
    }
    // The send can take seconds. If the turn was stopped meanwhile, the abort
    // already fired and a listener added now would never run — the entry would
    // then sit in the queue and swallow the owner's next message.
    if (req.signal?.aborted) return "cancelled";
    const askedAt = this.clock.now();

    return new Promise<ApprovalOutcome>((resolveOutcome) => {
      let settled = false;
      let timer: unknown;
      const settle = (outcome: ApprovalOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) this.clock.clearTimeout(timer);
        req.signal?.removeEventListener("abort", withdraw);
        resolveOutcome(outcome);
      };

      const answer: { tag: string; sender: string; notBefore: number; resolve: (reply: string | null) => void } = {
        tag: "approval",
        sender: owner,
        // Delivered just now: a message the owner wrote before this is not the answer.
        notBefore: askedAt,
        resolve: (reply) => {
          // Already withdrawn: no stray 已批准/已拒绝 for a request that is gone.
          if (settled) return;
          if (reply === null) {
            settle("cancelled");
            return;
          }
          const decision = parseApprovalReply(reply);
          void this.sendText(owner, decision === "yes" ? "已批准。" : "已拒绝。").catch(() => {});
          settle(decision === "yes" ? "allowed-once" : "rejected");
        },
      };
      this.pending.push(answer);

      // Withdraw the question when the requesting turn is aborted. Leaving the
      // entry queued would make the owner's next WeChat message answer a request
      // nobody is waiting on — and eat that message.
      const withdraw = (): void => {
        this.pending.remove(answer);
        settle("cancelled");
      };
      req.signal?.addEventListener("abort", withdraw, { once: true });

      // Time running out counts as a no (audit C7), and the owner hears so: a 同意 after it would do nothing.
      if (timeoutMs > 0) {
        timer = this.clock.setTimeout(() => {
          if (settled) return;
          this.pending.remove(answer);
          settle("rejected");
          logger.info(`approval: ${req.toolName} got no answer in ${duration(timeoutMs)}; rejected`);
          void this.sendText(owner, timedOut(timeoutMs)).catch(() => {});
        }, timeoutMs);
      }
    });
  }
}

/** What the owner is told when an approval question ran out of time; `asker` names who asked (Codex). */
export function timedOut(ms: number, asker?: string): string {
  return `刚才那条${asker === undefined ? "" : ` ${asker} `}权限请求 ${duration(ms)}没人回，按拒绝处理了，没有执行。`;
}
