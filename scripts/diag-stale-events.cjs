// Read-only: что с событиями, которые бот не перечитывает неделями.
//
// Считаем по events:
//   • возраст отчёта (last_checked_at) и есть ли ещё живые позиции/площадки,
//     которым это событие нужно;
//   • сколько из них ПРОШЛИ (starts_at < now) — такие перечитывать не надо;
//   • сколько в продаже и далеко в будущем — вот их перечитывать НАДО;
//   • есть ли у них строка в venue_queue (площадка из поиска) — её обход и
//     обновляет events, а без очереди событие живёт только у позиций-площадок.
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });
const now = Math.floor(Date.now() / 1000);
const DAY = 86400;

const rows = db.prepare(`
  SELECT id, source, uid, title, venue, city, url, on_sale, status,
         starts_at, last_checked_at, first_seen_at
    FROM events
`).all();

const stale = rows.filter((e) => !e.last_checked_at || now - e.last_checked_at > 7 * DAY);
const past = (e) => Number(e.starts_at) > 0 && Number(e.starts_at) < now - DAY;
const future = (e) => !Number(e.starts_at) || Number(e.starts_at) >= now - DAY;

const picks = {
  stale: stale.length,
  stalePast: stale.filter(past).length,
  staleFuture: stale.filter(future).length,
  staleSold: stale.filter((e) => e.on_sale === 1).length,
  staleSoldFuture: stale.filter((e) => e.on_sale === 1 && future(e)).length,
};
console.log('всего событий:', rows.length);
console.log('старше 7 дней:', picks);

console.log('\n=== старше 7 дней И (в продаже ИЛИ не прошли) — вот эти и надо перечитывать ===');
const need = stale.filter((e) => future(e) || e.on_sale === 1);
console.log('штук:', need.length);
const bySource = {};
for (const e of need) bySource[e.source] = (bySource[e.source] || 0) + 1;
console.log('по источникам:', bySource);

// Есть ли у этих событий «хозяин» — позиция-площадка (kind=venue) или очередь.
const vqUrls = new Set(db.prepare('SELECT url FROM venue_queue').all().map((r) => r.url));
const venueItems = db.prepare("SELECT event_url FROM watch_items WHERE active = 1 AND kind = 'venue'").all()
  .map((r) => String(r.event_url || ''));

const hostOf = (e) => {
  const url = String(e.url || '');
  // uid вида '<slug>@<city>' — события афиши; у ticketpro uid = url.
  if (vqUrls.has(url)) return 'venue_queue';
  if (venueItems.some((v) => v && url.startsWith(v.replace(/\/$/, '')))) return 'venue-item';
  return null;
};

const orphan = need.filter((e) => !hostOf(e));
console.log('без хозяина (ни очереди, ни позиции-площадки):', orphan.length, 'из', need.length);

const sample = orphan.slice().sort((a, b) => (b.starts_at || 0) - (a.starts_at || 0)).slice(0, 15);
console.log('\nпримеры «сирот»:');
for (const e of sample) {
  console.log(`  #${e.id} ${e.source} «${e.title}» | ${e.venue || ''} | ${e.city || ''} | onSale=${e.on_sale} | старт=${e.starts_at ? new Date(e.starts_at * 1000).toISOString().slice(0, 10) : '—'} | проверено=${e.last_checked_at ? new Date(e.last_checked_at * 1000).toISOString().slice(0, 10) : '—'}`);
}

// А сколько событий реально есть у живых позиций? Связь позиция → событие не
// хранится в схеме, поэтому: события «афиши» из venue_queue + события из
// позиций kind='event' (по URL).
const eventUrls = db.prepare("SELECT event_url FROM watch_items WHERE active = 1 AND kind = 'event'").all()
  .map((r) => String(r.event_url || ''));
console.log('\nпозиций-событий (kind=event):', eventUrls.length);
console.log('записей в venue_queue:', vqUrls.size);
console.log('позиций-площадок (kind=venue):', venueItems.length);

db.close();
