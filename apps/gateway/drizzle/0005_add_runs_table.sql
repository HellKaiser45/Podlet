CREATE TABLE `runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`state` text NOT NULL,
	`waiting_for` text,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`num_turns` integer DEFAULT 0 NOT NULL,
	`result_json` text,
	`idempotency_key` text,
	`source` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_idempotency_key_idx` ON `runs` (`idempotency_key`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_run_history` (
	`run_id` text PRIMARY KEY NOT NULL,
	`history` text NOT NULL,
	`preview` text,
	`label` text,
	`created_at` integer
);
--> statement-breakpoint
INSERT INTO `__new_run_history`("run_id", "history", "preview", "label", "created_at") SELECT "run_id", "history", "preview", "label", "created_at" FROM `run_history`;--> statement-breakpoint
DROP TABLE `run_history`;--> statement-breakpoint
ALTER TABLE `__new_run_history` RENAME TO `run_history`;--> statement-breakpoint
ALTER TABLE `runs` ADD `request_hash` text;--> statement-breakpoint
PRAGMA foreign_keys=ON;