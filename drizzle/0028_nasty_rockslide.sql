ALTER TABLE `check_log` ADD `venue_queue_dropped` integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE `venue_queue` ADD `fail_count` integer DEFAULT 0;