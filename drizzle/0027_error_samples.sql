-- След ошибок позиций за цикл: JSON [{ phase, error, count }].
-- failStreak/failCount/failPhase в watch_items обнуляются первым же успехом,
-- поэтому разовые сбои («6 ошибок за сутки» при пустом errorBreakdown) не видны
-- ни в отчёте, ни в AI-разборе. Эта колонка даёт им место, где пережить успех.
ALTER TABLE `check_log` ADD `error_samples` text;
