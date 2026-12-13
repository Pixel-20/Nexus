import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ downloadMedia: vi.fn() }));
vi.mock("@/lib/channels", () => ({ getChannel: () => ({ label: "WhatsApp", downloadMedia: mocks.downloadMedia }) }));
vi.mock("@/lib/env", () => ({ env: {} }));

const { mediaFailureReply, mediaUnavailableReply, withMedia } = await import("./media");
const { MediaDownloadError, MediaTooLargeError, TOO_BIG_REPLY } = await import("@/lib/channels/media");

beforeEach(() => {
  mocks.downloadMedia.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("withMedia", () => {
  it("passes the downloaded file to the reader", async () => {
    mocks.downloadMedia.mockResolvedValue({ data: Buffer.from("x"), mimeType: "image/png", fileSize: 1 });
    const read = vi.fn().mockResolvedValue({ title: "t" });
    expect(await withMedia("m1", read)).toEqual({ status: "ok", value: { title: "t" } });
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "image/png" }));
  });

  it("turns a too-large file into a reply, without reading it", async () => {
    mocks.downloadMedia.mockRejectedValue(new MediaTooLargeError(30_000_000));
    const read = vi.fn();
    const result = await withMedia("m1", read);
    expect(result).toEqual({ status: "too_big" });
    expect(read).not.toHaveBeenCalled();
    expect(mediaFailureReply({ status: "too_big" })).toBe(TOO_BIG_REPLY);
    expect(TOO_BIG_REPLY).toBe("That file is too big (max 20 MB)");
  });

  it("turns a permanent download failure into a reply", async () => {
    mocks.downloadMedia.mockRejectedValue(new MediaDownloadError("metadata", 404, 100, "not found"));
    expect(await withMedia("m1", vi.fn())).toEqual({ status: "unavailable" });
    expect(mediaFailureReply({ status: "unavailable" })).toBe("I couldn't download that file from WhatsApp — please send it again.");
    expect(mediaUnavailableReply("Telegram")).toBe("I couldn't download that file from Telegram — please send it again.");
  });

  it("throws transient failures so the step retries", async () => {
    mocks.downloadMedia.mockRejectedValue(new MediaDownloadError("download", 503, undefined, "unavailable"));
    await expect(withMedia("m1", vi.fn())).rejects.toBeInstanceOf(MediaDownloadError);
  });

  it("throws reader (Gemini) failures so the step retries", async () => {
    mocks.downloadMedia.mockResolvedValue({ data: Buffer.from("x"), mimeType: "image/png", fileSize: 1 });
    await expect(withMedia("m1", () => Promise.reject(new Error("gemini down")))).rejects.toThrow("gemini down");
  });
});
