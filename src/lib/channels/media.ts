/**
 * Channel-neutral media download pieces: the size cap, the file type and the
 * errors every adapter's downloadMedia throws. Media URLs can be credentials
 * (Meta's temporary URL, Telegram's file URL contains the bot token): they are
 * never logged or put in an error.
 */

/** Both WhatsApp and the Telegram Bot API (getFile) stop at 20 MB. */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const TOO_BIG_REPLY = "That file is too big (max 20 MB)";

export type MediaFile = { data: Buffer; mimeType: string; fileSize: number };

/** The file is over MAX_MEDIA_BYTES (by declared size or while downloading). */
export class MediaTooLargeError extends Error {
  constructor(readonly fileSize: number | null) {
    super(`Media too large (${fileSize ?? "over limit"} bytes, max ${MAX_MEDIA_BYTES})`);
    this.name = "MediaTooLargeError";
  }
}

/**
 * A failed metadata or download request. Carries the platform's error
 * code/message and the HTTP status only — never the media URL or headers.
 */
export class MediaDownloadError extends Error {
  constructor(
    readonly stage: "metadata" | "download",
    readonly httpStatus: number | null,
    readonly code: number | undefined,
    detail: string,
    platform = "WhatsApp",
  ) {
    super(`${platform} media ${stage} failed (HTTP ${httpStatus ?? "none"}, code ${code ?? "unknown"}): ${detail}`);
    this.name = "MediaDownloadError";
  }

  /** 4xx other than 429: the media is gone or not ours; retrying won't help. */
  get permanent(): boolean {
    return this.httpStatus !== null && this.httpStatus >= 400 && this.httpStatus < 500 && this.httpStatus !== 429;
  }
}

/** Reads a response body, stopping (and cancelling the request) once it passes `max` bytes. */
export async function readCapped(res: Response, max: number = MAX_MEDIA_BYTES): Promise<Buffer> {
  const contentLength = Number(res.headers.get("content-length"));
  if (res.headers.has("content-length") && Number.isFinite(contentLength) && contentLength > max) {
    await res.body?.cancel().catch(() => {});
    throw new MediaTooLargeError(contentLength);
  }
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new MediaTooLargeError(null);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
