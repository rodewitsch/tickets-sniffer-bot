ALTER TABLE `watch_items` ADD `defer_reason` text;--> statement-breakpoint
ALTER TABLE `check_log` ADD `defer_bypassed` integer DEFAULT 0;
