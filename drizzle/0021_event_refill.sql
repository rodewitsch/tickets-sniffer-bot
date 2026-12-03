ALTER TABLE `check_log` ADD `event_refilled` integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE `check_log` ADD `notified_refill` integer DEFAULT 0;
