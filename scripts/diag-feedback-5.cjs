// Диагностика обращения #5 (Виктория @vikazainka79, id=1164983058): почему
// билеты в Театр кукол 01.12.2026 были в продаже, а уведомлений не пришло.
//
// Запуск НА СЕРВЕРЕ (better-sqlite3 есть только в контейнере):
//   docker cp diag-feedback-5.cjs tickets-bot:/app/
//   docker exec -w /app tickets-bot node diag-feedback-5.cjs
//
// Скрипт ТОЛЬКО ЧИТАЕТ.
const Database = require('better-sqlite3');

const CHAT_ID = Number(process.env.CHAT_ID || 1164983058);
const DB_PATH = process.env.DB_PATH || '/data/bot.db';

const db = new Database(DB_PATH, { readonly: true });
const q = (sql, ...args) => {
  try {
    return db.prepare(sql).all(...args);
  } catch (e) {
    return [{ error: e && e.message }];
  }
};
const q1 = (sql, ...args) => q(sql, ...args)[0] || null;

const ago = (ts) => (ts ? `${Math.round((Date.now() / 1000 - Number(ts)) / 3600)} ч назад` : 'никогда');

console.log('=== feedback #5 diagnostics (chat', CHAT_ID, ') ===');

console.log('\n--- users ---');
console.log(q1('SELECT chat_id, username, first_name, blocked_at FROM users WHERE chat_id = ?', CHAT_ID) || 'нет строки в users');

console.log('\n--- ПОДПИСКИ (как в «Моём списке»; включая отключённые) ---');
const items = q('SELECT * FROM watch_items WHERE chat_id = ? ORDER BY id', CHAT_ID);
if (!items.length) console.log('позиций нет (удалены?)');
for (const it of items) {
  const kind = it.kind === 'query' ? 'поиск' : it.kind === 'venue' ? 'площадка' : 'событие';
  console.log(
    `#${it.id} [${kind}] ${it.active ? 'активна' : 'ОТКЛЮЧЕНА'}`
    + ` | источник=${it.source} | город=${it.city || '(из URL)'}`
    + ` | «${it.query}»`
    + (it.kind !== 'query' ? ` | title="${it.title || ''}" url=${it.event_url || ''}` : '')
    + ` | проверено ${ago(it.last_checked_at)}`
    + ` failStreak=${it.fail_streak} deferStreak=${it.defer_streak}`
    + (it.fail_error ? ` fail=${it.fail_phase || ''}: ${String(it.fail_error).slice(0, 120)}` : ''),
  );
}

console.log('\n--- сколько уведомлений дошло (по всему чату) ---');
console.log(q1('SELECT COUNT(*) AS n, MAX(datetime(sent_at, \'unixepoch\')) AS last FROM notifications WHERE chat_id = ?', CHAT_ID));

console.log('\n--- notifications (последние 30) ---');
const notifs = q(
  `SELECT id, event_id, dedupe_key, datetime(sent_at, 'unixepoch') AS at
     FROM notifications WHERE chat_id = ? ORDER BY id DESC LIMIT 30`,
  CHAT_ID,
);
if (!notifs.length) console.log('уведомлений этому чату не было ни одного');
for (const n of notifs) console.log(`#${n.id} ${n.at} ${n.dedupe_key} (event ${n.event_id})`);

console.log('\n--- events: «кукол» (title или venue) ---');
const evs = q(
  `SELECT id, source, uid, title, venue, city, on_sale, status,
          datetime(starts_at, 'unixepoch') AS starts_at,
          datetime(last_checked_at, 'unixepoch') AS last_checked,
          datetime(first_seen_at, 'unixepoch') AS first_seen
     FROM events
    WHERE title LIKE '%укол%' OR venue LIKE '%укол%'
    ORDER BY starts_at DESC LIMIT 40`,
);
if (!evs.length) console.log('событий про Театр кукол в базе НЕТ');
for (const e of evs) console.log(e);

console.log('\n--- venue_queue (этот чат) ---');
const vq = q(
  `SELECT id, watch_item_id, slug, title, url, cursor, failing,
          datetime(due_at, 'unixepoch') AS due_at,
          datetime(last_crawled_at, 'unixepoch') AS last_crawled
     FROM venue_queue WHERE chat_id = ? ORDER BY id`,
  CHAT_ID,
);
if (!vq.length) console.log('очередь площадок по этому чату пуста');
for (const v of vq) console.log(v);

console.log('\n--- muted_events (этот чат) ---');
const muted = q('SELECT id, dedupe_key, title, date_text FROM muted_events WHERE chat_id = ?', CHAT_ID);
if (!muted.length) console.log('заглушек нет');
for (const m of muted) console.log(m);

console.log('\n--- feedback (этот чат) ---');
const fb = q('SELECT id, status, substr(text, 1, 300) AS text, substr(reply_text, 1, 300) AS reply FROM feedback WHERE chat_id = ? ORDER BY id', CHAT_ID);
for (const f of fb) console.log(f);

// check_log — ГЛОБАЛЬНЫЙ журнал циклов (не по чату), поэтому по умолчанию не
// печатаем: он не отвечает на вопрос «что у неё в поисках».
if (process.env.SHOW_CHECK_LOG === '1') {
  console.log('\n--- check_log: последние 10 строк ---');
  const days = q(
    `SELECT datetime(started_at, 'unixepoch') AS started, checked, notified, failed,
            no_budget, skipped_fresh, not_on_sale,
            venue_queued, venue_queue_crawled, venue_queue_failed, venue_queue_failing_now,
            venue_crawl_deferred, venue_city_skipped, error_items, blocked_chat
       FROM check_log ORDER BY id DESC LIMIT 10`,
  );
  for (const d of days) console.log(d);
}

db.close();
