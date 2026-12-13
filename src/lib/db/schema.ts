import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

/**
 * Must equal env.EMBEDDING_DIM. Changing it requires a migration (column type + HNSW index).
 */
export const EMBEDDING_DIM = 768;

const tstz = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => tstz("created_at").notNull().defaultNow();

const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
});

// ---------- enums ----------

export const inboundTypeEnum = pgEnum("inbound_type", ["text", "image", "document", "audio", "interactive", "other"]);
export const inboundStatusEnum = pgEnum("inbound_status", ["received", "processing", "done", "failed", "ignored"]);
export const sourceTypeEnum = pgEnum("source_type", ["text", "link", "youtube", "instagram", "image", "pdf", "voice"]);
export const contentKindEnum = pgEnum("content_kind", [
  "article",
  "video",
  "note",
  "receipt",
  "ticket",
  "study",
  "idea",
  "task",
  "other",
]);
export const priorityEnum = pgEnum("priority", ["high", "medium", "low"]);
export const itemStatusEnum = pgEnum("item_status", ["active", "archived"]);
export const reminderStatusEnum = pgEnum("reminder_status", ["pending_calendar", "scheduled", "failed", "cancelled"]);
export const questionKindEnum = pgEnum("question_kind", ["intent_unclear", "offer_reminder", "date_pick", "link_note", "voice_check"]);
export const questionStatusEnum = pgEnum("question_status", ["open", "answered", "superseded", "expired", "cancelled"]);
export const channelEnum = pgEnum("channel", ["whatsapp", "telegram"]);
export const googleConnectionStatusEnum = pgEnum("google_connection_status", ["active", "revoked"]);

// ---------- tables ----------

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Identity = (channel, external_id): a WhatsApp wa_id or a Telegram user id. */
    channel: channelEnum("channel").notNull().default("whatsapp"),
    externalId: text("external_id").notNull(),
    displayName: text("display_name"),
    timezone: text("timezone").notNull().default("Asia/Kolkata"),
    lastInboundAt: tstz("last_inbound_at"),
    /** The last numbered list shown to the user, so "2" can mean its second entry. */
    lastList: jsonb("last_list").$type<LastList | null>(),
    createdAt: createdAt(),
  },
  (t) => [unique("users_channel_external_id_unique").on(t.channel, t.externalId)],
);

export type LastList = { type: string; ids: string[]; shownAt: string };

export const inboundMessages = pgTable(
  "inbound_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Idempotency key, globally unique: WhatsApp wamid, Telegram "tg:…". */
    externalMessageId: text("external_message_id").notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: inboundTypeEnum("type").notNull(),
    raw: jsonb("raw").notNull(),
    status: inboundStatusEnum("status").notNull().default("received"),
    error: text("error"),
    /** When the "⏳ I'm a bit busy" notice went out for this message (at most once per message). */
    notifiedWaitAt: tstz("notified_wait_at"),
    createdAt: createdAt(),
  },
  (t) => [index("inbound_messages_user_created_idx").on(t.userId, t.createdAt)],
);

/** A date found in an item: its own short title ("Submit research proposal"), ISO start, all-day or timed. */
export type SuggestedReminder = { title: string; startAt: string; allDay: boolean };
/** An item holds at most this many dates. */
export const MAX_SUGGESTED_REMINDERS = 3;

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceType: sourceTypeEnum("source_type").notNull(),
    sourceUrl: text("source_url"),
    title: text("title"),
    summary: text("summary"),
    contentText: text("content_text"),
    topic: text("topic"),
    contentKind: contentKindEnum("content_kind").notNull().default("other"),
    priority: priorityEnum("priority").notNull().default("medium"),
    entities: jsonb("entities").$type<unknown[]>().notNull().default([]),
    actionItems: jsonb("action_items").$type<string[]>().notNull().default([]),
    /** Up to MAX_SUGGESTED_REMINDERS dates found in the item, each with its own title. */
    suggestedReminders: jsonb("suggested_reminders").$type<SuggestedReminder[]>().notNull().default([]),
    externalMessageId: text("external_message_id"),
    status: itemStatusEnum("status").notNull().default("active"),
    surfaceCount: integer("surface_count").notNull().default(0),
    lastSurfacedAt: tstz("last_surfaced_at"),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIM }),
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(content_text, ''))`,
    ),
    createdAt: createdAt(),
  },
  (t) => [
    index("items_user_created_idx").on(t.userId, t.createdAt.desc()),
    index("items_search_tsv_idx").using("gin", t.searchTsv),
    index("items_embedding_hnsw_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);

export const reminders = pgTable(
  "reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").references(() => items.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    notes: text("notes"),
    startAt: tstz("start_at").notNull(),
    allDay: boolean("all_day").notNull().default(false),
    timezone: text("timezone").notNull(),
    status: reminderStatusEnum("status").notNull().default("pending_calendar"),
    googleEventId: text("google_event_id"),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: tstz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [index("reminders_user_start_idx").on(t.userId, t.startAt)],
);

export const googleConnections = pgTable("google_connections", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  googleEmail: text("google_email"),
  refreshTokenEnc: text("refresh_token_enc").notNull(),
  accessTokenEnc: text("access_token_enc"),
  accessTokenExpiresAt: tstz("access_token_expires_at"),
  scopes: text("scopes"),
  status: googleConnectionStatusEnum("status").notNull().default("active"),
  connectedAt: tstz("connected_at").notNull().defaultNow(),
  lastRefreshedAt: tstz("last_refreshed_at"),
  revokedReason: text("revoked_reason"),
});

export const connectTokens = pgTable("connect_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: tstz("expires_at").notNull(),
  usedAt: tstz("used_at"),
  createdAt: createdAt(),
});

/** Notes to append to the user's next reply. */
export const pendingNotes = pgTable("pending_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  createdAt: createdAt(),
  deliveredAt: tstz("delivered_at"),
});

export type QuestionOption = { id: string; label: string };

/**
 * A clarifying question Nexus asked. At most one per user is "open" (partial
 * unique index). `context` holds what is needed to act on the answer.
 */
export const conversationQuestions = pgTable(
  "conversation_questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: questionKindEnum("kind").notNull(),
    question: text("question").notNull(),
    options: jsonb("options").$type<QuestionOption[]>().notNull().default([]),
    context: jsonb("context").$type<Record<string, unknown>>().notNull().default({}),
    status: questionStatusEnum("status").notNull().default("open"),
    /** Ids of the outbound messages that asked it (for swipe-replies and taps). */
    outboundMessageIds: text("outbound_message_ids").array().notNull().default(sql`'{}'::text[]`),
    rounds: integer("rounds").notNull().default(1),
    expiresAt: tstz("expires_at").notNull(),
    createdAt: createdAt(),
    resolvedAt: tstz("resolved_at"),
  },
  (t) => [
    uniqueIndex("conversation_questions_one_open_idx").on(t.userId).where(sql`status = 'open'`),
    index("conversation_questions_user_created_idx").on(t.userId, t.createdAt.desc()),
  ],
);

/**
 * Shared Gemini rate limiter (src/lib/ai/rate-limit.ts): one row per model per
 * UTC minute. Not user data: the quota is per Google project, shared by all users.
 */
export const aiRateWindows = pgTable(
  "ai_rate_windows",
  {
    model: text("model").notNull(),
    windowStart: tstz("window_start").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.model, t.windowStart] })],
);
