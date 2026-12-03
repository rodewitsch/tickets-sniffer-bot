// Read-only: сколько чатов заблокировали бота и сколько ошибок отправки было.
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });

console.log('users:', db.prepare('SELECT COUNT(*) n FROM users').get());
console.log('заблокировали:', db.prepare('SELECT COUNT(*) n FROM users WHERE blocked_at IS NOT NULL').get());

// Провалы по фазам за всё время, что хранится в watch_items.
const rows = db.prepare(`
  SELECT fail_phase AS phase, COUNT(*) AS items, SUM(COALESCE(fail_count,0)) AS fails
    FROM watch_items WHERE COALESCE(fail_count,0) > 0 GROUP BY fail_phase ORDER BY fails DESC
`).all();
console.log('\nпровалы по фазам (сейчас в базе):');
console.log(rows.length ? rows : 'нет');

// Сколько событий «в продаже» и сколько из них свежие.
const now = Math.floor(Date.now() / 1000);
console.log('\nсобытия:');
console.log(db.prepare(`
  SELECT COUNT(*) total,
         SUM(CASE WHEN on_sale=1 THEN 1 ELSE 0 END) onsale,
         SUM(CASE WHEN last_checked_at > ? THEN 1 ELSE 0 END) fresh24,
         SUM(CASE WHEN last_checked_at > ? THEN 1 ELSE 0 END) fresh1h
    FROM events
`).get(now - 86400, now - 3600));

// Вены: сколько записей в очереди и сколько битых.
console.log('\nvenue_queue:', db.prepare('SELECT COUNT(*) n, SUM(CASE WHEN failing=1 THEN 1 ELSE 0 END) failing FROM venue_queue').get());

db.close();
