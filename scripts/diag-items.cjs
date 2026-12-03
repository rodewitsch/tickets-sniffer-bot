// Read-only: все подписки чата с датой добавления и состоянием.
// Запуск: scp → docker cp → docker exec -w /app tickets-bot node items.cjs
const Database = require('better-sqlite3');
const CHAT_ID = Number(process.env.CHAT_ID || 1164983058);
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });

const rows = db.prepare(`
  SELECT id, kind, source, query, city, active, created_at, last_checked_at, fail_streak, defer_streak
    FROM watch_items WHERE chat_id = ? ORDER BY created_at, id
`).all(CHAT_ID);

const day = (ts) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : '—');
const byDay = {};
for (const r of rows) byDay[day(r.created_at)] = (byDay[day(r.created_at)] || 0) + 1;

console.log('items:', rows.length);
console.log('добавлено по датам:', byDay);
console.log('');
for (const r of rows) {
  console.log(
    `#${r.id} ${r.kind} «${r.query}» city=${r.city || '(URL)'} ${r.active ? 'on' : 'OFF'}`
    + ` добавлено=${day(r.created_at)} провалов=${r.fail_streak} долг=${r.defer_streak}`,
  );
}

// Сколько уведомлений по факту получил чат по каждой позиции не восстановить,
// но общий счёт и последнее — видно:
const n = db.prepare('SELECT COUNT(*) AS n, MAX(datetime(sent_at,\'unixepoch\')) AS last FROM notifications WHERE chat_id = ?').get(CHAT_ID);
console.log('\nуведомлений:', n);

db.close();
