import { and, eq, ne } from "drizzle-orm";
import { classifyIntent, shouldAskIntent } from "@/lib/ai/intent";
import { readImage, readPdf, titleFromFilename, transcribeAudio, transcriptContent } from "@/lib/ai/media";
import { guardQuota } from "@/lib/ai/rate-limit";
import { understand } from "@/lib/ai/understand";
import { parseCommand, runCommand } from "@/lib/commands/router";
import {
  type AnswerInput,
  answerQuestion,
  findTargetQuestion,
  invalidNumberReply,
  type ReplyPlan,
  STALE_TAP_REPLY,
  unreadableTapReply,
} from "@/lib/conversation/answer";
import {
  followUpQuestion,
  heardLine,
  needsLinkNote,
  takesTextVerbatim,
  voiceCheckSpec,
} from "@/lib/conversation/kinds";
import { closeWithDefault, logQuestion, type MatchMethod, matchAnswer } from "@/lib/conversation/questions";
import { resolveFreeTextAnswer } from "@/lib/conversation/resolve";
import { routeInbound } from "@/lib/conversation/route";
import { getDb } from "@/lib/db/client";
import { inboundMessages, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import {
  AI_LIMIT_REPLY,
  buildItemDraft,
  EMPTY_TEXT_REPLY,
  EMPTY_VOICE_REPLY,
  formatSavedReply,
  handleIntent,
  hasUnderstandableContent,
  imageSource,
  type IngestSource,
  noteSource,
  pdfSource,
  savedLeadFor,
  SOURCE_LABELS,
  voiceSource,
} from "@/lib/ingest/item";
import { extractLink } from "@/lib/ingest/link";
import { mediaFailureReply, withMedia } from "@/lib/ingest/media";
import { fixedReply, type MessageRoute, routeMessage } from "@/lib/ingest/media-route";
import { saveItem } from "@/lib/ingest/save";
import { findFirstUrl } from "@/lib/ingest/url";
import { getChannel } from "@/lib/channels";
import { type InboundAnswer, inboundEventSchema } from "@/lib/channels/types";
import { appendPendingNotes, askQuestion, claimPendingNotes, sendText } from "@/lib/messaging/send";
import { formatWithPendingNotes } from "@/lib/messaging/text";
import { inngest, messageReceived, reminderCreated } from "../client";

const FAILURE_REPLY = "Sorry, something went wrong processing that.";
/** How much of a file's stored text a later date question gets as "the original message". */
const MAX_MEDIA_ORIGINAL_TEXT = 1000;

/** A spoken command ("Connect calendar.") without the full stop speech-to-text adds. */
function spokenCommandText(transcript: string): string {
  return transcript.trim().replace(/[.!?।]+$/u, "");
}

export const processMessage = inngest.createFunction(
  {
    id: "process-whatsapp-message",
    triggers: [messageReceived],
    concurrency: { key: "event.data.userId", limit: 1 },
    // Rate-limit waits (RetryAfterError) use up retries too.
    retries: 5,
    onFailure: async ({ event, error, step }) => {
      const { inboundMessageId, userId } = event.data.event.data;

      await step.run("mark-failed", async () => {
        await getDb()
          .update(inboundMessages)
          .set({ status: "failed", error: error.message.slice(0, 1000) })
          .where(and(eq(inboundMessages.id, inboundMessageId), eq(inboundMessages.userId, userId)));
      });

      await step.run("send-failure-notice", async () => sendText(userId, await appendPendingNotes(userId, FAILURE_REPLY)));
    },
  },
  async ({ event, step }) => {
    const { inboundMessageId, userId } = event.data;

    const loaded = await step.run("load-and-mark-processing", async () => {
      const [row] = await getDb()
        .update(inboundMessages)
        .set({ status: "processing", error: null })
        .where(
          and(
            eq(inboundMessages.id, inboundMessageId),
            eq(inboundMessages.userId, userId),
            ne(inboundMessages.status, "done"),
          ),
        )
        .returning({ raw: inboundMessages.raw, externalMessageId: inboundMessages.externalMessageId });
      if (!row) return null; // missing, or already done (duplicate event)

      // Rows from before Phase T hold the raw WhatsApp message, not { event, original }: skip them.
      const parsed = inboundEventSchema.safeParse((row.raw as { event?: unknown } | null)?.event);
      if (!parsed.success) {
        await getDb()
          .update(inboundMessages)
          .set({ status: "ignored", error: "raw has no normalized event" })
          .where(and(eq(inboundMessages.id, inboundMessageId), eq(inboundMessages.userId, userId)));
        return { ignored: true as const };
      }

      const [user] = await getDb().select({ timezone: users.timezone }).from(users).where(eq(users.id, userId)).limit(1);
      if (!user) throw new Error("User row missing for inbound message");

      const event = parsed.data;
      const route: MessageRoute = routeMessage(event);
      const inbound: InboundAnswer = {
        text: event.type === "text" ? event.text : undefined,
        tap: event.tap,
        replyToMessageId: event.replyToMessageId,
      };
      return {
        ignored: false as const,
        event,
        timezone: user.timezone || env.DEFAULT_TIMEZONE,
        externalMessageId: row.externalMessageId,
        type: event.type,
        route,
        inbound,
      };
    });
    if (!loaded) return { skipped: true };
    if (loaded.ignored) return { ignored: true };

    // Telegram: answer the tap (stop the button spinner), remove the old keyboard, show "typing…".
    const channel = getChannel();
    if (channel.onProcessingStart) {
      const event = loaded.event;
      await step.run("processing-start", () => channel.onProcessingStart!(event));
    }

    const { timezone, route: messageRoute } = loaded;

    // A voice note becomes its transcript first: from here on it is routed like
    // typed text (commands, an answer to the open question, or a new message).
    const voice =
      messageRoute.type === "voice"
        ? await step.run("transcribe-voice", () =>
            withMedia(messageRoute.mediaId, (file) => transcribeAudio(file.data, messageRoute.mimeType)),
          )
        : null;
    const transcription = voice?.status === "ok" ? voice.value : null;
    const transcript = transcription?.transcript ?? "";

    const inbound: InboundAnswer = transcription ? { ...loaded.inbound, text: transcript } : loaded.inbound;
    const text = (inbound.text ?? "").trim();
    const command =
      loaded.type === "text" ? parseCommand(text) : transcript ? parseCommand(spokenCommandText(transcript)) : null;

    // Order: taps → commands → the question this could answer → normal routing.
    const target = await step.run("find-question", () => findTargetQuestion(userId, inbound));
    const route = routeInbound({
      messageType: transcript ? "voice" : loaded.type,
      inbound,
      isCommand: command !== null,
      via: target?.via ?? null,
    });

    let plan: ReplyPlan | null = null;

    if (route.type === "unreadable_tap" && target) {
      logQuestion("unreadable-tap", { questionId: target.question.id, kind: target.question.kind });
      plan = { reply: unreadableTapReply(target.question) }; // the question stays open
    } else if (route.type === "stale_tap") {
      plan = { reply: STALE_TAP_REPLY };
    } else if (route.type === "command" && command) {
      // Commands have side effects, so they run in their own memoized step.
      plan = await step.run("run-command", () => runCommand(command, { userId }));
    } else if (route.type === "answer" && target) {
      const q = target.question;
      const match = matchAnswer(q, inbound);
      let input: AnswerInput | null = null;
      let method: MatchMethod | "skip" | null = null;

      if (match.type === "option") {
        input = { optionId: match.optionId, text: null };
        method = match.method;
      } else if (match.type === "skip") {
        input = { optionId: null, text: null, skip: true };
        method = "skip";
      } else if (match.type === "invalid_number") {
        plan = { reply: invalidNumberReply(match.max) }; // the question stays open
      } else if (match.type === "wrong_question") {
        plan = { reply: STALE_TAP_REPLY };
      } else if (text && takesTextVerbatim(q)) {
        // voice_check's "type it" step: the reply is the replacement text, as it is.
        input = { optionId: null, text };
        method = "text";
      } else if (text) {
        // Not a clear answer: one model call says what it means for this question
        // (a typed date for date_pick, an option or free text otherwise) or that it is something new.
        // With the daily AI limit used up, it is treated as a new message (and saved raw).
        const resolvedStep = await step.run("resolve-answer", () =>
          guardQuota(() => resolveFreeTextAnswer(q, text, { now: new Date(), timezone })),
        );
        const resolved = resolvedStep.status === "ok" ? resolvedStep.value : null;
        if (resolved?.relation === "answer") {
          input = { optionId: resolved.optionId, text: resolved.text, date: resolved.date };
          method = "ai";
        }
      }

      if (input) {
        const answer = input;
        plan = await step.run("answer-question", () => {
          logQuestion("answer", { questionId: q.id, kind: q.kind, via: target.via, method });
          return answerQuestion(q, answer, { userId, inboundMessageId, timezone });
        });
      }
    }

    /** The daily AI limit is used up: save what we have, with no AI fields, and say so. */
    const saveRaw = async (source: IngestSource, note = ""): Promise<ReplyPlan> => {
      const draft = buildItemDraft(source, note, null);
      await step.run("save-item", () => saveItem(userId, loaded.externalMessageId, draft));
      return { reply: AI_LIMIT_REPLY };
    };

    if (!plan) {
      // A new message: an open question it didn't answer gets its safe default and is superseded.
      if (target?.question.status === "open") {
        const q = target.question;
        await step.run("supersede-question", () => closeWithDefault(q, "superseded"));
      }

      const fixed = fixedReply(messageRoute);
      if (fixed) {
        plan = { reply: fixed };
      } else if (messageRoute.type === "image" || messageRoute.type === "pdf") {
        // Download + Gemini in one step (bytes can't be a step result); saving is its own step.
        const now = new Date();
        const read = await step.run(`read-${messageRoute.type}`, async () => {
          if (messageRoute.type === "image") {
            const r = messageRoute;
            const result = await withMedia(r.mediaId, (file) => readImage(file.data, r.mimeType, r.caption, { now, timezone }));
            if (result.status !== "ok") return result;
            return { status: "ok" as const, value: { source: imageSource(result.value), understanding: result.value } };
          }
          const r = messageRoute;
          const result = await withMedia(r.mediaId, (file) => readPdf(file.data, r.filename, r.caption, { now, timezone }));
          if (result.status !== "ok") return result;
          const source = pdfSource(r.filename, result.value.key_text, titleFromFilename(r.filename));
          return { status: "ok" as const, value: { source, understanding: result.value } };
        });

        if (read.status === "ai_quota") {
          const caption = messageRoute.caption ?? "";
          plan =
            messageRoute.type === "image"
              ? await saveRaw({ ...noteSource(""), sourceType: "image" }, caption)
              : await saveRaw(pdfSource(messageRoute.filename, "", titleFromFilename(messageRoute.filename)), caption);
        } else if (read.status !== "ok") {
          plan = { reply: mediaFailureReply(read) };
        } else {
          const { source, understanding } = read.value;
          const caption = messageRoute.caption;
          const draft = buildItemDraft(source, caption, understanding);
          const { itemId } = await step.run("save-item", () => saveItem(userId, loaded.externalMessageId, draft));
          plan = {
            reply: formatSavedReply(draft, savedLeadFor(source.sourceType)),
            question: followUpQuestion({
              inboundMessageId,
              itemId,
              text: (draft.contentText ?? draft.title).slice(0, MAX_MEDIA_ORIGINAL_TEXT),
              timezone,
              intent: null,
              askIntent: false, // a file is always kept as it is
              linkNote: { needed: false, hint: null },
              title: draft.title,
              dateQuestion: draft.dateQuestion,
              suggestedReminder: draft.suggestedReminder,
            }),
          };
        }
      } else if (voice?.status === "ai_quota") {
        plan = await saveRaw({ ...voiceSource(""), title: "Voice note" });
      } else if (voice && voice.status !== "ok") {
        plan = { reply: mediaFailureReply(voice) };
      } else if (!text) {
        plan = { reply: transcription ? EMPTY_VOICE_REPLY : EMPTY_TEXT_REPLY };
      } else {
        // A URL anywhere in typed text means "save this link"; the rest of the text is the user's note.
        const link = transcription ? null : findFirstUrl(text);
        // An unclear transcript is always saved as a note first, then checked with the user.
        const voiceUnclear = transcription?.clarity === "unclear";
        const classifiedStep =
          link || voiceUnclear ? null : await step.run("classify-intent", () => guardQuota(() => classifyIntent(text)));
        const classified = classifiedStep?.status === "ok" ? classifiedStep.value : null;
        // The daily AI limit at any step: the message is saved without AI fields, no question.
        let aiLimited = classifiedStep?.status === "ai_quota";
        const intent = classified?.intent ?? "save_note";

        if (intent !== "save_note") {
          plan = handleIntent(intent, text);
        } else {
          // Save first, then (maybe) ask: ignoring the question must lose nothing.
          const extracted = link
            ? await step.run("extract-link", () => guardQuota(() => extractLink(link.url, link.note)))
            : null;
          if (extracted?.status === "ai_quota") aiLimited = true;
          // Unread link (AI limit): the whole text, URL included, is the note's content.
          const note = link && extracted?.status === "ok" ? link.note : "";
          const source: IngestSource =
            extracted?.status === "ok"
              ? extracted.value
              : transcription
                ? voiceSource(transcriptContent(transcription))
                : noteSource(text);

          const understood =
            !aiLimited && hasUnderstandableContent(source, note)
              ? await step.run("understand", () =>
                  guardQuota(() =>
                    understand(source.content, {
                      now: new Date(),
                      timezone,
                      sourceLabel: SOURCE_LABELS[source.sourceType],
                      url: source.sourceUrl,
                      note,
                      hint: source.hint,
                    }),
                  ),
                )
              : null;
          if (understood?.status === "ai_quota") aiLimited = true;
          const understanding = understood?.status === "ok" ? understood.value : null;

          const draft = buildItemDraft(source, note, understanding);
          const { itemId } = await step.run("save-item", () => saveItem(userId, loaded.externalMessageId, draft));
          if (aiLimited) {
            plan = { reply: AI_LIMIT_REPLY };
          } else {
            plan = {
              reply: formatSavedReply(draft),
              question: voiceUnclear
                ? voiceCheckSpec({
                    inboundMessageId,
                    itemId,
                    transcript,
                    title: draft.title,
                    dateQuestion: draft.dateQuestion,
                    suggestedReminder: draft.suggestedReminder,
                  })
                : followUpQuestion({
                    inboundMessageId,
                    itemId,
                    text,
                    timezone,
                    intent: classified?.raw ?? null,
                    askIntent: classified ? shouldAskIntent(classified.raw, text) : false,
                    linkNote: { needed: link !== null && needsLinkNote(source, note), hint: source.hint },
                    title: draft.title,
                    dateQuestion: draft.dateQuestion,
                    suggestedReminder: draft.suggestedReminder,
                  }),
            };
          }
        }
      }
    }

    // Every reply to a voice note starts with what was heard, except when the
    // reply asks voice_check (which quotes the transcript itself).
    const final: ReplyPlan =
      transcript && plan.question?.kind !== "voice_check"
        ? { ...plan, reply: [heardLine(transcript), plan.reply].filter(Boolean).join("\n") }
        : plan;
    // The composed reply (which claims pending notes) is memoized, so a retried
    // send re-uses it instead of claiming notes again. With no text reply, the
    // notes go in their own message before the question.
    const replyText = await step.run("compose-reply", async () => {
      const notes = await claimPendingNotes(userId);
      if (final.reply) return formatWithPendingNotes(final.reply, notes);
      return notes.length > 0 ? notes.join("\n\n") : null;
    });

    const sent = replyText ? await step.run("send-reply", () => sendText(userId, replyText)) : null;

    // The question goes after the text ("✅ Saved" first), as its own message.
    const question = final.question;
    const asked = question ? await step.run("ask-question", () => askQuestion(userId, question)) : null;

    // After the reply, so "📅 Added" arrives after the command's own answer.
    if (final.reminderCreatedId) {
      const reminderId = final.reminderCreatedId;
      await step.sendEvent(
        "emit-reminder-created",
        reminderCreated.create({ reminderId, userId }, { id: `reminder-created-${reminderId}` }),
      );
    }

    await step.run("mark-done", async () => {
      await getDb()
        .update(inboundMessages)
        .set({ status: "done", error: null })
        .where(and(eq(inboundMessages.id, inboundMessageId), eq(inboundMessages.userId, userId)));
    });

    return { sent: sent?.status ?? null, asked: asked?.status ?? null };
  },
);
