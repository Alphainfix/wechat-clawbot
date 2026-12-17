/**
 * `/plugins/clawbot/chat/` — the 微信 Bot page's chat view in the DSH web UI
 * (client.js shows it in a frame): the chat page the desktop pets use
 * (assets/chat/index.html) with its web adapter (assets/chat/web.js) put in
 * front of it. The adapter talks to the bot over the pet's routes
 * (pet-route.ts), which take this signed-in page without the pet token and
 * whatever 「桌宠连接」 says: the page is built in.
 *
 *   GET /plugins/clawbot/chat/        → the page
 *   GET /plugins/clawbot/chat/web.js  → the adapter
 *
 * Only for a browser signed in to this DSH (the host's own check: its
 * Host/Origin fence and login cookie), and only to be framed by DSH itself.
 */
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";

import type { Context } from "@deepseek-ai/cordis";

import { logger } from "./ilink/util/logger.js";
import { signedInBrowser, type WebRouteLike } from "./web-auth.js";

export const CHAT_ROUTES = {
  page: "/plugins/clawbot/chat/",
  adapter: "/plugins/clawbot/chat/web.js",
} as const;

/** assets/chat/ in this package (lib/../assets/chat). */
const ASSETS = fileURLToPath(new URL("../assets/chat/", import.meta.url));

type WebServerLike = { register: (route: WebRouteLike) => () => void };
type ConnectionLike = { requestRejection?: (req: IncomingMessage) => number | undefined };

/** The page with the adapter loaded first (a script in the head runs before the page's own, at the end of its body). */
export function chatPage(html: string): string {
  const tag = '<script src="web.js"></script>';
  return html.includes("</head>") ? html.replace("</head>", `${tag}\n</head>`) : `${tag}\n${html}`;
}

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // Shown inside DSH only.
  "x-frame-options": "SAMEORIGIN",
  "content-security-policy": "frame-ancestors 'self'",
};

const SLOT = Symbol.for("clawbot.chat-routes");
type Slot = { registered: boolean; connection?: ConnectionLike };

/** Register the chat page's routes once per process (the web server refuses a second route on a path). */
export function registerChatRoutes(ctx: Context): void {
  const g = globalThis as unknown as Record<symbol, Slot | undefined>;
  const slot: Slot = g[SLOT] ?? { registered: false };
  g[SLOT] = slot;
  try {
    ctx.inject(["connection"], (scoped) => {
      slot.connection = (scoped as unknown as { connection: ConnectionLike }).connection;
      scoped.effect(() => () => { if (g[SLOT] === slot) slot.connection = undefined; }, "clawbot: chat sign-in");
    });
  } catch (err) {
    logger.debug(`chat: no connection service; the chat page cannot check sign-in: ${String(err).slice(0, 160)}`);
  }
  if (slot.registered) return;

  const signedIn = (req: IncomingMessage, peer?: unknown): boolean => signedInBrowser(req, peer, slot.connection);
  const serve = (file: string, type: string, transform?: (text: string) => string) => (req: IncomingMessage, res: ServerResponse, peer?: unknown): void => {
    if ((req.method ?? "GET") !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET", ...HEADERS });
      res.end();
      return;
    }
    if (!signedIn(req, peer)) {
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8", ...HEADERS });
      res.end("Sign in to DSH first.");
      return;
    }
    let text: string;
    try {
      text = fs.readFileSync(`${ASSETS}${file}`, "utf-8");
    } catch (err) {
      logger.warn(`chat: cannot read ${file}: ${String(err).slice(0, 160)}`);
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8", ...HEADERS });
      res.end("The chat page is missing from this install.");
      return;
    }
    const body = transform === undefined ? text : transform(text);
    res.writeHead(200, { "content-type": type, ...HEADERS });
    res.end(req.method === "HEAD" ? undefined : body);
  };

  ctx.inject(["webServer"], (scoped) => {
    const server = (scoped as unknown as { webServer: WebServerLike }).webServer;
    scoped.effect(() => {
      const offs: Array<() => void> = [];
      const routes: Array<[string, (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void]> = [
        [CHAT_ROUTES.page, serve("index.html", "text/html; charset=utf-8", chatPage)],
        [CHAT_ROUTES.adapter, serve("web.js", "text/javascript; charset=utf-8")],
      ];
      for (const [path, handler] of routes) {
        try {
          // Only a signed-in browser (0.3.0 checks first; on 0.2 the handler does).
          offs.push(server.register({ kind: "exact", path, auth: "required", handler }));
        } catch (err) {
          logger.warn(`chat: could not register ${path}: ${String(err).slice(0, 160)}`);
        }
      }
      slot.registered = offs.length > 0;
      return () => {
        for (const off of offs) {
          try { off(); } catch { /* already gone */ }
        }
        slot.registered = false;
      };
    }, "clawbot: chat page routes");
  });
}
