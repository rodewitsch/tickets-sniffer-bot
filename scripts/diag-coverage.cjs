// Read-only: догнали ли позиции чата долг за последние дни, и сколько циклов было.
// Отвечает на вопрос «мы не проверили или проверили и не нашли».
const Database = require('better-sqlite3');
const CHAT_ID = Number(process.env.CHAT_ID || 1164983058);
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });

const cycles = db.prepare(`
  SELECT COUNT(*) AS n, ROUND(AVG(duration_ms)/1000.0, 1) AS avgSec,
         MIN(datetime(started_at,'unixepoch')) AS from_ts,
         MAX(datetime(started_at,'unixepoch')) AS to_ts,
         SUM(checked) AS checked, SUM(no_budget) AS noBudget, SUM(notified) AS notified
    FROM check_log WHERE started_at >= unixepoch('now') - 3*86400
`).get();
console.log('циклы за 3 суток:', cycles);

const items = db.prepare(`
  SELECT id, query, active, last_checked_at, fail_streak, defer_streak
    FROM watch_items WHERE chat_id = ? AND active = 1 ORDER BY last_checked_at DESC
`).all(CHAT_ID);

const now = Math.floor(Date.now() / 1000);
console.log('\nактивных позиций:', items.length);
const buckets = { '<1ч': 0, '1-3ч': 0, '3-6ч': 0, '6-12ч': 0, '>12ч': 0, 'никогда': 0 };
for (const it of items) {
  const age = it.last_checked_at ? (now - it.last_checked_at) / 3600 : Infinity;
  const b = !it.last_checked_at ? 'никогда'
    : age < 1 ? '<1ч' : age < 3 ? '1-3ч' : age < 6 ? '3-6ч' : age < 12 ? '6-12ч' : '>12ч';
  buckets[b] += 1;
}
console.log('давность последней проверки:', buckets);

const oldest = items.slice().sort((a, b) => (a.last_checked_at || 0) - (b.last_checked_at || 0)).slice(0, 10);
console.log('\nсамые «забытые»:');
for (const it of oldest) {
  const age = it.last_checked_at ? ((now - it.last_checked_at) / 3600).toFixed(1) + ' ч' : 'никогда';
  console.log(`  #${it.id} «${it.query}» проверено ${age} назад, долг=${it.defer_streak}`);
}

db.close();
