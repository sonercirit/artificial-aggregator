CREATE TABLE `model_timeline_snapshots` (
	`model_key` text PRIMARY KEY NOT NULL,
	`last_result_id` integer NOT NULL,
	`last_run_id` integer NOT NULL,
	`data` text NOT NULL,
	FOREIGN KEY (`last_run_id`) REFERENCES `fetch_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `model_timeline_snapshots_last_run_idx` ON `model_timeline_snapshots` (`last_run_id`);--> statement-breakpoint
CREATE TABLE `read_snapshots` (
	`key` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`data` text NOT NULL
);
