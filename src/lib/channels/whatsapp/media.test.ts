import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: { GRAPH_API_VERSION: "v23.0", WHATSAPP_TOKEN: "tok" } }));
vi.stubGlobal("fetch", mocks.fetch);

const { downloadMedia, MAX_MEDIA_BYTES, MediaDownloadError, MediaTooLargeError } = await import("./media");

const MEDIA_URL = "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=123&secret=SECRET";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function metadata(overrides: Record<string, unknown> = {}): Response {
  return json({ messaging_product: "whatsapp", url: MEDIA_URL, mime_type: "image/jpeg", file_size: 5, id: "123", ...overrides });
}

/** A body streamed in chunks, with no Content-Length (as a chunked response would be). */
function streamed(chunkBytes: number, chunks: number): Response {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ >= chunks) controller.close();
      else controller.enqueue(new Uint8Array(chunkBytes));
    },
  });
  return new Response(stream, { status: 200 });
}

async function caught(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  mocks.fetch.mockReset();
});

describe("downloadMedia", () => {
  it("gets the URL from Graph, then downloads it, both with the Bearer token", async () => {
    mocks.fetch.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(Buffer.from("hello"), { status: 200 }));

    const file = await downloadMedia("123");

    expect(file.data.toString()).toBe("hello");
    expect(file.mimeType).toBe("image/jpeg");
    expect(file.fileSize).toBe(5);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    const [metaUrl, metaInit] = mocks.fetch.mock.calls[0];
    expect(metaUrl).toBe("https://graph.facebook.com/v23.0/123");
    expect(metaInit.headers).toEqual({ Authorization: "Bearer tok" });
    const [fileUrl, fileInit] = mocks.fetch.mock.calls[1];
    expect(String(fileUrl)).toBe(MEDIA_URL);
    expect(fileInit.headers).toEqual({ Authorization: "Bearer tok" });
  });

  it("accepts file_size as a string", async () => {
    mocks.fetch.mockResolvedValueOnce(metadata({ file_size: "5" })).mockResolvedValueOnce(new Response("hello"));
    await expect(downloadMedia("123")).resolves.toMatchObject({ fileSize: 5 });
  });

  it("refuses a file Meta says is over 20 MB without downloading it", async () => {
    mocks.fetch.mockResolvedValueOnce(metadata({ file_size: MAX_MEDIA_BYTES + 1 }));
    const err = await caught(downloadMedia("123"));
    expect(err).toBeInstanceOf(MediaTooLargeError);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("allows exactly 20 MB", async () => {
    mocks.fetch
      .mockResolvedValueOnce(metadata({ file_size: MAX_MEDIA_BYTES }))
      .mockResolvedValueOnce(new Response(new Uint8Array(MAX_MEDIA_BYTES)));
    await expect(downloadMedia("123")).resolves.toMatchObject({ fileSize: MAX_MEDIA_BYTES });
  });

  it("refuses a download whose Content-Length is over 20 MB", async () => {
    mocks.fetch
      .mockResolvedValueOnce(metadata({ file_size: undefined }))
      .mockResolvedValueOnce(new Response("x", { headers: { "content-length": String(MAX_MEDIA_BYTES + 1) } }));
    expect(await caught(downloadMedia("123"))).toBeInstanceOf(MediaTooLargeError);
  });

  it("stops reading once the body passes 20 MB (no size declared)", async () => {
    const chunk = 1024 * 1024;
    mocks.fetch.mockResolvedValueOnce(metadata({ file_size: undefined })).mockResolvedValueOnce(streamed(chunk, 25));
    expect(await caught(downloadMedia("123"))).toBeInstanceOf(MediaTooLargeError);
  });

  it("reports Meta's error code on a metadata failure, without retrying a 4xx", async () => {
    mocks.fetch.mockResolvedValueOnce(json({ error: { message: "Invalid OAuth access token", code: 190 } }, 401));
    const err = await caught(downloadMedia("123"));
    expect(err).toBeInstanceOf(MediaDownloadError);
    const e = err as InstanceType<typeof MediaDownloadError>;
    expect(e.stage).toBe("metadata");
    expect(e.httpStatus).toBe(401);
    expect(e.code).toBe(190);
    expect(e.permanent).toBe(true);
    expect(e.message).toContain("Invalid OAuth access token");
  });

  it("marks 404 as permanent and 5xx / 429 as retryable", async () => {
    mocks.fetch.mockResolvedValueOnce(json({ error: { message: "not found", code: 100 } }, 404));
    expect(((await caught(downloadMedia("123"))) as InstanceType<typeof MediaDownloadError>).permanent).toBe(true);

    mocks.fetch.mockResolvedValueOnce(json({ error: { message: "boom", code: 1 } }, 500));
    expect(((await caught(downloadMedia("123"))) as InstanceType<typeof MediaDownloadError>).permanent).toBe(false);

    mocks.fetch.mockResolvedValueOnce(json({ error: { message: "slow down", code: 4 } }, 429));
    expect(((await caught(downloadMedia("123"))) as InstanceType<typeof MediaDownloadError>).permanent).toBe(false);
  });

  it("reports a failed download, never including the media URL", async () => {
    mocks.fetch.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response("gone", { status: 404 }));
    const err = (await caught(downloadMedia("123"))) as InstanceType<typeof MediaDownloadError>;
    expect(err).toBeInstanceOf(MediaDownloadError);
    expect(err.stage).toBe("download");
    expect(err.httpStatus).toBe(404);
    expect(err.message).not.toContain("fbsbx");
    expect(err.message).not.toContain("SECRET");
    expect(err.message).not.toContain("tok");
  });

  it("turns a network failure into a retryable error without the URL", async () => {
    mocks.fetch.mockResolvedValueOnce(metadata()).mockRejectedValueOnce(new TypeError(`fetch failed for ${MEDIA_URL}`));
    const err = (await caught(downloadMedia("123"))) as InstanceType<typeof MediaDownloadError>;
    expect(err).toBeInstanceOf(MediaDownloadError);
    expect(err.httpStatus).toBeNull();
    expect(err.permanent).toBe(false);
    expect(err.message).not.toContain("SECRET");
  });

  it("refuses to send the token to a non-https media URL", async () => {
    mocks.fetch.mockResolvedValueOnce(metadata({ url: "http://example.com/file" }));
    const err = await caught(downloadMedia("123"));
    expect(err).toBeInstanceOf(MediaDownloadError);
    expect(err.message).not.toContain("example.com");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects an unexpected metadata shape", async () => {
    mocks.fetch.mockResolvedValueOnce(json({ id: "123" }));
    expect(await caught(downloadMedia("123"))).toBeInstanceOf(MediaDownloadError);
  });

  it("rejects a media id that could change the request path", async () => {
    for (const id of ["../me", "123/messages", "", "a?b=c"]) {
      expect(await caught(downloadMedia(id))).toBeInstanceOf(MediaDownloadError);
    }
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
