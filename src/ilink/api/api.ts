import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfigBotAgent, loadConfigRouteTag } from "../auth/accounts.js";
import { logger } from "../util/logger.js";
import { redactBody, redactUrl } from "../util/redact.js";
import { noteSent } from "../../delivery-tap.js";

import type {
  BaseInfo,
  GetUploadUrlReq,
  GetUploadUrlResp,
  GetUpdatesReq,
  GetUpdatesResp,
  NotifyStopResp,
  NotifyStartResp,
  SendMessageReq,
  SendMessageResp,
  SendTypingReq,
  GetConfigResp,
} from "./types.js";

export type WeixinApiOptions = {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  /** Long-poll timeout for getUpdates (server may hold the request up to this). */
  longPollTimeoutMs?: number;
};

// ---------------------------------------------------------------------------
// BaseInfo — attached to every outgoing CGI request
// ---------------------------------------------------------------------------

interface PackageJson {
  name?: string;
  version?: string;
  ilink_appid?: string;
}

/**
 * Identify whether a parsed package.json belongs to this plugin.
 *
 * The walk-up search may pass through unrelated `package.json` files
 * (e.g. nested `node_modules/<dep>/package.json`); only ours is accepted.
 */
function isOwnPackageJson(parsed: PackageJson): boolean {
  if (parsed.ilink_appid !== undefined) return true;
  return typeof parsed.name === "string" && parsed.name.includes("openclaw-weixin");
}

/**
 * Walk up from `startDir` searching for the plugin's own `package.json`.
 *
 * Resilient to differing layouts between dev (TS source under `src/`) and
 * publish (compiled output under `dist/src/`) by not assuming a fixed depth.
 */
export function readPackageJsonFromDir(startDir: string): PackageJson {
  try {
    let dir = startDir;
    const { root } = path.parse(dir);
    while (dir && dir !== root) {
      const candidate = path.join(dir, "package.json");
      if (fs.existsSync(candidate)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8")) as PackageJson;
          if (isOwnPackageJson(parsed)) {
            return parsed;
          }
        } catch {
          // Malformed package.json — keep walking up.
        }
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Fall through to empty default.
  }
  return {};
}

function readPackageJson(): PackageJson {
  return readPackageJsonFromDir(path.dirname(fileURLToPath(import.meta.url)));
}

const pkg = readPackageJson();

const CHANNEL_VERSION = pkg.version ?? "unknown";

/** iLink-App-Id: 直接读取 package.json 顶层 ilink_appid 字段。 */
const ILINK_APP_ID: string = pkg.ilink_appid ?? "";

/**
 * iLink-App-ClientVersion: uint32 encoded as 0x00MMNNPP
 * High 8 bits fixed to 0; remaining bits: major<<16 | minor<<8 | patch.
 * e.g. "1.0.11" -> 0x0001000B = 65547
 */
function buildClientVersion(version: string): number {
  const parts = version.split(".").map((p) => parseInt(p, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

const ILINK_APP_CLIENT_VERSION: number = buildClientVersion(pkg.version ?? "0.0.0");

/**
 * Default `bot_agent` value used when the upstream app does not declare one.
 * Mirrors the role of HTTP `User-Agent`'s implicit "no UA" fallback.
 */
const DEFAULT_BOT_AGENT = "OpenClaw";

/** Maximum length (bytes) of the sanitized `bot_agent` string. */
const BOT_AGENT_MAX_LEN = 256;

/**
 * Sanitize a user-supplied `botAgent` config value into a wire-safe string.
 *
 * Grammar (UA-style):
 *   bot_agent = product *( SP product )
 *   product   = name "/" version [ SP "(" comment ")" ]
 *   name      = 1*32( ALPHA / DIGIT / "_" / "." / "-" )
 *   version   = 1*32( ALPHA / DIGIT / "_" / "." / "+" / "-" )
 *   comment   = 1*64( printable ASCII minus "(" ")" )
 *
 * Tokens that fail to parse are dropped silently (no partial tokens kept).
 * Returns `DEFAULT_BOT_AGENT` when the input is empty / all tokens dropped /
 * the result exceeds the length cap after truncation.
 */
export function sanitizeBotAgent(raw: string | undefined): string {
  if (!raw || typeof raw !== "string") return DEFAULT_BOT_AGENT;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_BOT_AGENT;

  const productRe = /^[A-Za-z0-9_.\-]{1,32}\/[A-Za-z0-9_.+\-]{1,32}$/;
  const commentCharRe = /^[\x20-\x27\x2A-\x7E]{1,64}$/;

  // Tokenize on whitespace, but keep `(comment)` glued to the preceding product.
  // Strategy: split by spaces, then re-attach any token that starts with "(".
  const rawTokens = trimmed.split(/\s+/);
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (tok.startsWith("(") && !tok.endsWith(")")) {
      // Multi-word comment; greedily collect until we find the closing ")".
      let acc = tok;
      while (i + 1 < rawTokens.length && !acc.endsWith(")")) {
        i += 1;
        acc += " " + rawTokens[i];
      }
      tokens.push(acc);
    } else {
      tokens.push(tok);
    }
  }

  const accepted: string[] = [];
  let pendingProduct: string | null = null;
  for (const tok of tokens) {
    if (tok.startsWith("(") && tok.endsWith(")")) {
      const inner = tok.slice(1, -1);
      if (pendingProduct && commentCharRe.test(inner)) {
        accepted.push(`${pendingProduct} (${inner})`);
        pendingProduct = null;
      } else {
        if (pendingProduct) {
          accepted.push(pendingProduct);
          pendingProduct = null;
        }
      }
      continue;
    }
    if (pendingProduct) {
      accepted.push(pendingProduct);
      pendingProduct = null;
    }
    if (productRe.test(tok)) {
      pendingProduct = tok;
    }
  }
  if (pendingProduct) accepted.push(pendingProduct);

  if (accepted.length === 0) return DEFAULT_BOT_AGENT;

  const joined = accepted.join(" ");
  if (Buffer.byteLength(joined, "utf-8") <= BOT_AGENT_MAX_LEN) return joined;

  // Truncate by dropping trailing tokens until under the cap.
  const truncated: string[] = [];
  let len = 0;
  for (const t of accepted) {
    const add = (truncated.length === 0 ? 0 : 1) + Buffer.byteLength(t, "utf-8");
    if (len + add > BOT_AGENT_MAX_LEN) break;
    truncated.push(t);
    len += add;
  }
  return truncated.length > 0 ? truncated.join(" ") : DEFAULT_BOT_AGENT;
}

/** Build the `base_info` payload included in every API request. */
export function buildBaseInfo(): BaseInfo {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: sanitizeBotAgent(loadConfigBotAgent()),
  };
}

/** Default timeout for long-poll getUpdates requests. */
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
/** Default timeout for regular API requests (sendMessage, getUploadUrl). */
const DEFAULT_API_TIMEOUT_MS = 15_000;
/** Default timeout for lightweight API requests (getConfig, sendTyping). */
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000;

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

/** X-WECHAT-UIN header: random uint32 -> decimal string -> base64. */
function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

/** Build headers shared by both GET and POST requests. */
function buildCommonHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
  const routeTag = loadConfigRouteTag();
  if (routeTag) {
    headers.SKRouteTag = routeTag;
  }
  return headers;
}

function buildHeaders(opts: { token?: string }): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...buildCommonHeaders(),
  };
  if (opts.token?.trim()) {
    headers.Authorization = `Bearer ${opts.token.trim()}`;
  }
  logger.debug(
    `requestHeaders: ${JSON.stringify({ ...headers, Authorization: headers.Authorization ? "Bearer ***" : undefined })}`,
  );
  return headers;
}

/**
 * Classify a fetch-level error into a category for logging / diagnostics.
 * This does NOT cover HTTP-level errors (4xx/5xx) — those are thrown separately.
 */
export function classifyFetchError(err: unknown): {
  type: "dns" | "tcp" | "tls" | "timeout" | "unknown";
  description: string;
  code?: string;
} {
  if (err instanceof Error && err.name === "AbortError") {
    return { type: "timeout", description: "request timeout" };
  }

  const cause = (err as NodeJS.ErrnoException)?.cause;
  const causeCode = (cause as any)?.code ?? "";
  const causeStr = String(cause ?? err ?? "") + " " + String(causeCode);
  const matchedCode = causeCode || (typeof cause === "string" ? cause : "");

  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(causeStr)) {
    return { type: "dns", description: "DNS resolution failed, check DNS configuration", ...(matchedCode ? { code: matchedCode } : {}) };
  }
  if (/ECONNREFUSED/i.test(causeStr)) {
    return { type: "tcp", description: "TCP connection refused", ...(matchedCode ? { code: matchedCode } : {}) };
  }
  if (/UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH/i.test(causeStr)) {
    return { type: "tcp", description: "TCP connection timeout or unreachable", ...(matchedCode ? { code: matchedCode } : {}) };
  }
  if (/UND_ERR_SOCKET|SSL|TLS|CERT|UNABLE_TO_VERIFY|DEPTH_ZERO/i.test(causeStr)) {
    return { type: "tls", description: "TLS handshake error", ...(matchedCode ? { code: matchedCode } : {}) };
  }

  return { type: "unknown", description: "network request failed" };
}

/**
 * Whether a fetch failed before any connection was made, so the request never
 * left this computer and sending it again cannot deliver it twice: DNS failed,
 * the connection was refused or unreachable, or every address timed out while
 * connecting (see raiseConnectAttemptTimeout). A request that timed out or
 * broke after connecting may have reached WeChat, so it is not one of these.
 */
export function neverConnected(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null | undefined)?.cause;
  if (cause === undefined || cause === null || typeof cause !== "object") return false;
  const c = cause as { code?: unknown; errors?: unknown };
  if (c.code === "ENOTFOUND" || c.code === "EAI_AGAIN" || c.code === "UND_ERR_CONNECT_TIMEOUT") return true;
  // One address: the error connect() gave. Several (Node tries them in turn): an AggregateError of those.
  const attempts = (Array.isArray(c.errors) ? c.errors : [c]) as Array<{ code?: unknown; syscall?: unknown } | null>;
  return attempts.length > 0 && attempts.every((e) => e?.syscall === "connect" && typeof e.code === "string" && CONNECT_FAILURES.has(e.code));
}
const CONNECT_FAILURES = new Set(["ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL"]);

/** The error code a failed connection came with, for logs ("ETIMEDOUT"), or "". */
export function connectErrorCode(err: unknown): string {
  const code = ((err as { cause?: { code?: unknown } } | null | undefined)?.cause)?.code;
  return typeof code === "string" ? code : "";
}

/** How long Node waits on each of a host's addresses while connecting, at least. */
export const CONNECT_ATTEMPT_MS = 2000;

/**
 * Node tries a host's addresses one after another (IPv6 and IPv4 in turn) and
 * gives up on each after a fixed wait: 250 ms in the Node that DSH Desktop
 * ships (24), 500 ms in Node 26. On a slow network the handshake with WeChat's
 * server takes longer than that, every address is given up on, and the
 * message is lost (issue #10: 9 of 12 sends failed at 250 ms, none at 2000 ms;
 * WeChat's name also gives IPv6 addresses that many networks cannot reach).
 * This is the whole DSH process's default, so it is only ever raised.
 */
export function raiseConnectAttemptTimeout(ms: number = CONNECT_ATTEMPT_MS): { before: number; after: number } | undefined {
  const api = net as unknown as {
    getDefaultAutoSelectFamilyAttemptTimeout?: () => number;
    setDefaultAutoSelectFamilyAttemptTimeout?: (value: number) => void;
  };
  if (typeof api.getDefaultAutoSelectFamilyAttemptTimeout !== "function" || typeof api.setDefaultAutoSelectFamilyAttemptTimeout !== "function") return undefined;
  const before = api.getDefaultAutoSelectFamilyAttemptTimeout();
  if (!(before < ms)) return { before, after: before };
  api.setDefaultAutoSelectFamilyAttemptTimeout(ms);
  return { before, after: api.getDefaultAutoSelectFamilyAttemptTimeout() };
}

/** Waits before each new try after a connection could not be made (connectRetries). */
const CONNECT_RETRY_DELAYS_MS = [500, 1500];

/**
 * GET fetch wrapper: send a GET request to a Weixin API endpoint.
 * When `timeoutMs` is set, the request is aborted after that many milliseconds.
 * Query parameters should already be encoded in `endpoint`.
 * Returns the raw response text on success; throws on HTTP error or (if used) timeout abort.
 */
export async function apiGetFetch(params: {
  baseUrl: string;
  endpoint: string;
  timeoutMs?: number;
  label: string;
}): Promise<string> {
  const base = ensureTrailingSlash(params.baseUrl);
  const url = new URL(params.endpoint, base);
  const hdrs = buildCommonHeaders();
  logger.debug(`GET ${redactUrl(url.toString())}`);

  const timeoutMs = params.timeoutMs;
  const controller =
    timeoutMs != null && timeoutMs > 0 ? new AbortController() : undefined;
  const t =
    controller != null && timeoutMs != null
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers: hdrs,
      ...(controller ? { signal: controller.signal } : {}),
    });
    // The time limit covers the body too: a server that sends its headers and then nothing
    // held the request for Node's own ~300 s (audit HANG-5).
    const rawText = await res.text();
    if (t !== undefined) clearTimeout(t);
    logger.debug(`${params.label} status=${res.status} raw=${redactBody(rawText)}`);
    if (!res.ok) {
      throw new Error(`${params.label} ${res.status}: ${rawText}`);
    }
    return rawText;
  } catch (err) {
    if (t !== undefined) clearTimeout(t);
    const classified = classifyFetchError(err);
    logger.error(
      `${params.label}: GET fetch failed url=${redactUrl(url.toString())} timeoutMs=${timeoutMs ?? "none"} type=${classified.type} description=${classified.description}${classified.code ? ` code=${classified.code}` : ""} error=${String(err)}`,
    );
    throw err;
  }
}

/**
 * Combine an internal timeout controller with an optional external abort signal.
 * This lets gateway channel-stop aborts cancel in-flight long-poll requests
 * immediately while preserving the existing timeout-driven AbortError path.
 */
function combineAbortSignals(params: {
  internal?: AbortController;
  external?: AbortSignal;
}): { signal?: AbortSignal; cleanup: () => void } {
  const { internal, external } = params;
  if (!external) {
    return { signal: internal?.signal, cleanup: () => {} };
  }
  if (!internal) {
    return { signal: external, cleanup: () => {} };
  }
  if (external.aborted) {
    internal.abort();
    return { signal: internal.signal, cleanup: () => {} };
  }
  const onExternalAbort = () => internal.abort();
  external.addEventListener("abort", onExternalAbort, { once: true });
  return {
    signal: internal.signal,
    cleanup: () => external.removeEventListener("abort", onExternalAbort),
  };
}

/**
 * Common fetch wrapper: POST JSON to a Weixin API endpoint.
 * When `timeoutMs` is provided, the request is aborted after that many milliseconds.
 * When omitted, no client-side timeout is applied (relies on OS/TCP stack).
 * Returns the raw response text on success; throws on HTTP error or timeout.
 *
 * When `abortSignal` is provided, an external abort (e.g. gateway channel stop)
 * cancels the in-flight request immediately instead of waiting for `timeoutMs`.
 */
export async function apiPostFetch(params: ApiPostParams): Promise<string> {
  const retries = Math.max(0, Math.floor(params.connectRetries ?? 0));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await apiPostOnce(params);
    } catch (err) {
      if (attempt >= retries || !neverConnected(err) || params.abortSignal?.aborted) throw err;
      const wait = CONNECT_RETRY_DELAYS_MS[Math.min(attempt, CONNECT_RETRY_DELAYS_MS.length - 1)];
      logger.warn(`${params.label}: no connection to WeChat (${connectErrorCode(err) || "?"}); nothing was sent, trying again in ${wait} ms (${attempt + 1}/${retries})`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

type ApiPostParams = {
  baseUrl: string;
  endpoint: string;
  body: string;
  token?: string;
  timeoutMs?: number;
  label: string;
  abortSignal?: AbortSignal;
  /**
   * Tries again, this many times, only when no connection was made at all
   * (neverConnected): the request never left, so it cannot arrive twice.
   * Anything that may have reached WeChat is never sent again.
   */
  connectRetries?: number;
};

/** One POST: apiPostFetch without the retries. */
async function apiPostOnce(params: ApiPostParams): Promise<string> {
  const base = ensureTrailingSlash(params.baseUrl);
  const url = new URL(params.endpoint, base);
  const hdrs = buildHeaders({ token: params.token });
  logger.debug(`POST ${redactUrl(url.toString())} body=${redactBody(params.body)}`);

  const controller =
    params.timeoutMs !== undefined ? new AbortController() : undefined;
  const t =
    controller != null && params.timeoutMs !== undefined
      ? setTimeout(() => controller.abort(), params.timeoutMs)
      : undefined;
  const { signal, cleanup } = combineAbortSignals({
    internal: controller,
    external: params.abortSignal,
  });
  try {
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: hdrs,
      body: params.body,
      ...(signal ? { signal } : {}),
    });
    // The time limit covers the body too (audit HANG-5): headers followed by silence held every
    // send behind it, and the long poll, for Node's own ~300 s.
    const rawText = await res.text();
    if (t !== undefined) clearTimeout(t);
    logger.debug(`${params.label} status=${res.status} raw=${redactBody(rawText)}`);
    if (!res.ok) {
      throw new Error(`${params.label} ${res.status}: ${rawText}`);
    }
    return rawText;
  } catch (err) {
    if (t !== undefined) clearTimeout(t);
    // Stopped from outside (the listener restarting for a switch, the plugin unloading): not a network
    // failure, so no ERROR that reads like a timeout (client tests B3). Real timeouts and failures still log.
    if (params.abortSignal?.aborted) {
      logger.debug(`${params.label}: POST aborted (stopping)`);
      throw err;
    }
    const classified = classifyFetchError(err);
    logger.error(
      `${params.label}: POST fetch failed url=${redactUrl(url.toString())} timeoutMs=${params.timeoutMs ?? "none"} type=${classified.type} description=${classified.description}${classified.code ? ` code=${classified.code}` : ""} error=${String(err)}`,
    );
    throw err;
  } finally {
    cleanup();
  }
}

/** Marks the empty response `getUpdates` makes up on a client-side timeout. */
const LONG_POLL_TIMEOUT = Symbol.for("clawbot.getUpdates.client-timeout");

/**
 * Long-poll getUpdates. Server should hold the request until new messages or timeout.
 *
 * On client-side timeout (no server response within timeoutMs), returns an empty response
 * with ret=0 so the caller can simply retry. This is normal for long-poll.
 */
export async function getUpdates(
  params: GetUpdatesReq & {
    baseUrl: string;
    token?: string;
    timeoutMs?: number;
    /**
     * Optional external abort signal from the gateway. When stopping the channel,
     * this aborts the in-flight long-poll immediately so hot reload can restart.
     */
    abortSignal?: AbortSignal;
  },
): Promise<GetUpdatesResp> {
  const timeout = params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
  try {
    const rawText = await apiPostFetch({
      baseUrl: params.baseUrl,
      endpoint: "ilink/bot/getupdates",
      body: JSON.stringify({
        get_updates_buf: params.get_updates_buf ?? "",
        base_info: buildBaseInfo(),
      }),
      token: params.token,
      timeoutMs: timeout,
      label: "getUpdates",
      abortSignal: params.abortSignal,
    });
    const resp: GetUpdatesResp = JSON.parse(rawText);
    return resp;
  } catch (err) {
    // Long-poll timeout or external abort are both normal control-flow exits.
    // The monitor loop checks abortSignal after return and exits when needed.
    if (err instanceof Error && err.name === "AbortError") {
      const empty: GetUpdatesResp = { ret: 0, msgs: [], get_updates_buf: params.get_updates_buf };
      if (params.abortSignal?.aborted) {
        logger.debug(`getUpdates: aborted by external signal`);
      } else {
        logger.debug(`getUpdates: client-side timeout after ${timeout}ms, returning empty response`);
        // Same response as before; the hidden marker only lets the monitor tell
        // "iLink never answered" apart from "iLink answered with nothing new".
        Object.defineProperty(empty, LONG_POLL_TIMEOUT, { value: true, enumerable: false });
      }
      return empty;
    }
    throw err;
  }
}

/**
 * True for the empty response `getUpdates` makes up when iLink did not answer
 * within the client timeout (not for an external abort, not for a real reply).
 */
export function isLongPollTimeout(resp: GetUpdatesResp): boolean {
  return (resp as unknown as Record<symbol, unknown>)[LONG_POLL_TIMEOUT] === true;
}

/** Get a pre-signed CDN upload URL for a file. */
export async function getUploadUrl(
  params: GetUploadUrlReq & WeixinApiOptions,
): Promise<GetUploadUrlResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/getuploadurl",
    body: JSON.stringify({
      filekey: params.filekey,
      media_type: params.media_type,
      to_user_id: params.to_user_id,
      rawsize: params.rawsize,
      rawfilemd5: params.rawfilemd5,
      filesize: params.filesize,
      thumb_rawsize: params.thumb_rawsize,
      thumb_rawfilemd5: params.thumb_rawfilemd5,
      thumb_filesize: params.thumb_filesize,
      no_need_thumb: params.no_need_thumb,
      aeskey: params.aeskey,
      base_info: buildBaseInfo(),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    label: "getUploadUrl",
  });
  const resp: GetUploadUrlResp = JSON.parse(rawText);
  return resp;
}

/**
 * Build an actionable error string for a non-zero `sendMessage` `ret`.
 *
 * The server frequently reports a business-level failure with an empty
 * `errmsg` (commonly `ret=-2`), which is hard to diagnose. The most common
 * cause on agent-initiated outbound delivery is an expired or missing
 * `context_token`: it is only refreshed by a recent inbound message from the
 * recipient, so a bot that sends after a long idle period (cron reminders,
 * scheduled digests) fails until the user messages it again. Surface that
 * likely cause instead of an opaque empty message.
 *
 * Ported from NewFuture/openclaw-weixin v3.0.1 (commit da9efec).
 */
export function describeSendMessageFailure(
  resp: SendMessageResp,
  body: SendMessageReq,
): string {
  const errmsg = resp.errmsg?.trim();
  if (errmsg) {
    return `sendMessage ret=${resp.ret} errmsg=${errmsg}`;
  }
  const hint = body.msg?.context_token
    ? "context_token was included but the server returned no detail; it has most likely expired — a fresh inbound message from the recipient refreshes it"
    : "no context_token was included; agent-initiated outbound requires one, refreshed by a recent inbound message from the recipient";
  return `sendMessage ret=${resp.ret} errmsg=(empty); ${hint}`;
}

export async function sendMessage(
  params: WeixinApiOptions & { body: SendMessageReq },
): Promise<{ messageId?: number }> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendmessage",
    body: JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    label: "sendMessage",
    connectRetries: 2,
  });
  const resp: SendMessageResp = JSON.parse(rawText);
  if (resp.ret && resp.ret !== 0) {
    throw new Error(describeSendMessageFailure(resp, params.body));
  }
  // Delivered. Every outbound message, text or media, passes this one point,
  // so the chat ledger records it here (delivery-tap.ts) and no path can skip it.
  noteSent(params.body);
  return { messageId: resp.message_id };
}

/** Fetch bot config (includes typing_ticket) for a given user. */
export async function getConfig(
  params: WeixinApiOptions & { ilinkUserId: string; contextToken?: string },
): Promise<GetConfigResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/getconfig",
    body: JSON.stringify({
      ilink_user_id: params.ilinkUserId,
      context_token: params.contextToken,
      base_info: buildBaseInfo(),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "getConfig",
  });
  const resp: GetConfigResp = JSON.parse(rawText);
  return resp;
}

/** Send a typing indicator to a user. */
export async function sendTyping(
  params: WeixinApiOptions & { body: SendTypingReq },
): Promise<void> {
  await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendtyping",
    body: JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "sendTyping",
  });
}

/**
 * Notify Weixin that this channel client is stopping (gateway shutdown / channel stop).
 * Uses a standalone timeout (not the gateway abort signal) so the request can finish
 * after OpenClaw has already aborted the long-poll.
 */
export async function notifyStop(params: WeixinApiOptions): Promise<NotifyStopResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/msg/notifystop",
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "notifyStop",
  });
  return JSON.parse(rawText) as NotifyStopResp;
}

/**
 * Notify Weixin that this channel client is starting (gateway startup / channel start).
 */
export async function notifyStart(params: WeixinApiOptions): Promise<NotifyStartResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/msg/notifystart",
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "notifyStart",
  });
  return JSON.parse(rawText) as NotifyStartResp;
}
