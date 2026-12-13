import { z } from "zod";
import { env } from "@/lib/env";

/**
 * Downloads media a user sent on WhatsApp (Graph API "Retrieve media URL" +
 * "Download media"). The temporary URL Meta returns works only with our token,
 * so it is treated like a credential: it is never logged or put in an error.
 */

const GRAPH_BASE_URL = "https://graph.facebook.com";
const METADATA_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const TOO_BIG_REPLY = "That file is too big (max 20 MB)";

/** Meta media ids are opaque but plain: digits/letters. Anything else is refused before it reaches a URL path. */
const MEDIA_ID = /^[A-Za-z0-9_-]{1,128}$/;

const metadataSchema = z.looseObject({
  url: z.string().min(1),
  mime_type: z.string().min(1),
  file_size: z.coerce.number().int().nonnegative().optional(),
});

export type MediaFile = { data: Buffer; mimeType: string; fileSize: number };

/** The file is over MAX_MEDIA_BYTES (by Meta's metadata or while downloading). */
export class MediaTooLargeError extends Error {
  constructor(readonly fileSize: number | null) {
    super(`Media too large (${fileSize ?? "over limit"} bytes, max ${MAX_MEDIA_BYTES})`);
    this.name = "MediaTooLargeError";
  }
}

/**
 * A failed metadata or download request. Carries Meta's error code/message
 * and the HTTP status only — never the media URL or request headers.
 */
export class MediaDownloadError extends Error {
  constructor(
    readonly stage: "metadata" | "download",
    readonly httpStatus: number | null,
    readonly code: number | undefined,
    detail: string,
  ) {
    super(`WhatsApp media ${stage} failed (HTTP ${httpStatus ?? "none"}, code ${code ?? "unknown"}): ${detail}`);
    this.name = "MediaDownloadError";
  }

  /** 4xx other than 429: the media is gone or not ours; retrying won't help. */
  get permanent(): boolean {
    return this.httpStatus !== null && this.httpStatus >= 400 && this.httpStatus < 500 && this.httpStatus !== 429;
  }
}

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` };
}

async function graphError(stage: "metadata" | "download", res: Response): Promise<MediaDownloadError> {
  const body: unknown = await res.json().catch(() => null);
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof error?.code === "number" ? error.code : undefined;
  const message = typeof error?.message === "string" ? error.message.slice(0, 300) : "no error message";
  return new MediaDownloadError(stage, res.status, code, message);
}

/** Reads a response body, stopping (and cancelling the request) once it passes `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Buffer> {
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

/**
 * GET /{version}/{mediaId} → { url, mime_type, file_size }, then GET url with
 * the same Bearer header → the bytes. Refuses files over 20 MB (by the
 * declared size, Content-Length, or while reading).
 */
export async function downloadMedia(mediaId: string): Promise<MediaFile> {
  if (!MEDIA_ID.test(mediaId)) throw new MediaDownloadError("metadata", null, undefined, "invalid media id");

  let metaRes: Response;
  try {
    metaRes = await fetch(`${GRAPH_BASE_URL}/${env.GRAPH_API_VERSION}/${encodeURIComponent(mediaId)}`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
  } catch (err) {
    throw new MediaDownloadError("metadata", null, undefined, (err as Error)?.name ?? "network error");
  }
  if (!metaRes.ok) throw await graphError("metadata", metaRes);

  const parsed = metadataSchema.safeParse(await metaRes.json().catch(() => null));
  if (!parsed.success) throw new MediaDownloadError("metadata", metaRes.status, undefined, "unexpected response shape");
  const { url, mime_type: mimeType, file_size: declaredSize } = parsed.data;

  if (declaredSize !== undefined && declaredSize > MAX_MEDIA_BYTES) throw new MediaTooLargeError(declaredSize);

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new MediaDownloadError("metadata", metaRes.status, undefined, "media url is not a valid URL");
  }
  // The token goes along with this request: only ever over https.
  if (target.protocol !== "https:") throw new MediaDownloadError("metadata", metaRes.status, undefined, "media url is not https");

  let fileRes: Response;
  try {
    fileRes = await fetch(target, { headers: authHeaders(), signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    throw new MediaDownloadError("download", null, undefined, (err as Error)?.name ?? "network error");
  }
  if (!fileRes.ok) throw await graphError("download", fileRes);

  const contentLength = Number(fileRes.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_MEDIA_BYTES) {
    await fileRes.body?.cancel().catch(() => {});
    throw new MediaTooLargeError(contentLength);
  }

  const data = await readCapped(fileRes, MAX_MEDIA_BYTES);
  return { data, mimeType, fileSize: data.byteLength };
}
