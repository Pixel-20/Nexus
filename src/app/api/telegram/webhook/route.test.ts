import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { CHANNEL: "telegram", TELEGRAM_WEBHOOK_SECRET: "s3cret" } as Record<string, string>,
  ingestEvent: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/messaging/ingest", () => ({ ingestEvent: mocks.ingestEvent }));

const { POST } = await import("./route");

const update = (chatType = "private") => ({
  update_id: 1,
  message: { message_id: 7, date: 1, chat: { id: 42, type: chatType }, from: { id: 42, first_name: "A" }, text: "hi" },
});

function post(body: unknown, secret: string | null = "s3cret") {
  const headers = new Headers({ "content-type": "application/json" });
  if (secret !== null) headers.set("X-Telegram-Bot-Api-Secret-Token", secret);
  return POST(new Request("https://nexus.example/api/telegram/webhook", { method: "POST", headers, body: JSON.stringify(body) }) as never);
}

beforeEach(() => {
  mocks.env.CHANNEL = "telegram";
  mocks.ingestEvent.mockReset().mockResolvedValue("queued");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /api/telegram/webhook", () => {
  it("404 when CHANNEL is not telegram", async () => {
    mocks.env.CHANNEL = "whatsapp";
    expect((await post(update())).status).toBe(404);
    expect(mocks.ingestEvent).not.toHaveBeenCalled();
  });

  it("401 for a wrong or missing secret header", async () => {
    expect((await post(update(), "wrong")).status).toBe(401);
    expect((await post(update(), null)).status).toBe(401);
    expect(mocks.ingestEvent).not.toHaveBeenCalled();
  });

  it("ingests a private message and answers 200, also for duplicates", async () => {
    expect((await post(update())).status).toBe(200);
    expect(mocks.ingestEvent).toHaveBeenCalledWith(expect.objectContaining({ externalMessageId: "tg:42:7", text: "hi" }), expect.anything());
    mocks.ingestEvent.mockResolvedValueOnce("duplicate");
    expect((await post(update())).status).toBe(200);
  });

  it("200 and skipped for group chats and junk", async () => {
    expect((await post(update("group"))).status).toBe(200);
    expect((await post({ nope: true })).status).toBe(200);
    expect(mocks.ingestEvent).not.toHaveBeenCalled();
  });

  it("500 when the DB / Inngest is down, so Telegram retries", async () => {
    mocks.ingestEvent.mockRejectedValueOnce(new Error("db down"));
    expect((await post(update())).status).toBe(500);
  });
});
