/**
 * How a WeChat text went, for the bot (issue #10). send_wechat_text waits for
 * this before it answers; up to 1.4.x it said 「已发送」 as soon as the text was
 * queued, and a failed send only reached the log, so neither the bot nor the
 * user knew the reply never arrived.
 *
 * `kept`: it did not go out and is kept (backlog.ts): `why` says when it goes
 * (after the user's next message for WeChat's window, once the network is back
 * for a computer that was offline; laterPhrase). Since 2.0 every failure is kept
 * (audit A6), not only WeChat's window, except a text WeChat refused as such
 * (`refused`: HTTP 400, 413…), which would fail the same way every time and hold
 * up what is kept after it; the bot says it differently instead.
 * `kept: false` means it was not kept.
 * `unsure`: it may have reached WeChat anyway (it timed out or broke after
 * the connection was made), so sending it again could deliver it twice.
 */
import { connectErrorCode, neverConnected } from "./ilink/api/api.js";
import { isSendWindowClosed, type KeepWhy } from "./backlog.js";

export type TextDelivery =
  | { ok: true }
  | { ok: false; kept: true; reason: string; why?: KeepWhy }
  | { ok: false; kept: false; unsure: boolean; reason: string; refused?: true };

/** HTTP statuses with which WeChat refuses a message as such (malformed, too large): it never goes as it is. */
const REFUSED_STATUS = new Set([400, 413, 414, 415, 422]);

function httpStatus(err: unknown): number | undefined {
  const m = /^sendMessage (\d{3}):/.exec(err instanceof Error ? err.message : String(err));
  return m === null ? undefined : Number(m[1]);
}

/**
 * WeChat refused this very message (HTTP 400, 413…): sent again it fails the same
 * way, so it is not kept; whoever wrote it is told and may say it differently.
 */
export function refusedMessage(err: unknown): boolean {
  const status = httpStatus(err);
  return status !== undefined && REFUSED_STATUS.has(status);
}

/**
 * A failure that may be this message's own: refused as such, or an iLink `ret` this
 * plugin does not know (not WeChat's window -2, not the stale session -14). A digest
 * that fails so is sent again entry by entry, so one bad entry holds up nothing else.
 */
export function mayBeThisMessage(err: unknown): boolean {
  if (refusedMessage(err)) return true;
  const ret = /\bret=(-?\d+)/.exec(err instanceof Error ? err.message : String(err));
  return ret !== null && ret[1] !== "-2" && ret[1] !== "-14";
}

/**
 * Why a send failed, as the backlog files it (backlog.ts KeepWhy): WeChat's
 * window, no context token yet, never connected (offline), broke midway
 * (unsure), or anything else.
 */
export function keepWhy(err: unknown): KeepWhy {
  if (isSendWindowClosed(err)) return "window";
  const text = err instanceof Error ? err.message : String(err);
  if (/contextToken missing/.test(text)) return "token";
  if (neverConnected(err)) return "offline";
  return sendFailure(err).unsure ? "unsure" : "other";
}

/** When something kept for `why` goes out, for whoever is told it was kept. */
export function laterPhrase(why: KeepWhy | undefined): string {
  switch (why) {
    case "offline": return "网络一恢复就会自动补发";
    case "unsure": return "网络正常后会自动补发一次（对方可能会收到两遍）";
    case "other": return "对方下次发消息后会自动再发一次";
    default: return "对方下次发消息后会自动补发";
  }
}

/** Why a kept text did not go out now, in the words the bot is told (the window keeps its old sentence). */
export function keptReason(why: KeepWhy, err: unknown): string {
  if (why === "window") return "微信现在不让 bot 主动发消息（对方一段时间没说话）";
  if (why === "offline") return "电脑现在连不上微信的服务器（多半是没联网）";
  return sendFailure(err).reason;
}

/** Why a send failed, in a few words, and whether it may have gone out all the same. */
export function sendFailure(err: unknown): { unsure: boolean; reason: string } {
  const text = err instanceof Error ? err.message : String(err);
  if (/contextToken missing/.test(text)) return { unsure: false, reason: "还没收到过对方的消息，微信不让 bot 先发" };
  if (/no bound WeChat account/.test(text)) return { unsure: false, reason: "没有绑定微信账号" };
  if (neverConnected(err)) return { unsure: false, reason: `连不上微信的服务器（${connectErrorCode(err) || "网络"}）` };
  const ret = /\bret=(-?\d+)/.exec(text);
  if (ret) return { unsure: false, reason: `微信没有收下（ret=${ret[1]}）` };
  const status = httpStatus(err);
  if (status !== undefined) {
    if (REFUSED_STATUS.has(status)) return { unsure: false, reason: `微信没有收下这一条（HTTP ${status}），多半是这条本身的问题（太长，或有微信不认的字符）` };
    return status < 500
      ? { unsure: false, reason: `微信没有收下（HTTP ${status}）` }
      : { unsure: true, reason: `微信的服务器出错（HTTP ${status}）` };
  }
  if ((err as { name?: unknown } | null | undefined)?.name === "AbortError") return { unsure: true, reason: "微信的服务器一直没有回应" };
  // A file's upload out of time (time-limit.ts): it never reached the message step, so nothing went.
  if ((err as { name?: unknown } | null | undefined)?.name === "TimeoutError") return { unsure: false, reason: "文件传了太久没传完（超过时限）" };
  const code = connectErrorCode(err);
  return { unsure: true, reason: code ? `连接中途断了（${code}）` : "发送中途出错" };
}

/** The delivery, or "stopped" as soon as the turn is stopped (the text may still go out). */
export function settleDelivery(delivery: Promise<TextDelivery>, signal?: AbortSignal): Promise<TextDelivery | "stopped"> {
  if (signal === undefined) return delivery;
  if (signal.aborted) return Promise.resolve("stopped");
  return new Promise((resolve) => {
    const onAbort = (): void => resolve("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    void delivery.then((d) => {
      signal.removeEventListener("abort", onAbort);
      resolve(d);
    });
  });
}
