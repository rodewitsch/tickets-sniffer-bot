// Сбор и отправка ежедневной статистики владельцу бота (чат STATS_CHAT_ID).
// Считаем пользователей, отслеживание, события, уведомления и циклы проверки.
import db from '../db.js';
import { api } from '../api.js';
import { users, watchItems, events, notifications, checkLog, meta, venueQueue } from '../schema.js';
import { eq } from '../db.js';
import { STATS_CHAT_ID, STATS_SEND_HOUR, STATS_SEND_MINUTE, DETAIL_BUDGET, VENUE_BUDGET_RESERVE, MAX_CITY_PROBES, VENUE_QUEUE_PER_CYCLE, MAX_VENUE_EVENTS, VENUE_CRAWL_BUDGET_MS, AI_TREND_DAYS, PAST_EVENT_GRACE_SEC, RECHECK_PRESALE_HORIZON_DAYS } from './config.js';
import { aiReportEnabled, requestAiReport } from './ai-report.js';
import { escapeHtml } from './util.js';

export const TZ = 'Europe/Minsk';

const MONTHS_GEN = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

// Текущие компоненты локального времени в Минске: { year, month, day, hour, minute, second }.
export function minskParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false, hourCycle: 'h23',
  });
  const out = {};
  for (const p of fmt.formatToParts(now)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

// Начало текущих суток по Минску в unix-секундах.
export function todayStartSec(now = Date.now()) {
  const p = minskParts(new Date(now));
  return Math.floor(now / 1000) - (p.hour * 3600 + p.minute * 60 + p.second);
}

/**
 * Конец окна ежедневного отчёта: ближайшее прошедшее (или текущее) время отправки
 * STATS_SEND_HOUR:STATS_SEND_MINUTE по Минску, unix-секунды.
 *
 * Зачем: отчёт уходит в 09:00, значит и «сутки» для него — с 09:00 вчера до 09:00
 * сегодня, а НЕ с полуночи. Иначе отчёт покрывал бы только 0:00–9:00 (девять часов),
 * а при catch-up-отправке после перезапуска окно ещё и зависело бы от момента старта.
 */
export function reportPeriodEndSec(now = Date.now()) {
  const p = minskParts(new Date(now));
  const nowSec = Math.floor(now / 1000);
  const sinceMidnight = p.hour * 3600 + p.minute * 60 + p.second;
  const midnight = nowSec - sinceMidnight;
  const target = STATS_SEND_HOUR * 3600 + STATS_SEND_MINUTE * 60;
  // Если время отправки ещё не наступило — окно закрылось вчера в это же время.
  return sinceMidnight >= target ? midnight + target : midnight + target - 86400;
}


// Миллисекунды до ближайшего времени hour:minute по Минску (если уже прошло — до завтра).
export function msUntilNextMinsk(hour, minute, now = Date.now()) {
  const p = minskParts(new Date(now));
  const nowMin = p.hour * 60 + p.minute;
  const targetMin = hour * 60 + minute;
  let diffMin = targetMin - nowMin;
  if (diffMin <= 0) diffMin += 24 * 60;
  return (diffMin * 60 - p.second) * 1000;
}

function minskDateKey(now = Date.now()) {
  const p = minskParts(new Date(now));
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function minskDateLabel(now = Date.now()) {
  const p = minskParts(new Date(now));
  return `${p.day} ${MONTHS_GEN[p.month - 1]} ${p.year}`;
}

function formatTimeMinsk(sec) {
  const p = minskParts(new Date(sec * 1000));
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

// «21.10 09:00» — для шапки с границами окна отчёта.
function formatShortDate(sec) {
  const p = minskParts(new Date(sec * 1000));
  const dd = String(p.day).padStart(2, '0');
  const mm = String(p.month).padStart(2, '0');
  return `${dd}.${mm} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function countBy(rows, key) {
  const map = {};
  for (const r of rows) {
    const k = r[key] || '—';
    map[k] = (map[k] || 0) + 1;
  }
  return map;
}

function sumBy(rows, key) {
  return rows.reduce((acc, r) => acc + (Number(r[key]) || 0), 0);
}

function tsNum(v) {
  return Number(v) || 0;
}

export async function collectStats(now = Date.now()) {
  const nowSec = Math.floor(now / 1000);
  // Окно отчёта: сутки до момента отправки (09:00 Минска), а не «с полуночи».
  const periodEnd = reportPeriodEndSec(now);
  const periodStart = periodEnd - 86400;
  const weekStart = periodEnd - 7 * 86400;

  const allUsers = await db.select().from(users).all();
  const allWatch = await db.select().from(watchItems).all();
  const allEvents = await db.select().from(events).all();
  const allNotifs = await db.select().from(notifications).all();
  const allChecks = await db.select().from(checkLog).all();

  const active = allWatch.filter((w) => w.active);
  const onSaleEvents = allEvents.filter((e) => e.onSale);
  const checksToday = allChecks.filter((c) => tsNum(c.startedAt) >= periodStart && tsNum(c.startedAt) < periodEnd);
  const inPeriod = (v) => tsNum(v) >= periodStart && tsNum(v) < periodEnd;

  return {
    date: minskDateLabel(now),
    period: {
      from: periodStart,
      to: periodEnd,
      label: `${formatShortDate(periodStart)} — ${formatShortDate(periodEnd)}`,
    },
    users: {
      total: allUsers.length,
      newToday: allUsers.filter((u) => inPeriod(u.createdAt)).length,
      active24h: allUsers.filter((u) => inPeriod(u.lastSeenAt)).length,
      active7d: allUsers.filter((u) => tsNum(u.lastSeenAt) >= weekStart && tsNum(u.lastSeenAt) < periodEnd).length,
    },
    watch: {
      total: active.length,
      newToday: allWatch.filter((w) => inPeriod(w.createdAt)).length,
      byKind: countBy(active, 'kind'),
      bySource: countBy(active, 'source'),
    },
    events: {
      total: allEvents.length,
      newToday: allEvents.filter((e) => inPeriod(e.firstSeenAt)).length,
      onSale: onSaleEvents.length,
      // Разбивка именно «в продаже» — иначе рядом с цифрой onSale стояли бы все
      // события кэша (96+58+10 = 164), и строка читалась бы неверно.
      onSaleBySource: countBy(onSaleEvents, 'source'),
      bySource: countBy(allEvents, 'source'),
    },
    notif: {
      today: allNotifs.filter((n) => inPeriod(n.sentAt)).length,
      d7: allNotifs.filter((n) => tsNum(n.sentAt) >= weekStart && tsNum(n.sentAt) < periodEnd).length,
      total: allNotifs.length,
    },
    checks: {
      today: checksToday.length,
      items: sumBy(checksToday, 'checked'),
      notified: sumBy(checksToday, 'notified'),
      failed: sumBy(checksToday, 'failed'),
      lastAt: allChecks.length ? Math.max(...allChecks.map((c) => tsNum(c.startedAt))) : 0,
      durationMsAvg: checksToday.length ? Math.round(sumBy(checksToday, 'durationMs') / checksToday.length) : 0,
      budget: budgetSummary(checksToday),
      health: healthSummary({ checksToday, allChecks, allWatch, allUsers, periodStart, periodEnd, now }),
    },
  };
}

// Сводка «Здоровье» — короткий блок с оценками ✅/🟡/🔴.
//
// Смысл: остальной отчёт полон цифр, но по ним нужно самому догадываться, всё ли
// в порядке (например, «отложено по бюджету 244» звучит тревожно, хотя это
// нормальная частичная обработка). Здесь каждая строка — ЗАКОНЧЕННЫЙ ВЫВОД:
// сравнение с порогом и, где есть данные, с предыдущими сутками.
//
// Пороги выбраны по фактическим замерам прода, а не «на глаз»:
//   • ошибок позиций — 0 норма, единицы допустимы (разовые таймауты);
//   • длительность цикла — интервал запуска 5–10 мин, значит 60 с это уже
//     заметно, 180 с — плохо (был баг, когда цикл занимал 280 с);
//   • свежесть — цикл не должен отставать от своего же интервала;
//   • обход площадок — 20 % от лимита это ещё норма, выше — упёрлись в таймаут.
function healthSummary({ checksToday, allChecks, allWatch = [], allUsers = [], periodStart, periodEnd, now }) {
  const prevStart = periodStart - 86400;
  const prevChecks = allChecks.filter((c) => tsNum(c.startedAt) >= prevStart && tsNum(c.startedAt) < periodStart);
  const n = checksToday.length;

  const avgMs = n ? Math.round(sumBy(checksToday, 'durationMs') / n) : 0;
  const maxMs = n ? Math.max(...checksToday.map((c) => tsNum(c.durationMs))) : 0;
  // МЕДИАНА, а не среднее: единичные выбросы (сетевой сбой на одном сайте растягивает
  // цикл до 400+ с) поднимают среднее вдвое и рисуют 🔴 там, где типичный цикл
  // здоров. В проде: среднее 58.8 с при медиане 28 с.
  const durations = checksToday.map((c) => tsNum(c.durationMs)).filter((v) => v > 0).sort((a, b) => a - b);
  const medianMs = durations.length ? durations[Math.floor(durations.length / 2)] : 0;
  const slowCycles = durations.filter((v) => v >= 180000).length;
  const failed = sumBy(checksToday, 'failed');
  const prevFailed = sumBy(prevChecks, 'failed');
  // Позиции, не проверенные потому, что их чат заблокировал бота (Telegram 403).
  // Отдельно от ошибок: это не сбой, а отсутствие адресата (см. lib/delivery.js).
  const blockedSkips = sumBy(checksToday, 'blockedChat');

  // Пропуски площадок по троттлингу — главный показатель «дошло ли дело до площадок».
  // Сравниваем с предыдущими сутками: устойчивое снижение = починка сработала.
  const venueSkipped = sumBy(checksToday, 'queryVenuesSkipped');
  const prevVenueSkipped = sumBy(prevChecks, 'queryVenuesSkipped');
  const venueTried = sumBy(checksToday, 'queryVenuesTried');
  const prevVenueTried = sumBy(prevChecks, 'queryVenuesTried');
  // Сумма за сутки — это ЧИСЛО СОБЫТИЙ, а не площадок: одна мёртвая запись,
  // которую переопрашивают каждые 1–12 часов, давала «40 битых» при четырёх
  // реальных. «Сейчас» — снимок ПОСЛЕДНЕГО цикла окна (отчёт уходит в 09:00,
  // последний цикл был в 08:xx), а не максимум за сутки: разовый всплеск
  // таймаутов в 05:00 давал «битых площадок сейчас: 13», хотя к 09:00 всё
  // восстановилось. Пик оставляем отдельным числом.
  const venueFailed = sumBy(checksToday, 'venueQueueFailed');
  const lastCheck = checksToday.reduce(
    (a, c) => (!a || tsNum(c.startedAt) > tsNum(a.startedAt) ? c : a),
    null,
  );
  const venueFailedNow = Math.max(0, tsNum(lastCheck?.venueQueueFailingNow));
  const venueFailedPeak = Math.max(0, ...checksToday.map((c) => tsNum(c.venueQueueFailingNow)));
  const venueRenamed = sumBy(checksToday, 'venueQueueRenamed');
  const venueDropped = sumBy(checksToday, 'venueQueueDropped');

  const crawl = {
    avgMs: n ? Math.round(sumBy(checksToday, 'venueCrawlMs') / n) : 0,
    runs: sumBy(checksToday, 'venueCrawlRuns'),
    timeTruncated: sumBy(checksToday, 'venueCrawlTimeTruncated'),
    budgetMs: VENUE_CRAWL_BUDGET_MS,
  };
  const crawlPct = crawl.budgetMs
    ? Math.round((sumBy(checksToday, 'venueCrawlMs') / Math.max(1, crawl.runs) / crawl.budgetMs) * 100)
    : 0;

  const budgetPct = n ? Math.round((sumBy(checksToday, 'detailSpent') / n / DETAIL_BUDGET) * 100) : 0;

  // Залипшие позиции: активные, но не проверявшиеся больше суток при ПУСТОМ
  // долге (deferStreak = 0). Это главный признак «позиция не проверяется
  // вовсе, но и не сказала об этом»: долг не растёт, ошибок нет, исход
  // «без бюджета» тоже нет — позицию просто обходят стороной. В проде так
  // две позиции (Стас Михайлов, Sqwoz Bab) не проверялись 39 часов, и ни одна
  // метрика отчёта этого не показывала.
  //
  // ВАЖНО: позиции заблокированных чатов сюда НЕ входят. Их пропуск — не
  // залипание и не голод, а осознанное решение: уведомление всё равно не
  // доставить (Telegram 403). Без этого исключения отчёт каждый день показывал
  // бы «залипшие позиции 🟡» для 9 из 22 позиций, хотя с ними всё в порядке.
  const watchNow = allWatch.filter((w) => w.active);
  const blockedChatIds = new Set(allUsers.filter((u) => u.blockedAt).map((u) => u.chatId));
  const stuckItems = watchNow
    .filter((w) => !blockedChatIds.has(w.chatId))
    .filter((w) => (Number(w.deferStreak) || 0) === 0)
    // defer_reason = 'free': позиция проверена, но единицу не тратила (событие
    // уже прочитано в цикле) — last_checked_at намеренно не двигается, а данные
    // свежие. Это НЕ залипание; та же логика, что в staleItems ниже.
    .filter((w) => (w.deferReason || '') !== 'free')
    .filter((w) => !w.lastCheckedAt || Math.floor(now / 1000) - tsNum(w.lastCheckedAt) > 86400)
    .map((w) => ({
      id: w.id,
      title: w.title || w.query || '',
      hours: w.lastCheckedAt ? Math.round((Math.floor(now / 1000) - tsNum(w.lastCheckedAt)) / 3600) : null,
    }))
    .sort((a, b) => (b.hours ?? 1e9) - (a.hours ?? 1e9));

  // «Голодные» позиции — систематически откладываемые квотой бюджета.
  //
  // ЭТО ЗАКРЫВАЕТ ГЛАВНУЮ СЛЕПУЮ ЗОНУ ОТЧЁТА (прод 03.12.2026): у одного чата
  // 27 из 31 позиции висели с растущим долгом, фактический интервал проверки
  // был часы вместо 5–10 минут. Отчёт этого не показывал ВООБЩЕ: stuckItems
  // фильтрует `deferStreak === 0`, а noBudget/perChatDenied выглядят как
  // нормальная статистика. Именно поэтому «бот не реагировал» узнавали только
  // из обращения пользователя.
  const STARVED_DEBT = 3;
  // `defer_reason = 'free'` — долг ЛОЖНЫЙ: бюджет был, но данные оказались
  // свежими и тратить единицу было не за что (прод 05.12.2026: 25 позиций
  // у 9 чатов с долгом 177 при detail_denied=0). В отчёт такие не попадают:
  // иначе строка «отложенные по квоте» врёт о нехватке бюджета.
  const starvedItems = watchNow
    .filter((w) => !blockedChatIds.has(w.chatId))
    .filter((w) => w.deferReason !== 'free')
    .filter((w) => (Number(w.deferStreak) || 0) >= STARVED_DEBT)
    .sort((a, b) => (Number(b.deferStreak) || 0) - (Number(a.deferStreak) || 0));
  const starvedChatsMap = new Map();
  for (const w of starvedItems) {
    const key = String(w.chatId);
    const cur = starvedChatsMap.get(key) || { chatId: key, starved: 0, total: 0, maxDebt: 0 };
    cur.starved += 1;
    cur.maxDebt = Math.max(cur.maxDebt, Number(w.deferStreak) || 0);
    starvedChatsMap.set(key, cur);
  }
  for (const w of watchNow) {
    const cur = starvedChatsMap.get(String(w.chatId));
    if (cur) cur.total += 1;
  }
  const starvedList = [...starvedChatsMap.values()]
    .sort((a, b) => b.starved - a.starved);

  // ГЛАВНАЯ причина ошибок за сутки — чтобы «19 за сутки» не оставалось без
  // объяснения в самом отчёте (не только в AI-разборе). Считаем по позициям,
  // у которых сохранён failPhase/failError (см. bumpWatchItemFailures).
  // Без blocked-чатов: у них своих ошибок нет.
  const failByPhase = new Map();
  for (const w of watchNow) {
    if (blockedChatIds.has(w.chatId)) continue;
    const c = Number(w.failCount) || 0;
    if (c <= 0 || !w.failPhase) continue;
    failByPhase.set(w.failPhase, (failByPhase.get(w.failPhase) || 0) + c);
  }
  const failTop = [...failByPhase.entries()].sort((a, b) => b[1] - a[1])[0] || null;

  // Сколько циклов реально было: интервал в пике 3–6 мин, днём 5–10, ночью 30–60.
  // За сутки это ориентировочно 150–200 циклов; сильно меньше — значит процесс
  // простаивал или падал.
  //
  // ГРАБЛИ: возраст считаем относительно КОНЦА ОКНА, а не момента отправки.
  // Отчёт уходит в 09:00, а последний цикл в окне «09:00 вчера → 09:00 сегодня»
  // был в 08:5x — от <= 15 минут. Раньше здесь стояло `now - lastAt`, и отчёт
  // честно писал «последний цикл 1055 мин назад» (17 ч 35 мин = разница между
  // 15:25 и 09:00), хотя бот работал каждые 5–10 минут и делал 45 циклов в сутки.
  const lastAt = allChecks.length ? Math.max(...allChecks.map((c) => tsNum(c.startedAt))) : 0;
  // < 0 — цикл был уже ПОСЛЕ границы окна (свежее данных отчёта).
  const lastAgeMin = lastAt ? Math.round((periodEnd - lastAt) / 60) : null;

  return {
    cycles: n,
    avgMs,
    medianMs,
    maxMs,
    slowCycles,
    failed,
    prevFailed: prevChecks.length ? prevFailed : null,
    blockedSkips,
    venueSkipped,
    prevVenueSkipped: prevChecks.length ? prevVenueSkipped : null,
    venueTried,
    prevVenueTried: prevChecks.length ? prevVenueTried : null,
    venueFailed,
    venueFailedNow,
    venueFailedPeak,
    venueRenamed,
    venueDropped,
    crawlPct,
    crawlTruncated: crawl.timeTruncated,
    budgetPct,
    lastAgeMin,
    stuckItems,
    // Систематически отложенные позиции: сколько их и в каких чатах.
    starvedItems: starvedItems.length,
    starvedChats: starvedList,
    // [фаза, сколько падений на ней] — для строки «чаще всего: notify, 14 падений».
    failTop: failTop ? { phase: failTop[0], count: failTop[1] } : null,
  };
}

// Утилизация «бюджетов опроса» за окно отчёта (см. lib/budget.js и lib/config.js).
// Для каждого ограничения считаем: сколько реально срабатывало и сколько раз
// упиралось в потолок. «Up» — нагрузка выше возможностей бюджета, «ok» — запас есть.
function budgetSummary(checks) {
  const cycles = checks.length || 1;
  const detailSpent = sumBy(checks, 'detailSpent');
  const detailDenied = sumBy(checks, 'detailDenied');
  const cityProbes = sumBy(checks, 'cityProbes');
  const cityChecks = sumBy(checks, 'cityChecks');
  const cityProbesMax = Math.max(0, ...checks.map((c) => tsNum(c.cityProbesMax)));
  const venuesTried = sumBy(checks, 'queryVenuesTried');
  const venuesSkipped = sumBy(checks, 'queryVenuesSkipped');
  const quotaHit = sumBy(checks, 'venueQuotaHit');
  // Очередь площадок (venue_queue): поставлено, ждало обхода, обойдено, битых.
  const venueQueued = sumBy(checks, 'venueQueued');
  const venueCrawled = sumBy(checks, 'venueQueueCrawled');
  const venueFailed = sumBy(checks, 'venueQueueFailed');
  const venueEarly = sumBy(checks, 'venueQueueEarly');
  const venueDeferred = sumBy(checks, 'venueQueueDeferred');
  const venueDropped = sumBy(checks, 'venueQueueDropped');
  const venueWaitingMax = Math.max(0, ...checks.map((c) => tsNum(c.venueQueueWaiting)));
  // Уведомления, отправленные без запроса к сайту (событие уже было в базе).
  const notifiedFree = sumBy(checks, 'notifiedFree');
  const crawlMs = sumBy(checks, 'venueCrawlMs');
  const crawlRuns = sumBy(checks, 'venueCrawlRuns');
  const crawlTruncated = sumBy(checks, 'venueCrawlTruncated');
  // Колонки появились вместе с разрезом причин: старые строки дают 0.
  const crawlTimeTruncated = sumBy(checks, 'venueCrawlTimeTruncated');
  const crawlBudgetTruncated = sumBy(checks, 'venueCrawlBudgetTruncated');
  const crawlDeferred = sumBy(checks, 'venueCrawlDeferred');
  const eventsTruncated = sumBy(checks, 'venueEventsTruncated');
  const resultsTruncated = sumBy(checks, 'resultsTruncated');
  // Разрез по источникам (колонки появились позже — старые строки дают 0).
  // Нужен потому, что цена обрезания разная: у «афиши» площадки из хвоста идут
  // в очередь обхода и не теряются, а у ticketpro/bezkassira добора нет.
  const resultsTruncatedAfisha = sumBy(checks, 'resultsTruncatedAfisha');
  const resultsTruncatedLost = sumBy(checks, 'resultsTruncatedTicketpro') + sumBy(checks, 'resultsTruncatedBezkassira');
  // Ротация окна выдачи: сколько раз окно сдвинулось и сколько запросов прошли
  // выдачу целиком. Если окно ротируется, «хвост» больше НЕ теряется — его
  // проверят в следующих циклах (см. rotationWindow в lib/search-cache.js).
  const searchWindowRotated = sumBy(checks, 'searchWindowRotated');
  const searchWindowFull = sumBy(checks, 'searchWindowFull');
  // Город получателя: события площадок, не отправленные позиции другого города
  // (см. crawlRecipientWantsCity в lib/checker.js). Колонка новая — старые 0.
  const venueCitySkipped = sumBy(checks, 'venueCitySkipped');
  // Метрики «эффективности»: что сэкономили и что пропустили осознанно.
  const cacheHits = sumBy(checks, 'searchCacheHits');
  const cacheMisses = sumBy(checks, 'searchCacheMisses');
  const cacheJoins = sumBy(checks, 'searchCacheJoins');
  // Плановые перечитывания дальних предпродажных событий (раз в сутки) — НЕ пропуск.
  const presaleSkipped = sumBy(checks, 'presaleSkipped');
  const perChatDenied = sumBy(checks, 'perChatDenied');
  // Отказы горячим позициям: не хватило их кошелька (см. HOT_BUDGET_* в
  // lib/checker.js). Отдельно от perChatDenied: у этого отказа другая причина
  // и другое лечение (доля пула, а не квота чата). Старые строки дают 0.
  const hotDenied = sumBy(checks, 'hotDenied');
  // Добор событий из базы (refillStaleEvents): его уведомления не входят в
  // check_log.notified — без этой строки «уведомлений: 50» в блоке «Проверки»
  // не сходится с «За сутки: 103» в блоке «Уведомления» (прод 23.12.2026).
  const eventRefilled = sumBy(checks, 'eventRefilled');
  const notifiedRefill = sumBy(checks, 'notifiedRefill');
  // Исходы проверки позиций — видно, почему позиция осталась без запроса.
  const skippedFresh = sumBy(checks, 'skippedFresh');
  const noBudget = sumBy(checks, 'noBudget');
  const emptyResult = sumBy(checks, 'emptyResult');
  const notOnSale = sumBy(checks, 'notOnSale');
  const errorItems = sumBy(checks, 'errorItems');
  const blockedChat = sumBy(checks, 'blockedChat');

  return {
    cycles: checks.length,
    items: sumBy(checks, 'checked'),
    perCycleItems: checks.length ? Math.round(sumBy(checks, 'checked') / cycles) : 0,
    // Подробные запросы за цикл могут превысить лимит: у площадок отдельный резерв
    // из того же DETAIL_BUDGET, а часть трат идёт без ограничения (известные события).
    budget: {
      limit: DETAIL_BUDGET,
      venueReserve: VENUE_BUDGET_RESERVE,
      venueLimit: DETAIL_BUDGET - VENUE_BUDGET_RESERVE,
    },
    detail: {
      limit: DETAIL_BUDGET,
      spentAvg: Math.round(detailSpent / cycles),
      // Средняя доля потраченного бюджета за цикл (0–100%).
      pct: Math.round((detailSpent / cycles / DETAIL_BUDGET) * 100),
      deniedCycles: checks.filter((c) => tsNum(c.detailDenied) > 0).length,
      denied: detailDenied,
    },
    city: {
      limit: MAX_CITY_PROBES,
      total: cityProbes,
      checks: cityChecks,
      // Среднее число городов на одну проверку события — главный показатель
      // «все города» (сколько городов реально опрашивается за раз).
      perCheck: cityChecks ? Math.round((cityProbes / cityChecks) * 10) / 10 : 0,
      max: cityProbesMax,
      avg: Math.round(cityProbes / cycles),
      // Раньше здесь стояло `cityProbes >= MAX_CITY_PROBES` по сумме за цикл —
      // такое условие выполнялось в каждом цикле, где было больше 10 проверок,
      // и «лимит достигнут» ничего не значило. Теперь — предел на одну позицию.
      saturated: checks.filter((c) => tsNum(c.cityProbesMax) >= MAX_CITY_PROBES).length,
    },
    venues: {
      perQuery: VENUE_QUEUE_PER_CYCLE,
      eventsLimit: MAX_VENUE_EVENTS,
      tried: venuesTried,
      skipped: venuesSkipped,
      quotaHit,
      eventsTruncated,
      resultsTruncated,
      resultsTruncatedAfisha,
      resultsTruncatedLost,
      searchWindowRotated,
      searchWindowFull,
      // Очередь площадок.
      queued: venueQueued,
      crawled: venueCrawled,
      failed: venueFailed,
      early: venueEarly,
      deferred: venueDeferred,
      dropped: venueDropped,
      waitingMax: venueWaitingMax,
      // События площадок отфильтрованы по городу позиции-получателя.
      citySkipped: venueCitySkipped,
    },
    crawl: {
      budgetMs: VENUE_CRAWL_BUDGET_MS,
      runs: crawlRuns,
      avgMs: crawlRuns ? Math.round(crawlMs / crawlRuns) : 0,
      truncated: crawlTruncated,
      timeTruncated: crawlTimeTruncated,
      budgetTruncated: crawlBudgetTruncated,
      deferred: crawlDeferred,
      pct: crawlRuns ? Math.round((crawlMs / crawlRuns / VENUE_CRAWL_BUDGET_MS) * 100) : 0,
    },
    // Насколько эффективно расходуется бюджет: кэш поиска и осознанные пропуски.
    efficiency: {
      cacheHits,
      cacheMisses,
      cacheJoins,
      presaleSkipped,
      perChatDenied,
      hotDenied,
      cacheHitPct: (cacheHits + cacheMisses)
        ? Math.round((cacheHits / (cacheHits + cacheMisses)) * 100)
        : 0,
    },
    // Добор событий из базы: перечитано событий · уведомлений по ним.
    refill: { events: eventRefilled, notified: notifiedRefill },
    // Почему позиции не ходили в сеть (или ходили впустую).
    outcomes: {
      skippedFresh,
      noBudget,
      emptyResult,
      notOnSale,
      errorItems,
      blockedChat,
    },
    // Уведомления, отправленные без запроса к сайту.
    notifiedFree,
  };
}

// Значок «запаса»: доля утилизации бюджета → ok / tight / over.
function loadIcon(pct) {
  if (pct >= 100) return '🔴';
  if (pct >= 70) return '🟡';
  return '🟢';
}

// «1 раз» / «2 раза» / «5 раз».
function timesWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'раз';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'раза';
  return 'раз';
}

// «в 1 цикле» / «в 3 циклах» — без кривого «1 циклах».
function cyclesWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} цикле`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} циклах`;
  return `${n} циклах`;
}

// «1 позиция» / «3 позиции» / «5 позиций» — без «3 позиций проверяются».
function itemsWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'позиция';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'позиции';
  return 'позиций';
}

function diffLabel(n) {
  return n > 0 ? `+${n} за сутки` : 'новых за сутки нет';
}

// Блок «Здоровье»: те же цифры, но сразу с выводом и трендом к прошлым суткам.
// Формат таблицей: «Показатель · Значение · Оценка» — так видно с одного взгляда,
// что требует внимания, а что просто работает.
function formatHealth(h) {
  if (!h || !h.cycles) return [];
  const lines = ['', '🩺 <b>Здоровье</b>'];

  const row = (label, value, icon) => {
    lines.push(`• ${label} ${icon} — ${value}`);
  };

  // Ошибки: ноль — это норма, а не «нет данных». Но одно число не говорит
  // ЧЕГО падение: с 30.11 у позиций хранится failPhase, и если серия ещё не
  // сброшена успехом, подсказываем ведущую фазу (поиск / страница / Telegram).
  const failedTrend = h.prevFailed === null ? ''
    : h.failed === h.prevFailed ? ' (как вчера)'
      : h.failed < h.prevFailed ? ` (было ${h.prevFailed})`
        : ` (было ${h.prevFailed} — стало хуже)`;
  row('Ошибки позиций', `${h.failed} за сутки${failedTrend}`,
    h.failed === 0 ? '✅' : h.failed <= 3 ? '🟡' : '🔴');
  if (h.failTop && h.failed > 0) {
    lines.push(`   ℹ️ чаще всего на фазе <code>${escapeHtml(h.failTop.phase)}</code> (${h.failTop.count})`);
  }

  // Позиции, чей чат заблокировал бота: раньше они падали с 403 и выглядели как
  // «216 ошибок в сутки», хотя это просто недоставка. Показываем отдельной
  // строкой, чтобы цифра не маскировала настоящие сбои.
  if (h.blockedSkips) {
    lines.push(`   ℹ️ пропущено из-за блокировки бота: ${h.blockedSkips} позиций (уведомление некуда слать)`);
  }

  // Длительность: интервал запуска 5–10 мин, поэтому 60 с уже заметно.
  // Оцениваем по медиане; выбросы показываем отдельно, чтобы не пугать зря.
  const slowTail = h.slowCycles ? `, ${h.slowCycles} медленных` : '';
  row('Длительность цикла', `медиана ${(h.medianMs / 1000).toFixed(0)} с, макс ${(h.maxMs / 1000).toFixed(0)} с${slowTail}`,
    h.medianMs < 60000 ? '✅' : h.medianMs < 180000 ? '🟡' : '🔴');

  // Свежесть: цикл не должен отставать от собственного интервала. Возраст
  // считается до границы окна отчёта (см. healthSummary), поэтому «1055 мин»
  // больше не получается: отчёт за сутки и последний цикл этого же окна
  // отстоят на интервал цикла, а не на время от 15:25 до 09:00.
  //
  // Порог: отчёт уходит в 09:00, а прямо перед ним — ночной интервал cron
  // 30–60 мин (cron.js), поэтому разрыв до 60 мин тут нормален. Прежний порог
  // ✅ ≤ 15 мин делал строку почти всегда жёлтой (10–12.12: 22–47 мин).
  const age = h.lastAgeMin;
  const ageText = age === null ? 'нет данных'
    : age >= 0 ? `${age} мин до границы окна`
      : `${-age} мин после границы окна`;
  row('Последний цикл', ageText,
    age === null ? '🟡' : age < 0 ? '✅' : age <= 60 ? '✅' : age <= 120 ? '🟡' : '🔴');

  // Площадки: главный вопрос — «дошло ли дело до обхода». Считаем не «сколько
  // пропущено» (это счётчик троттлинга, он большой по определению: у каждой
  // площадки свой срок), а сколько площадок РЕАЛЬНО обошли и сколько из них
  // попали в очередь повторно. Именно это отличает «работает» от « стоит».
  // Тренд — по числу ОБХОДОВ, а не по `queryVenuesSkipped`: тот счётчик старого
  // троттлинга (теперь очередь откладывает по dueAt, и он почти всегда 0) выдавал
  // «как вчера» даже при 1277 → 1300 обходов (прод 22–23.12.2026).
  const crawlTrend = h.prevVenueTried === null || h.prevVenueTried === undefined ? ''
    : h.venueTried === h.prevVenueTried ? ' (как вчера)'
      : ` (было ${h.prevVenueTried})`;
  row('Обход площадок', `${h.venueTried} обходов${crawlTrend}`,
    h.venueTried > 0 ? '✅' : '🔴');

  // Обход: сколько занимает от лимита времени.
  row('Время обхода', `${h.crawlPct}% от лимита`,
    h.crawlTruncated ? '🟡' : h.crawlPct < 50 ? '✅' : '🟡');

  // Бюджет: ниже 80 % — есть запас, у потолка — нужно поднимать.
  row('Бюджет', `${h.budgetPct}% от DETAIL_BUDGET`,
    h.budgetPct < 80 ? '✅' : h.budgetPct < 100 ? '🟡' : '🔴');

  // Позиции, которые активны, но не проверяются. Отдельная строка, потому что
  // это НЕ видно ни в ошибках, ни в «без бюджета»: позиция просто не попадает
  // в проверяемую часть списка, а долг при этом остаётся нулевым.
  if (h.stuckItems && h.stuckItems.length) {
    const worst = h.stuckItems[0];
    const hours = worst.hours === null ? 'ни разу' : `${worst.hours} ч`;
    const verb = h.stuckItems.length === 1 ? 'не проверялась' : 'не проверялись';
    lines.push(`• Залипшие позиции 🟡 — ${h.stuckItems.length} ${itemsWord(h.stuckItems.length)} ${verb} > 24 ч (худшая: «${worst.title}», ${hours})`);
  }

  // Систематически отложенные позиции. Строка нужна ОБЯЗАТЕЛЬНО: раньше такие
  // позиции отчёт молча пропускал (stuckItems берёт только deferStreak = 0), и
  // «бот не реагировал» выяснялось из обращения пользователя, а не из отчёта.
  if (h.starvedItems) {
    const worst = h.starvedChats[0];
    const who = worst ? ` — хуже всех чат ${worst.chatId}: ${worst.starved} из ${worst.total} (долг до ${worst.maxDebt})` : '';
    const verb = h.starvedItems === 1 ? 'проверяется' : 'проверяются';
    lines.push(`• Отложенные по квоте 🟡 — ${h.starvedItems} ${itemsWord(h.starvedItems)} ${verb} с задержкой${who}`);
  }

  if (h.venueFailedNow) {
    // «Сейчас» — снимок последнего цикла; «максимум» — пик за сутки, если он
    // был выше; «попыток» — сумма событий за сутки (не пугает, но видно масштаб).
    const peak = h.venueFailedPeak > h.venueFailedNow ? `, максимум за сутки ${h.venueFailedPeak}` : '';
    const tries = h.venueFailed ? `, попыток за сутки ${h.venueFailed}` : '';
    lines.push(`   ⚠️ битых площадок сейчас: ${h.venueFailedNow}${peak}${tries} (отложены с backoff)`);
  } else if (h.venueFailed) {
    const peak = h.venueFailedPeak ? `, максимум за сутки ${h.venueFailedPeak}` : '';
    lines.push(`   ℹ️ сбоев площадок за сутки: ${h.venueFailed}${peak}, сейчас все восстановлены`);
  }
  if (h.venueRenamed) {
    lines.push(`   🔧 исправлено переименованных площадок: ${h.venueRenamed}`);
  }
  if (h.venueDropped) {
    lines.push(`   🧹 удалено мёртвых записей очереди площадок: ${h.venueDropped}`);
  }
  return lines;
}


export function formatReport(s) {
  const kind = (k) => (s.watch.byKind[k] || 0);
  const src = (k) => (s.watch.bySource[k] || 0);
  const evSrc = (k) => (s.events.onSaleBySource?.[k] || 0);
  const lastAt = s.checks.lastAt ? formatTimeMinsk(s.checks.lastAt) : '—';

  const lines = [];
  lines.push(`📊 <b>Статистика бота</b> — ${s.date}`);
  lines.push(`<i>за период ${s.period.label}</i>`);
  lines.push('');
  lines.push(`👥 <b>Пользователи</b>`);
  lines.push(`• Всего: <b>${s.users.total}</b> (${diffLabel(s.users.newToday)})`);
  lines.push(`• Активных: 24 ч — ${s.users.active24h}, 7 дней — ${s.users.active7d}`);
  lines.push('');
  lines.push(`👀 <b>Отслеживание</b>`);
  lines.push(`• Позиций: <b>${s.watch.total}</b> (${diffLabel(s.watch.newToday)})`);
  lines.push(`• По типу: ключевых слов ${kind('query')}, событий ${kind('event')}, площадок ${kind('venue')}`);
  lines.push(`• По источнику: все ${src('all')}, Афиша ${src('afisha')}, Ticketpro ${src('ticketpro')}, BezKassira ${src('bezkassira')}`);
  lines.push('');
  lines.push(`🎟 <b>События</b>`);
  lines.push(`• В базе: <b>${s.events.total}</b> (${diffLabel(s.events.newToday)})`);
  lines.push(`• В продаже сейчас: <b>${s.events.onSale}</b> (Афиша ${evSrc('afisha')}, Ticketpro ${evSrc('ticketpro')}, BezKassira ${evSrc('bezkassira')})`);
  lines.push('');
  lines.push(`🔔 <b>Уведомления</b>`);
  lines.push(`• За сутки: <b>${s.notif.today}</b> · за 7 суток: ${s.notif.d7} · всего: ${s.notif.total}`);
  lines.push('');
  lines.push(`⚙️ <b>Проверки</b>`);
  lines.push(`• Циклов за сутки: <b>${s.checks.today}</b>`);
  lines.push(`• Проверено позиций: ${s.checks.items} · уведомлений: ${s.checks.notified} · ошибок: ${s.checks.failed}`);
  lines.push(`• Последняя проверка: ${lastAt}`);
  lines.push(...formatHealth(s.checks.health));
  // `outcomes` + `perCycleItems` живут в budget, а счётчик исчерпания ОБЩЕГО
  // пула — в detail (`detailDenied`). Передаём его отдельно, чтобы ⚠️ о нехватке
  // бюджета опирался на реальный отказ пула, а не на число отложенных позиций.
  lines.push(...formatBudget(s.checks.budget, s.checks.budget?.detail));
  return lines.join('\n');
}

// Блок «Бюджеты опроса»: сколько из каждого лимита реально тратится и где запас.
// Показываем только то, что реально происходило за сутки (иначе шум в отчёте).
function formatBudget(b, detail) {
  const lines = ['', `📈 <b>Бюджеты опроса</b>`];
  if (!b || !b.cycles) {
    lines.push('• Данных пока нет (учёт начал собираться с этого релиза)');
    return lines;
  }
  lines.push(`• Позиций за цикл: в среднем ${b.perCycleItems}`);

  // DETAIL_BUDGET — главный лимит: он «общий» на все детальные запросы, но часть
  // его зарезервирована под площадки (VENUE_BUDGET_RESERVE).
  // `detail` — блок detail из снимка диагностики (счётчик исчерпания ОБЩЕГО
  // пула). Без него ниже нельзя отличить плановую задержку по квоте чата от
  // реальной нехватки бюджета.
  const d = b.detail || detail || {};
  const denied = d.deniedCycles
    ? `, отказ в ${cyclesWord(d.deniedCycles)} (${d.denied} отложено)`
    : ', отказов не было';
  const split = b.budget
    ? ` (обычные ${b.budget.venueLimit} + площадки ${b.budget.venueReserve})`
    : '';
  lines.push(`• DETAIL_BUDGET ${loadIcon(d.pct)} ${d.spentAvg}/${d.limit} за цикл (${d.pct}%)${split}${denied}`);

  if (b.city.total || b.city.checks) {
    const perCheck = b.city.perCheck
      ? `, ${b.city.perCheck} города на проверку`
      : '';
    const sat = b.city.saturated
      ? `, предел на проверку (${b.city.limit}) достигнут в ${cyclesWord(b.city.saturated)}`
      : '';
    lines.push(`• Города: ${b.city.total} запросов за сутки${perCheck} (макс. ${b.city.max || 0} на проверку${sat})`);
  }

  const v = b.venues;
  if (v && (v.tried || v.skipped || v.queued || v.crawled)) {
    // Раньше здесь была строка «пропущено по троттлингу N» — она описывала баг,
    // а не работу: площадка, до которой не дошли, терялась до следующего цикла.
    // Теперь площадки не теряются, а ждут в очереди с dueAt, поэтому показываем
    // очередь: сколько поставлено, сколько реально обошли и сколько ждёт.
    const parts = [`обошли ${v.crawled || v.tried}`];
    if (v.early) parts.push(`заранее ${v.early}`);
    if (v.queued) parts.push(`новых в очередь ${v.queued}`);
    if (v.waitingMax) parts.push(`ждут обхода до ${v.waitingMax}`);
    if (v.deferred) parts.push(`отложено по бюджету ${v.deferred}`);
    if (v.failed) parts.push(`битых ${v.failed} (с backoff)`);
    lines.push(`• Площадки: ${parts.join(' · ')}`);
  }
  if (v.eventsTruncated) {
    lines.push(`   ⚠️ MAX_VENUE_EVENTS (${v.eventsLimit}) упирался ${v.eventsTruncated} ${timesWord(v.eventsTruncated)} — часть событий площадок не проверялась`);
  }
  if (v.resultsTruncated) {
    // Обрезание окна выдачи — больше НЕ потеря: окно сдвигается от цикла к
    // циклу (rotationWindow в lib/search-cache.js), и за ceil(len/10) циклов
    // проверяется вся выдача. Пока ротация не пришла на старых строках
    // check_log (searchWindowRotated = 0), показываем прежнее предупреждение.
    const rotated = (v.searchWindowRotated || 0) > 0;
    if (rotated) {
      lines.push(`• Окно поиска ${v.resultsTruncated} раз упиралось в MAX_RESULTS_PER_QUERY (10) — окно ротируется, вся выдача обходится за несколько циклов · выдачу прошли целиком: ${v.searchWindowFull || 0}`);
    } else if (v.resultsTruncatedLost) {
      lines.push(`   ⚠️ поиск отдал больше MAX_RESULTS_PER_QUERY (10) — хвост потерян ${v.resultsTruncatedLost} ${timesWord(v.resultsTruncatedLost)} (Ticketpro/BezKassira, проверялись не все результаты)`);
    }
    if (!rotated && v.resultsTruncatedAfisha) {
      lines.push(`   ℹ️ Афиша отдала больше MAX_RESULTS_PER_QUERY (10) ${v.resultsTruncatedAfisha} ${timesWord(v.resultsTruncatedAfisha)} — площадки из хвоста обходятся через очередь`);
    }
    if (!rotated && !v.resultsTruncatedLost && !v.resultsTruncatedAfisha) {
      // Старые строки check_log: разрез ещё не писался, есть только общая сумма.
      lines.push(`   ℹ️ поиск отдал больше MAX_RESULTS_PER_QUERY (10) результатов (${v.resultsTruncated} ${timesWord(v.resultsTruncated)}) — часть хвоста не проверялась`);
    }
  }

  if (b.crawl.runs) {
    // Причины прерывания раздельные: раньше «по времени» писалось и тогда, когда
    // обход вообще не начинался (кончился DETAIL_BUDGET) — отсюда было «0 мс и
    // прерван по времени 72 раза». Теперь показываем только реальное время, а
    // мгновенные прерывания по бюджету обходим отдельной строкой ниже.
    const icon = b.crawl.timeTruncated ? loadIcon(b.crawl.pct) : '🟢';
    const tr = b.crawl.timeTruncated
      ? `, по времени прерван ${b.crawl.timeTruncated} ${timesWord(b.crawl.timeTruncated)}`
      : ', по времени не прерывался';
    lines.push(`• Обход площадок ${icon} ${b.crawl.avgMs}/${b.crawl.budgetMs} мс (${b.crawl.pct}%)${tr}`);
    if (b.crawl.budgetTruncated) {
      const tail = b.crawl.deferred ? ` (${b.crawl.deferred} отложено)` : '';
      lines.push(`   ⚠️ обход прерван из-за бюджета ${b.crawl.budgetTruncated} ${timesWord(b.crawl.budgetTruncated)}${tail} — часть площадок не проверена`);
    }
  }

  // Эффективность: кэш поиска + осознанные пропуски. Показываем только когда
  // есть данные — старые строки check_log по этим колонкам дают 0.
  const eff = b.efficiency;
  if (eff && (eff.cacheHits || eff.cacheMisses)) {
    const joined = eff.cacheJoins ? `, присоединились к запросу ${eff.cacheJoins}` : '';
    lines.push(`• Кэш поиска ${loadIcon(100 - eff.cacheHitPct)} ${eff.cacheHits} попаданий / ${eff.cacheMisses} промахов (${eff.cacheHitPct}% — сэкономленные запросы)${joined}`);
  }
  // Уведомления без запроса к сайту: событие уже было в базе и в продаже.
  if (b.notifiedFree) {
    lines.push(`• Уведомлений без запроса к сайту: ${b.notifiedFree} (событие уже в базе)`);
  }
  // Уведомления добором (перечитывание событий из базы): в check_log.notified не
  // входят, поэтому без строки «уведомлений: 50» и «За сутки: 103» расходятся.
  if (b.refill && (b.refill.events || b.refill.notified)) {
    lines.push(`• Добор событий из базы: перечитано ${b.refill.events} · уведомлений ${b.refill.notified}`);
  }
  // Дальние предпродажные события (старт > RECHECK_PRESALE_HORIZON_DAYS, не в
  // продаже) перечитываются раз в сутки — это плановая работа. Прежняя подпись
  // «не перечитывались» врала: needsRecheck как раз возвращал true, а счётчик
  // вдобавок считал одно событие каждый цикл в скане refill.
  if (eff && eff.presaleSkipped) {
    lines.push(`• Дальние предпродажные (не в продаже, старт > ${RECHECK_PRESALE_HORIZON_DAYS} дн.): плановых перечитываний за сутки — ${eff.presaleSkipped} (раз в сутки)`);
  }
  if (eff && eff.perChatDenied) {
    lines.push(`• Отказы по лимиту на пользователя: ${eff.perChatDenied} (равномерная раздача бюджета)`);
  }
  if (eff && eff.hotDenied) {
    lines.push(`• Отказы горячим позициям: ${eff.hotDenied} (исчерпан горячий кошелёк, позиция ждёт следующий цикл)`);
  }

  // Исходы позиций: почему не было запроса и сколько запросов было впустую.
  const o = b.outcomes;
  if (o && (o.skippedFresh || o.noBudget || o.emptyResult || o.notOnSale || o.errorItems || o.blockedChat)) {
    const parts = [];
    if (o.skippedFresh) parts.push(`свежие ${o.skippedFresh}`);
    if (o.noBudget) {
      // Среднее отложенных за цикл — понятнее суточной суммы и без «магии».
      const perCycle = b.cycles ? Math.round((o.noBudget / b.cycles) * 10) / 10 : o.noBudget;
      parts.push(`без бюджета ${o.noBudget} (${perCycle}/цикл)`);
    }
    if (o.notOnSale) parts.push(`не в продаже ${o.notOnSale}`);
    if (o.emptyResult) parts.push(`пустой ответ ${o.emptyResult}`);
    if (o.blockedChat) parts.push(`бот заблокирован ${o.blockedChat}`);
    if (o.errorItems) parts.push(`ошибки ${o.errorItems}`);
    lines.push(`• Исходы позиций: ${parts.join(' · ')}`);
    // Сравнивать суточную СУММУ откладываний с числом позиций ЗА ЦИКЛ нельзя: при
    // 129 циклах 277 откладываний — это ~2 за цикл, то есть норма, а не «бюджета
    // не хватает». Прежние проверки (`o.noBudget > b.perCycleItems` и
    // `o.noBudget > b.cycles`) срабатывали почти всегда и гнали в AI-разбор
    // ложный совет «поднять DETAIL_BUDGET». Настоящий признак нехватки —
    // исчерпание ОБЩЕГО пула (detailDenied → d.deniedCycles), а не отказы по
    // квоте конкретного чата: отказ чату — плановая задержка, он вернётся долгом
    // (deferStreak) на следующем цикле; общий пул же кончился — значит потолка
    // реально не хватает. Поэтому ⚠️ только когда общий пул отказывал.
    if (o.noBudget && d.deniedCycles > 0) {
      lines.push('   ⚠️ общий пул DETAIL_BUDGET исчерпывался — бюджета не хватает');
    }
  }
  return lines;
}

export async function sendStatsReport(chatId = STATS_CHAT_ID) {
  const stats = await collectStats();
  await api.sendMessage({
    chat_id: chatId,
    text: formatReport(stats) + '\n\n#разбор_ии',
    parse_mode: 'HTML',
  });
}

/**
 * Компактный диагностический снимок для AI-разбора (см. lib/ai-report.js).
 *
 * Отдаём НЕ готовый текст отчёта, а структуру: модель лучше работает с числами,
 * когда рядом подписано, что это, и когда есть база для сравнения. Плюс то, чего
 * в отчёте нет: тренд за неделю и конкретные «где болит» (битые площадки,
 * позиции без проверки).
 *
 * Возвращает простой объект — его и сериализуем в JSON для промпта.
 */
export async function collectDiagnostics(now = Date.now()) {
  const nowSec = Math.floor(now / 1000);
  const periodEnd = reportPeriodEndSec(now);
  const periodStart = periodEnd - 86400;

  const allChecks = await db.select().from(checkLog).all();
  const allWatch = await db.select().from(watchItems).all();
  const allEvents = await db.select().from(events).all();
  const allNotifs = await db.select().from(notifications).all();

  // Тренд: по одному «срезу» на сутки назад (AI_TREND_DAYS дней, включая сегодня).
  const trend = [];
  for (let d = 0; d < AI_TREND_DAYS; d++) {
    const end = periodEnd - d * 86400;
    const start = end - 86400;
    const day = allChecks.filter((c) => tsNum(c.startedAt) >= start && tsNum(c.startedAt) < end);
    if (!day.length) continue;
    const durations = day.map((c) => tsNum(c.durationMs)).filter((v) => v > 0).sort((a, b) => a - b);
    trend.push({
      date: new Date(end * 1000).toISOString().slice(0, 10),
      cycles: day.length,
      failed: sumBy(day, 'failed'),
      spentAvg: Math.round(sumBy(day, 'detailSpent') / day.length),
      budgetPct: Math.round((sumBy(day, 'detailSpent') / day.length / DETAIL_BUDGET) * 100),
      medianMs: durations.length ? durations[Math.floor(durations.length / 2)] : 0,
      venuesCrawled: sumBy(day, 'queryVenuesTried'),
      venuesDeferred: sumBy(day, 'venueQueueDeferred'),
      venuesFailed: sumBy(day, 'venueQueueFailed'),
      venuesRenamed: sumBy(day, 'venueQueueRenamed'),
      venuesDropped: sumBy(day, 'venueQueueDropped'),
      cacheHitPct: (() => {
        const h = sumBy(day, 'searchCacheHits');
        const m = sumBy(day, 'searchCacheMisses');
        return h + m ? Math.round((h / (h + m)) * 100) : 0;
      })(),
      notified: allNotifs.filter((n) => tsNum(n.sentAt) >= start && tsNum(n.sentAt) < end).length,
      noBudget: sumBy(day, 'noBudget'),
      // Отказы бюджета: без них модель не видела динамику и писала «отказов
      // нет» (см. комментарий в today ниже).
      detailDenied: sumBy(day, 'detailDenied'),
      perChatDenied: sumBy(day, 'perChatDenied'),
      hotDenied: sumBy(day, 'hotDenied'),
      presaleSkipped: sumBy(day, 'presaleSkipped'),
      blockedChat: sumBy(day, 'blockedChat'),
    });
  }

  // Проблемные площадки — конкретика, а не только число.
  const queue = await db.select().from(venueQueue).all();
  const failingVenues = [...new Set(queue.filter((r) => r.failing).map((r) => r.url))]
    .slice(0, 10)
    .map((url) => {
      const rows = queue.filter((r) => r.url === url);
      return { url, rows: rows.length, dueInMin: Math.round((Math.min(...rows.map((r) => r.dueAt)) - nowSec) / 60) };
    });
  const waitingVenues = queue.filter((r) => r.dueAt <= nowSec).length;
  // Сколько чатов заблокировали бота (см. lib/delivery.js). Их позиции не
  // проверяются, поэтому «14 позиций, но мало уведомлений» часто объясняется
  // именно этим, а не поломкой чекера.
  const diagUsers = await db.select().from(users).all();
  // Заблокированные чаты — это НЕ забытые подписки, а отсутствие адресата.
  // Без этого фильтра их позиции каждый день попадали в staleItems как
  // «мёртвые» (в проде так набегало 405 «пропущенных» позиций), и AI-разбор
  // давал совет «подними приоритет» там, где нужен разблокированный чат.
  // Та же логика уже есть в healthSummary — держим их согласованными.
  const blockedChatIds = new Set(diagUsers.filter((u) => u.blockedAt).map((u) => u.chatId));

  // Позиции, которые давно не проверялись (потенциально «мёртвые» подписки).
  // Долг (deferStreak) здесь — это НЕ залипание, а известная нехватка бюджета:
  // такие позиции проверятся, просто позже, поэтому в «проблемы» не идут.
  //
  // defer_reason = 'free' — тот же случай с другой стороны: позиция ПРОВЕРЕНА,
  // но единицу бюджета не тратила, потому что событие уже прочитано в этом
  // цикле (дедуп checkedThisCycle). last_checked_at у неё намеренно не двигается
  // (выдумывать отметку нельзя), поэтому по возрасту она выглядит «залипшей»,
  // хотя данные свежие. Замер 06.12.2026: 12 таких позиций — все были реально
  // живыми, но отчёт показывал их как проблему. С 18.12.2026 resetWatchItemDebt
  // действительно пишет 'free' (до этого — NULL и фильтр не работал).
  //
  // checkedAgoHours — В ЧАСАХ (не минутах!): модель раньше читала «115–156
  // минут» вместо 5–6 суток.
  const staleItems = allWatch
    .filter((w) => w.active && !blockedChatIds.has(w.chatId))
    .filter((w) => (Number(w.deferStreak) || 0) === 0)
    .filter((w) => (w.deferReason || '') !== 'free')
    .map((w) => ({ id: w.id, kind: w.kind, query: w.query, deferStreak: Number(w.deferStreak) || 0, checkedAgoHours: w.lastCheckedAt ? Math.round((nowSec - tsNum(w.lastCheckedAt)) / 3600) : null }))
    .filter((w) => w.checkedAgoHours === null || w.checkedAgoHours > 24)
    .slice(0, 10);

  // СИСТЕМАТИЧЕСКИ ОТЛОЖЕННЫЕ позиции — то, что прежний staleItems выбрасывал.
  //
  // Проблема, которую это закрывает (прод 03.12.2026): у одного чата 27 из 31
  // позиции висели с растущим долгом, фактический интервал проверки — часы
  // вместо 5–10 минут. В отчёте этого не было ВООБЩЕ: staleItems фильтрует
  // `deferStreak === 0` («известная нехватка бюджета, а не залипание»), а
  // noBudget/perChatDenied выглядят как нормальная статистика. Итог — «билеты
  // были, бот не реагировал» и ни одной зацепки в отчёте или у AI-разбора.
  //
  // Теперь долг виден как отдельный блок problems.starved (и агрегат по чатам),
  // а высокий долг ещё и поднимает алерт в cron (lib/starve-watchdog.js).
  const starvedThreshold = 3;
  const starvedItems = allWatch
    .filter((w) => w.active && !blockedChatIds.has(w.chatId))
    // 'free' — долг ложный (см. STARVED_DEBT выше): данные были свежими и
    // запроса к сайту не требовалось. Такой долг снимается в чекере сам.
    .filter((w) => w.deferReason !== 'free')
    .filter((w) => (Number(w.deferStreak) || 0) >= starvedThreshold)
    .sort((a, b) => (Number(b.deferStreak) || 0) - (Number(a.deferStreak) || 0))
    .slice(0, 15)
    .map((w) => ({
      id: w.id,
      kind: w.kind,
      chatId: w.chatId,
      query: w.query,
      deferStreak: Number(w.deferStreak) || 0,
      checkedAgoHours: w.lastCheckedAt ? Math.round((nowSec - tsNum(w.lastCheckedAt)) / 3600) : null,
    }));
  // Агрегат по чатам — «сколько подписок стоит в долге» одним числом.
  const starvedByChat = (() => {
    const m = new Map();
    for (const w of allWatch) {
      if (!w.active || blockedChatIds.has(w.chatId)) continue;
      if (w.deferReason === 'free') continue;
      const debt = Number(w.deferStreak) || 0;
      if (debt < starvedThreshold) continue;
      const cur = m.get(String(w.chatId)) || { chatId: String(w.chatId), starved: 0, total: 0, maxDebt: 0 };
      m.set(String(w.chatId), cur);
    }
    // total считаем по всем активным позициям чата, а не только по «голодным».
    const totals = new Map();
    for (const w of allWatch) {
      if (!w.active) continue;
      totals.set(String(w.chatId), (totals.get(String(w.chatId)) || 0) + 1);
    }
    for (const w of allWatch) {
      if (!w.active || blockedChatIds.has(w.chatId)) continue;
      if (w.deferReason === 'free') continue;
      const debt = Number(w.deferStreak) || 0;
      if (debt < starvedThreshold) continue;
      const cur = m.get(String(w.chatId));
      cur.starved += 1;
      cur.total = totals.get(String(w.chatId)) || cur.total;
      cur.maxDebt = Math.max(cur.maxDebt, debt);
    }
    return [...m.values()].sort((a, b) => (b.starved / Math.max(1, b.total)) - (a.starved / Math.max(1, a.total)));
  })();

  // Позиции с серией падений: они повторяют один и тот же сбой каждый цикл.
  // Именно они дают всплеск failed, и по одному числу ошибок это не увидеть
  // (14 сломанных позиций одного чата = 115 ошибок в сутки при рабочем боте).
  // checkedAgoHours обязателен: failStreak — снимок на момент ПОСЛЕДНЕЙ проверки,
  // и без возраста модель читала «71 падение подряд» у позиции, которую сутки
  // не трогали, как «падает прямо сейчас» и советовала чинить рабочий адрес.
  const failingItems = allWatch
    .filter((w) => w.active && (Number(w.failStreak) || 0) >= 3)
    .map((w) => ({
      id: w.id,
      kind: w.kind,
      chatId: w.chatId,
      title: w.title || w.query || '',
      failStreak: Number(w.failStreak) || 0,
      checkedAgoHours: w.lastCheckedAt ? Math.round((nowSec - tsNum(w.lastCheckedAt)) / 3600) : null,
      url: w.eventUrl || null,
    }))
    .slice(0, 10);

  // РАЗЛОЖЕНИЕ ОШИБОК — прямой ответ на «19 ошибок за сутки, а причину не видно».
  //
  // Раньше единственным следом ошибки была строка `console.warn` (item.failed),
  // а в отчёт уходило число `failed`. failingItems его не раскрывал: failStreak
  // сбрасывается первым успехом, поэтому сбои по РАЗНЫМ позициям давали пустой
  // список и вывод «разовые таймауты» — без единой зацепки.
  // Теперь у каждой упавшей позиции есть phase/error/count (lib/watch.js:
  // bumpWatchItemFailures). Здесь сводим: по фазам (поиск / страница / Telegram)
  // и по текстам (топ-5), плюс сами позиции. trailingItems — где падений было
  // меньше 3 (failStreak не дорос), но failCount > 0: именно они и давали
  // «19 ошибок при пустом failingItems».
  const failedRows = allWatch.filter((w) => w.active && (Number(w.failCount) || 0) > 0);
  const byPhase = new Map();
  const byError = new Map();
  for (const w of failedRows) {
    const n = Number(w.failCount) || 0;
    const phase = w.failPhase || 'unknown';
    byPhase.set(phase, (byPhase.get(phase) || 0) + n);
    const err = String(w.failError || '').slice(0, 120);
    if (err) {
      const key = `${phase} | ${err}`;
      byError.set(key, (byError.get(key) || 0) + n);
    }
  }
  const top = (map, limit) => [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k, n]) => ({ key: k, count: n }));

  const activeWatch = allWatch.filter((w) => w.active);
  const onSale = allEvents.filter((e) => e.onSale);
  const today = allChecks.filter((c) => tsNum(c.startedAt) >= periodStart && tsNum(c.startedAt) < periodEnd);

  // Ошибки ЗА ОКНО ОТЧЁТА по сэмплам из check_log.error_samples: разовые
  // падения (одна ошибка → успех сбросил failCount в watch_items) в byPhase/
  // byError выше не попадают — оттуда «6 ошибок за сутки» выглядели как
  // «разовые таймауты» без единой зацепки. Здесь — что реально упало.
  const dayErrorPhase = new Map();
  const dayErrorText = new Map();
  for (const c of today) {
    if (!c.errorSamples) continue;
    let arr = [];
    try { arr = JSON.parse(c.errorSamples); } catch { arr = []; }
    if (!Array.isArray(arr)) continue;
    for (const s of arr) {
      const n = Math.max(1, Number(s && s.count) || 1);
      const phase = String((s && s.phase) || 'unknown');
      const err = String((s && s.error) || '').slice(0, 160);
      dayErrorPhase.set(phase, (dayErrorPhase.get(phase) || 0) + n);
      if (err) {
        const key = `${phase} | ${err}`;
        dayErrorText.set(key, (dayErrorText.get(key) || 0) + n);
      }
    }
  }

  const errorBreakdown = {
    // Сумма падений, которые ещё «в серии» (не сброшены успехом). Может быть
    // больше today.failed: серия могла начаться вчера.
    items: failedRows.length,
    byPhase: top(byPhase, 6),
    byError: top(byError, 5),
    // Ошибки за окно отчёта (переживают сброс failCount успехом; см. выше).
    todayByPhase: top(dayErrorPhase, 6),
    todayByError: top(dayErrorText, 5),
    // Позиции: по убыванию частоты. Без текста ключа заглушки — только id/kind/url.
    list: failedRows
      .sort((a, b) => (Number(b.failCount) || 0) - (Number(a.failCount) || 0))
      .slice(0, 10)
      .map((w) => ({
        id: w.id,
        kind: w.kind,
        title: w.title || w.query || '',
        url: w.eventUrl || null,
        phase: w.failPhase || null,
        error: w.failError || null,
        count: Number(w.failCount) || 0,
        failStreak: Number(w.failStreak) || 0,
        ago: w.failAt ? Math.round((nowSec - tsNum(w.failAt)) / 60) : null,
        checkedAgoHours: w.lastCheckedAt ? Math.round((nowSec - tsNum(w.lastCheckedAt)) / 3600) : null,
      })),
  };
  const stale = onSale.filter((e) => {
    const s = tsNum(e.startsAt);
    return s > 0 && s < nowSec - PAST_EVENT_GRACE_SEC;
  });

  return {
    generatedAt: new Date(now).toISOString(),
    limits: {
      detailBudget: DETAIL_BUDGET,
      venueReserve: VENUE_BUDGET_RESERVE,
      venueQueuePerCycle: VENUE_QUEUE_PER_CYCLE,
      crawlBudgetMs: VENUE_CRAWL_BUDGET_MS,
    },
    today: {
      cycles: today.length,
      failed: sumBy(today, 'failed'),
      itemsChecked: sumBy(today, 'checked'),
      notified: allNotifs.filter((n) => tsNum(n.sentAt) >= periodStart && tsNum(n.sentAt) < periodEnd).length,
      budgetPct: today.length ? Math.round((sumBy(today, 'detailSpent') / today.length / DETAIL_BUDGET) * 100) : 0,
      // Отказы бюджета ЗА ОКНО. Промпт AI-разбора (lib/ai-report.js) требует
      // сверяться с ними перед советом про квоты — а в снимке их не было:
      // 22.12.2026 модель написала «perChatDenied/hotDenied пустые → ложный
      // долг, чинится сбросом», хотя в отчёте было 1842 отказа по лимиту чата.
      //   detailDenied  — кончился ОБЩИЙ пул DETAIL_BUDGET (потолок реально мал);
      //   perChatDenied — исчерпана КВОТА конкретного чата (большой список);
      //   hotDenied     — исчерпан кошелёк горячих позиций;
      //   noBudget      — сколько позиций отложено «без бюджета» (сумма за сутки);
      //   deferBypassed — сколько раз долг снят как ложный ('free', данных свежие).
      detailDenied: sumBy(today, 'detailDenied'),
      perChatDenied: sumBy(today, 'perChatDenied'),
      hotDenied: sumBy(today, 'hotDenied'),
      noBudget: sumBy(today, 'noBudget'),
      deferBypassed: sumBy(today, 'deferBypassed'),
      // Позиции, пропущенные потому, что чат заблокировал бота, — БЕЗ обращения
      // к БД по чатам: сумма счётчика за цикл. Именно это, а не errorItems,
      // объясняет «много ошибок при стабильно работающем боте».
      blockedChat: sumBy(today, 'blockedChat'),
    },
    users: { total: diagUsers.length, blocked: diagUsers.filter((u) => u.blockedAt).length },
    watch: {
      total: activeWatch.length,
      byKind: countBy(activeWatch, 'kind'),
    },
    events: {
      total: allEvents.length,
      onSale: onSale.length,
      staleOnSale: stale.length,
      neverChecked: allEvents.filter((e) => !e.lastCheckedAt).length,
    },
    venues: {
      queued: queue.length,
      // failing — это СТРОКИ (по строке на пару «позиция, площадка»), а failingUrls —
      // реально битые АДРЕСА. Разница важна: две строки одного драмтеатра от двух
      // пользователей дадут failing=2 при failingUrls=1, и это не баг дедупликации.
      failing: queue.filter((r) => r.failing).length,
      failingUrls: new Set(queue.filter((r) => r.failing).map((r) => r.url)).size,
      waiting: waitingVenues,
      failingList: failingVenues,
      dropped: sumBy(today, 'venueQueueDropped'),
    },
    problems: { staleItems, starvedItems, starvedByChat, failingItems, errorBreakdown },
    trend,
  };
}

// Отправка с защитой от дублей: один отчёт в день (по Минску), ключ в meta.
const LAST_STATS_KEY = 'lastStatsDay';

export async function sendDailyStats() {
  const todayKey = minskDateKey();
  const row = await db.select().from(meta).where(eq(meta.key, LAST_STATS_KEY)).get();
  if (row && row.value === todayKey) return { skipped: true };

  await sendStatsReport(STATS_CHAT_ID);

  // Отметка дня ставится ДО AI-разбора: разбор — необязательное дополнение,
  // его сбой не должен приводить к повторной отправке базового отчёта.
  await db
    .insert(meta)
    .values({ key: LAST_STATS_KEY, value: todayKey })
    .onConflictDoUpdate({ target: meta.key, set: { value: todayKey } })
    .run();

  const ai = await sendAiReport(STATS_CHAT_ID);
  return { sent: true, ...ai };
}

/**
 * Дополнительное сообщение с AI-разбором статистики.
 *
 * Отдельное сообщение, а не часть основного отчёта: если модель недоступна
 * или отвечает мусором, обычная статистика всё равно доходит. Ни при каких
 * условиях эта функция не бросает исключение наружу.
 */
export async function sendAiReport(chatId = STATS_CHAT_ID) {
  if (!aiReportEnabled()) return { ai: false };
  try {
    const diagnostics = await collectDiagnostics();
    const text = await requestAiReport(diagnostics);
    if (!text) return { ai: false };
    // Без parse_mode: разбор — вольный текст модели, HTML-экранировать его
    // целиком проще, чем отлаживать сломанную разметку в отчёте.
    await api.sendMessage({
      chat_id: chatId,
      text: `🤖 <b>Разбор</b>\n\n${escapeHtml(text)}\n\n#разбор_ии`,
      parse_mode: 'HTML',
    });
    return { ai: true };
  } catch (err) {
    console.warn(`[stats] AI-разбор не отправлен: ${err?.message || err}`);
    return { ai: false };
  }
}
