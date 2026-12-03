// Read-only: 23 события, которые совпадают с живым запросом, но уведомления
// по ним не приходило — и давно не перечитывались. Смотрим: источник, дата,
// on_sale, а также почему их не находит проверка позиции.
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });
const now = Math.floor(Date.now() / 1000);
const DAY = 86400;

const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9\s]/gi, ' ').replace(/\s+/g, ' ').trim();

const items = db.prepare("SELECT id, chat_id, kind, source, query, city FROM watch_items WHERE active = 1 AND kind = 'query'").all();
const qKeys = items.map((q) => ({ item: q, key: norm(q.query) })).filter((x) => x.key);

const stale = db.prepare(`
  SELECT id, source, uid, title, venue, city, url, on_sale, status, starts_at, last_checked_at
    FROM events
   WHERE last_checked_at IS NULL OR last_checked_at < ?
`).all(now - 7 * DAY)
  .filter((e) => !Number(e.starts_at) || Number(e.starts_at) >= now - DAY || e.on_sale === 1);

const hasNotif = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE event_id = ?');
const rows = [];
for (const e of stale) {
  const hay = norm(`${e.title} ${e.venue}`);
  const hits = qKeys.filter((x) => hay.includes(x.key) && (x.item.source === 'all' || x.item.source === e.source));
  if (!hits.length) continue;
  if ((hasNotif.get(e.id).n || 0) > 0) continue;
  rows.push({ e, hits });
}

console.log('событий с живым запросом без уведомления:', rows.length);
const bySource = {};
for (const r of rows) bySource[r.e.source] = (bySource[r.e.source] || 0) + 1;
console.log('по источникам:', bySource);

const future = rows.filter((r) => Number(r.e.starts_at) > now);
const sales = rows.filter((r) => r.e.on_sale === 1);
console.log('ещё не прошли:', future.length, '| в продаже:', sales.length);

console.log('\nсписок:');
for (const { e, hits } of rows) {
  const start = e.starts_at ? new Date(e.starts_at * 1000).toISOString().slice(0, 10) : '—';
  const checked = e.last_checked_at ? new Date(e.last_checked_at * 1000).toISOString().slice(0, 10) : '—';
  const q = [...new Set(hits.map((h) => `#${h.item.id}«${h.item.query}»`))].join(' ');
  console.log(`  #${e.id} ${e.source} «${e.title}» | ${e.venue || ''} | ${e.city || ''} | onSale=${e.on_sale} ${e.status} | старт ${start} | проверено ${checked} | запросы: ${q}`);
}

// Сравним: сколько событий ВООБЩЕ перечитано за сутки по источникам.
console.log('\n=== события, перечитанные за последние 24ч, по источникам ===');
const fresh = db.prepare(`
  SELECT source, COUNT(*) AS n FROM events WHERE last_checked_at >= ? GROUP BY source
`).all(now - DAY);
console.log(fresh);

console.log('\n=== сколько событий каждого источника ВООБЩЕ ===');
console.log(db.prepare('SELECT source, COUNT(*) AS n, SUM(CASE WHEN on_sale=1 THEN 1 ELSE 0 END) AS onsale FROM events GROUP BY source').all());

db.close();
