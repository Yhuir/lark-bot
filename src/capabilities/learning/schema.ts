import { sql } from "drizzle-orm";
import { index, integer, real, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";

export const learningTracks = sqliteTable("learning_tracks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  botId: text("bot_id").notNull(),
  chatId: text("chat_id").notNull(),
  openId: text("open_id").notNull(),
  topic: text("topic").notNull(),
  level: text("level"),
  levelStartedAt: integer("level_started_at"),
  easeMode: integer("ease_mode").$type<0 | 1>().notNull().default(0),
  status: text("status", { enum: ["active", "completed", "archived"] }).notNull().default("active"),
  dailyPushMinute: integer("daily_push_minute"),
  lastDailyPushDate: text("last_daily_push_date"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  uniqueIndex("uq_tracks_active_bot_user").on(table.botId, table.openId).where(sql`${table.status} = 'active'`),
]);

export const learningEpisodes = sqliteTable("learning_episodes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  trackId: integer("track_id").notNull().references(() => learningTracks.id),
  botId: text("bot_id").notNull(),
  orderIndex: integer("order_index").notNull(),
  title: text("title").notNull(),
  focusSummary: text("focus_summary").notNull(),
  status: text("status", { enum: ["planned", "ready", "pushed", "collecting", "completed", "skipped"] })
    .notNull().default("planned"),
  scriptText: text("script_text"),
  displayTranscript: text("display_transcript"),
  summary: text("summary"),
  questionsJson: text("questions_json"),
  dueCardIdsJson: text("due_card_ids_json"),
  newKnowledgeItemsJson: text("new_knowledge_items_json"),
  generatedLevel: text("generated_level"),
  audioFileKey: text("audio_file_key"),
  audioDurationMs: integer("audio_duration_ms"),
  cardMessageId: text("card_message_id"),
  reviewRating: integer("review_rating").$type<1 | 2 | 3 | 4>(),
  reviewScore: real("review_score"),
  feedbackJson: text("feedback_json"),
  needsRemediation: integer("needs_remediation").$type<0 | 1>().notNull().default(0),
  remediationNote: text("remediation_note"),
  pushedAt: integer("pushed_at"),
  completedAt: integer("completed_at"),
}, (table) => [
  unique("uq_episodes_track_order").on(table.trackId, table.orderIndex),
  index("idx_episodes_bot_status").on(table.botId, table.status),
  index("idx_episodes_track_completed").on(table.trackId, table.completedAt),
]);

export const learningSubmissions = sqliteTable("learning_submissions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  episodeId: integer("episode_id").notNull().references(() => learningEpisodes.id),
  botId: text("bot_id").notNull(),
  kind: text("kind", { enum: ["text", "audio"] }).notNull(),
  contentText: text("content_text"),
  audioFileKey: text("audio_file_key"),
  sourceMessageId: text("source_message_id").notNull(),
  durationMs: integer("duration_ms"),
  createdAt: integer("created_at").notNull(),
});

export const learningFsrsCards = sqliteTable("learning_fsrs_cards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  botId: text("bot_id").notNull(),
  openId: text("open_id").notNull(),
  trackId: integer("track_id").notNull().references(() => learningTracks.id),
  episodeId: integer("episode_id").references(() => learningEpisodes.id),
  cardKey: text("card_key").notNull(),
  prompt: text("prompt").notNull(),
  reference: text("reference").notNull(),
  dueAt: integer("due_at").notNull(),
  stability: real("stability").notNull().default(0),
  difficulty: real("difficulty").notNull().default(0),
  elapsedDays: integer("elapsed_days").notNull().default(0),
  scheduledDays: integer("scheduled_days").notNull().default(0),
  reps: integer("reps").notNull().default(0),
  lapses: integer("lapses").notNull().default(0),
  state: integer("state").$type<0 | 1 | 2 | 3>().notNull().default(0),
  lastReviewAt: integer("last_review_at"),
  learningSteps: integer("learning_steps").notNull().default(0),
}, (table) => [
  unique("uq_fsrs_bot_user_card_key").on(table.botId, table.openId, table.cardKey),
  index("idx_fsrs_bot_user_due").on(table.botId, table.openId, table.dueAt),
]);

export type LearningTrack = typeof learningTracks.$inferSelect;
export type LearningEpisode = typeof learningEpisodes.$inferSelect;
export type LearningSubmission = typeof learningSubmissions.$inferSelect;
export type LearningFsrsCard = typeof learningFsrsCards.$inferSelect;
