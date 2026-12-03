// Read-only: ПОЧЕМУ 208 событий не перечитываются. Проверяем, что они вообще
// «нужны»: есть ли у живых позиций запрос, который их находит, и есть ли
// уведомления (значит кто-то их ждал), и в каком городе позиция.
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });
const now = Math.floor(Date.now() / 1000);
const DAY = 86400;

const stale = db.prepare(`
  SELECT id, source, uid, title, venue, city, url, on_sale, starts_at, last_checked_at
    FROM events
   WHERE last_checked_at IS NULL OR last_checked_at < ?
`).all(now - 7 * DAY)
  .filter((e) => !Number(e.starts_at) || Number(e.starts_at) >= now - DAY || e.on_sale === 1);

// Кто получил уведомление по этим событиям?
const notified = db.prepare('SELECT COUNT(DISTINCT chat_id) AS chats, COUNT(*) AS n FROM notifications WHERE event_id = ?');
let withNotif = 0;
for (const e of stale) {
  const n = notified.get(e.id);
  if (n && n.n > 0) withNotif += 1;
}
console.log('старых «нужных» событий:', stale.length, '| по ним были уведомления:', withNotif);

// Живые позиции: какие запросы, города, источники.
const items = db.prepare("SELECT id, chat_id, kind, source, query, city, event_url FROM watch_items WHERE active = 1").all();
const queries = items.filter((i) => i.kind === 'query');
console.log('живых позиций:', items.length, '| из них поиск:', queries.length);

// Совпадает ли название старого события с каким-нибудь живым запросом
// (та же логика поиска: вхождение слов запроса в название/площадку).
const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9\s]/gi, ' ').replace(/\s+/g, ' ').trim();
const qKeys = queries.map((q) => ({ item: q, key: norm(q.query) })).filter((x) => x.key);
const sourceOf = (q) => q.item.source;

const matched = { matchedNoNotif: 0, matchedNotif: 0, unmatched: 0 };
const unmatchedBySource = {};
for (const e of stale) {
  const hay = norm(`${e.title} ${e.venue}`);
  const hit = qKeys.find((x) => hay.includes(x.key)
    && (x.item.source === 'all' || x.item.source === e.source));
  const n = notified.get(e.id);
  if (hit) {
    if (n && n.n > 0) matched.matchedNotif += 1;
    else matched.matchedNoNotif += 1;
  } else {
    matched.unmatched += 1;
    unmatchedBySource[e.source] = (unmatchedBySource[e.source] || 0) + 1;
  }
}
console.log('\nиз них:', matched, '\nбез совпадения с активными запросами:', unmatchedBySource);

// Проверим ещё: сколько уведомлений вообще пришло по ВСЕМ событиям старше 7 дней.
const n = db.prepare(`
  SELECT COUNT(*) AS n, COUNT(DISTINCT chat_id) AS chats
    FROM notifications WHERE event_id IN (
      SELECT id FROM events WHERE last_checked_at IS NULL OR last_checked_at < ?
    )
`).get(now - 7 * DAY);
console.log('\nвсего уведомлений по старым событиям:', n);

db.close();
