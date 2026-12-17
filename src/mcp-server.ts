/** Standard stdio MCP facade over the plugin's authenticated, local HTTP routes. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CODEX_PROGRESS_STATES } from "./codex-progress.js";
import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { mcpAddressPath } from "./mcp-address.js";
import { processAlive } from "./monitor-lock.js";

/** Where `dsh web` listens unless told otherwise. */
const DEFAULT_ORIGIN = "http://127.0.0.1:3080";

export class ClawbotMcpClient {
  /** CLAWBOT_DSH_URL (or the option): fixed. Without it the host is looked up per request. */
  private readonly configured: URL | undefined;
  private readonly tokenFile: string;
  private readonly inboxTokenFile: string;

  constructor(options: { url?: string; tokenFile?: string; inboxTokenFile?: string } = {}) {
    const configured = options.url ?? process.env.CLAWBOT_DSH_URL;
    if (configured !== undefined) {
      const url = loopbackOrigin(configured);
      if (url === undefined) {
        throw new Error("CLAWBOT_DSH_URL must be a loopback HTTP(S) origin without credentials, a path, or a query");
      }
      this.configured = url;
    }
    this.tokenFile = options.tokenFile ?? process.env.CLAWBOT_MCP_TOKEN_FILE ?? path.join(resolveStateDir(), "mcp-token");
    this.inboxTokenFile = options.inboxTokenFile ?? process.env.CLAWBOT_INBOX_TOKEN_FILE ?? path.join(resolveStateDir(), "inbox-token");
  }

  /**
   * The bot's inbox (inbox-route.ts), with its own token: a job (POST) or the
   * states of jobs (GET). Separate from the MCP bridge's routes and token.
   */
  async inbox(body?: Record<string, unknown>, query?: URLSearchParams): Promise<Record<string, unknown>> {
    let token: string;
    try { token = (await readFile(this.inboxTokenFile, "utf8")).trim(); }
    catch { throw new Error("Cannot read the inbox token. Switch the inbox on in DSH (Plugins → wechat-clawbot) or configure CLAWBOT_INBOX_TOKEN_FILE."); }
    if (!token) throw new Error("The inbox token is empty; switch the inbox on in DSH first");
    const response = await this.fetchHost("/plugins/clawbot/inbox", token, body, query, 30_000);
    let result: Record<string, unknown>;
    try { result = await response.json() as Record<string, unknown>; }
    catch { throw new Error(`Inbox HTTP ${response.status}: not JSON (is this DSH with the inbox?)`); }
    if (!response.ok || result.ok !== true) {
      const why = typeof result.message === "string" ? result.message : typeof result.error === "string" ? result.error : "request failed";
      throw new Error(`Inbox HTTP ${response.status}: ${why}`);
    }
    return result;
  }

  /**
   * The host's address: the configured one, else the one the running plugin
   * wrote down (DSH Desktop takes a new port at every launch, and `dsh web` may
   * run on another --port), else dsh web's 3080. Read again for every request,
   * so a host that restarted on a new port is found without restarting this
   * MCP server.
   */
  get base(): URL {
    return this.configured ?? recordedOrigin() ?? new URL(DEFAULT_ORIGIN);
  }

  /** One request to the host at `base`, GET without a body and POST with one. */
  private async fetchHost(
    route: string, token: string, body: Record<string, unknown> | undefined, query: URLSearchParams | undefined, timeoutMs: number,
  ): Promise<Response> {
    const send = (base: URL): Promise<Response> => {
      const url = new URL(route, base);
      if (query) url.search = query.toString();
      return fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Never forward the local secret to a redirected endpoint.
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    };
    const base = this.base;
    try {
      return await send(base);
    } catch (err) {
      // A written-down address that refuses the connection belongs to a host
      // that has gone (DSH Desktop closed, say): try dsh web's 3080 once, as
      // before the file existed. Nothing reached a server, so even a send is
      // safe to repeat.
      const refused = (err as { cause?: { code?: unknown } }).cause?.code === "ECONNREFUSED";
      if (this.configured !== undefined || base.href === new URL(DEFAULT_ORIGIN).href || !refused) throw err;
      return send(new URL(DEFAULT_ORIGIN));
    }
  }

  async request(route: string, body?: Record<string, unknown>, query?: URLSearchParams): Promise<Record<string, unknown>> {
    let token: string;
    try { token = (await readFile(this.tokenFile, "utf8")).trim(); }
    catch { throw new Error("Cannot read the MCP bridge token. Start DSH or configure CLAWBOT_MCP_TOKEN_FILE."); }
    if (!token) throw new Error("MCP bridge token is empty; start DSH first");
    const waitMs = typeof body?.waitMs === "number" ? body.waitMs : 120_000;
    const response = await this.fetchHost(`/plugins/clawbot/mcp/${route}`, token, body, query,
      body?.waitForReply === true ? Math.min(600_000, waitMs) + 5_000 : 30_000);
    const result = await response.json() as Record<string, unknown>;
    if (!response.ok || result.ok !== true) {
      throw new Error(`DSH bridge HTTP ${response.status}: ${typeof result.message === "string" ? result.message : "request failed"}`);
    }
    return result;
  }

  async wechatSession(): Promise<Record<string, unknown>> {
    const sessions = await this.request("sessions");
    if (typeof sessions.wechatSessionId !== "string") throw new Error("DSH plugin needs the Codex bridge update");
    const history = await this.request("read", { sessionId: sessions.wechatSessionId, limit: 20 });
    return { sessionId: sessions.wechatSessionId, messages: history.messages };
  }
}

/** A loopback HTTP(S) origin with nothing else in it, or undefined. */
function loopbackOrigin(raw: string): URL | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (!["http:", "https:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== "/") return undefined;
  return url;
}

/**
 * The address in `<state>/mcp-url` (see mcp-address.ts), when usable: never one
 * whose writer has exited, since another program may listen on that port now.
 */
function recordedOrigin(): URL | undefined {
  try {
    const [address, writer] = readFileSync(mcpAddressPath(), "utf8").split(/\r?\n/);
    const pid = Number(/^(\d+)-/.exec(writer ?? "")?.[1]);
    if (Number.isInteger(pid) && pid > 0 && !processAlive(pid)) return undefined;
    return loopbackOrigin(address.trim());
  } catch {
    return undefined;
  }
}

export function createClawbotMcpServer(client = new ClawbotMcpClient()): McpServer {
  const server = new McpServer({ name: "wechat-clawbot", version: "2.0.0" });
  const text = z.string().trim().min(1).max(32_000);
  const sessionId = z.string().trim().min(1).max(256);
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  // Honest hints matter here: Codex decides from them whether to ask before a
  // call. Driving a DSH agent can run commands outside Codex's sandbox, and a
  // notification leaves the machine, so both must prompt. Only the progress
  // report is a local, additive write.
  const drives = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const messages = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const records = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const call = async (operation: () => Promise<Record<string, unknown>>) => {
    try {
      const result = await operation();
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : "DSH bridge request failed" }] };
    }
  };

  server.registerTool("dsh_list_sessions", {
    description: "List DSH conversations and their live states. wechatSessionId identifies the conversation used by WeChat Clawbot.",
    inputSchema: {}, annotations: readOnly,
  }, () => call(() => client.request("sessions")));
  server.registerTool("dsh_get_wechat_session", {
    description: "Read the configured DSH WeChat conversation and recent text. Use it to understand messages received by Clawbot.",
    inputSchema: {}, annotations: readOnly,
  }, () => call(async () => ({ ok: true, ...await client.wechatSession() })));
  server.registerTool("dsh_read_session", {
    description: "Read recent text from a selected DSH conversation without starting any work.",
    inputSchema: { sessionId, limit: z.number().int().min(1).max(200).optional() }, annotations: readOnly,
  }, (args) => call(() => client.request("read", args)));
  server.registerTool("dsh_send_to_session", {
    description: "Send a user-authorized message to a selected live DSH conversation. This drives that conversation; it does not send a WeChat notification. List sessions first.",
    inputSchema: {
      sessionId, text, waitForReply: z.boolean().optional(), waitMs: z.number().int().min(1_000).max(600_000).optional(),
    }, annotations: drives,
  }, (args) => call(() => client.request("send", args)));
  server.registerTool("dsh_notify_wechat", {
    description: "Send one user-authorized text notification to the QR-linked WeChat owner. The recipient is fixed. A Codex-labelled copy is recorded in the DSH WeChat conversation. If it cannot go out now (WeChat will not let the bot write first because the owner has not messaged it for a while, or the computer is offline), the notification is kept and sent later in one digest (after the owner's next message, or once the network is back), reduced to `summary`; the result then says deferred: true. Do not retry.",
    inputSchema: {
      text,
      summary: z.string().trim().min(1).max(120).optional()
        .describe("One short sentence summing up the notification, used if it has to wait for a later digest. Omit to use its first sentence."),
    },
    annotations: messages,
  }, (args) => call(() => client.request("notify", { ...args, source: "Codex" })));
  server.registerTool("dsh_report_codex_progress", {
    description: "Publish current Codex task progress for DSH/Clawbot to query. Call at meaningful milestones and completion; use the selected Codex thread id. This stores a timestamped report and does not notify WeChat by itself.",
    inputSchema: {
      threadId: sessionId, state: z.enum(CODEX_PROGRESS_STATES), summary: z.string().trim().min(1).max(4_000),
      cwd: z.string().min(1).max(4_096).optional(), turnId: sessionId.optional(),
    }, annotations: records,
  }, (args) => call(() => client.request("codex/report", args)));
  server.registerTool("dsh_read_codex_progress", {
    description: "Read the latest timestamped Codex progress reports held by Clawbot. Reports are cached observations; check updatedAt before calling a task currently running.",
    inputSchema: { threadId: sessionId.optional() }, annotations: readOnly,
  }, (args) => call(() => client.request("codex/progress", undefined, args.threadId ? new URLSearchParams({ threadId: args.threadId }) : undefined)));
  // The bot's inbox. The job's source is the MCP client's own name (claude-code, codex-mcp-client…), so the board says who sent it.
  const source = (): string => {
    const name = (server.server.getClientVersion()?.name ?? "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 32);
    return name === "" ? "mcp" : name;
  };
  const jobId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, "letters, digits and . _ : - only, at most 128");
  server.registerTool("dsh_inbox_post", {
    description: "Hand the WeChat bot (a DSH agent on this computer) a job the user asked to give it. The job waits on the bot's "
      + "board until its next round (on the clock, hourly by default), then a DSH task with the computer's own permissions does it; "
      + "the result goes to the owner on WeChat and the desktop pet (held overnight, 22:00–08:00, until the first round after 08:00). "
      + "Keep the returned id: check it with dsh_inbox_status, change its words by posting the same id while it waits, or withdraw it "
      + "with the same id and cancel: true.",
    inputSchema: {
      text: z.string().trim().min(1).max(20_000).optional().describe("What the bot is to do, in the user's words. Not needed for cancel."),
      id: jobId.optional().describe("Your id for this job; omit for a new random one."),
      title: z.string().trim().min(1).max(80).optional().describe("A short title for the board; the first line of text otherwise."),
      group: jobId.optional().describe("Jobs with the same group go to the same bot conversation (follow-ups)."),
      note: z.string().trim().min(1).max(1_000).optional().describe("A file the job is about (a full path)."),
      quote: z.string().trim().min(1).max(4_000).optional().describe("A passage the job is about."),
      cancel: z.boolean().optional().describe("true withdraws the job with this id."),
    },
    annotations: drives,
  }, (args) => call(async () => {
    if (args.cancel !== true && args.text === undefined) throw new Error("text is required (or cancel: true with the id)");
    if (args.cancel === true && args.id === undefined) throw new Error("withdrawing needs the job's id");
    const id = args.id ?? randomUUID();
    const context = args.note === undefined && args.quote === undefined ? undefined
      : { ...(args.note === undefined ? {} : { note: args.note }), ...(args.quote === undefined ? {} : { quote: args.quote }) };
    const result = await client.inbox({
      id, source: source(), text: args.text ?? "", reply: { kind: "owner" },
      ...(args.title === undefined ? {} : { title: args.title }),
      ...(args.group === undefined ? {} : { group: args.group }),
      ...(context === undefined ? {} : { context }),
      ...(args.cancel === true ? { cancel: true } : {}),
    });
    return { ...result, id };
  }));
  server.registerTool("dsh_inbox_status", {
    description: "The states of jobs you posted with dsh_inbox_post (A2A's names: submitted, working, input-required, completed, "
      + "failed, rejected, canceled; unknown for an id the inbox never got), with the result once there is one.",
    inputSchema: { ids: z.array(jobId).min(1).max(100) },
    annotations: readOnly,
  }, (args) => call(() => client.inbox(undefined, new URLSearchParams({ source: source(), ids: args.ids.join(",") }))));
  server.registerResource("wechat-session", "clawbot://wechat-session", {
    description: "The DSH conversation used by WeChat Clawbot and its recent messages", mimeType: "application/json",
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await client.wechatSession()) }],
  }));
  return server;
}
