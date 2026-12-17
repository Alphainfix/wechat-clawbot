import path from "node:path";
import type { WeixinApiOptions } from "../api/api.js";
import { logger } from "../util/logger.js";
import { getMimeFromFilename } from "../media/mime.js";
import { sendFileMessageWeixin, sendImageMessageWeixin, sendVideoMessageWeixin } from "./send.js";
import { uploadFileAttachmentToWeixin, uploadFileToWeixin, uploadVideoToWeixin } from "../cdn/upload.js";

/**
 * Upload a local file and send it as a weixin message, routing by MIME type:
 *   video/*  → uploadVideoToWeixin        + sendVideoMessageWeixin
 *   image/*  → uploadFileToWeixin         + sendImageMessageWeixin
 *   else     → uploadFileAttachmentToWeixin + sendFileMessageWeixin
 *
 * Used by both the auto-reply deliver path (monitor.ts) and the outbound
 * sendMedia path (channel.ts) so they stay in sync.
 */
export async function sendWeixinMediaFile(params: {
  filePath: string;
  to: string;
  text: string;
  opts: WeixinApiOptions & { contextToken?: string; runId?: string };
  cdnBaseUrl: string;
  /** The whole send's time limit (tool.ts uploadFileTo): no upload try, and no fallback, once it has run out. */
  signal?: AbortSignal;
}): Promise<{ messageId: string }> {
  const { filePath, to, text, opts, cdnBaseUrl } = params;
  const limit = params.signal === undefined ? {} : { signal: params.signal };
  const mime = getMimeFromFilename(filePath);
  const uploadOpts: WeixinApiOptions = { baseUrl: opts.baseUrl, token: opts.token };

  if (mime.startsWith("video/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading video filePath=${filePath} to=${to}`);
    const uploaded = await uploadVideoToWeixin({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
      ...limit,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: video upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendVideoMessageWeixin({ to, text, uploaded, opts });
  }

  if (mime.startsWith("image/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading image filePath=${filePath} to=${to}`);
    try {
      const uploaded = await uploadFileToWeixin({
        filePath,
        toUserId: to,
        opts: uploadOpts,
        cdnBaseUrl,
        ...limit,
      });
      logger.info(
        `[weixin] sendWeixinMediaFile: image upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
      );
      return sendImageMessageWeixin({ to, text, uploaded, opts });
    } catch (err) {
      // Out of time: the file path would only start over (audit B4).
      if (params.signal?.aborted === true) throw err;
      // IMAGE 类型上传失败（如 CDN 服务端返回 -5102031/-5104001）时，
      // 自动降级为文件附件发送，保证图片文件仍能送达。
      logger.warn(
        `[weixin] sendWeixinMediaFile: image upload failed (${String(err)}), falling back to file attachment filePath=${filePath}`,
      );
      const fileName = path.basename(filePath);
      const uploaded = await uploadFileAttachmentToWeixin({
        filePath,
        fileName,
        toUserId: to,
        opts: uploadOpts,
        cdnBaseUrl,
        ...limit,
      });
      logger.info(
        `[weixin] sendWeixinMediaFile: fallback file upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
      );
      return sendFileMessageWeixin({ to, text, fileName, uploaded, opts });
    }
  }

  // File attachment: pdf, doc, zip, etc.
  const fileName = path.basename(filePath);
  logger.info(
    `[weixin] sendWeixinMediaFile: uploading file attachment filePath=${filePath} name=${fileName} to=${to}`,
  );
  const uploaded = await uploadFileAttachmentToWeixin({
    filePath,
    fileName,
    toUserId: to,
    opts: uploadOpts,
    cdnBaseUrl,
    ...limit,
  });
  logger.info(
    `[weixin] sendWeixinMediaFile: file upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
  );
  return sendFileMessageWeixin({ to, text, fileName, uploaded, opts });
}
