#!/usr/bin/env node
// Диагностика «почему часть подписок проверяется редко» ДО и ПОСЛЕ правки
// распределения бюджета (04.12.2026).
//
// Считает по check_log: во сколько раз срабатывал отказ `per_chat_denied`,
// сколько раз позиция оставалась без бюджета (`no_budget`), сколько уходило
// на горячий кошелёк (`hot_denied` — колонки нет, только в новых строках) и
// каков реальный расход пула. Значения — СУММЫ за окно, поэтому «среднее за
// цикл» получается делением на `cycles`.
//
// ТОЛЬКО ЧТЕНИЕ. Ничего не пишет, соединение закрывает.
const Database = require('better-sqlite3');
const path = require('node:path');

const DB = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'bot.db');
const DAYS = Number(process.argv[2] || 3);

const db = new Database(DB, { readonly: true });
const cutoff = Math.floor(Date.now() / 1000) - DAYS * 86400;

// В check_log нет колонки «hot_denied» (её не было в старой схеме), поэтому
// считаем то, что есть. Если колонки нет — просто 0.
const cols = new Set(db.prepare('PRAGMA table_info(check_log)').all().map((c) => c.name));
const has = (c) => (cols.has(c) ? c : '0');

const row = db.prepare(`
  SELECT
    COUNT(*)                                   AS cycles,
    SUM(COALESCE(${has('checked')}, 0))        AS checked,
    SUM(COALESCE(${has('detail_spent')}, 0))   AS spent,
    SUM(COALESCE(${has('detail_denied')}, 0))  AS denied,
    SUM(COALESCE(${has('per_chat_denied')}, 0)) AS perChatDenied,
    SUM(COALESCE(${has('no_budget')}, 0))      AS noBudget,
    SUM(COALESCE(${has('hot_denied')}, 0))     AS hotDenied
  FROM check_log
  WHERE started_at >= ?
`).get(cutoff);

// Долг по чатам: сколько позиций сейчас «голодные» (defer_streak >= 10).
const starving = db.prepare(`
  SELECT chat_id, COUNT(*) AS items, MAX(defer_streak) AS debt
  FROM watch_items
  WHERE active = 1 AND COALESCE(defer_streak, 0) >= 10
  GROUP BY chat_id
  ORDER BY debt DESC
`).all();

console.log(`Окно: ${DAYS} дн, база ${DB}`);
console.log(`Циклов: ${row.cycles}`);
console.log(`Потрачено обычным пулом: ${row.spent} за окно (${row.cycles ? (row.spent / row.cycles).toFixed(1) : 0}/цикл)`);
console.log(`Отказы: denied=${row.denied} · perChatDenied=${row.perChatDenied} · noBudget=${row.noBudget} · hotDenied=${row.hotDenied}`);
console.log(`Число 'голодающих' (defer_streak>=10) чатов: ${starving.length}`);
for (const s of starving) {
  console.log(`   chat ${s.chat_id}: ${s.items} позиций, долг до ${s.debt}`);
}

db.close();
