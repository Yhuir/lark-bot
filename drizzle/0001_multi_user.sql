DROP INDEX uq_tracks_active_bot;
--> statement-breakpoint
ALTER TABLE learning_tracks ADD daily_push_minute integer;
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tracks_active_bot_user ON learning_tracks (bot_id, open_id) WHERE status = 'active';
--> statement-breakpoint
CREATE TABLE `__new_learning_fsrs_cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bot_id` text NOT NULL,
	`open_id` text NOT NULL,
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
INSERT INTO __new_learning_fsrs_cards (
  id, bot_id, open_id, track_id, episode_id, card_key, prompt, reference, due_at,
  stability, difficulty, elapsed_days, scheduled_days, reps, lapses, state, last_review_at, learning_steps
)
SELECT c.id, c.bot_id, t.open_id, c.track_id, c.episode_id, c.card_key, c.prompt, c.reference, c.due_at,
       c.stability, c.difficulty, c.elapsed_days, c.scheduled_days, c.reps, c.lapses, c.state, c.last_review_at, c.learning_steps
FROM learning_fsrs_cards AS c
LEFT JOIN learning_tracks AS t ON t.id = c.track_id AND t.bot_id = c.bot_id;
--> statement-breakpoint
DROP TABLE learning_fsrs_cards;
--> statement-breakpoint
ALTER TABLE __new_learning_fsrs_cards RENAME TO learning_fsrs_cards;
--> statement-breakpoint
CREATE UNIQUE INDEX uq_fsrs_bot_user_card_key ON learning_fsrs_cards (bot_id, open_id, card_key);
--> statement-breakpoint
CREATE INDEX idx_fsrs_bot_user_due ON learning_fsrs_cards (bot_id, open_id, due_at);
