@AGENTS.md

# Nexus

Chat-based personal memory assistant for 1–5 allowlisted users, on **Telegram or WhatsApp**: `CHANNEL=whatsapp | telegram` (default whatsapp) picks the one active platform.

## Product

- Users forward text, links, images, PDFs and voice notes to Nexus on the active channel.
- Nexus extracts meaning with Gemini and stores each item with an embedding in Postgres (pgvector).
- Questions are answered with hybrid search (Postgres full-text `search_tsv` + vector similarity).
- Reminders are created on the user's **own** Google Calendar via OAuth.
- The chat app is only an input/reply channel. **On WhatsApp, Nexus never sends a message more than 24h after the user's last inbound message** (`users.last_inbound_at`); anything that can't be sent goes to `pending_notes` and is appended to the next reply. Telegram has no such window (`channel.replyWindow === "none"`), so the guard is skipped there.

## Channels (Phase T)

- `src/lib/channels/`: one adapter per platform behind `interface Channel` (`sendText`, `sendButtons`, `downloadMedia`, `onProcessingStart?`, `replyWindow`). `getChannel()` returns the adapter for `env.CHANNEL`. Only one channel is active; the other channel's webhook route returns 404.
- Webhooks turn platform payloads into a normalized `InboundEvent` (`channels/types.ts`, Zod) and call `ingestEvent(event, original)`; `inbound_messages.raw = { event, original }`. process-message reads only `raw.event` (old rows without it → `ignored`).
- Telegram: Bot API with plain fetch (no SDK). Private chats only. `externalMessageId` = `tg:<chat_id>:<message_id>` (messages) / `tg:cb:<callback_query.id>` (taps). Outbound ids and `replyToMessageId` = `<chat_id>:<message_id>`. Buttons = inline keyboard, one per row, up to 8 (`maxButtons`; WhatsApp: 3, more → numbered list); `callback_data` = `<questionId without dashes>:<optionId>` (≤ 64 bytes, asserted); `decodeButtonId` accepts both forms. Replies go as `parse_mode: "HTML"`: escape `& < >`, then `*x*`→`<b>`, `_x_`→`<i>` per chunk, after splitting; URLs untouched; a "can't parse entities" 400 is re-sent as plain text. Bot commands (`/connect_calendar[@bot]`) are rewritten to the router's words ("connect calendar"); `/start` → its own `start` command (greeting line + help; the bare word "start" is not a command). A tap first gets `answerCallbackQuery`, then `editMessageReplyMarkup` with an empty keyboard, then `sendChatAction typing` (all best effort, step `processing-start`). The bot token is in every Telegram URL: never log a URL or put one in an error.
- The WhatsApp 131000 unreadable-tap path exists only on WhatsApp (`tap.unreadable`).
- Switch channels: set `CHANNEL` and that channel's vars (see README "Switching channels"), redeploy; for Telegram run `scripts/telegram.ts set-webhook` and `commands`. Users are per channel: a Telegram user is a new user row (no data carried over from WhatsApp).
- Inngest names are unchanged for continuity: event `whatsapp/message.received`, function `process-whatsapp-message` (they serve both channels).

## Stack

Next.js 16 App Router · TypeScript (strict) · npm (not pnpm/yarn) · Drizzle ORM + `@neondatabase/serverless` (`drizzle-orm/neon-http`) · Neon Postgres + pgvector · Inngest · `@google/genai` · `google-auth-library` · Zod · Vitest. Hosting: Vercel Hobby. Dev machine: Windows.

## Rules

- Identity = `users.channel` + `users.external_id` (WhatsApp wa_id or Telegram user id; unique together). There is no login system. Only ids in the channel's own allowlist are served: `ALLOWED_WA_IDS` (WhatsApp) or `ALLOWED_TELEGRAM_IDS` (Telegram). Replies go to `users.external_id` (a Telegram private chat id equals the user id).
- Channel vars are required only for the active channel: WhatsApp `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `ALLOWED_WA_IDS`; Telegram `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (1–256 chars `A-Za-z0-9_-`), `ALLOWED_TELEGRAM_IDS`. They are optional in the `Env` type: narrow with `requireVar` (`channels/require-var.ts`).
- Every DB query that touches user data MUST filter by `user_id`.
- All env access goes through `src/lib/env.ts` (`env.X`). Never read `process.env` elsewhere in app code. (Standalone scripts and `drizzle.config.ts` load `.env.local` via dotenv.)
- Secrets are never logged: no tokens, keys, connection strings, or raw env values in logs or error messages.
- Webhook handlers verify, persist minimally, return fast, and push work to Inngest.
- Model IDs come from env vars (`MODEL_FAST`, `MODEL_SMART`, `EMBEDDING_MODEL`), never hardcoded.
- Only gemini-3.5-flash-lite is used for text (free-tier limits). `MODEL_SMART` is optional and defaults to `MODEL_FAST`.
- Never invent API shapes for the Meta Graph API, Google OAuth, Google Calendar or Gemini. If unsure, say so and ask.
- Prefer small pure functions with unit tests for security-critical code (signature checks, allowlist, token crypto, 24h window).
- Schema changes: edit `src/lib/db/schema.ts`, then `npm run db:generate`, then `npm run db:migrate`. Don't hand-edit generated SQL except for things drizzle-kit can't express (e.g. `CREATE EXTENSION`).
- `next.config.ts` has `cacheComponents: true`, which rejects the `runtime` route segment config (even `"nodejs"`). Don't add it.
- The Inngest SDK reads its own env vars (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`, `INNGEST_DEV`); that's the one exception to the env rule.
- `EMBEDDING_DIM` (env) must equal `EMBEDDING_DIM` in `schema.ts` (768). Changing it needs a migration.

## Clarifying questions (hard rules)

- Nothing the user sends is ever lost: save first (or keep the inbound row), then ask. Ignoring a question must be safe.
- At most ONE open question per user (partial unique index). A new question supersedes the old one, after applying the old one's safe default.
- At most one question per message; at most 2 rounds per topic, then use the safe default.
- Ask only in the doubt cases in the table below. Never ask "are you sure?" about clear messages.
- Questions are normal replies (inside the 24h window on WhatsApp). Nexus never asks first and never chases an unanswered question (expiry is lazy, 2h, no cron).
- The user's answer is untrusted data: fence it in prompts, and validate every button/option id against the user's own question.
- Order in process-message: (Telegram: `processing-start`) → taps → commands → the question (context.id swipe-reply / button id / open question) → normal routing. Exception: while a question is open, a message that is only a number, yes/no or skip goes to the question, never to commands.
- voice_check's "type it" step takes the next text as it is (`takesTextVerbatim`, match method `text`, no model call).
- Taps, numbers, yes/no and skip never call the model (`matchAnswer`): on a question whose options aren't yes/no, "no" = skip (safe default) and "yes" asks for the number; on a free-text question a number is the answer as typed and yes/no = skip. With no question open, a bare number/yes/no/skip gets a fixed reply (`NO_OPEN_QUESTION_REPLY`), nothing saved.
- When matchAnswer can't match a reply, exactly ONE model call resolves it (`resolveFreeTextAnswer`): `resolveDateAnswer` for date_pick, `interpretAnswer` for every other kind. Either can say "new_message" (then the question is superseded and the message processed normally). Model output is validated in code (option ids against the question, dates via `acceptDateAnswer`).
- Conversation code reads `event.tap` (`{ data, unreadable }`) and `event.replyToMessageId`; questions store the outbound ids in `outbound_message_ids`.
- Answers are claimed atomically (`claimAnswer`, `answeredBy` = inbound message id) inside one memoized step; every answer action must be idempotent.
- Logs carry question id, kind, status changes and match method (button | context | number | label | yesno | text | ai) — never question or answer text.
- Meta shapes used: send `type: "interactive"`, `interactive.type: "button"` (≤3 buttons, title ≤20 chars, id ≤256, body ≤1024); inbound `context {from,id}`, `interactive.button_reply|list_reply {id,title}`, `button {payload,text}`. Button id = `<questionId>:<optionId>`. A WhatsApp Web tap can arrive as an `errors` array with code 131000 plus `context.id`: reply asking for the number, keep the question open.

| kind | asked when | options | safe default |
| --- | --- | --- | --- |
| `intent_unclear` | intent confidence < 0.6 and text < 300 chars (no link); asked after saving as a note | Keep note + top two of Search memory / Set reminder / Just chatting | keep the note |
| `offer_reminder` | the saved item has clear future `suggested_reminders` (or its last `date_pick` was settled) | 1 date: Add reminder / No thanks. 2–3 dates: a numbered list ("📅 Found 2 dates: 1) <title> — <day> …") + Add all (`yes`) / 1 only (`r1`) / 2 only … / No thanks (`no`). Each chosen date → its own `reminders` row (item_id, its own title) | no reminder; the dates stay on the item (`remind` adds every one not added yet) |
| `date_pick` | `understand()` returns `date_questions`: a deadline/event whose exact date or time is ambiguous. One question per ambiguous date, asked one at a time (the rest wait in `context.pending`; 2 rounds per date); with several dates the question names the date (`📅 <title> — …`). Settled/skipped → the next pending date, else the offer for all the item's dates | 2–3 candidate dates (`d1`…), or a typed date ("June", "20 Jan") combined with the original message; must be future and < 2 years away, else it counts as a round. A picked/typed day whose original text still has a bare hour ("next Monday at 8") asks AM/PM as round 2 (`applyBareHourGuard`; not after a same-day time question) | no date; for the round-2 AM/PM question, the chosen day all-day (`fallbackDay`, written only if closed unanswered and the item has no reminder) |
| `link_note` | a link with nothing readable (unreadable page, Instagram, YouTube metadata only) and no note from the user | free text (or *skip*) | keep the link as is |
| `voice_check` | a voice transcript Gemini marks `clarity: "unclear"`; asked after saving it as a note (no intent routing). Takes priority over the other kinds; confirming asks the date_pick/offer_reminder it would have asked | Looks right (`yes`) / I'll type it (`no`) → then free text: the typed text re-runs intent + understand and rewrites the SAME item | keep the transcript |

## Gemini rate limits

- Free tier for flash-lite: 15 RPM / 500 RPD per Google project; RPD resets at midnight Pacific. We stay under `GEMINI_RPM` (default 12) and `GEMINI_RPD` (default 450).
- Every model call takes a slot first (`withAiSlot` in `src/lib/ai/rate-limit.ts`; `generateJson` does it for every attempt, embeddings must too, under their own model key). Counts are in `ai_rate_windows` (one row per model per UTC minute; one atomic conditional upsert; the day = sum of the model's rows since Pacific midnight). Refused calls are not counted.
- Minute full → Inngest `RetryAfterError` (seconds to the next minute + 1–4 s jitter). Gemini 429 → `RetryAfterError` after `RetryInfo.retryDelay` from the error body (else 30 s); 503 → 10 s; always + jitter, never an instant retry. Scripts call `waitOnRateLimits()` to sleep and retry in-process instead.
- Day used up → `AiQuotaExhaustedError`, no call. process-message turns it into a value (`guardQuota`, `withMedia` → `ai_quota`), saves the message with no AI fields (text raw; voice/image/PDF as a placeholder with caption) and replies `AI_LIMIT_REPLY`, no question. Answer actions that need AI (link_note, voice retype) update the item raw. Re-processing comes in Phase 9.
- Obvious messages skip the model (`shortcutIntent`): greetings/thanks/ok/👍 → smalltalk, "remind me…"/"yaad dilana…" → reminder.
- One model call per message: typed text without a link → `analyzeText` (intent + confidence + the full understanding; only save_note uses the understanding); a voice note → `analyzeVoiceNote` (transcript + clarity + intent + understanding); image/PDF → one reader call. Links: extraction (YouTube: one call) + understand. process-message logs `[process-message] done { type, route, aiCalls }` (count only; `countAiCalls` counts granted slots per AI step).
- A rate-limit wait (`RetryAfterError` in an AI step: limiter or Gemini 429/503) sends ONE "⏳ I'm a bit busy right now — I'll reply in about N seconds." (no AI call, never queued as a pending note): claimed atomically via `inbound_messages.notified_wait_at` (once per message, at most one per user per minute), then the error is rethrown. On each retry (`attempt > 0`) Telegram gets `sendChatAction typing` again (`channel.sendTyping`).
- process-message has `retries: 5`: rate-limit waits use up retries. Code that catches model errors must rethrow `RetryAfterError` and `AiQuotaExhaustedError` (see `extractYouTube`).

## Media (Phase 5)

- `routeMessage` (pure) picks the reader by WhatsApp type/MIME: image (jpeg/png/webp), PDF, audio (voice notes are OGG/Opus, sent to Gemini as `audio/ogg`: verified to work, no conversion). Other documents → "I can read PDFs, images, links, text and voice notes for now."; sticker/video/location/contacts → "I can't save that type yet."
- Download + Gemini run in ONE step (`withMedia` → `getChannel().downloadMedia(ref)`): Inngest step results are size-capped JSON, so bytes never cross a step. >20 MB → "That file is too big (max 20 MB)" (WhatsApp cap; Telegram's getFile limit is also 20 MB); a permanent 4xx → "I couldn't download that file from <WhatsApp|Telegram> — please send it again"; transient errors throw (step retries). Media URLs are credentials (Meta's temporary URL; Telegram's contains the bot token): never logged.
- Telegram media: photo → largest PhotoSize as `image/jpeg`; voice → audio (`audio/ogg` default); audio → audio; document → document (PDFs read, other formats refused like on WhatsApp); sticker/video/video_note/animation/location/contact → "I can't save that type yet."
- A voice note is analyzed (one call: transcript + clarity + intent + understanding) before routing and then handled exactly like typed text (commands, answers to the open question, new message, source_type `voice`). Every voice reply starts with `🎙 Heard: "<120 chars>"` (except when it asks voice_check, which quotes it itself).
- Images/PDFs are always saved (no intent routing), then the usual date_pick / offer_reminder follow-up.

## Folder map

```
src/
  app/                 Next.js App Router (page.tsx is a plain "Nexus is running." page)
    api/whatsapp/webhook/route.ts   Meta webhook: GET handshake, POST verify → normalize → ingestEvent (404 unless CHANNEL=whatsapp)
    api/telegram/webhook/route.ts   Telegram webhook: POST, secret header → normalize → ingestEvent (404 unless CHANNEL=telegram)
    api/inngest/route.ts            Inngest serve() endpoint
    api/google/start|callback       Google OAuth (PKCE, state + connect token in cookies)
    connect/, connect/done/         Minimal pages for the calendar-connect link (Telegram: display name; WhatsApp: masked number)
  inngest/
    client.ts          Inngest client + typed events (message.received, reminder/created, calendar/connected)
    functions/         Inngest functions; index.ts lists everything served
  lib/
    ai/
      gemini.ts        GoogleGenAI client + generateJson (Zod → Gemini JSON schema, one retry on validation failure, logs model/latency/tokens only); 429/503 → RetryAfterError
      rate-limit.ts    shared per-model limiter over ai_rate_windows: withAiSlot, AiQuotaExhaustedError, guardQuota, waitOnRateLimits (scripts)
      intent.ts        intents save_note | question | reminder | smalltalk: INTENT_RULES (asked inside the analysis calls), resolveIntent (low confidence → save_note), shortcutIntent (no model call for obvious ones)
      analyze.ts       analyzeText: typed text in ONE call, intent + understanding (shortcuts first)
      understand.ts    title/summary/topic/kind/priority/entities + suggested_reminders / date_questions (≤3 dates, each with its own short title) (MODEL_FAST); finishUnderstanding (shared with media and analyze): date guards per date, past/repeated dates dropped, lengths clamped; the summary restates the user's content (SUMMARY_CONTENT_RULE: never Nexus's reasoning, never "The user…")
      date-guards.ts   pure, deterministic date ambiguity checks run after the model, on each date (weekday = today, "next <weekday>" ≤2 days away, bare hour without am/pm; with several dates a bare hour only goes with the timed date at that hour) → 2-option date question; never invent a date. Reused by Phase 7's parseReminder
      media.ts         inlineData readers: readImage (OCR + description + understand fields), readPdf (+ key_text ≤8,000), analyzeVoiceNote (verbatim transcript, English translation, clarity + intent + understand fields, one call)
      prompt.ts        fenceData (untrusted text in <tags>), user-local "now" string, clamps (pure)
    ingest/
      ssrf.ts          safeFetch: http(s) on 80/443 only, DNS-checked + connection pinned, ≤3 redirects re-checked, 10s, 3 MB
      ip.ts            isBlockedAddress (private/loopback/link-local/CGNAT/multicast/reserved, IPv4-mapped/NAT64/6to4) (pure)
      url.ts           findFirstUrl (URL + rest of text as note), classifyUrl youtube|instagram|web (pure)
      link.ts          extractLink: YouTube oEmbed + Gemini video summary; Instagram never fetched; web via Readability/jsdom
      item.ts          ItemDraft builder + "✅ Saved" reply formatter + intent placeholder replies (pure)
      media-route.ts   routeMessage: InboundEvent type/MIME → text | image | pdf | voice | fixed reply (pure)
      media.ts         withMedia: download + read in one step; too big / unavailable → reply
      save.ts          saveItem (idempotent per external_message_id; embedding null until Phase 6)
    calendar/
      crypto.ts        AES-256-GCM for tokens at rest (iv.tag.ciphertext)
      connect-tokens.ts  one-time 10-min connect links (sha256 stored, atomic consume)
      oauth.ts         OAuth2Client factory, scopes, cookie names, state compare
      client.ts        getAccessToken (refresh, invalid_grant → revoked), create/deleteEvent, revoke
      event.ts         Calendar event body builder + time formatting (pure)
      testing-warning.ts  Google "Testing" mode 7-day expiry nudge (via pending_notes)
      item-reminder.ts createRemindersForItem (one row per chosen date, idempotent per date: title + start), latestRemindableItem (the latest item's dates not added yet, for "remind"), itemRemindersReply
    commands/router.ts WhatsApp commands (connect/disconnect calendar, status, test reminder, remind, help); matched before intent routing
    conversation/
      match.ts         pure: matchAnswer, button ids, renderQuestion (≤ channel maxButtons → buttons, more → numbered list), safe-default descriptions, list memory
      questions.ts     DB: openQuestion (supersede + insert in one batch), getOpenQuestion (lazy expiry), findQuestionByWaMessageId, resolveQuestion, claimAnswer, interpretAnswer (MODEL_FAST), rememberList/listItemAt
      kinds.ts         pure: per-kind question specs + followUpQuestion priority
      route.ts         pure: routeInbound (taps → commands → question → normal)
      resolve.ts       free-text fallback (one MODEL_FAST call): resolveDateAnswer + acceptDateAnswer (date_pick), else interpretAnswer
      answer.ts        findTargetQuestion, answerQuestion (skip, rounds, per-kind actions)
    channels/
      types.ts         Channel interface, InboundEvent (Zod, plain JSON), InboundAnswer
      index.ts         getChannel(): the adapter for env.CHANNEL
      media.ts         MAX_MEDIA_BYTES, MediaFile, MediaTooLargeError, MediaDownloadError, readCapped (shared)
      wording.ts       CHANNEL_LABELS, commandHint ("/connect_calendar" vs "'connect calendar'") (pure)
      require-var.ts   narrows the active channel's optional env vars
      whatsapp/
        verify.ts      X-Hub-Signature-256 check, constant-time compare
        types.ts       Zod webhook payload schemas (loose) + extractMessages, toInboundEvent (context/taps/131000)
        client.ts      whatsappChannel: Graph API send text / reply buttons, markAsRead
        media.ts       downloadMedia: Graph media URL → bytes (Bearer on both calls, https only, 20 MB cap, URL never logged)
        allowlist.ts   isAllowedWaId, maskWaId, maskPhoneForDisplay
      telegram/
        verify.ts      X-Telegram-Bot-Api-Secret-Token check (timing-safe; missing → false)
        types.ts       loose Update/Message/CallbackQuery schemas, toInboundEvent, command normalization, "<chat>:<msg>" refs
        format.ts      *bold*/_italic_ → HTML with escaping (pure)
        client.ts      telegramChannel: callTelegram, TelegramApiError (429 retry_after → RetryAfterError), inline keyboard (≤8 buttons), onProcessingStart, sendTyping, getFile download
    messaging/
      send.ts          sendText / sendButtons / askQuestion / sendTextToUser by user id (allowlist, 24h guard only if replyWindow "24h"; `queueIfClosed: false` drops instead of queuing), appendPendingNotes / claimPendingNotes
      wait-notice.ts   "⏳ busy" notice on a rate-limit wait: claimWaitNotice (notified_wait_at, ≤1 per message, ≤1 per user per minute), sendWaitNotice (best effort)
      ingest.ts        ingestEvent: per-channel allowlist → upsert user on (channel, external_id) → idempotent inbound insert → Inngest event
      allowlist.ts     isAllowedSender(channel, id, lists), maskId (pure)
      window.ts        isWithinReplyWindow (23h50m), text.ts splitter + formatWithPendingNotes
    security/safe-equal.ts  constant-time string compare (WhatsApp verify token, Telegram secret, OAuth state)
    env.ts             Zod-validated, lazily parsed server env (the only env access point)
    env.test.ts        Vitest tests for env parsing
    db/
      schema.ts        Drizzle schema (tables, enums, indexes, generated tsvector, HNSW)
      client.ts        getDb(): Drizzle over neon-http
drizzle/               Generated SQL migrations + snapshots (0000 hand-prepended with CREATE EXTENSION vector)
scripts/
  db-check.ts          Prints PG version, checks pgvector, lists tables
  test-voice.ts        Transcribes ./samples/voice.ogg (or a given path) with the app's code; samples/ is gitignored
  eval-understand.ts   Real-Gemini eval of understand() (dates, summary length); waits on the shared limiter
  telegram.ts          Bot setup: me | my-id | set-webhook | info | commands (never prints the token)
  check-channels.ts    After the Phase T migration: users per channel (masked), id columns present
drizzle.config.ts      drizzle-kit config (reads DATABASE_URL from .env.local)
vitest.config.mts      Vitest (node environment, `@` -> src)
src/test/fake-db.ts    Test helper: records drizzle builder chains in place of getDb()
```

## Commands

```
npm run dev            # next dev
npm run typecheck      # tsc --noEmit
npm test               # vitest run
npm run db:generate    # drizzle-kit generate (new migration from schema.ts)
npm run db:migrate     # drizzle-kit migrate (apply to DATABASE_URL)
npx tsx scripts/db-check.ts
npx tsx scripts/test-voice.ts [path]   # live Gemini check of a voice note
npx tsx scripts/eval-understand.ts     # live eval of understand(); ≤ GEMINI_RPM calls/min
npx tsx scripts/telegram.ts <me|my-id|set-webhook|info|commands>   # Telegram bot setup
```

npm blocks package install scripts by default. Currently unapproved and not needed: `protobufjs` (postinstall only prints a version warning) and `esbuild` (works via `@esbuild/win32-x64`). Approve per package with `--allow-scripts=<name>` only if something actually breaks; never disable the protection globally.
