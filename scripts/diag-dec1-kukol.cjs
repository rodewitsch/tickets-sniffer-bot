// Read-only: события театров кукол в продаже, которые БОТ ВИДЕЛ 1 декабря 2026.
// Если такие есть — значит «нашли, но не уведомили» (баг уведомления/дубля).
// Если нет — значит «в продаже 1.12 было то, чего в базе нет» (покрытие источников).
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });

// 2026-12-01 00:00..23:59 по Минску = 1796169600..1796255999
const D1_FROM = 1796169600;
const D1_TO = 1796255999;

console.log('=== события театров кукол, ПРОВЕРЕННЫЕ 1 декабря ===');
const checkedThatDay = db.prepare(`
  SELECT id, source, title, venue, city, on_sale, status, url,
         datetime(starts_at,'unixepoch') AS starts_at,
         datetime(last_checked_at,'unixepoch') AS checked
    FROM events
   WHERE (venue LIKE '%театр кукол%' OR title LIKE '%укол%' OR venue LIKE '%Батлейка%')
     AND last_checked_at BETWEEN ? AND ?
   ORDER BY last_checked_at
`).all(D1_FROM, D1_TO);
if (!checkedThatDay.length) console.log('нет');
for (const e of checkedThatDay) {
  console.log(`  #${e.id} ${e.source} «${e.title}» ${e.venue} ${e.city} onSale=${e.on_sale} ${e.status} старт=${e.starts_at} проверено=${e.checked}`);
}

console.log('\n=== все события театров кукол В ПРОДАЖЕ с датой старта 1 декабря (±1 день) ===');
const around = db.prepare(`
  SELECT id, source, title, venue, city, on_sale, status,
         datetime(starts_at,'unixepoch') AS starts_at,
         datetime(last_checked_at,'unixepoch') AS checked
    FROM events
   WHERE (venue LIKE '%театр кукол%' OR title LIKE '%укол%' OR venue LIKE '%Батлейка%')
     AND starts_at BETWEEN ? AND ?
   ORDER BY starts_at
`).all(D1_FROM - 86400, D1_TO + 86400);
if (!around.length) console.log('нет');
for (const e of around) {
  console.log(`  #${e.id} ${e.source} «${e.title}» ${e.venue} ${e.city} onSale=${e.on_sale} ${e.status} старт=${e.starts_at} проверено=${e.checked}`);
}

console.log('\n=== сколько всего событий бот перечитал 1 декабря ===');
const n = db.prepare('SELECT COUNT(*) AS n FROM events WHERE last_checked_at BETWEEN ? AND ?').get(D1_FROM, D1_TO);
console.log(n);

db.close();
