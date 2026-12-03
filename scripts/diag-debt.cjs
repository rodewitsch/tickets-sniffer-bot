// Read-only: распределение долга (deferStreak) — проверка гипотезы «бюджет
// молча съедается голодными позициями, и плата за это — частота проверки».
const Database = require('better-sqlite3');
const CHAT_ID = Number(process.env.CHAT_ID || 1164983058);
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });

const stat = (where) => db.prepare(`
  SELECT COUNT(*) AS n,
         SUM(CASE WHEN COALESCE(defer_streak,0) > 0 THEN 1 ELSE 0 END) AS withDebt,
         ROUND(AVG(COALESCE(defer_streak,0)), 2) AS avgDebt,
         MAX(COALESCE(defer_streak,0)) AS maxDebt
    FROM watch_items WHERE active = 1 ${where}
`).get();

console.log('её чат   :', stat(`AND chat_id = ${CHAT_ID}`));
console.log('все чаты :', stat(''));

console.log('\nраспределение долга по её позициям:');
const rows = db.prepare('SELECT defer_streak AS d, COUNT(*) AS n FROM watch_items WHERE active=1 AND chat_id=? GROUP BY d ORDER BY d').all(CHAT_ID);
for (const r of rows) console.log(`  долг ${r.d}: ${r.n} поз.`);

// Сколько секунд между её проверками на самом деле: по last_checked_at не видно
// истории, поэтому берём check_log — сколько циклов в сутки и сколько единиц
// бюджета расходуется.
const log = db.prepare(`
  SELECT COUNT(*) AS cycles,
         SUM(per_chat_denied) AS perChatDenied,
         SUM(no_budget) AS noBudget,
         SUM(detail_spent) AS spent,
         SUM(checked) AS checkedSum
    FROM check_log WHERE started_at >= unixepoch('now') - 86400
`).get();
console.log('\nза 24 часа (глобально):', log);
if (log.cycles) {
  console.log('в среднем за цикл: checked', (log.checkedSum / log.cycles).toFixed(1),
    '| perChatDenied', (log.perChatDenied / log.cycles).toFixed(1),
    '| noBudget', (log.noBudget / log.cycles).toFixed(1));
}

db.close();
