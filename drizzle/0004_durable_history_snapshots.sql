CREATE TABLE `model_summary_snapshots` (
	`bucket_id` integer PRIMARY KEY NOT NULL,
	`run_ids` text NOT NULL,
	`last_run_id` integer NOT NULL,
	`data` text NOT NULL,
	FOREIGN KEY (`last_run_id`) REFERENCES `fetch_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `score_snapshots` (
	`run_id` integer PRIMARY KEY NOT NULL,
	`data` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `fetch_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
