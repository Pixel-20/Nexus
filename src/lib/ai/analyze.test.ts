import { beforeEach, describe, expect, it, vi } from "vitest";

const { generateJson } = vi.hoisted(() => ({ generateJson: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: { MODEL_FAST: "fast" } }));
vi.mock("./gemini", async (importOriginal) => ({ ...(await importOriginal<typeof import("./gemini")>()), generateJson }));

const { analyzeText, textAnalysisSchema } = await import("./analyze");
const { toGeminiJsonSchema } = await import("./gemini");
const { intentSchema } = await import("./intent");
const { understandingSchema } = await import("./understand");

const NOW = new Date("2026-12-13T10:00:00+05:30"); // Sun 13 Dec 2026
const ctx = { now: NOW, timezone: "Asia/Kolkata", sourceLabel: "note written by the user" };

const UNDERSTANDING = {
  title: "Submit research proposal and movies",
  summary: "Submit the major project research proposal on the 15th and go to the movies on the 18th.",
  topic: "plans",
  content_kind: "task",
  priority: "high",
  entities: [],
  action_items: ["Submit the research proposal"],
  suggested_reminders: [
    { title: "Submit research proposal", startAt: "2026-12-15T00:00:00+05:30", allDay: true },
    { title: "Movies", startAt: "2026-12-18T00:00:00+05:30", allDay: true },
  ],
  date_questions: [],
};

beforeEach(() => {
  generateJson.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("textAnalysisSchema (intent + understanding in one call)", () => {
  it("has every intent field and every understanding field", () => {
    const keys = Object.keys(textAnalysisSchema.shape).sort();
    expect(keys).toEqual([...Object.keys(intentSchema.shape), ...Object.keys(understandingSchema.shape)].sort());
    const props = Object.keys((toGeminiJsonSchema(textAnalysisSchema) as { properties: object }).properties);
    expect(props).toEqual(expect.arrayContaining(["intent", "confidence", "alternative", "title", "summary", "suggested_reminders", "date_questions"]));
  });

  it("validates a merged answer", () => {
    expect(textAnalysisSchema.safeParse({ intent: "save_note", confidence: 0.9, alternative: "question", ...UNDERSTANDING }).success).toBe(true);
    expect(textAnalysisSchema.safeParse({ ...UNDERSTANDING }).success).toBe(false);
  });
});

describe("analyzeText", () => {
  it("a note: ONE model call returns the intent and the understanding", async () => {
    generateJson.mockResolvedValueOnce({ intent: "save_note", confidence: 0.95, alternative: "reminder", ...UNDERSTANDING });
    const result = await analyzeText("submit major project research proposal on 15th, movies on 18th", ctx);

    expect(generateJson).toHaveBeenCalledTimes(1);
    const [model, systemPrompt, , schema, options] = generateJson.mock.calls[0];
    expect(model).toBe("fast");
    expect(schema).toBe(textAnalysisSchema);
    expect(options).toMatchObject({ label: "analyze-text" });
    expect(systemPrompt).toContain("intent: what the user wants Nexus to do with this message");
    expect(systemPrompt).toContain("suggested_reminders");
    expect(result.intent).toBe("save_note");
    expect(result.raw).toEqual({ intent: "save_note", confidence: 0.95, alternative: "reminder" });
    expect(result.understanding?.suggested_reminders.map((r) => r.title)).toEqual(["Submit research proposal", "Movies"]);
  });

  it("a question: the understanding from the same call is ignored", async () => {
    generateJson.mockResolvedValueOnce({ intent: "question", confidence: 0.9, alternative: "save_note", ...UNDERSTANDING });
    const result = await analyzeText("what was that cafe called?", ctx);
    expect(result).toMatchObject({ intent: "question", understanding: null });
    expect(generateJson).toHaveBeenCalledTimes(1);
  });

  it("low confidence falls back to save_note and keeps the understanding", async () => {
    generateJson.mockResolvedValueOnce({ intent: "reminder", confidence: 0.4, alternative: "save_note", ...UNDERSTANDING });
    const result = await analyzeText("proposal 15th movies 18th", ctx);
    expect(result.intent).toBe("save_note");
    expect(result.raw.confidence).toBe(0.4);
    expect(result.understanding).not.toBeNull();
  });

  it("obvious messages take a shortcut: no model call", async () => {
    await expect(analyzeText("thanks!", ctx)).resolves.toEqual({
      intent: "smalltalk",
      raw: { intent: "smalltalk", confidence: 1, alternative: "save_note" },
      understanding: null,
    });
    await expect(analyzeText("remind me to pay rent on the 5th", ctx)).resolves.toMatchObject({ intent: "reminder" });
    expect(generateJson).not.toHaveBeenCalled();
  });

  it("the date guards run on the understanding (Sunday said on a Sunday is asked)", async () => {
    generateJson.mockResolvedValueOnce({
      intent: "save_note",
      confidence: 0.9,
      alternative: "question",
      ...UNDERSTANDING,
      suggested_reminders: [{ title: "Brunch with Riya", startAt: "2026-12-20T00:00:00+05:30", allDay: true }],
    });
    const result = await analyzeText("Sunday brunch with Riya", ctx);
    expect(result.understanding?.suggested_reminders).toEqual([]);
    expect(result.understanding?.date_questions[0]).toMatchObject({ title: "Brunch with Riya", question: "Today or next Sunday?" });
  });
});
