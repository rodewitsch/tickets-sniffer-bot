// Read-only: долг позиций и возраст их проверки — по всем чатам.
// Ищет позиции, которые ОТКЛАДЫВАЮТСЯ системно (deferStreak высокий), и
// «тихие» чаты, где весь список стоит в долге (значит пользователь получает
// уведомления с огромной задержкой, и это нигде не сигнализируется).
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/data/bot.db', { readonly: true });
const now = Math.floor(Date.now() / 1000);

const all = db.prepare(`
  SELECT chat_id, COUNT(*) n, AVG(COALESCE(defer_streak,0)) a, MAX(COALESCE(defer_streak,0)) m
    FROM watch_items WHERE active=1 GROUP BY chat_id
`).all();

console.log('чатов с позициями:', all.length);
const bad = all.filter((r) => r.n > 5 && r.a > 1);
console.log('чатов, у которых >5 позиций и средний долг >1:', bad.length);
bad.sort((x, y) => y.a - x.a).slice(0, 15).forEach((r) => {
  console.log(`  chat=${r.chat_id} позиций=${r.n} avgDolг=${r.a.toFixed(2)} max=${r.m}`);
});

// Возраст последней проверки у «здоровых» позиций (без долга).
const healthy = db.prepare(`
  SELECT COUNT(*) n, SUM(CASE WHEN ? - last_checked_at > 86400 THEN 1 ELSE 0 END) old
    FROM watch_items WHERE active=1 AND COALESCE(defer_streak,0)=0
`).get(now);
console.log('\nпозиций без долга:', healthy.n, '| из них не проверялись >24ч:', healthy.old);

db.close();
