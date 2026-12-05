// Сторож «голодных» чатов: предупреждает владельца, когда подписки
// пользователей систематически откладываются и фактическая частота проверки
// падает ниже задуманной.
//
// ЗАЧЕМ (прод 03.12.2026): у одного чата было 31 позиция, у 27 из них растущий
// долг (deferStreak до 6), фактический интервал проверки — часы вместо 5–10
// минут из cron. Ни суточный отчёт, ни AI-разбор, ни сторож опроса этого не
// показали: `staleItems` в отчёте НАМЕРЕННО отбрасывает позиции с долгом
// («это известная нехватка бюджета, а не залипание»), сторож опроса смотрит
// только на meta.lastCheckAt («циклы идут»), а `noBudget`/`perChatDenied`
// в отчёте выглядят как норма. В итоге пользователь ждал билетов, которых
// бот «проверил не вовремя», и никто об этом не знал.
//
// Порог: позиция считается «голодной», если её долг (deferStreak) дошёл до
// ALERT_DEBT_STREAK. Долг растёт на 1 за каждый цикл, в котором позицию НЕ
// проверяли из-за квоты, и сбрасывается успешной проверкой — то есть это
// прямой счётчик «сколько циклов подряд бот смотрел мимо».
//
// Контракт тот же, что у watchdog.js: никакие сбои не бросают в cron, алерты
// не штормят (не чаще раза в сутки по одному и тому же набору чатов).
import { api } from '../api.js';
import { STATS_CHAT_ID } from './config.js';
import { getMeta, setMeta } from './meta-store.js';
import db from '../db.js';
import { watchItems, users, events } from '../schema.js';
import { and, eq, sql } from '../db.js';
import { normText } from './util.js';

const STATE_KEY = 'starveWatchdogState';
// Долг, с которого чат считается «систематически отложенным». 10 циклов
// днём = ~1–1.5 часа без проверки; это уже заметно пользователю.
export const DEFAULT_DEBT_STREAK = Math.max(2, Number(process.env.STARVE_DEBT_STREAK ?? 10));
// Не чаще раза в сутки на один и тот же набор чатов.
const ALERT_REPEAT_MS = 24 * 60 * 60 * 1000;
// Сколько чатов показывать в алерте (чтобы сообщение не разрослось).
const MAX_CHATS_IN_ALERT = 5;

async function loadState() {
  try {
    const raw = await getMeta(STATE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

async function saveState(state) {
  try {
    await setMeta(STATE_KEY, JSON.stringify(state));
  } catch { /* состояние — удобство, сбой не важен */ }
}

/** Чаты, у которых доля «голодных» позиций велика. Только чтение. */
export async function starvedChats({ debtStreak = DEFAULT_DEBT_STREAK } = {}) {
  const threshold = Math.max(1, Number(debtStreak) || DEFAULT_DEBT_STREAK);
  let rows;
  try {
    rows = await db
      .select({
        chatId: watchItems.chatId,
        total: sql`COUNT(*)`,
        starved: sql`SUM(CASE WHEN COALESCE(${watchItems.deferStreak}, 0) >= ${threshold} THEN 1 ELSE 0 END)`,
        maxDebt: sql`MAX(COALESCE(${watchItems.deferStreak}, 0))`,
      })
      .from(watchItems)
      .where(and(
        eq(watchItems.active, true),
        // Долг, набранный при `defer_reason = 'free'`, ложный: бюджет был, но
        // данные свежие и списывать единицу было не за что (прод 05.12.2026:
        // 25 позиций у 9 чатов с долгом 177 при detail_denied=0). Такие позиции
        // в алерт не попадают — иначе сторож кричит о голоде, которого нет, и
        // советует поднимать бюджет, который никто не исчерпывал. Цикл такой
        // долг снимает сам (см. resetWatchItemDebt в lib/checker.js).
        sql`COALESCE(${watchItems.deferReason}, '') <> 'free'`,
      ))
      .groupBy(watchItems.chatId)
      .all();
  } catch (e) {
    console.warn('[starve-watchdog] агрегат не удался:', e && e.message || e);
    return [];
  }
  // Заблокированные чаты не в счёт: их позиции не проверяются намеренно.
  let blocked = new Set();
  try {
    const us = await db.select({ chatId: users.chatId }).from(users).where(sql`${users.blockedAt} IS NOT NULL`).all();
    blocked = new Set(us.map((u) => String(u.chatId)));
  } catch { /* без фильтра допускаем ложное срабатывание, но не падаем */ }
  return rows
    .filter((r) => Number(r.starved) > 0 && !blocked.has(String(r.chatId)))
    .map((r) => ({
      chatId: String(r.chatId),
      total: Number(r.total) || 0,
      starved: Number(r.starved) || 0,
      maxDebt: Number(r.maxDebt) || 0,
    }))
    .filter((r) => r.maxDebt >= threshold)
    .sort((a, b) => (b.starved / b.total) - (a.starved / a.total));
}

/** Топ запросов «голодного» чата — чтобы в алерте было видно, что именно ждёт. */
async function topStarvedQueries(chatId, debtStreak, limit = 5) {
  try {
    const rows = await db
      .select({ query: watchItems.query, kind: watchItems.kind, debt: watchItems.deferStreak })
      .from(watchItems)
      .where(and(
        eq(watchItems.chatId, Number(chatId)),
        eq(watchItems.active, true),
        sql`COALESCE(${watchItems.deferReason}, '') <> 'free'`,
      ))
      .all();
    return rows
      .filter((r) => Number(r.debt) >= debtStreak)
      .sort((a, b) => (Number(b.debt) || 0) - (Number(a.debt) || 0))
      .slice(0, limit)
      .map((r) => `${r.kind === 'query' ? '🔍' : r.kind === 'venue' ? '🏟' : '🎫'} ${r.query} (долг ${r.debt})`);
  } catch {
    return [];
  }
}

async function sendAlert(text) {
  const chatId = STATS_CHAT_ID ? String(STATS_CHAT_ID) : '';
  if (!chatId) {
    console.warn('[starve-watchdog] STATS_CHAT_ID не задан — алерт не отправлен');
    return false;
  }
  try {
    await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
    return true;
  } catch (e) {
    console.warn('[starve-watchdog] алерт не отправлен:', e && e.message || e);
    return false;
  }
}

/**
 * Проверка «есть ли систематически отложенные подписки». Вызывается из cron.js
 * после каждого цикла. Возвращает { alerted, chats } — исключений не бросает.
 *
 * Отдельное сообщение сразу, а не только строка в суточном отчёте: если человек
 * ждёт билеты на завтра, сутки ожидания отчёта — это и есть пропущенный старт
 * продаж. Разумнее сказать «у этих подписок проверка отстаёт» в момент, когда
 * отставание уже заметно.
 */
export async function starveWatchdogTick({ debtStreak = DEFAULT_DEBT_STREAK, now = Date.now() } = {}) {
  try {
    const chats = await starvedChats({ debtStreak });
    const state = await loadState();
    if (!chats.length) {
      // Выздоровление — снимаем метку, чтобы следующая поломка сообщилась сразу.
      if (state.active) await saveState({ active: null, lastSentAt: state.lastSentAt || 0 });
      return { alerted: false, chats: [] };
    }
    // Дедуп: тот же набор чатов — не чаще раза в сутки.
    const signature = chats.map((c) => c.chatId).sort().join(',');
    if (state.active === signature && now - (Number(state.lastSentAt) || 0) < ALERT_REPEAT_MS) {
      return { alerted: false, chats };
    }

    const lines = ['⏳ <b>Подписки проверяются слишком редко</b>', ''];
    lines.push(
      `У части подписок из-за квоты бюджета накопился «долг»: их откладывали `
      + `${debtStreak}+ циклов подряд. Уведомление придёт, но с опозданием — `
      + 'старт продаж можно пропустить.',
    );
    lines.push('');
    for (const c of chats.slice(0, MAX_CHATS_IN_ALERT)) {
      let user = null;
      try {
        user = await db.select({ username: users.username, firstName: users.firstName })
          .from(users).where(eq(users.chatId, Number(c.chatId))).get();
      } catch { /* без имени всё равно сообщим по id */ }
      const who = user ? `${user.firstName || 'без имени'}${user.username ? ` @${user.username}` : ''} (id=${c.chatId})` : `id=${c.chatId}`;
      lines.push(`👤 <b>${escapeLines(who)}</b> — отложено ${c.starved} из ${c.total} (макс. долг ${c.maxDebt})`);
      const qs = await topStarvedQueries(c.chatId, debtStreak, 3);
      if (qs.length) lines.push(`   ${qs.map(escapeLines).join(' · ')}`);
    }
    if (chats.length > MAX_CHATS_IN_ALERT) {
      lines.push(`…и ещё ${chats.length - MAX_CHATS_IN_ALERT} чат(ов).`);
    }
    lines.push('');
    lines.push(
      'Что делать: СНАЧАЛА сверься с `detail_denied` / `per_chat_denied` в check_log за тот '
      + 'же период. Если оба ≈ 0 — бюджета хватает, и поднимать его бессмысленно '
      + '(бывает, когда подпискам нечего перечитывать: данные свежие). Если отказы есть — '
      + 'смотри DETAIL_BUDGET, DETAIL_BUDGET_MIN_PER_CHAT и раскладку долга '
      + '(debtPool / planPerChatAllocation в lib/checker.js). Писать самим пользователям — '
      + 'только с явного разрешения владельца: это сообщение для владельца, а не для них.',
    );

    const sent = await sendAlert(lines.join('\n'));
    if (sent) await saveState({ active: signature, lastSentAt: now });
    return { alerted: sent, chats };
  } catch (e) {
    console.warn('[starve-watchdog] проверка не удалась:', e && e.message || e);
    return { alerted: false, chats: [] };
  }
}

function escapeLines(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
