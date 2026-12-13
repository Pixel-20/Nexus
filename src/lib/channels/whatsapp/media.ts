import { z } from "zod";
import { env } from "@/lib/env";
import {
  MAX_MEDIA_BYTES,
  MediaDownloadError,
  type MediaFile,
  MediaTooLargeError,
  readCapped,
} from "@/lib/channels/media";
import { requireVar } from "@/lib/channels/require-var";

export { MAX_MEDIA_BYTES, MediaDownloadError, type MediaFile, MediaTooLargeError, TOO_BIG_REPLY } from "@/lib/channels/media";

/**
 * Downloads media a user sent on WhatsApp (Graph API "Retrieve media URL" +
 * "Download media"). The temporary URL Meta returns works only with our token,
 * so it is treated like a credential: it is never logged or put in an error.
 */

const GRAPH_BASE_URL = "https://graph.facebook.com";
const METADATA_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;

/** Meta media ids are opaque but plain: digits/letters. Anything else is refused before it reaches a URL path. */
const MEDIA_ID = /^[A-Za-z0-9_-]{1,128}$/;

const metadataSchema = z.looseObject({
  url: z.string().min(1),
  mime_type: z.string().min(1),
  file_size: z.coerce.number().int().nonnegative().optional(),
});

function authHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${requireVar(env.WHATSAPP_TOKEN, "WHATSAPP_TOKEN")}` };
}

async function graphError(stage: "metadata" | "download", res: Response): Promise<MediaDownloadError> {
  const body: unknown = await res.json().catch(() => null);
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof error?.code === "number" ? error.code : undefined;
  const message = typeof error?.message === "string" ? error.message.slice(0, 300) : "no error message";
  return new MediaDownloadError(stage, res.status, code, message);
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

  const data = await readCapped(fileRes, MAX_MEDIA_BYTES);
  return { data, mimeType, fileSize: data.byteLength };
}
