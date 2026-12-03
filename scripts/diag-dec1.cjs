// Read-only: какие события она получала с 1 декабря 2026 — и были ли среди них
// спектакли Театра кукол (01.12 на 11:00 и т.п.).
const Database = require('better-sqlite3');
const CHAT_ID = Number(process.env.CHAT_ID || 1164983058);
const SINCE = Number(process.env.SINCE || 1796169600); // 2026-12-01 00:00 UTC+3
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });

const rows = db.prepare(`
  SELECT n.dedupe_key, datetime(n.sent_at,'unixepoch') AS at,
         e.source, e.title, e.venue, e.city, e.starts_at, e.status
    FROM notifications n LEFT JOIN events e ON e.id = n.event_id
   WHERE n.chat_id = ? AND n.sent_at >= ?
   ORDER BY n.sent_at
`).all(CHAT_ID, SINCE);

console.log('доставлено с 01.12:', rows.length);
for (const r of rows) {
  const starts = r.starts_at ? new Date(r.starts_at * 1000).toISOString().replace('T', ' ').slice(0, 16) : '—';
  console.log(`${r.at} | ${r.source || '?'} | ${r.title || r.dedupe_key} | ${r.venue || ''} | ${r.city || ''} | старт ${starts}`);
}

console.log('\n--- кукольные события в базе на 01.12 ---');
const kukol = db.prepare(`
  SELECT id, source, title, venue, city, starts_at, on_sale, status,
         datetime(last_checked_at,'unixepoch') AS checked
    FROM events
   WHERE (title LIKE '%укол%' OR venue LIKE '%укол%')
     AND starts_at BETWEEN 1796083200 AND 1796256000
   ORDER BY starts_at
`).all();
for (const k of kukol) {
  console.log(k.id, k.source, k.title, '|', k.venue, '|', k.city, '| starts', new Date(k.starts_at * 1000).toISOString(), '| onSale', k.on_sale, k.status, '| checked', k.checked);
}
if (!kukol.length) console.log('на 01.12 кукольных событий в базе нет');

db.close();
