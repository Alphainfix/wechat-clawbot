/**
 * Who may reach a web route, for DSH 0.2 and 0.3 alike.
 *
 * DSH 0.3.0 asks every route (`WebRoute.auth`, default `"required"`: only a
 * signed-in browser) and hands an admitted handler its Peer as a third argument;
 * it also dropped `connection.requestRejection`, which the plugin used to check
 * a browser's sign-in itself. 0.2.x ignores `auth`, calls every handler with two
 * arguments and still has requestRejection. Routes that check their own secret
 * (the desktop pet, the MCP bridge, the inbox) must say so, or 0.3.0 answers
 * 401 before they see the request (found in a rehearsal).
 */
import type { IncomingMessage } from "node:http";

export type WebAuthPolicy = "anonymous" | "required" | "deny";

/** What 0.3.0 gives a policy selector: the request's headers (a Headers object, or a plain record). */
export type WebAuthRequest = {
  headers: { get?: (name: string) => string | null } | Readonly<Record<string, string | readonly string[] | undefined>>;
};

/** The route fields the plugin uses, both versions. */
export type WebRouteLike = {
  kind: "exact";
  path: string;
  handler: (req: IncomingMessage, res: ServerResponseLike, peer?: unknown) => void | Promise<void>;
  auth?: WebAuthPolicy | ((request: WebAuthRequest) => WebAuthPolicy);
};
type ServerResponseLike = import("node:http").ServerResponse;

function header(headers: WebAuthRequest["headers"], name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get: (n: string) => string | null }).get(name) ?? undefined;
  }
  const value = (headers as Readonly<Record<string, string | readonly string[] | undefined>>)[name];
  return Array.isArray(value) ? value[0] : (value as string | undefined);
}

/**
 * A route that takes either our own secret (`Authorization: Bearer …`, checked
 * by the handler) or a signed-in browser: let the first through and leave the
 * second to the host.
 */
export function bearerOrSignIn(request: WebAuthRequest): WebAuthPolicy {
  const value = header(request.headers, "authorization");
  return typeof value === "string" && /^Bearer\s+\S/i.test(value) ? "anonymous" : "required";
}

type ConnectionLike = { requestRejection?: (req: IncomingMessage) => number | undefined };

/**
 * Whether this request comes from a signed-in browser: on 0.3.0 the host
 * admitted it with a Peer; on 0.2.x the connection service says so.
 */
export function signedInBrowser(req: IncomingMessage, peer: unknown, connection: ConnectionLike | undefined): boolean {
  if (peer !== undefined && peer !== null) return true;
  try {
    return typeof connection?.requestRejection === "function" && connection.requestRejection(req) === undefined;
  } catch {
    return false;
  }
}
