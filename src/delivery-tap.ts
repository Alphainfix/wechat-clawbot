/**
 * Where every WeChat message to or from the bot can be seen, for the chat
 * ledger (chat-ledger.ts, pet-hub.ts).
 *
 * Outbound: `sendMessage` in ilink/api/api.ts — the one request that puts a
 * message on someone's phone — calls `noteSent` after the server accepted it.
 * Every path ends there (send_wechat_text, send_wechat_file, images, the
 * backlog digest, notify_wechat, the MCP notify, approval questions), so a path
 * added later cannot bypass the ledger, and a message WeChat refused (the
 * backlog keeps it) is seen only when it finally goes out.
 *
 * Inbound: InboundRouter.handle calls `noteReceived` for every message from an
 * allowed sender, before anything else happens to it.
 *
 * Messages the bot sends on its own (a reminder turn, a notification, the
 * digest of refused ones) are sent under `withOrigin`, so the ledger can tell
 * them from replies (chat-ledger.ts `origin`). Such a message that WeChat
 * refuses goes to the backlog, and `noteDeferred` records it right then: the
 * desktop pet shows it at once, though the phone only gets it in the digest.
 *
 * The listener slot is process-wide (globalThis): DSH reloads this plugin
 * without disposing the old instance (instance-guard.ts), and a module copy per
 * instance would record every message once per instance. The newest instance
 * sets the listener; setting it replaces, never adds. With no listener (the
 * test suites, a composition that never ran `apply`) nothing is recorded.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { Origin } from "./chat-ledger.js";
import type { SendMessageReq, WeixinMessage } from "./ilink/api/types.js";
import { logger } from "./ilink/util/logger.js";

/** What the owner would call an uploaded file: its own name, not a compressed temp copy's; and where it is. */
export type SentLabel = { name: string; bytes?: number; path?: string };

/** A message the bot sent on its own that WeChat would not take now (the backlog keeps it). */
export type DeferredMessage =
  | { kind: "text"; text: string; origin: Origin }
  | { kind: "file"; path: string; caption?: string; origin: Origin };

export type DeliveryListener = {
  /** A message the iLink server accepted (one item per request in practice). */
  sent?: (body: SendMessageReq, label: SentLabel | undefined, origin: Origin | undefined) => void;
  /** A message the bot sent on its own that waits in the backlog (sent later in the digest). */
  deferred?: (to: string, message: DeferredMessage) => void;
  /** A message from an allowed sender, as WeChat delivered it. */
  received?: (sender: string, msg: WeixinMessage) => void;
  /** Item `index` of that message (a photo, a file) is now on disk at `file`. */
  saved?: (msg: WeixinMessage, index: number, file: string) => void;
};

type Slot = { listener?: DeliveryListener; labels: AsyncLocalStorage<SentLabel>; origins?: AsyncLocalStorage<Origin> };
const KEY = Symbol.for("clawbot.delivery-tap");

function slot(): Slot & { origins: AsyncLocalStorage<Origin> } {
  const g = globalThis as unknown as Record<symbol, Slot | undefined>;
  const s = (g[KEY] ??= { labels: new AsyncLocalStorage<SentLabel>() });
  // A slot an older version made (DSH reloads in place) has no origins yet.
  s.origins ??= new AsyncLocalStorage<Origin>();
  return s as Slot & { origins: AsyncLocalStorage<Origin> };
}

/**
 * Become the listener (replacing whoever was). The returned function clears
 * the slot only while it still holds this listener, so an old instance's
 * unload cannot switch off the newer one's.
 */
export function setDeliveryListener(listener: DeliveryListener): () => void {
  const s = slot();
  s.listener = listener;
  return () => {
    if (s.listener === listener) s.listener = undefined;
  };
}

/** Called by `sendMessage` once the server accepted `body`. Never throws. */
export function noteSent(body: SendMessageReq): void {
  const s = slot();
  const sent = s.listener?.sent;
  if (sent === undefined) return;
  try {
    sent(body, s.labels.getStore(), s.origins.getStore());
  } catch (err) {
    logger.warn(`delivery-tap: recording a sent message failed (it was delivered): ${String(err).slice(0, 160)}`);
  }
}

/** Called by the inbound router for a message from an allowed sender. Never throws. */
export function noteReceived(sender: string, msg: WeixinMessage): void {
  const received = slot().listener?.received;
  if (received === undefined) return;
  try {
    received(sender, msg);
  } catch (err) {
    logger.warn(`delivery-tap: recording an inbound message failed: ${String(err).slice(0, 160)}`);
  }
}

/** Called by InboundRouter once item `index` of `msg` was downloaded to `file`. Never throws. */
export function noteSaved(msg: WeixinMessage, index: number, file: string): void {
  const saved = slot().listener?.saved;
  if (saved === undefined) return;
  try {
    saved(msg, index, file);
  } catch (err) {
    logger.warn(`delivery-tap: the saved-file listener failed: ${String(err).slice(0, 160)}`);
  }
}

/** Called where a message the bot sent on its own goes to the backlog. Never throws. */
export function noteDeferred(to: string, message: DeferredMessage): void {
  const deferred = slot().listener?.deferred;
  if (deferred === undefined) return;
  try {
    deferred(to, message);
  } catch (err) {
    logger.warn(`delivery-tap: recording a deferred message failed (the backlog has it): ${String(err).slice(0, 160)}`);
  }
}

/**
 * Run `run` as a message the bot sends on its own (`origin`); without an
 * origin it is an ordinary send. Like the label, the origin rides the async
 * context down to `sendMessage`.
 */
export function withOrigin<T>(origin: Origin | undefined, run: () => Promise<T>): Promise<T> {
  return origin === undefined ? run() : slot().origins.run(origin, run);
}

/**
 * Run one upload under the name the owner knows the file by. The label rides
 * the async context down to `sendMessage`, so the vendored upload code needs no
 * new parameter; a send outside any label is still recorded, just unnamed.
 */
export function withSentLabel<T>(label: SentLabel, run: () => Promise<T>): Promise<T> {
  return slot().labels.run(label, run);
}
