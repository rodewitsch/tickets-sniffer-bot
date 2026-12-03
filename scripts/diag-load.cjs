// Read-only: сколько РАЗНЫХ позиций бот трогает за сутки и как распределены
// проверки. Если «checked 141» при 500+ активных позициях — значит квота не даёт
// пройти список, и подписки проверяются раз в несколько дней.
const Database = require('better-sqlite3');
const CHAT_ID = Number(process.env.CHAT_ID || 1164983058);
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });
const now = Math.floor(Date.now() / 1000);

const total = db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE active = 1').get();
console.log('активных позиций ВСЕГО по базе:', total.n);
console.log('чатов с позициями:', db.prepare('SELECT COUNT(DISTINCT chat_id) AS n FROM watch_items WHERE active=1').get().n);

const top = db.prepare(`
  SELECT chat_id, COUNT(*) AS n FROM watch_items WHERE active = 1
   GROUP BY chat_id ORDER BY n DESC LIMIT 8
`).all();
console.log('\nсамые большие списки:', top);

// Распределение давности проверки по ВСЕЙ базе — сколько позиций «забыты».
const buckets = { '<1ч': 0, '1-3ч': 0, '3-6ч': 0, '6-12ч': 0, '12-24ч': 0, '>24ч': 0, 'никогда': 0 };
const rows = db.prepare('SELECT last_checked_at FROM watch_items WHERE active = 1').all();
for (const r of rows) {
  const h = r.last_checked_at ? (now - r.last_checked_at) / 3600 : Infinity;
  const b = !r.last_checked_at ? 'никогда'
    : h < 1 ? '<1ч' : h < 3 ? '1-3ч' : h < 6 ? '3-6ч' : h < 12 ? '6-12ч' : h < 24 ? '12-24ч' : '>24ч';
  buckets[b] += 1;
}
console.log('\nдавность последней проверки (все чаты):', buckets);

console.log('\nеё чат: активных', db.prepare('SELECT COUNT(*) AS n FROM watch_items WHERE active=1 AND chat_id=?').get(CHAT_ID).n);

// check_log за последние сутки: сколько единиц бюджета ушло и сколько позиций проверено.
const day = db.prepare(`
  SELECT COUNT(*) AS cycles, SUM(checked) AS checkedSum, SUM(detail_spent) AS spent,
         SUM(detail_denied) AS denied, SUM(per_chat_denied) AS perChatDenied,
         SUM(no_budget) AS noBudget, SUM(notified) AS notified
    FROM check_log WHERE started_at >= ?
`).get(now - 86400);
console.log('\nза 24 часа:', day);

db.close();
