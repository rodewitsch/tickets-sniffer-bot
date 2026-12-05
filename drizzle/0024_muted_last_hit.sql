-- Когда заглушка последний раз сработала (остановила уведомление).
-- Ставится в isMuted() (lib/checker.js) при каждом перехвате.
--
-- Старые строки получают muted_at: до этого поля «срабатывал» неизвестен, а
-- самая честная оценка — момент глушения. Поэтому старые заглушки не удалятся
-- пачкой — их уберёт 30-дневное правило ровно через месяц после их установки
-- (или после ближайшего срабатывания, если событие вернётся).
--
-- DEFAULT (unixepoch()) здесь НЕЛЬЗЯ одной строкой: SQLite разрешает только
-- КОНСТАНТНЫЙ default у `ALTER TABLE ... ADD COLUMN`, и безусловный ALTER
-- падает целиком («Cannot add a column with non-constant default»). На проде
-- 05.12.2026 это роняло миграцию при старте: колонки не было, и экран
-- «Заглушённые события» молчал с `no such column: last_hit_at`.
-- Делаем в две ступени: сначала колонка без default + перенос muted_at в
-- существующие строки, затем перестройка таблицы (12-шаговый путь SQLite) —
-- только она умеет добавить колонку с выражением в DEFAULT.
ALTER TABLE `muted_events` ADD `last_hit_at` integer;--> statement-breakpoint
UPDATE `muted_events` SET `last_hit_at` = `muted_at` WHERE `muted_at` IS NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_muted_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`chat_id` integer NOT NULL,
	`dedupe_key` text NOT NULL,
	`title` text,
	`date_text` text,
	`muted_at` integer DEFAULT (unixepoch()),
	`last_hit_at` integer DEFAULT (unixepoch())
);--> statement-breakpoint
INSERT INTO `__new_muted_events` (`id`, `chat_id`, `dedupe_key`, `title`, `date_text`, `muted_at`, `last_hit_at`) SELECT `id`, `chat_id`, `dedupe_key`, `title`, `date_text`, `muted_at`, `last_hit_at` FROM `muted_events`;--> statement-breakpoint
DROP TABLE `muted_events`;--> statement-breakpoint
ALTER TABLE `__new_muted_events` RENAME TO `muted_events`;--> statement-breakpoint
CREATE UNIQUE INDEX `uidx_muted_chat_key` ON `muted_events` (`chat_id`,`dedupe_key`);--> statement-breakpoint
PRAGMA foreign_keys=ON;
