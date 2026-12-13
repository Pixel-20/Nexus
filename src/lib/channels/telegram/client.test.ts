import { RetryAfterError } from "inngest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "123456:SECRET-token";
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: { TELEGRAM_BOT_TOKEN: "123456:SECRET-token" } }));
vi.stubGlobal("fetch", mocks.fetch);

const { MAX_CALLBACK_DATA_BYTES, telegramChannel, telegramError, TelegramApiError, toCallbackData } = await import("./client");
const { MediaDownloadError, MediaTooLargeError, MAX_MEDIA_BYTES } = await import("../media");
const { retryAfterMs } = await import("@/lib/ai/rate-limit");

const Q_ID = "11111111-1111-4111-8111-111111111111";
const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
const fail = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify({ ok: false, ...body }), { status });
const calls = () => mocks.fetch.mock.calls.map(([url, init]) => ({ method: String(url).split("/").pop(), body: init?.body ? JSON.parse(init.body) : null }));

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
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("telegramError", () => {
  it("maps ok:false to TelegramApiError(error_code, description)", () => {
    const err = telegramError({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, 400);
    expect(err).toBeInstanceOf(TelegramApiError);
    expect(err).toMatchObject({ errorCode: 400, description: "Bad Request: chat not found", retryAfterSeconds: null });
    expect(err.message).toBe("Telegram API error 400: Bad Request: chat not found");
  });

  it("falls back to the HTTP status when the body is unusable", () => {
    expect(telegramError(null, 502)).toMatchObject({ errorCode: 502, description: "no description" });
  });

  it("429 with parameters.retry_after → a RetryAfterError of that delay (plus jitter)", () => {
    const err = telegramError(
      { ok: false, error_code: 429, description: "Too Many Requests: retry after 7", parameters: { retry_after: 7 } },
      429,
      () => 0,
    );
    expect(err).toBeInstanceOf(RetryAfterError);
    const ms = retryAfterMs(err as RetryAfterError);
    expect(ms).toBeGreaterThanOrEqual(7000);
    expect(ms).toBeLessThan(12_000);
    expect((err as RetryAfterError).cause).toMatchObject({ errorCode: 429, retryAfterSeconds: 7 });
  });

  it("a 429 without retry_after stays a TelegramApiError", () => {
    expect(telegramError({ ok: false, error_code: 429, description: "Too Many Requests" }, 429)).toBeInstanceOf(TelegramApiError);
  });
});

describe("callback_data", () => {
  it("is '<questionId without dashes>:<optionId>', at most 64 bytes", () => {
    const data = toCallbackData(`${Q_ID}:d3`);
    expect(data).toBe("11111111111141118111111111111111:d3");
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(MAX_CALLBACK_DATA_BYTES);
  });

  it("refuses anything over 64 bytes", () => {
    expect(() => toCallbackData(`${Q_ID}:${"x".repeat(40)}`)).toThrow(/1-64 bytes/);
    expect(() => toCallbackData("é".repeat(33))).toThrow(/1-64 bytes/);
  });
});

describe("sendText / sendButtons", () => {
  it("returns '<chat_id>:<message_id>' ids and never puts the token in an error", async () => {
    mocks.fetch.mockResolvedValueOnce(ok({ message_id: 5, chat: { id: 42 } }));
    expect(await telegramChannel.sendText("42", "hi")).toEqual(["42:5"]);
    expect(String(mocks.fetch.mock.calls[0][0])).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);

    mocks.fetch.mockResolvedValueOnce(fail(403, { error_code: 403, description: "Forbidden: bot was blocked by the user" }));
    const err = await caught(telegramChannel.sendText("42", "hi"));
    expect(err).toBeInstanceOf(TelegramApiError);
    expect(err.message).not.toContain(TOKEN);

    mocks.fetch.mockRejectedValueOnce(new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/sendMessage`));
    const network = await caught(telegramChannel.sendText("42", "hi"));
    expect(network.message).not.toContain(TOKEN);
    expect(network.message).not.toContain("api.telegram.org");
  });

  it("re-sends a chunk as plain text if Telegram can't parse our HTML", async () => {
    mocks.fetch
      .mockResolvedValueOnce(fail(400, { error_code: 400, description: "Bad Request: can't parse entities: x" }))
      .mockResolvedValueOnce(ok({ message_id: 6, chat: { id: 42 } }));
    expect(await telegramChannel.sendText("42", "*hi*")).toEqual(["42:6"]);
    expect(calls()[1].body).toEqual({ chat_id: "42", text: "*hi*", link_preview_options: { is_disabled: true } });
  });

  it("splits long text; the keyboard goes on the last chunk only", async () => {
    let n = 0;
    mocks.fetch.mockImplementation(async () => ok({ message_id: ++n, chat: { id: 42 } }));
    const body = `${"word ".repeat(1000).trim()}\n\nAdd it?`;
    const ids = await telegramChannel.sendButtons("42", body, [{ id: `${Q_ID}:yes`, title: "Yes" }]);
    expect(ids).toEqual(["42:1", "42:2"]);
    const [first, last] = calls();
    expect(first.body.reply_markup).toBeUndefined();
    expect(first.body.text.length).toBeLessThanOrEqual(4096);
    expect(last.body.reply_markup).toEqual({ inline_keyboard: [[{ text: "Yes", callback_data: "11111111111141118111111111111111:yes" }]] });
  });
});

describe("onProcessingStart", () => {
  const tap = {
    channel: "telegram" as const,
    externalUserId: "42",
    chatId: "42",
    externalMessageId: "tg:cb:CBID",
    displayName: null,
    sentAt: "2026-12-13T10:00:00.000Z",
    type: "interactive" as const,
    tap: { data: "x:yes", unreadable: false },
    replyToMessageId: "42:9",
  };

  it("a tap: answers the callback first, removes the old keyboard, then shows typing", async () => {
    mocks.fetch.mockImplementation(async () => ok(true));
    await telegramChannel.onProcessingStart!(tap);
    expect(calls()).toEqual([
      { method: "answerCallbackQuery", body: { callback_query_id: "CBID" } },
      { method: "editMessageReplyMarkup", body: { chat_id: "42", message_id: 9, reply_markup: { inline_keyboard: [] } } },
      { method: "sendChatAction", body: { chat_id: "42", action: "typing" } },
    ]);
  });

  it("is best effort: API errors are ignored", async () => {
    mocks.fetch.mockResolvedValue(fail(400, { error_code: 400, description: "Bad Request: query is too old" }));
    await expect(telegramChannel.onProcessingStart!(tap)).resolves.toBeUndefined();
  });

  it("a plain message: only typing", async () => {
    mocks.fetch.mockImplementation(async () => ok(true));
    await telegramChannel.onProcessingStart!({ ...tap, externalMessageId: "tg:42:3", type: "text", tap: undefined, replyToMessageId: undefined });
    expect(calls().map((c) => c.method)).toEqual(["sendChatAction"]);
  });
});

describe("downloadMedia", () => {
  it("getFile, then the file URL; returns the bytes", async () => {
    mocks.fetch
      .mockResolvedValueOnce(ok({ file_id: "F", file_unique_id: "U", file_size: 3, file_path: "voice/file_1.oga" }))
      .mockResolvedValueOnce(new Response("ogg", { status: 200, headers: { "content-type": "audio/ogg" } }));
    const file = await telegramChannel.downloadMedia("F");
    expect(file).toEqual({ data: Buffer.from("ogg"), mimeType: "audio/ogg", fileSize: 3 });
    expect(calls()[0]).toEqual({ method: "getFile", body: { file_id: "F" } });
    expect(String(mocks.fetch.mock.calls[1][0])).toBe(`https://api.telegram.org/file/bot${TOKEN}/voice/file_1.oga`);
  });

  it("over 20 MB (declared, or Telegram's 'file is too big') → MediaTooLargeError", async () => {
    mocks.fetch.mockResolvedValueOnce(ok({ file_id: "F", file_unique_id: "U", file_size: MAX_MEDIA_BYTES + 1, file_path: "x" }));
    expect(await caught(telegramChannel.downloadMedia("F"))).toBeInstanceOf(MediaTooLargeError);
    mocks.fetch.mockResolvedValueOnce(fail(400, { error_code: 400, description: "Bad Request: file is too big" }));
    expect(await caught(telegramChannel.downloadMedia("F"))).toBeInstanceOf(MediaTooLargeError);
  });

  it("a bad file id is a permanent failure; a failed download never shows the token", async () => {
    mocks.fetch.mockResolvedValueOnce(fail(400, { error_code: 400, description: "Bad Request: wrong file_id" }));
    const err = await caught(telegramChannel.downloadMedia("F"));
    expect(err).toBeInstanceOf(MediaDownloadError);
    expect((err as InstanceType<typeof MediaDownloadError>).permanent).toBe(true);

    mocks.fetch
      .mockResolvedValueOnce(ok({ file_id: "F", file_unique_id: "U", file_path: "photos/a.jpg" }))
      .mockResolvedValueOnce(new Response("nope", { status: 404 }));
    const download = await caught(telegramChannel.downloadMedia("F"));
    expect(download.message).not.toContain(TOKEN);
    expect(download.message).not.toContain("photos/a.jpg");
  });
});
