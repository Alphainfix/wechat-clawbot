/**
 * `send_wechat_file` tool: lets the WeChat agent deliver a local file (image,
 * PDF, document, archive, …) to the user's WeChat conversation.
 *
 * Registered agent-scoped (only the WeChat session sees it) from the bridge's
 * setup hook. Media travels through the vendored iLink CDN upload pipeline
 * (AES-128-ECB encrypted), the same path the official OpenClaw WeChat channel
 * uses.
 */
import fs from "node:fs";
import path from "node:path";

import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";
import type { ImageBlock } from "@deepseek-ai/dsh-llm/types";

import { defaultSessionCwd } from "./config.js";
import type { ClawbotConfig } from "./config.js";
import type { WechatAnswer, WechatBridge } from "./bridge.js";
import type { ResolvedWeixinAccount } from "./ilink/auth/accounts.js";
import { sendWeixinMediaFile } from "./ilink/messaging/send-media.js";
import { prepareForUpload, previewImage } from "./image-compress.js";
import { getMimeFromFilename } from "./ilink/media/mime.js";
import { stripEmoji, stripWechatCodes } from "./emoji.js";

import { appendMemoryEntry, oneOffReminderReason } from "./memory.js";
import { isSendWindowClosed, type KeepWhy } from "./backlog.js";
import { withOrigin, withSentLabel } from "./delivery-tap.js";
import { petHub, registerDesktopTextTool, type PetHub } from "./pet-hub.js";
import { keepWhy, laterPhrase, refusedMessage, settleDelivery } from "./send-outcome.js";
import { logger } from "./ilink/util/logger.js";
import { FILE_BACKGROUND_AFTER_MS } from "./quick-reply.js";
import { FILE_SEND_LIMIT_MS } from "./time-limit.js";

export type SendFileToolDeps = {
  /** The live bridge (sender routing), or null while the monitor is down. */
  getBridge: () => WechatBridge | null;
  /** The bound account (API credentials), or null before first login. */
  getAccount: () => ResolvedWeixinAccount | null;
  config: ClawbotConfig;
  /** Where send_desktop_text records the reply; the process's hub unless a test hands one in. */
  desktopHub?: () => PetHub;
  /** Tests: the upload send_wechat_file runs (uploadFileTo), and how long before it goes on in the background. */
  upload?: typeof uploadFileTo;
  fileBackgroundMs?: number;
};

/**
 * An upload's result; "background" once `ms` have passed without one; "stopped" when the round is stopped
 * first. The upload itself goes on either way (send_wechat_file hands it to the bridge).
 */
function raceUpload(upload: Promise<FileUploadResult>, ms: number, signal?: AbortSignal): Promise<FileUploadResult | "background" | "stopped"> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: FileUploadResult | "background" | "stopped"): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish("stopped");
    const timer = setTimeout(() => finish("background"), ms);
    if (signal?.aborted === true) {
      finish("stopped");
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    upload.then(finish, (err: unknown) => finish({ ok: false, windowClosed: false, permanent: false, message: `发送失败: ${String(err)}` }));
  });
}

/**
 * Payload sizes above which the WeChat C2C CDN refuses an upload.
 *
 * **Measured brackets, not published limits.** The limit is documented nowhere:
 * not in the iLink protocol docs, not in any community SDK — several of which
 * simply retry a 500 three times, exactly as this one used to. The CDN never
 * says "too large"; it answers an opaque HTTP 500.
 *
 * And the ceiling depends on which upload the media type selects
 * (`sendWeixinMediaFile` branches on `mime.startsWith("image/")`). They are not
 * close to each other:
 *
 * | path  | works              | fails                          |
 * |-------|--------------------|--------------------------------|
 * | IMAGE | 2.26MB (prod log)  | 4.1MB (prod log)               |
 * | FILE  | 0.5MB  (2 of 2)    | 1.0MB (2 of 2), 2/4/6/7.2/18MB |
 *
 * The FILE path gives up around 3× lower, which is why photos mostly get
 * through while a 7MB archive never does. 1MB is reproducibly rejected, so the
 * file guard sits there.
 *
 * Uploads are also just slow — 0.5MB took 61s and 79s, roughly 6-10 KB/s — and
 * failures arrive anywhere from 18s to 137s. A fast 500 on a big payload looks
 * like a size check, a slow one like a server-side timeout; both are probably
 * in play. Either way the verdict is the same, and reaching it costs a minute
 * per attempt, three attempts deep.
 *
 * Related when photos fail: `compressThresholdBytes` is what the image ladder
 * compresses *down to*, so it has to stay UNDER the IMAGE figure or the ladder
 * stops while the file is still too big to send.
 */
const CDN_REJECT_ABOVE_IMAGE_BYTES = 3 * 1024 * 1024;
const CDN_REJECT_ABOVE_FILE_BYTES = 1024 * 1024;

/**
 * Register `look_at_image` — hand a local image straight to the model.
 *
 * This replaces `preview_wechat_image`, which only returned a *path*: the model
 * then had to call qwen's `vision_read` on that path, a second round trip that
 * cost roughly 40s per photo. Here the bytes are downscaled and committed
 * through the attachment service — literally the same `bridge.attachImage()`
 * call an inbound WeChat photo takes — and the picture itself comes back as an
 * image block, so the model simply sees it on the next request. No vision
 * model, no extra tool call.
 *
 * The old path-only behaviour survives as a fallback, because the model picker
 * can point this session at a text-only model at any time: on such a route the
 * tool still returns a downscaled copy's path and says to use a vision tool on
 * it. Same tool name, same call site in the prompt, either way.
 *
 * Precedent for returning an image from a tool: `read_image` in
 * @deepseek-ai/dsh-tool-fs. The image rides `output.render`, not the return
 * value — render is what projects the stored value into model content, so it
 * also works when the session is replayed.
 */
/**
 * A path the model gave, made absolute against the calling session's working
 * directory, found the way the host's own file tools find it (dsh-tool-fs:
 * the workingDirectory service on DSH 0.2.1, the session header's cwd before).
 * Without a session: the folder a new WeChat session starts in.
 */
export async function resolveToolPath(
  agentCtx: Context,
  rawPath: string,
  config: ClawbotConfig,
  exec?: { agent?: unknown; signal?: AbortSignal },
): Promise<string> {
  if (path.isAbsolute(rawPath)) return path.normalize(rawPath);
  let base: string | undefined;
  const agent = exec?.agent as { session?: { header?: { cwd?: unknown } } } | undefined;
  if (agent !== undefined) {
    const service = agentCtx.get("workingDirectory") as
      | { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string>; get?: (session: unknown) => string }
      | undefined;
    try {
      base = await service?.ensure?.(agent, exec?.signal);
    } catch {
      // the folder as last committed (no I/O), else the one the session was created in
      try {
        base = service?.get?.((agent as { session?: unknown }).session);
      } catch {
        // no committed folder either
      }
    }
    const recorded = agent.session?.header?.cwd;
    base ??= typeof recorded === "string" ? recorded : undefined;
  }
  return path.resolve(base ?? config.cwd ?? defaultSessionCwd(), rawPath);
}

function registerLookAtImageTool(agentCtx: Context, deps: SendFileToolDeps): void {
  agentCtx.tools.register(
    defineTool({
      name: "look_at_image",
      description:
        "Look at a local image yourself. Downscales it and returns the picture itself, so you see it directly in your next step — do NOT call a vision tool afterwards. " +
        "Use this before sending any image you have not already seen this turn, and to inspect any image on disk. " +
        "The original file is never modified. If the current model cannot accept images, this returns a downscaled copy's path instead and says so.",
      parameters: {
        path: {
          type: "string",
          required: true,
          description: "Path of the local image to look at (absolute or relative).",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            mode: { type: "string", enum: ["image", "path"], required: true },
            path: { type: "string", required: true },
            message: { type: "string", required: true },
            image: {
              type: "object",
              additionalProperties: false,
              properties: {
                attachmentId: { type: "string", required: true },
                mediaType: {
                  type: "string",
                  enum: ["image/png", "image/jpeg", "image/webp", "image/gif"],
                  required: true,
                },
                bytes: { type: "integer", required: true },
                width: { type: "integer", required: true },
                height: { type: "integer", required: true },
                name: { type: "string" },
                // Added by dsh-attachment 0.1.1-rc.2, which normalizes
                // orientation and downscales oversized images and records what
                // it came from. Declared because `additionalProperties: false`
                // would otherwise REJECT the whole tool result the first time a
                // real photo got downscaled.
                originalDimensions: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    width: { type: "integer", required: true },
                    height: { type: "integer", required: true },
                  },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          if (value.ok !== true) return [{ type: "text", text: `看图失败: ${value.message}` }];
          if (value.mode === "image" && value.image !== undefined) {
            return [
              {
                type: "text",
                text: `<path>${value.path}</path>\n<type>image</type>\n<content>\n${value.image.mediaType} ${value.image.width}x${value.image.height} px, ${value.image.bytes} bytes — 图片本身就在下面,直接看\n</content>`,
              },
              { type: "image", attachment: value.image as unknown as ImageBlock["attachment"] },
            ];
          }
          return [{
            type: "text",
            text: `缩小副本: ${value.path}\n(${value.message})`,
          }];
        },
      },
      async execute(args, exec) {
        const { path: rawPath } = args as { path: string };
        const resolved = await resolveToolPath(agentCtx, rawPath, deps.config, exec);

        // Preferred path: the route takes images, so commit the bytes and let
        // the model look for itself.
        const bridge = deps.getBridge();
        if (bridge !== null && await bridge.routeTakesImages()) {
          const ref = await bridge.attachImage(resolved, "look_at_image");
          if (ref !== null) {
            // Pick the declared fields rather than passing the ref through.
            // The store owns this shape and grows it between releases —
            // `originalDimensions` arrived in 0.1.1-rc.2 — and with
            // `additionalProperties: false` an undeclared field fails the whole
            // call. Picking means a future addition is merely ignored.
            const image = {
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType,
              bytes: ref.bytes,
              width: ref.width,
              height: ref.height,
              ...(ref.name === undefined ? {} : { name: ref.name }),
              ...(ref.originalDimensions === undefined
                ? {}
                : { originalDimensions: ref.originalDimensions }),
            };
            return { ok: true, mode: "image" as const, path: resolved, image, message: "图片已附在结果里" };
          }
          logger.warn(`look_at_image: 附图没成功,退回给路径 ${resolved}`);
        }

        // Fallback: text-only route (or the attach failed). Hand back a small
        // copy plus an explicit instruction, so the turn still completes.
        try {
          const preview = await previewImage(resolved, {
            maxImageEdge: deps.config.maxImageEdge,
            imageQuality: deps.config.imageQuality,
            compressThresholdBytes: deps.config.compressThresholdBytes,
          });
          return {
            ok: true,
            mode: "path" as const,
            path: preview,
            message: "当前模型不能直接看图,请对这个路径调用 vision_read 查看",
          };
        } catch (err) {
          return {
            ok: false,
            mode: "path" as const,
            path: resolved,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),
  );
}

/** Register the tool into one agent's scoped world (call from setup). */
export function registerSendFileTool(agentCtx: Context, deps: SendFileToolDeps): void {
  registerLookAtImageTool(agentCtx, deps);
  registerMemoryTool(agentCtx);
  registerSendTextTool(agentCtx, deps);
  // The reply tool for messages typed on this computer (the 微信 Bot page, a desktop pet), beside its
  // WeChat twin (same agent, same tracked registration). Built in: 「桌宠连接」 does not change it.
  registerDesktopTextTool(agentCtx, {
    config: deps.config,
    hub: deps.desktopHub ?? (() => petHub()),
    answeringDesktop: () => deps.getBridge()?.answeringDesktop() ?? false,
  });
  registerWechatAskTool(agentCtx, deps);
  agentCtx.tools.register(
    defineTool({
      name: "send_wechat_file",
      description:
        "Send a local file (image, PDF, document, spreadsheet, archive, ...) from this computer to the user's WeChat conversation. " +
        "Use this when the user asks you to send them a file or image, or when you produced/edited a file they want delivered. " +
        "This is the ONLY supported way to deliver files over WeChat: never write your own scripts, never read or import plugin source, and never call the WeChat/iLink API directly. " +
        "The file must exist on this computer; the user receives it in the WeChat ClawBot chat. " +
        "BEFORE sending any IMAGE you have not already inspected in this turn, you MUST check it first: call look_at_image on it and confirm from the returned picture that it is the right one and framed sensibly. " +
        "Do not skip this — the user asked for it explicitly, and sending the wrong photo is worse than sending nothing. " +
        "Large images are downscaled automatically before upload (the WeChat CDN rejects full-resolution camera files); pass original: true only when the user explicitly asks for the untouched original. " +
        "Uploading a large non-image file can still take 1-2 minutes — that is normal, do not retry. " +
        "Returns whether the delivery succeeded.",
      parameters: {
        path: {
          type: "string",
          required: true,
          description:
            "Path of the file to send: absolute, or relative to the working directory.",
        },
        caption: {
          type: "string",
          description: "Optional short text caption delivered together with the file.",
        },
        original: {
          type: "boolean",
          description:
            "Send the file byte-for-byte with no downscaling. Only for an explicit request for the original — a full-resolution photo will usually be rejected by the WeChat CDN.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            message: { type: "string", required: true },
            deferred: { type: "boolean" },
            held: { type: "boolean" },
            background: { type: "boolean" },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text: value.held
              ? `先没发，对方又发来了新消息: ${value.message}`
              : value.background
              ? `⏳ 还在后台发送: ${value.message}`
              : value.deferred
              ? `⏳ 已存下，稍后补发: ${value.message}`
              : value.ok
                ? `✅ 文件已发送到微信: ${value.message}`
                : `❌ 发送失败: ${value.message}`,
          },
        ],
      },
      async execute(args, exec) {
        const { path: rawPath, caption, original } = args as { path: string; caption?: string; original?: boolean };
        const bridge = deps.getBridge();
        if (!bridge) {
          return { ok: false, message: "微信桥接未运行（监控未启动）" };
        }
        // Files go only to the owner's rounds (audit C5): the tool fence keeps this tool out of a round for
        // anyone else; this is the second lock, for a host that would still let a call through.
        if (bridge.round()?.kind === "guest") {
          return { ok: false, message: "这一轮在回复白名单里的别人，不是机主：发文件只在机主自己的对话里能用。" };
        }
        const account = deps.getAccount();
        if (!account?.configured) {
          return { ok: false, message: "没有已绑定的微信账号" };
        }
        const sender = bridge.activeSender ?? account.userId;
        if (!sender) {
          return { ok: false, message: "无法确定收件人（没有活跃的微信会话）" };
        }

        // Read before replying: they wrote more that this reply has not seen.
        if (await bridge.holdReply(sender, exec?.signal)) return { ok: false, held: true, message: bridge.holdMessage };
        if (exec?.signal?.aborted) return { ok: false, message: "这一轮已经停止，文件没有发出。" };

        const resolved = await resolveToolPath(agentCtx, rawPath, deps.config, exec);
        // Finding the session's folder can wait; a turn stopped meanwhile sends nothing.
        if (exec?.signal?.aborted) return { ok: false, message: "这一轮已经停止，文件没有发出。" };

        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolved);
        } catch {
          return { ok: false, message: `文件不存在: ${resolved}` };
        }
        if (!stat.isFile()) {
          return { ok: false, message: `不是普通文件: ${resolved}` };
        }

        logger.info(`send_wechat_file: sending ${resolved} (${stat.size} bytes) to ${sender}`);

        // A file sent in a reminder turn is the bot's own (the chat ledger and the desktop pet tell it from a reply).
        let announced = false;
        const uploading = withOrigin(bridge.proactiveOrigin(), () => (deps.upload ?? uploadFileTo)({
          config: deps.config,
          account,
          to: sender,
          contextToken: bridge.contextTokenFor(sender),
          resolved,
          bytes: stat.size,
          caption,
          original,
          announce: (label) => {
            announced = true;
            bridge.sendTextTo(sender, label, { transient: true });
          },
          // 「正在输入」 while the upload runs. Usually already up for the whole
          // turn (see typing.ts); this covers a file sent from a reminder turn.
          beforeUpload: () => {
            bridge.noteAnswered();
            bridge.showTyping(sender);
          },
          // The file (or the failure) lands now: restart the keepalive clock so
          // the indicator does not flash back right after it.
          afterUpload: () => bridge.noteDelivered(sender),
        }));
        // A 「停」 meanwhile says the file goes on (G3 review).
        bridge.noteUpload?.(sender, resolved, uploading);
        // Still uploading after FILE_BACKGROUND_AFTER_MS, or the round is stopped meanwhile (audit B1, HANG-3):
        // the upload goes on in the background and the bridge reports how it ended; the bot is free now.
        const upload = await raceUpload(uploading, deps.fileBackgroundMs ?? FILE_BACKGROUND_AFTER_MS, exec?.signal);
        if (upload === "background" || upload === "stopped") {
          bridge.fileInBackground(sender, uploading, { path: resolved, caption, original }, () => exec?.signal?.aborted === true);
          logger.info(`send_wechat_file: ${resolved} still uploading; it goes on in the background (${upload})`);
          if (upload === "stopped") return { ok: false, message: "这一轮已经停止；文件已经在传，传完会自己送到，不要再发。" };
          return {
            ok: true,
            background: true,
            message: `${resolved}（还在传，传完会自己送到他微信上，不要重发。`
              + (announced ? "他已经看到「正在发送」了，不用再说。" : "先用一句话告诉他正在发，发完不用再说。")
              + "没别的要做就结束这一轮。）",
          };
        }
        if (upload.ok) return { ok: true, message: resolved };
        if (!upload.permanent) {
          // It did not go out for a reason that passes (WeChat's window, no network, a send that broke
          // midway): keep it (backlog.ts) and send it later, as a text is (audit A6). Too big never passes.
          const why = upload.why ?? (upload.windowClosed ? "window" : "other");
          if (bridge.keepFile(sender, { path: resolved, caption, original }, why)) {
            const now = why === "window" ? "微信现在不让 bot 主动发消息" : why === "offline" ? "电脑现在连不上微信的服务器" : "这次没发出去";
            return {
              ok: true,
              deferred: true,
              message: `${resolved}（${now}，这个文件已存下，${laterPhrase(why)}，不用重试）`,
            };
          }
        }
        return { ok: false, message: upload.message };
      },
    }),
  );
}

/** What one upload came to; `windowClosed` = WeChat would not let the bot write first. */
/** `permanent`: WeChat will never take it (over the CDN ceiling, or the message refused as such); anything else may work later. */
/** `why`: how the backlog files the failure (send-outcome.ts keepWhy), when it came from a send. */
export type FileUploadResult = { ok: true } | { ok: false; windowClosed: boolean; permanent: boolean; message: string; why?: KeepWhy };

/**
 * Compress (unless `original`), refuse what the CDN will reject, then upload
 * and send one file. send_wechat_file and the backlog's later delivery share it.
 */
export async function uploadFileTo(params: {
  config: ClawbotConfig;
  account: ResolvedWeixinAccount;
  to: string;
  contextToken: string;
  resolved: string;
  bytes: number;
  caption?: string;
  original?: boolean;
  /** Gets a 「正在发送…」 line when the upload will make the user wait. */
  announce?: (label: string) => void;
  /** Right before the upload starts (after the size check). */
  beforeUpload?: () => void;
  /** When the upload has finished or failed. */
  afterUpload?: () => void;
}): Promise<FileUploadResult> {
  const { config, account, to, contextToken, resolved, bytes, caption, original, announce, beforeUpload, afterUpload } = params;
  // Originals were sent verbatim here until full-resolution camera files
  // (5568x3712, 5-12MB) started making the C2C CDN answer HTTP 500 —
  // opaque, and each failure burned the whole retry ladder, so one photo
  // hung for ~4 minutes and then failed. Downscale first unless the
  // caller explicitly asked for the untouched file.
  const prep: { path: string; bytes: number; temp: boolean; note?: string; noCompressor?: boolean; unreadable?: boolean } = original === true
    ? { path: resolved, bytes, temp: false, note: undefined }
    : await prepareForUpload(resolved, {
        maxImageEdge: config.maxImageEdge,
        imageQuality: config.imageQuality,
        compressThresholdBytes: config.compressThresholdBytes,
      });

  // Refuse before uploading what the CDN will certainly reject.
  //
  // Measured on this account: a 2.26MB payload uploads fine, a 4.1MB image
  // gets an opaque HTTP 500, and 7.2MB / 18.3MB files get the same. The
  // CDN never says "too large" — it just fails, three times, ~20s each.
  //
  // Two reasons this guard is worth having rather than letting it fail.
  // Compression only exists for images (downscale + quality ladder); an
  // archive or an .xpi cannot be shrunk, so for those a rejection is the
  // final answer and spending a minute to reach it is pure waste. And the
  // old failure text advised "downscale before sending", which is not
  // something the user can do to a browser extension — advice that cannot
  // be followed is worse than none.
  // Same test `sendWeixinMediaFile` uses to pick the upload, so the guard
  // is measured against the ceiling that will actually apply.
  const isImage = getMimeFromFilename(prep.path).startsWith("image/");
  const ceiling = isImage ? CDN_REJECT_ABOVE_IMAGE_BYTES : CDN_REJECT_ABOVE_FILE_BYTES;
  if (prep.bytes > ceiling) {
    const mb = (prep.bytes / (1024 * 1024)).toFixed(1);
    const limit = (ceiling / (1024 * 1024)).toFixed(1);
    logger.warn(
      `send_wechat_file: ${prep.bytes} bytes exceeds the CDN ceiling; refused without uploading`,
    );
    if (prep.temp) { try { fs.unlinkSync(prep.path); } catch { /* best effort */ } }
    return {
      ok: false,
      windowClosed: false,
      permanent: true,
      message:
        `这个文件 ${mb} MB,超过微信 CDN 实测能收的上限(约 ${limit} MB),传上去只会拿到一个没有说明的 500。`
        + (isImage
          ? prep.noCompressor === true
            // Settings advice would be useless here: nothing on this machine can shrink the image.
            ? "这台电脑上没有能压缩图片的工具(macOS 用系统自带的,其他系统要用 DSH 自带的图片库,这次没能加载),所以只能发这个大小以下的图片。"
            : prep.unreadable === true
              ? "这张图片的格式在这台电脑上压缩不了(比如 BMP),请先转成 JPEG 或 PNG 再发。"
              : "把设置里的「图片长边上限」或「JPEG 质量」调低一点再试(压缩阈值也要低于这个上限才有用)。"
          : /\.hei[cf]$/i.test(prep.path)
            ? process.platform === "darwin"
              // macOS converts HEIC to JPEG unless the untouched original was asked for.
              ? "这是 HEIC 格式的照片原图:微信只把它当普通文件收,超过 1 MB 就发不出去。不要求发原图的话,会先转成 JPEG 再发。"
              // Prebuilt sharp has no HEVC decoder, so nothing here turns HEIC into JPEG.
              : "这是 HEIC 格式的照片(iPhone 默认的格式):这台电脑上转不了 JPEG,微信只能把它当普通文件收,超过 1 MB 就发不出去。"
                + "可以先在手机上转成 JPEG,或者把 iPhone「设置 → 相机 → 格式」改成「兼容性最佳」。"
            : `非图片走的是另一条上传通道,上限低得多,而且没法压缩 —— 只能换个方式给:压缩分卷、或者放云盘${process.platform === "darwin" ? "/AirDrop " : ""}发链接。`),
    };
  }

  // Announce the upload only when it is actually going to make the user
  // wait. A downscaled photo is a few hundred KB and lands within a
  // second or two, so a "正在发送…" line arriving just ahead of the image
  // reads as a duplicate of the image itself — the typing indicator below
  // already covers that case. Big files (untouched originals, PDFs,
  // archives, video) can take a minute, and there the notice is the only
  // thing telling the user to wait.
  if (prep.bytes >= config.noticeMinBytes) {
    const sizeMb = (prep.bytes / (1024 * 1024)).toFixed(1);
    const label = prep.note !== undefined
      ? `正在发送「${path.basename(resolved)}」（已压缩 ${prep.note}），可能需要一会儿…`
      : `正在发送「${path.basename(resolved)}」（${sizeMb} MB），大文件可能需要一会儿…`;
    announce?.(label);
  }

  beforeUpload?.();

  try {
    // Under the file's own name for the chat ledger: `prep.path` may be a
    // compressed temp copy, and the image request carries no name at all.
    await withSentLabel({ name: path.basename(resolved), bytes: prep.bytes, path: resolved }, () => sendWeixinMediaFile({
      filePath: prep.path,
      to,
      text: config.stripEmoji ? stripEmoji(caption ?? "") : stripWechatCodes(caption ?? ""),
      opts: {
        baseUrl: account.baseUrl,
        token: account.token,
        contextToken,
        timeoutMs: 30_000,
      },
      cdnBaseUrl: account.cdnBaseUrl,
      // Every try of every upload this send makes, together (audit B4).
      signal: AbortSignal.timeout(FILE_SEND_LIMIT_MS),
    }));
  } catch (err) {
    logger.error(`send_wechat_file: failed ${resolved}: ${String(err)}`);
    return {
      ok: false,
      windowClosed: isSendWindowClosed(err),
      // WeChat refused the message as such (HTTP 400, 413): sent again it fails the same way, so it is not kept.
      permanent: refusedMessage(err),
      message: `发送失败: ${err instanceof Error ? err.message : String(err)}`,
      why: keepWhy(err),
    };
  } finally {
    // Drop the downscaled copy; the original on disk is never touched.
    if (prep.temp) {
      try {
        fs.rmSync(prep.path, { force: true });
      } catch (err) {
        logger.debug(`send_wechat_file: temp cleanup failed (non-fatal): ${String(err)}`);
      }
    }
    afterUpload?.();
  }
  return { ok: true };
}

/**
 * Register `remember_user_info`: lets the WeChat agent append durable facts
 * about the user into the long-term memory file (~/.dsh/clawbot/memory.md).
 * The memory text is re-injected into the system prompt on every turn, so the
 * agent grows familiar with the user across sessions (Claude-Desktop-style).
 */
function registerMemoryTool(agentCtx: Context): void {
  agentCtx.tools.register(
    defineTool({
      name: "remember_user_info",
      description:
        "Append one durable fact about the user into long-term memory (a Markdown file). " +
        "Use this when the user tells you something worth remembering ACROSS conversations: " +
        "personal background, preferences, habits, recurring needs (\"每周三下午例会\"). " +
        "Test: will this still be true in a month? If not, do not store it. " +
        "Do NOT use it for one-off reminders or anything tied to a specific time (今天/明天/几点/几分钟后) — " +
        "use schedule_create for those; a stored reminder is wrong the next day and misleads your date math. " +
        "Also not for one-off task details, file paths of the moment, or anything the user already knows you will forget harmlessly. " +
        "Keep the content short and self-contained (one sentence). " +
        "The memory is injected into your system prompt every turn, so remembered facts influence future replies.",
      parameters: {
        content: {
          type: "string",
          required: true,
          description:
            "The fact to remember, one concise sentence, e.g. '用户喜欢手冲咖啡'.",
        },
        section: {
          type: "string",
          description:
            "Which memory section to append to: 基本档案 / 偏好与习惯 / 重要事实. Defaults to 基本档案. " +
            "(There is no reminders section: one-off reminders go to schedule_create.)",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            message: { type: "string", required: true },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text: value.ok ? `记忆已更新: ${value.message}` : `记忆更新失败: ${value.message}`,
          },
        ],
      },
      async execute(args) {
        const { content, section } = args as { content?: string; section?: string };
        // Refuse with a reason, not a bare false: the model reads this result and
        // should reach for schedule_create instead of retrying another section.
        const refused = oneOffReminderReason(section, content ?? "");
        if (refused !== null) {
          logger.info(`remember_user_info: refused section=${section ?? "基本档案"} chars=${(content ?? "").length}`);
          return { ok: false, message: refused };
        }
        const changed = appendMemoryEntry(section ?? "基本档案", content ?? "");
        // The log keeps the size and the section, never what was remembered (audit SEC-08).
        logger.info(`remember_user_info: section=${section ?? "基本档案"} changed=${changed} chars=${(content ?? "").length}`);
        return {
          ok: changed,
          message: changed ? `已记住: ${content}` : "内容已存在或为空,未重复写入",
        };
      },
    }),
  );
}

/**
 * Register `send_wechat_text`: the ONLY way the agent can deliver a text
 * message to the user's WeChat. There is NO automatic forwarding of
 * assistant replies — every message the user should see must be sent by an
 * explicit tool call, so the agent fully controls what reaches WeChat
 * (acknowledgments, progress notes, final summaries, reminders, ...).
 */
function registerSendTextTool(agentCtx: Context, deps: SendFileToolDeps): void {
  agentCtx.tools.register(
    defineTool({
      name: "send_wechat_text",
      description:
        "Send ONE text message to the user's WeChat conversation. This is the ONLY way to deliver text over WeChat: assistant replies are NOT forwarded automatically, so if you do not call this tool the user never sees your message. " +
        "Use it for acknowledgments, short progress notes, final summaries, and timed-reminder deliveries. " +
        "Send ONE message per call; keep each message as short as possible. " +
        "It answers once WeChat has the message, or says why it did not go out. " +
        "Never write your own scripts or call the WeChat/iLink API directly.",
      parameters: {
        text: {
          type: "string",
          required: true,
          description:
            "The exact text to send to WeChat, as plain text. No bracket emoji codes such as [捂脸]: WeChat shows them as typed, so they are removed before sending.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            message: { type: "string", required: true },
            held: { type: "boolean" },
            kept: { type: "boolean" },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text: value.held
              ? `先没发，对方又发来了新消息: ${value.message}`
              : value.ok ? `微信消息已发送: ${value.message}`
                : value.kept ? `微信消息还没发出，已存起来: ${value.message}` : `微信消息发送失败: ${value.message}`,
          },
        ],
      },
      async execute(args, exec) {
        const { text } = args as { text?: string };
        const content = (text ?? "").trim();
        if (!content) {
          return { ok: false, message: "消息内容为空" };
        }
        const bridge = deps.getBridge();
        if (!bridge) {
          return { ok: false, message: "微信桥接未运行（监控未启动）" };
        }
        const account = deps.getAccount();
        if (!account?.configured) {
          return { ok: false, message: "没有已绑定的微信账号" };
        }
        const sender = bridge.activeSender ?? account.userId;
        if (!sender) {
          return { ok: false, message: "无法确定收件人（没有活跃的微信会话）" };
        }
        // Read before replying: they wrote more that this reply has not seen.
        if (await bridge.holdReply(sender, exec?.signal)) return { ok: false, held: true, message: bridge.holdMessage };
        if (exec?.signal?.aborted) return { ok: false, message: "这一轮已经停止，这条没有发出。" };
        const finalText = deps.config.stripEmoji ? stripEmoji(content) : stripWechatCodes(content);
        const delivery = bridge.sendTextTo(sender, finalText);
        if (!delivery) {
          return { ok: false, message: "这一轮已经发满 10 条，这条没有发出，本轮也不能再发了。" };
        }
        // Answer only once WeChat has it (issue #10): a failure used to reach the log alone.
        const outcome = await settleDelivery(delivery, exec?.signal);
        if (outcome === "stopped") return { ok: false, message: "这一轮已经停止；这条已经交给微信，可能已经发出，不要再发。" };
        if (outcome.ok) {
          logger.info(`send_wechat_text: to=${sender} chars=${finalText.length}`);
          return { ok: true, message: content };
        }
        logger.warn(`send_wechat_text: to=${sender} chars=${finalText.length} not delivered: ${outcome.reason}`);
        if (outcome.kept) return { ok: false, kept: true, message: `${outcome.reason}。这条已经存起来，${laterPhrase(outcome.why)}，不要再发。` };
        return {
          ok: false,
          message: outcome.unsure
            ? `不确定发出去没有：${outcome.reason}。为免对方收到两遍，不要再发这一条。`
            : outcome.refused === true
              ? `没有发出去，对方收不到这一条：${outcome.reason}。原样再发也一样，换个说法（短一些、去掉特殊符号）再发。`
              : `没有发出去，对方收不到这一条：${outcome.reason}。`,
        };
      },
    }),
  );
}

/**
 * What ask_user_question tells the bot about a question asked on WeChat (audit B5). Not delivered: he never
 * saw it, so nothing waits and nothing he writes next is its answer.
 */
export function askedOnWechat(asked: WechatAnswer): { ok: boolean; answer?: string; message: string } {
  switch (asked.status) {
    case "answered":
      return { ok: true, answer: asked.reply, message: "已收到回答" };
    case "undelivered":
      // Unsure (G3 review): it may have reached him, and his answer would come as a message of its own.
      if (asked.unsure === true) {
        return {
          ok: false,
          message: `问题可能没发出去（${asked.detail}），插件没有在等他回答。他要是回了，会作为下一条消息到你这里，`
            + "你自己判断是不是在回答这个问题；拿不准就再问一次。在那之前先别做要他拿主意的事。",
        };
      }
      return {
        ok: false,
        message: `问题没有发出去（${asked.detail}），他没看到，所以没有在等他回答；他接下来发的话也不是这个问题的回答。`
          + "先别做要他拿主意的事；能发消息了再问。",
      };
    case "timeout":
      return { ok: false, message: "等待回答超时：问题他收到了，但一直没回。" };
    case "stopped":
      return { ok: false, message: "这一轮已经停止，问题已经撤回。" };
    default:
      return { ok: false, message: "不知道该问谁（没有活跃的微信会话，也没有绑定的机主）。" };
  }
}

/** What ask_user_question answers in a round nobody is chatting in, once the question went to the owner (audit C7). */
export const ASKED_FOR_LATER = "现在没人在聊（定时提醒或「任务」那一轮），不能等回答：问题已经发给机主了，他回来回复时会作为一条新消息到你这里，到时再接着办。"
  + "这一轮先别做要他拿主意的事，也不用再把问题发一遍。";

/**
 * Register a WeChat-scoped override of `ask_user_question`: the global tool
 * routes questions to the webapp GUI provider, but WeChat users are not at
 * the webapp — so on the WeChat agent this tool sends the question through
 * WeChat and waits for the reply (5 min timeout).
 */
function registerWechatAskTool(agentCtx: Context, deps: SendFileToolDeps): void {
  agentCtx.tools.register(
    defineTool({
      name: "ask_user_question",
      description:
        // Where a [电脑消息] turn's question goes: back to the computer it came from.
        "Ask the user a question and wait for their answer. The question is delivered to the user's WeChat, or to the chat on this computer (the 微信 Bot page or a desktop pet) when you are answering a [电脑消息]; returns their reply text (or null on timeout). " +
        "Use when you need a choice/confirmation before continuing.",
      parameters: {
        question: {
          type: "string",
          required: true,
          description: "The question to ask the user, in their language.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            answer: { type: "string" },
            message: { type: "string", required: true },
          },
        },
        render: (_args, value) => [
          {
            type: "text",
            text: value.ok ? `用户回答: ${value.answer ?? "(无)"}` : `提问失败: ${value.message}`,
          },
        ],
      },
      async execute(args, exec) {
        const { question } = args as { question?: string };
        const q = (question ?? "").trim();
        if (!q) return { ok: false, message: "问题为空" };
        const bridge = deps.getBridge();
        if (!bridge) return { ok: false, message: "微信桥接未运行（监控未启动）" };
        // Read before asking: what they just wrote may already answer it.
        const recipient = bridge.activeSender ?? deps.getAccount()?.userId;
        if (recipient && await bridge.holdReply(recipient, exec.signal)) return { ok: false, message: bridge.holdMessage };
        if (exec.signal?.aborted) return { ok: false, message: "这一轮已经停止，没有提问。" };
        // A round nobody is chatting in (a reminder, a 「任务」) waits for nobody (audit C7): the question goes
        // to the owner, and their answer comes later as a message of its own.
        if (!bridge.asksGoToDesktop() && bridge.nobodyChatting()) {
          return bridge.askLater(q)
            ? { ok: false, message: ASKED_FOR_LATER }
            : { ok: false, message: "现在没人在聊（定时提醒或「任务」那一轮），问题也没能发给机主（不知道机主是谁，或者微信没连上）。这一轮先别做要他拿主意的事。" };
        }
        // Forward the turn's signal: a stopped turn withdraws its question
        // instead of leaving it to swallow the user's next message. Answering
        // the owner at the computer (a [电脑消息] turn), it is asked in the pet.
        if (bridge.asksGoToDesktop()) {
          const answer = await bridge.askDesktop(q, undefined, exec.signal);
          return answer !== null
            ? { ok: true, answer, message: "已收到回答" }
            : { ok: false, message: "等待回答超时或中断" };
        }
        const asked = await bridge.askWechat(q, undefined, exec.signal);
        return askedOnWechat(asked);
      },
    }),
  );
}
