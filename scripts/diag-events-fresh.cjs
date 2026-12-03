// Read-only: распределение давности в событиях (кэш событий) — видно, как часто
// бот перечитывает ОДНИ И ТЕ ЖЕ события. Плюс по её чату: какие уведомления
// приходили и на какие даты, чтобы понять, что проверялось по-настоящему.
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });
const now = Math.floor(Date.now() / 1000);

console.log('=== события: давность last_checked_at ===');
const buckets = { '<1ч': 0, '1-3ч': 0, '3-6ч': 0, '6-12ч': 0, '12-24ч': 0, '1-3д': 0, '3-7д': 0, '>7д': 0, 'никогда': 0 };
const rows = db.prepare('SELECT last_checked_at FROM events').all();
for (const r of rows) {
  const h = r.last_checked_at ? (now - r.last_checked_at) / 3600 : Infinity;
  const b = !r.last_checked_at ? 'никогда'
    : h < 1 ? '<1ч' : h < 3 ? '1-3ч' : h < 6 ? '3-6ч' : h < 12 ? '6-12ч' : h < 24 ? '12-24ч'
      : h < 72 ? '1-3д' : h < 168 ? '3-7д' : '>7д';
  buckets[b] += 1;
}
console.log('всего событий:', rows.length, buckets);

// Её позиции: запрос + максимальная давность события, которое этот запрос нашёл.
// Связь «запрос → событие» в схеме не хранится, поэтому смотрим по названию:
// сколько событий в базе содержат слово из запроса и когда они проверялись.
const items = db.prepare('SELECT id, query, defer_streak, last_checked_at FROM watch_items WHERE active=1 AND chat_id=? ORDER BY id').all(1164983058);
console.log('\n=== по её запросам: есть ли МАТЧ в базе и когда перечитывался ===');
for (const it of items) {
  const word = String(it.query || '').trim().split(/\s+/)[0].toLowerCase();
  if (!word) continue;
  const hits = db.prepare(`
    SELECT COUNT(*) AS n, MAX(last_checked_at) AS last, SUM(CASE WHEN on_sale=1 THEN 1 ELSE 0 END) AS onsale
      FROM events WHERE lower(title) LIKE ? OR lower(venue) LIKE ?
  `).get(`%${word}%`, `%${word}%`);
  const lastTxt = hits.last ? new Date(hits.last * 1000).toISOString().slice(0, 16) : '—';
  console.log(`  #${it.id} «${it.query}» → в базе ${hits.n} (в продаже ${hits.onsale}), последнее событие перечитано ${lastTxt}`);
}

db.close();
