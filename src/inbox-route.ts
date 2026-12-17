/**
 * `/plugins/clawbot/inbox` — where other apps hand the bot jobs (inbox.ts has
 * the queue, the rounds and the write-back; wechat-clawbot-INSTALL.md the
 * format for callers).
 *
 *   POST inbox  { id, source, text, agent?, title?, context?, reply?, group?, at?, device?, cancel? }
 *        → 200 { ok, item: { id, source, state, until?, taskId?, result?, updatedAt, next? } }  (times ISO; next on a queued one)
 *   GET  inbox?source=<s>&ids=a,b,c  (at most 100)  → 200 { ok, items: [ … ] } (an unknown id: state "unknown")
 *
 *   400 a field is wrong (`error` says which: bad-id, bad-source, bad-text, bad-reply, vault-not-allowed)
 *   401 no or wrong token · 403 the inbox is off · 404 `agent` is not this bot · 405 another method
 *   413 a body over 256 KB · 503 no token could be made
 *
 * Every request needs `Authorization: Bearer <token>`, the token in
 * `<state>/inbox-token` (0600; its own, not the pet's or the MCP bridge's: it
 * can give the bot work, nothing else). Read on every request, so deleting the
 * file revokes it (a new one is made when the inbox is next switched on or
 * asked). Off (the default) every request ends in 403 before anything else.
 *
 * Registered once per process (the web server refuses a second route on the
 * same path); each request reads the newest instance's config from a
 * `globalThis` slot, as pet-route.ts does.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Context } from "@deepseek-ai/cordis";

import { logger } from "./ilink/util/logger.js";
import { ensureInboxToken, inboxTable, parseJob, publicItem, submitJob, type InboxConfig } from "./inbox.js";
import { bearer, BodyError, json, readJsonBody, secretEquals } from "./pet-route.js";
import type { WebRouteLike } from "./web-auth.js";

export const INBOX_ROUTE = "/plugins/clawbot/inbox";
const MAX_BODY = 256 * 1024;
const MAX_IDS = 100;

type WebServerLike = { register: (route: WebRouteLike) => () => void };

type RouteSlot = { config: Pick<InboxConfig, "inbox" | "inboxName" | "inboxVaults">; registered: boolean };
const SLOT = Symbol.for("clawbot.inbox-route");

async function handle(slot: RouteSlot, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (slot.config.inbox !== true) {
      json(res, 403, { ok: false, error: "disabled" });
      return;
    }
    const method = req.method ?? "GET";
    if (method !== "POST" && method !== "GET") {
      json(res, 405, { ok: false, error: "method not allowed" }, { allow: "GET, POST" });
      return;
    }
    let token: string;
    try {
      token = ensureInboxToken();
    } catch (err) {
      logger.warn(`inbox: no usable token: ${String(err).slice(0, 160)}`);
      json(res, 503, { ok: false, error: "no token" });
      return;
    }
    if (!secretEquals(bearer(req), token)) {
      json(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    if (method === "GET") {
      const url = new URL(req.url ?? "/", "http://localhost");
      const source = url.searchParams.get("source") ?? "";
      const ids = (url.searchParams.get("ids") ?? "").split(",").map((id) => id.trim()).filter((id) => id !== "");
      if (source === "" || ids.length === 0 || ids.length > MAX_IDS) {
        json(res, 400, { ok: false, error: "bad-query", message: `要 source 和 ids（逗号分隔，最多 ${MAX_IDS} 个）` });
        return;
      }
      const table = inboxTable();
      json(res, 200, { ok: true, items: ids.map((id) => publicItem(table.get(`${source}:${id}`), source, id)) });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, MAX_BODY);
    } catch (err) {
      if (err instanceof BodyError) {
        json(res, err.reason === "too long" ? 413 : 400, { ok: false, error: err.reason === "too long" ? "too-large" : "bad-json" });
        return;
      }
      throw err;
    }
    const job = parseJob(body, slot.config);
    if ("status" in job) {
      json(res, job.status, { ok: false, error: job.error, message: job.message });
      return;
    }
    const { item } = submitJob(job);
    logger.info(`inbox: ${job.source}:${job.id} → ${item.state}${job.cancel ? " (withdrawn)" : ""}`);
    json(res, 200, { ok: true, item: publicItem(item, item.source, item.id) });
  } catch (err) {
    logger.warn(`inbox ${INBOX_ROUTE}: ${String(err).slice(0, 200)}`);
    if (!res.headersSent) json(res, 500, { ok: false, error: "internal" });
    else {
      try { res.end(); } catch { /* gone */ }
    }
  }
}

/** Register the route, or hand an already registered one this instance's config. */
export function registerInboxRoute(ctx: Context, config: RouteSlot["config"]): void {
  const slots = globalThis as unknown as Record<symbol, RouteSlot | undefined>;
  const existing = slots[SLOT];
  if (existing?.registered === true) {
    existing.config = config;
    return;
  }
  const slot: RouteSlot = { config, registered: false };
  slots[SLOT] = slot;
  const serving = (): RouteSlot => slots[SLOT] ?? slot;
  ctx.inject(["webServer"], (scoped) => {
    const server = (scoped as unknown as { webServer: WebServerLike }).webServer;
    scoped.effect(() => {
      let off: (() => void) | undefined;
      try {
        // Its own Bearer token, checked in handle (0.3.0 would otherwise require a signed-in browser).
        off = server.register({ kind: "exact", path: INBOX_ROUTE, auth: "anonymous", handler: (req, res) => handle(serving(), req, res) });
        slot.registered = true;
      } catch (err) {
        logger.warn(`inbox: could not register ${INBOX_ROUTE}: ${String(err).slice(0, 160)}`);
      }
      return () => {
        try { off?.(); } catch { /* gone */ }
        if (slots[SLOT] === slot) slot.registered = false;
      };
    }, "clawbot: inbox route");
  });
}
