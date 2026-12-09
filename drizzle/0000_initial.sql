CREATE TABLE `processed_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`bot_id` text NOT NULL,
	`processed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_processed_events_at` ON `processed_events` (`processed_at`);--> statement-breakpoint
CREATE TABLE `learning_episodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`track_id` integer NOT NULL,
	`bot_id` text NOT NULL,
	`order_index` integer NOT NULL,
	`title` text NOT NULL,
	`focus_summary` text NOT NULL,
	`status` text DEFAULT 'planned' NOT NULL,
	`script_text` text,
	`display_transcript` text,
	`summary` text,
	`questions_json` text,
	`due_card_ids_json` text,
	`new_knowledge_items_json` text,
	`generated_level` text,
	`audio_file_key` text,
	`audio_duration_ms` integer,
	`card_message_id` text,
	`review_rating` integer,
	`review_score` real,
	`feedback_json` text,
	`needs_remediation` integer DEFAULT 0 NOT NULL,
	`remediation_note` text,
	`pushed_at` integer,
	`completed_at` integer,
	FOREIGN KEY (`track_id`) REFERENCES `learning_tracks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_episodes_bot_status` ON `learning_episodes` (`bot_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_episodes_track_completed` ON `learning_episodes` (`track_id`,`completed_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_episodes_track_order` ON `learning_episodes` (`track_id`,`order_index`);--> statement-breakpoint
CREATE TABLE `learning_fsrs_cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bot_id` text NOT NULL,
	`track_id` integer NOT NULL,
	`episode_id` integer,
	`card_key` text NOT NULL,
	`prompt` text NOT NULL,
	`reference` text NOT NULL,
	`due_at` integer NOT NULL,
	`stability` real DEFAULT 0 NOT NULL,
	`difficulty` real DEFAULT 0 NOT NULL,
	`elapsed_days` integer DEFAULT 0 NOT NULL,
	`scheduled_days` integer DEFAULT 0 NOT NULL,
	`reps` integer DEFAULT 0 NOT NULL,
	`lapses` integer DEFAULT 0 NOT NULL,
	`state` integer DEFAULT 0 NOT NULL,
	`last_review_at` integer,
	`learning_steps` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`track_id`) REFERENCES `learning_tracks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`episode_id`) REFERENCES `learning_episodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_fsrs_bot_due` ON `learning_fsrs_cards` (`bot_id`,`due_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_fsrs_bot_card_key` ON `learning_fsrs_cards` (`bot_id`,`card_key`);--> statement-breakpoint
CREATE TABLE `learning_submissions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`episode_id` integer NOT NULL,
	`bot_id` text NOT NULL,
	`kind` text NOT NULL,
	`content_text` text,
	`audio_file_key` text,
	`source_message_id` text NOT NULL,
	`duration_ms` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `learning_episodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `learning_tracks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bot_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`open_id` text NOT NULL,
	`topic` text NOT NULL,
	`level` text,
	`level_started_at` integer,
	`ease_mode` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`last_daily_push_date` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_tracks_active_bot` ON `learning_tracks` (`bot_id`) WHERE "learning_tracks"."status" = 'active';