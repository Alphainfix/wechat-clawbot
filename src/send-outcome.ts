/**
 * How a WeChat text went, for the bot (issue #10). send_wechat_text waits for
 * this before it answers; up to 1.4.x it said 「已发送」 as soon as the text was
 * queued, and a failed send only reached the log, so neither the bot nor the
 * user knew the reply never arrived.
 *
 * `kept`: WeChat would not let the bot write first (its window, backlog.ts);
 * the text is kept and goes out after the user's next message.
 * `unsure`: it may have reached WeChat anyway (it timed out or broke after
 * the connection was made), so sending it again could deliver it twice.
 */
import { connectErrorCode, neverConnected } from "./ilink/api/api.js";

export type TextDelivery =
  | { ok: true }
  | { ok: false; kept: true; reason: string }
  | { ok: false; kept: false; unsure: boolean; reason: string };

/** Why a send failed, in a few words, and whether it may have gone out all the same. */
export function sendFailure(err: unknown): { unsure: boolean; reason: string } {
  const text = err instanceof Error ? err.message : String(err);
  if (/contextToken missing/.test(text)) return { unsure: false, reason: "还没收到过对方的消息，微信不让 bot 先发" };
  if (/no bound WeChat account/.test(text)) return { unsure: false, reason: "没有绑定微信账号" };
  if (neverConnected(err)) return { unsure: false, reason: `连不上微信的服务器（${connectErrorCode(err) || "网络"}）` };
  const ret = /\bret=(-?\d+)/.exec(text);
  if (ret) return { unsure: false, reason: `微信没有收下（ret=${ret[1]}）` };
  const http = /^sendMessage (\d{3}):/.exec(text);
  if (http) {
    const status = Number(http[1]);
    return status < 500
      ? { unsure: false, reason: `微信没有收下（HTTP ${status}）` }
      : { unsure: true, reason: `微信的服务器出错（HTTP ${status}）` };
  }
  if ((err as { name?: unknown } | null | undefined)?.name === "AbortError") return { unsure: true, reason: "微信的服务器一直没有回应" };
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
