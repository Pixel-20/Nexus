import { AiQuotaExhaustedError } from "@/lib/ai/rate-limit";
import { getChannel } from "@/lib/channels";
import { MediaDownloadError, type MediaFile, MediaTooLargeError, TOO_BIG_REPLY } from "@/lib/channels/media";

/** "I couldn't download that file from WhatsApp — please send it again." (the active channel's name). */
export function mediaUnavailableReply(channelLabel: string = getChannel().label): string {
  return `I couldn't download that file from ${channelLabel} — please send it again.`;
}

/** A media step's result. Plain JSON (an Inngest step result): bytes never leave the step. */
export type MediaStepResult<T> =
  | { status: "ok"; value: T }
  | { status: "too_big" }
  | { status: "unavailable" }
  /** The daily AI limit is used up: nothing was read. */
  | { status: "ai_quota" };

/**
 * Downloads the media and hands the bytes to `read` (a Gemini call) in the
 * same step: Inngest step results are JSON with a size cap, so the bytes
 * themselves can't be memoized between steps. Too big / gone for good
 * (4xx) become a result to reply with; anything transient throws, so the step
 * retries. The daily AI limit becomes { status: "ai_quota" }.
 */
export async function withMedia<T>(mediaRef: string, read: (file: MediaFile) => Promise<T>): Promise<MediaStepResult<T>> {
  let file: MediaFile;
  try {
    file = await getChannel().downloadMedia(mediaRef);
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
  try {
    return { status: "ok", value: await read(file) };
  } catch (err) {
    if (err instanceof AiQuotaExhaustedError) return { status: "ai_quota" };
    throw err;
  }
}

/** The reply for a media step that didn't produce a value. */
export function mediaFailureReply(result: { status: "too_big" | "unavailable" }): string {
  return result.status === "too_big" ? TOO_BIG_REPLY : mediaUnavailableReply();
}
