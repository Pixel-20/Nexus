import { z } from "zod";
import { env } from "@/lib/env";
import { generateJson } from "./gemini";
import { INTENT_RULES, type Intent, type IntentResult, intentSchema, resolveIntent, shortcutIntent, shortcutResult } from "./intent";
import {
  buildSystemPrompt,
  buildUserPrompt,
  finishUnderstanding,
  type UnderstandContext,
  type Understanding,
  understandingSchema,
} from "./understand";

/**
 * Typed text (no link) in ONE model call: the intent and the full
 * understanding together. Obvious messages (greetings, "remind me…") take a
 * shortcut and make no call. Only a save_note result uses the understanding;
 * question / reminder / smalltalk ignore it.
 */

export const textAnalysisSchema = z.object({ ...intentSchema.shape, ...understandingSchema.shape });

export type TextAnalysis = {
  /** After resolveIntent (low confidence → save_note). */
  intent: Intent;
  /** The model's own answer, for intent_unclear (confidence, alternative). */
  raw: IntentResult;
  /** Set only when intent is save_note. */
  understanding: Understanding | null;
};

export async function analyzeText(text: string, ctx: UnderstandContext): Promise<TextAnalysis> {
  const shortcut = shortcutIntent(text);
  if (shortcut) {
    console.info("[intent] shortcut", { intent: shortcut });
    return { intent: shortcut, raw: shortcutResult(shortcut), understanding: null };
  }
  const result = await generateJson(
    env.MODEL_FAST,
    buildSystemPrompt(ctx.now, ctx.timezone, { extraRules: INTENT_RULES }),
    [{ text: buildUserPrompt(text, ctx) }],
    textAnalysisSchema,
    { label: "analyze-text", temperature: 0 },
  );
  const { intent: modelIntent, confidence, alternative, ...fields } = result;
  const raw: IntentResult = { intent: modelIntent, confidence, alternative };
  const intent = resolveIntent(raw);
  const understanding =
    intent === "save_note" ? finishUnderstanding(fields, ctx, "analyze-text", [ctx.note, text].filter(Boolean).join("\n")) : null;
  return { intent, raw, understanding };
}
