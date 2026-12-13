import { downloadMedia, MediaDownloadError, type MediaFile, MediaTooLargeError, TOO_BIG_REPLY } from "@/lib/whatsapp/media";

export const MEDIA_UNAVAILABLE_REPLY = "I couldn't download that file from WhatsApp — please send it again.";

/** A media step's result. Plain JSON (an Inngest step result): bytes never leave the step. */
export type MediaStepResult<T> = { status: "ok"; value: T } | { status: "too_big" } | { status: "unavailable" };

/**
 * Downloads the media and hands the bytes to `read` (a Gemini call) in the
 * same step: Inngest step results are JSON with a size cap, so the bytes
 * themselves can't be memoized between steps. Too big / gone for good
 * (4xx) become a result to reply with; anything transient throws, so the step retries.
 */
export async function withMedia<T>(mediaId: string, read: (file: MediaFile) => Promise<T>): Promise<MediaStepResult<T>> {
  let file: MediaFile;
  try {
    file = await downloadMedia(mediaId);
  } catch (err) {
    if (err instanceof MediaTooLargeError) {
      console.info("[media] refused: too large", { bytes: err.fileSize });
      return { status: "too_big" };
    }
    if (err instanceof MediaDownloadError && err.permanent) {
      console.warn("[media] download failed", { stage: err.stage, httpStatus: err.httpStatus, code: err.code });
      return { status: "unavailable" };
    }
    throw err;
  }
  return { status: "ok", value: await read(file) };
}

/** The reply for a media step that didn't produce a value. */
export function mediaFailureReply(result: { status: "too_big" | "unavailable" }): string {
  return result.status === "too_big" ? TOO_BIG_REPLY : MEDIA_UNAVAILABLE_REPLY;
}
