ALTER TABLE `watch_items` ADD `fail_phase` text;--> statement-breakpoint
ALTER TABLE `watch_items` ADD `fail_error` text;--> statement-breakpoint
ALTER TABLE `watch_items` ADD `fail_count` integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE `watch_items` ADD `fail_at` integer;