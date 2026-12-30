// Цикл проверки: поиск отслеживаемых позиций в источниках, апсерт событий,
// уведомления о появлении билетов.
import db from '../db.js';
import { api } from '../api.js';
import { events, notifications, checkLog, meta, mutedEvents, watchItems } from '../schema.js';
import { eq, and, sql, asc, inArray } from '../db.js';
import { PAST_EVENT_GRACE_SEC, CHECK_INTERVAL_MIN, DETAIL_BUDGET, VENUE_BUDGET_RESERVE, MAX_VENUE_EVENTS, VENUE_CRAWL_BUDGET_MS, VENUE_CRAWL_CONCURRENCY, DETAIL_BUDGET_MIN_PER_CHAT, DETAIL_BUDGET_MAX_PER_CHAT, RECHECK_PRESALE_HORIZON_DAYS, URGENCY_WINDOW_DAYS, URGENCY_BONUS_MAX, VENUE_QUEUE_PER_CYCLE, VENUE_QUEUE_HOT_DAYS, VENUE_QUEUE_HOT_SECONDS, VENUE_QUEUE_SOON_SECONDS, VENUE_QUEUE_PRESALE_SECONDS, VENUE_QUERY_RECHECK_MS, VENUE_RETRY_DEFERRED_SEC, VENUE_CITY_CACHE_MS, CHECK_LOG_PHASES, CHECK_CONCURRENCY, REFILL_EVENTS_PER_CYCLE, REFILL_SCAN_LIMIT, VENUE_404_DROP_AFTER } from './config.js';
import { activeWatchItems, healthyActiveWatchItems, updateWatchItemLocation, markWatchItemChecked, bumpWatchItemDefer, resetWatchItemDebt, bumpWatchItemFailures, freshEventUids, clearStaleFailStreaks, clearBlockedChatDebt, sweepMutedEventsDaily, sweepOrphanNotifications, sweepEventsDaily, deactivatePastEventItems, keyParts } from './watch.js';
import { cachedSearch, resetSearchCacheStats, snapshotSearchCacheStats, rotationWindow, resetRotationStats, snapshotRotationStats } from './search-cache.js';
import { enqueueVenue, dueVenues, dueVenueCount, upcomingVenues, rescheduleVenue, failVenueGroup, pruneVenueQueue, renameVenue, failingVenueCount, dropSupersededVenues } from './venue-queue.js';
import { searchAfisha as searchAfishaLocal, filterAfishaSearchEvents, afishaTitlesMatch, fetchAfishaCityAvailability as fetchAfishaCityAvailabilityLocal, fetchAfishaVenue, fetchAfishaVenueEvents as fetchAfishaVenueEventsLocal, afishaVenueListingUrl, afishaWorkingEventUrl, afishaVenueSlugFromUrl, afishaVenueNotFound } from './sources/afisha.js';
import { searchTicketpro as searchTicketproLocal, fetchTicketproEventDetails as fetchTicketproEventDetailsLocal, fetchTicketproVenueEventLinks as fetchTicketproVenueEventLinksLocal } from './sources/ticketpro.js';
import { searchBezkassira as searchBezkassiraLocal, fetchBezkassiraEventDetails as fetchBezkassiraEventDetailsLocal, fetchBezkassiraOrganizerEventLinks as fetchBezkassiraOrganizerEventLinksLocal, isBezkassiraPaused } from './sources/bezkassira.js';
import { parserOrLocal } from './sources/remote.js';
import { afishaUidForCity, afishaCityFromUrl } from './normalize.js';
import { cityLabel, venueCityFromSlug, citySlugFrom, cityMatchesWatch } from './cities.js';
import { ticketCaption, ticketKeyboard, notificationKey } from './menus.js';
import { normText, matchesQueryTokens, translitRu } from './util.js';
import { strictTextMatches, eventSlug } from './match.js';
import { budgetTracker, record, resetBudgetStats, snapshotBudgetStats } from './budget.js';
import { cycleStart, cycleSummary, itemDone, itemFailed, skip as logSkip, logEnabled, muteHit, muteNearMiss, ts } from './checker-log.js';
import { isChatDeliverable, isBlockedError, markChatBlocked, markChatDeliverable, shouldProbeBlockedChat, resetBlockedCache } from './delivery.js';
import { getMeta, setMeta } from './meta-store.js';
import { showsFoundLine } from './config.js';

// ── Парсинг: локально или в DO Functions ───────────────────────────────────
//
// Обёртки ниже — единственное место, где решается «где парсить». Условие
// (`PARSER_URL_<SOURCE>`) смотрит lib/sources/remote.js; здесь только
// отображение «имя функции → action» и передача аргументов.
//
// Почему обёртки, а не правка 26 мест в файле: вызывающий код (checker)
// не должен знать про транспортировку. Если удалённый парсер не настроен,
// вызов идёт в локальный модуль байт-в-байт как раньше — нулевой риск.
//
// `onProbe` (счётчик городских проверок) в удалённом режиме не передаётся:
// это внутренняя метрика цикла, функция о ней не знает.

// Локальный поиск «афиши» без сверки (площадкам сверка событий не нужна) и
// сверка выдачи, которую делают чекер (ключевики) и удалённый парсер.
function searchAfisha(query) {
  return parserOrLocal('afisha', 'search', { query }, () => searchAfishaLocal(query));
}
function fetchAfishaCityAvailability(url, city, onProbe, preferredVenueId) {
  return parserOrLocal(
    'afisha',
    'availability',
    { url, city: city || '', venueId: preferredVenueId ? String(preferredVenueId) : '' },
    () => fetchAfishaCityAvailabilityLocal(url, city, onProbe, preferredVenueId),
  );
}
function fetchAfishaVenueEvents(url) {
  return parserOrLocal('afisha', 'venue', { url }, () => fetchAfishaVenueEventsLocal(url));
}
function searchTicketpro(query) {
  return parserOrLocal('ticketpro', 'search', { query }, () => searchTicketproLocal(query));
}
function fetchTicketproEventDetails(url) {
  return parserOrLocal('ticketpro', 'details', { url }, () => fetchTicketproEventDetailsLocal(url));
}
function fetchTicketproVenueEventLinks(url) {
  return parserOrLocal('ticketpro', 'venueLinks', { url }, () => fetchTicketproVenueEventLinksLocal(url));
}
function searchBezkassira(query) {
  return parserOrLocal('bezkassira', 'search', { query }, () => searchBezkassiraLocal(query));
}
function fetchBezkassiraEventDetails(url) {
  return parserOrLocal('bezkassira', 'details', { url }, () => fetchBezkassiraEventDetailsLocal(url));
}
function fetchBezkassiraOrganizerEventLinks(url) {
  return parserOrLocal('bezkassira', 'organizer', { url }, () => fetchBezkassiraOrganizerEventLinksLocal(url));
}

// Как часто перечитывать уже известное событие, когда билеты УЖЕ в продаже
// или их только ждут (секунды). Три уровня — по близости старта:
//   горячее (<= RECHECK_HOT_DAYS)      → RECHECK_HOT_SECONDS
//   ближнее (<= RECHECK_PRESALE_HORIZON_DAYS) → RECHECK_SECONDS
//   дальнее                             → RECHECK_PRESALE_SECONDS
// См. recheckInterval() ниже.
const RECHECK_HOT_DAYS = 7;
const RECHECK_HOT_SECONDS = 60 * 60;
const RECHECK_SECONDS = 3 * 60 * 60;
// Горизонт «горячей» позиции для отдельной квоты (см. isHotItem). Совпадает с
// RECHECK_HOT_DAYS намеренно: позиции, которые и так перечитываются каждый час,
// и должны получать бюджет первыми — это те же события.
const HOT_WINDOW_DAYS = RECHECK_HOT_DAYS;
// Доля и потолок «горячего» кошелька (см. isHotItem и runCheck).
// Треть обычного пула: 36 → 12 единиц на ближайшие события. Остальные 24 —
// далёким позициям, которых большинство. Потолок нужен, чтобы при росте
// DETAIL_BUDGET горячий кошелёк не перетянул на себя больше, чем полезно:
// ближайших событий у типичного пользователя единицы, а не десятки.
const HOT_BUDGET_SHARE = 1 / 3;
const HOT_BUDGET_MAX = 24;
// Сколько результатов поиска обрабатывать на один запрос.
const MAX_RESULTS_PER_QUERY = 10;
// Ключ одноразового сброса устаревшего наличия BezKassira (см. resetStaleBezkassiraOnSale).
const META_BEZ_ON_SALE_RESET = 'bezkassiraOnSaleResetAt';
// Ключ разовой починки прошедших событий (см. resetPastEventsOnSale).
const META_PAST_EVENTS_RESET = 'pastEventsResetAt';
// Ключ разовой нормализации городов событий (см. normalizeEventCities).
const META_CITY_NORMALIZED = 'eventCityNormalizedAt';
// Ключ разовой чистки легаси-uid «афиши» (см. dedupeLegacyAfishaUids).
const META_LEGACY_UID_DEDUPE = 'legacyAfishaUidDedupedAt';
// Ключ сдвига начала обхода списка позиций (см. nextRotationOffset).
const META_ROTATION_OFFSET = 'watchRotationOffset';
// На сколько позиций сдвигаем начало обхода за цикл.
const ROTATION_STEP = 5;

// Через сколько можно обходить площадку из очереди — по срочности её ближайшей
// постановки. Площадка, у которой есть событие «на этой неделе», опрашивается
// каждый час: билеты на такие даты появляются и уходят быстро. Далёкая площадка
// (все события через месяц) не изменится за сутки — её и проверяем раз в сутки.
//
// Раньше всех площадок касался один VENUE_QUERY_RECHECK_MS = 3 ч, и в проде это
// давало 1296 «пропущено по троттлингу» на 85 реальных обходов.
function venueIntervalMs(startTimes, now) {
  let soonest = Infinity;
  for (const ts of startTimes || []) {
    let n = ts instanceof Date ? ts.getTime() / 1000 : Number(ts);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (n < soonest) soonest = n;
  }
  if (!Number.isFinite(soonest)) return VENUE_QUEUE_PRESALE_SECONDS * 1000;
  const daysLeft = (soonest - now) / 86400;
  const sec = daysLeft <= VENUE_QUEUE_HOT_DAYS
    ? VENUE_QUEUE_HOT_SECONDS
    : daysLeft <= RECHECK_PRESALE_HORIZON_DAYS
      ? VENUE_QUEUE_SOON_SECONDS
      : VENUE_QUEUE_PRESALE_SECONDS;
  // Нижняя граница — VENUE_QUERY_RECHECK_MS: даже «горячую» площадку не дёргаем
  // чаще, чем позволяет вежливость к сайту.
  return Math.max(sec * 1000, VENUE_QUERY_RECHECK_MS);
}

// Сколько дней держать журнал циклов. Старше — удаляем: таблица растёт на одну
// строку за цикл и читается ЦЕЛИКОМ при сборе суточной статистики; за годы это
// лишняя память и время, а цифры старше месяца в отчётах не нужны.
const CHECK_LOG_KEEP_DAYS = 30;
const META_CHECK_LOG_PRUNE = 'checkLogPrunedAt';
const CHECK_LOG_PRUNE_INTERVAL_SEC = 24 * 60 * 60;

// Дневная обрезка check_log. Ошибку не бросает — вызывается из runCheck.
async function pruneCheckLog() {
  const now = Math.floor(Date.now() / 1000);
  const last = Number(await getMeta(META_CHECK_LOG_PRUNE)) || 0;
  if (last && now - last < CHECK_LOG_PRUNE_INTERVAL_SEC) return;
  const cutoff = now - CHECK_LOG_KEEP_DAYS * 86400;
  await db.delete(checkLog).where(sql`${checkLog.startedAt} < ${cutoff}`).run();
  await setMeta(META_CHECK_LOG_PRUNE, String(now));
}

// Сдвиг начала обхода списка позиций для текущего цикла (см. runCheck).
// Растём на ROTATION_STEP позиций за цикл и берём остаток от длины списка —
// значение служит ещё и seed для перемешивания порядка (rotateItems). Значение
// хранится в meta, чтобы перезапуск процесса не «прибивал» обход к первому элементу.
async function nextRotationOffset(len) {
  if (!len) return 0;
  const prev = Number(await getMeta(META_ROTATION_OFFSET)) || 0;
  const next = (prev + ROTATION_STEP) % len;
  try {
    await setMeta(META_ROTATION_OFFSET, String(next));
  } catch (e) {
    console.warn('rotation offset save failed:', e && e.message || e);
  }
  return next;
}

// Детерминированное перемешивание по seed: одна и та же seed даёт один и тот же
// порядок (это важно — порядок должен быть воспроизводим при отладке), но от
// цикла к циклу seed меняется, поэтому «начало очереди» каждый раз другое.
// mulberry32 — короткий и достаточно равномерный PRNG для такой задачи.
function rotateItems(items, seed) {
  if (!items || items.length < 2) return items ? items.slice() : [];
  const out = items.slice();
  let state = (Math.trunc(Number(seed) || 0) + 0x9e3779b9) >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

async function findByUid(source, uid) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.source, source), eq(events.uid, uid)))
    .get();
}

// Событие по ссылке страницы (позиции kind='event' хранят event_url). Нужно, чтобы
// не ходить на страницу, если данные и так свежие (см. needsRecheck).
async function findEventByUrl(url) {
  if (!url) return null;
  return db.select().from(events).where(eq(events.url, url)).get();
}

// Событие уже прошло? Прошедшее событие не может быть «в продаже» и «ожидается»:
// источники (особенно площадки и кино) продолжают отдавать старые сеансы с
// isSaleOpen=true, и без этой проверки в базе копится вечно «в продаже».
// events.startsAt — unix-секунды (или Date); null — дата неизвестна, не трогаем.
// Допуск PAST_EVENT_GRACE_SEC: startsAt бывает началом дня/сеанса, а сравнение —
// по моменту проверки, поэтому спектакль, начавшийся 10 минут назад, не считаем
// «прошедшим» (иначе статистика «в продаже» просядет уже в день события).
// Допуск берём из lib/config.js (PAST_EVENT_GRACE_SEC), общий со lib/stats.js.
function isPastEvent(startsAt, now = Math.floor(Date.now() / 1000)) {
  let ts = startsAt;
  if (ts instanceof Date) ts = ts.getTime() / 1000;
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 && n < now - PAST_EVENT_GRACE_SEC;
}

// Периодическая починка «воскресших» прошедших событий.
//
// resetPastEventsOnSale выше отрабатывает ОДИН раз (флаг в meta). Но прошедшие
// события продолжают появляться в базе и позже: площадка отдаёт старые сеансы,
// поиск возвращает уже отыгранное событие с isSaleOpen=true, и upsertEvent
// сохраняет его как «в продаже». В проде набралось 11 таких строк, и они
// завышали статистику «в продаже сейчас» и занимали место в обходе.
//
// Поэтому теперь это НЕ разовая акция, а дешёвая периодическая уборка: один
// UPDATE по индексу раз в сутки (никаких сетевых запросов). Строки НЕ удаляем —
// на них ссылаются notifications (история отправок).
const META_PAST_EVENTS_SWEEP = 'pastEventsSweepAt';
const PAST_EVENTS_SWEEP_INTERVAL_SEC = 24 * 60 * 60;

async function sweepPastEventsOnSale() {
  const last = Number(await getMeta(META_PAST_EVENTS_SWEEP)) || 0;
  const now = Math.floor(Date.now() / 1000);
  if (last && now - last < PAST_EVENTS_SWEEP_INTERVAL_SEC) return 0;
  const cutoff = now - PAST_EVENT_GRACE_SEC;
  const staleWhere = and(
    eq(events.onSale, true),
    sql`${events.startsAt} IS NOT NULL AND ${events.startsAt} > 0 AND ${events.startsAt} < ${cutoff}`,
  );
  const stale = await db.select({ id: events.id }).from(events).where(staleWhere).all();
  if (stale.length) {
    await db.update(events).set({ onSale: false, status: 'ended' }).where(staleWhere).run();
    console.log(`[checker] прошедшие события: снято «в продаже» у ${stale.length}`);
  }
  await setMeta(META_PAST_EVENTS_SWEEP, String(now));
  return stale.length;
}

function settledSaleState(onSale, status, startsAt, now) {
  if (!isPastEvent(startsAt, now)) return { onSale, status };
  return { onSale: false, status: 'ended' };
}

// Разбивка времени позиции по фазам — только для диагностики медленных позиций.
//
// Зачем: в отчёте «медиана цикла выросла вдвое» нельзя понять, ЧТО медленное.
// Явно видно одну цифру на позицию (id=59 → 39 789 мс), а внутри неё может быть
// поиск трёх сайтов, обход площадок, чтение страницы события или отправка
// уведомления. Фаза с тегом отвечает на это без профилировщика: тег ставится
// перед дорогим вызовом, вход в тот же тег снова идёт в ту же корзину.
//
// Результат дописывается только к slow-item (см. itemDone в checker-log.js):
// у остальных позиций он не нужен, а лишние строки в логе не бесплатны.
function phaseTimer() {
  const phases = new Map();
  const stack = [];
  return {
    phases,
    /** Что сейчас выполняется у позиции — понадобится, если она упадёт. */
    get current() { return stack.length ? stack[stack.length - 1] : null; },
    /** Замерить время внутри тега (учитывает повторные входы в тот же тег). */
    async measure(tag, fn) {
      const t0 = Date.now();
      stack.push(tag);
      try {
        return await fn();
      } catch (err) {
        // Фазу ошибки запоминаем НА САМОЙ ОШИБКЕ, пока не снят стек: в catch у
        // runCheck стек уже пуст (measure снимает тег в finally), поэтому
        // ph.current там всегда был null и item.failed/error_samples писали
        // phase='unknown' (прод 21.12.2026: 12 ошибок в сутках без фазы).
        // Метку ставит самый ВНУТРЕННИЙ measure (первым ловит исключение);
        // внешние видят, что она уже есть, и не перезаписывают.
        if (err && typeof err === 'object' && !err.phaseTag) err.phaseTag = tag;
        throw err;
      } finally {
        stack.pop();
        const spent = Date.now() - t0;
        phases.set(tag, (phases.get(tag) || 0) + spent);
        phaseTotals.add(tag, spent);
      }
    },
  };
}

// ── Сводка по фазам за цикл ────────────────────────────────────────────────
//
// Зачем: `slow-item` показывает разбивку только для позиций дольше
// SLOW_ITEM_MS. В тёплом цикле таких нет (все ~270 мс), и вопрос «куда уходят
// 31 секунда» остаётся без ответа: не видно, это сеть, база или Telegram.
// Здесь копятся ВСЕ замеры цикла с раскладкой трёх видов:
//   total — сумма по всем вхождениям (куда ушло время),
//   n     — сколько раз фаза вызывалась (сколько запросов),
//   max   — худший одиночный вызов (есть ли «залипший» запрос на 20 с).
//
// Включается переменной CHECK_LOG_PHASES=1: в обычном цикле строка не нужна,
// а измерять её всё равно бесплатно (Map на 10 ключей). Понадобилось, чтобы
// решить, есть ли смысл параллелить проверку позиций: без цифр это гадание.
const phaseTotals = (() => {
  const totals = new Map();
  return {
    /** Записать замер фазы. Дублирует то, что делает phaseTimer.measure. */
    add(tag, ms) {
      const cur = totals.get(tag);
      if (cur) {
        cur.total += ms;
        cur.n += 1;
        if (ms > cur.max) cur.max = ms;
      } else {
        totals.set(tag, { total: ms, n: 1, max: ms });
      }
    },
    reset() {
      totals.clear();
    },
    /** Снимок, отсортированный по убыванию суммарного времени. */
    snapshot() {
      return [...totals.entries()]
        .map(([tag, v]) => ({ tag, ...v, avg: Math.round(v.total / v.n) }))
        .sort((a, b) => b.total - a.total);
    },
  };
})();

// Разовый сброс наличия у событий BezKassira. Раньше onSale брался из JSON-LD, где
// availability = InStock даже для событий, ещё не поступивших в продажу — из-за
// этого в БД сохранились ложные onSale=true. Сбрасываем их в «неизвестно», чтобы
// цикл перечитал страницу (иначе быстрый путь «известно и в продаже» не даст
// перечитать страницу никогда). Помечаем в meta, чтобы не делать это повторно.
async function resetStaleBezkassiraOnSale() {
  if (await getMeta(META_BEZ_ON_SALE_RESET)) return;
  const stale = await db
    .select()
    .from(events)
    .where(and(eq(events.source, 'bezkassira'), eq(events.onSale, true)))
    .all();
  if (stale.length) {
    await db
      .update(events)
      .set({ onSale: false, status: 'unknown', lastCheckedAt: null })
      .where(and(eq(events.source, 'bezkassira'), eq(events.onSale, true)))
      .run();
    console.log(`[checker] bezKassira: сброшено устаревшее «в продаже» у ${stale.length} событий`);
  }
  await setMeta(META_BEZ_ON_SALE_RESET, String(Math.floor(Date.now() / 1000)));
}

// Разовая починка: у прошедших событий onSale оставался true (источники отдают
// старые сеансы как «в продаже», а чекер их больше не перечитывает). Кроме
// мусора в базе это ломало ежедневную статистику («в продаже сейчас» была
// завышена в разы). Ставим ended/onSale=false; строки НЕ удаляем — на них
// ссылаются notifications (история отправок), а dedupeKey от event_id не зависит.
// Дата неизвестна (starts_at IS NULL) — не трогаем: угадывать нельзя.
async function resetPastEventsOnSale() {
  if (await getMeta(META_PAST_EVENTS_RESET)) return;
  const now = Math.floor(Date.now() / 1000);
  // Тот же допуск, что в isPastEvent: событие считаем прошедшим только через сутки.
  const cutoff = now - PAST_EVENT_GRACE_SEC;
  const staleWhere = and(eq(events.onSale, true), sql`${events.startsAt} IS NOT NULL AND ${events.startsAt} > 0 AND ${events.startsAt} < ${cutoff}`);
  const stale = await db.select().from(events).where(staleWhere).all();
  if (stale.length) {
    await db
      .update(events)
      .set({ onSale: false, status: 'ended' })
      .where(staleWhere)
      .run();
    console.log(`[checker] прошедшие события: снято «в продаже» у ${stale.length} (status=ended)`);
  }
  await setMeta(META_PAST_EVENTS_RESET, String(now));
}

// Разовая нормализация города у уже сохранённых событий: раньше писалось то, что
// отдал источник — метка («Минск», «Брест») или слаг. Теперь upsertEvent всегда
// пишет слаг, но старые строки надо переписать: иначе сверка городов (citySlugFrom
// и сравнение со слагом позиции) и группировка данных рвутся.
async function normalizeEventCities() {
  if (await getMeta(META_CITY_NORMALIZED)) return;
  const rows = await db.select({ id: events.id, city: events.city }).from(events).all();
  let changed = 0;
  for (const row of rows) {
    const slug = citySlugFrom(row.city);
    if (!slug || slug === row.city) continue;
    await db.update(events).set({ city: slug }).where(eq(events.id, row.id)).run();
    changed++;
  }
  if (changed) console.log(`[checker] города событий нормализованы: ${changed} записей`);
  await setMeta(META_CITY_NORMALIZED, String(Math.floor(Date.now() / 1000)));
}

// Разовая чистка легаси-uid «афиши». Раньше uid был просто slug'ом, потом стал
// city-aware ('<slug>@<city>'), и старые строки остались в базе дублями нового
// события. Удалять строку нельзя напрямую: на неё могут ссылаться уведомления
// (история отправок). Поэтому сначала ПЕРЕВЕШИВАЕМ уведомления на новый eventId
// (там dedupeKey от event_id не зависит, дублей не будет), и только потом удаляем.
// Если замены с тем же slug+городом нет — строку оставляем, иначе потеряем
// единственную запись о событии.
async function dedupeLegacyAfishaUids() {
  if (await getMeta(META_LEGACY_UID_DEDUPE)) return;
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.source, 'afisha'), sql`instr(${events.uid}, '@') = 0`))
    .all();
  let removed = 0;
  for (const row of rows) {
    const city = afishaCityFromUrl(row.url) || 'minsk';
    const replacement = await findByUid('afisha', `${row.uid}@${city}`);
    if (!replacement) continue;
    await db
      .update(notifications)
      .set({ eventId: replacement.id })
      .where(eq(notifications.eventId, row.id))
      .run();
    await db.delete(events).where(eq(events.id, row.id)).run();
    removed++;
  }
  if (removed) console.log(`[checker] легаси-дубли afisha слиты: ${removed}`);
  await setMeta(META_LEGACY_UID_DEDUPE, String(Math.floor(Date.now() / 1000)));
}

function notificationKeyOf(ev) {
  return notificationKey(ev);
}

// Карта «ссылка события → время последней успешной проверки» для приоритета
// обхода: позиция-событие/площадка хранит event_url, а свежесть лежит в events.
// Читаем один раз за цикл, чтобы не делать запрос на каждую позицию.
async function lastCheckedByUrl() {
  const rows = await db
    .select({ url: events.url, lastCheckedAt: events.lastCheckedAt, startsAt: events.startsAt })
    .from(events)
    .all();
  const map = new Map();
  const starts = new Map();
  for (const r of rows) {
    if (!r.url) continue;
    let ts = r.lastCheckedAt;
    if (ts instanceof Date) ts = ts.getTime() / 1000;
    const prev = map.get(r.url);
    if (prev === undefined || Number(ts) < prev) map.set(r.url, Number(ts));
    // Дата старта нужна для «срочности» (см. urgencyBonus в byDebt).
    if (r.startsAt) starts.set(r.url, r.startsAt);
  }
  return { lastChecked: map, starts };
}

// «Горячая» позиция — та, у которой СОБЫТИЕ уже скоро.
//
// Зачем отдельно от byDebt: общая очередь делит ОДИН пул между «концертом завтра»
// и «спектаклем через два месяца». Прод 04.12.2026 показал, что из-за этого
// 4730 позиций за сутки откладывались квотой, а старт продаж у ближайших событий
// можно было пропустить. Горячие позиции идут в свой кошелёк и проверяются часто,
// далёкие — в общий пул и реже. Лимит DETAIL_BUDGET при этом НЕ растёт.
//
// Для позиций kind='query' дата старта заранее неизвестна (она появляется только
// после поиска), поэтому «горячими» для целей квоты считаем только события и
// площадки с известной датой. Это осознанно: ключевик может найти что угодно,
// и обещать ему отдельный кошелёк нельзя (иначе горячим станет вообще всё).
function isHotItem(item, { starts }, now) {
  if (!item.eventUrl) return false;
  const ts = starts.get(item.eventUrl);
  const n = ts instanceof Date ? ts.getTime() / 1000 : Number(ts);
  if (!Number.isFinite(n) || n <= 0) return false;
  return (n - now) / 86400 <= HOT_WINDOW_DAYS;
}

// Порядок обхода позиций — по «долгу» и «срочности»: сначала те, кого
// откладывали дольше всех; при равном долге — те, чьё событие ближе к старту.
//
// Раньше порядок был случайным шаффлом, и при исчерпанном бюджете это значило,
// что часть позиций не проверяется НИКОГДА. Сортировка по давности данных
// (last_checked_at события) помогала не полностью: у чата с одной позицией
// «молодое» событие всегда проигрывало свежему событию крупного чата.
//
// Приоритет считаем по четырём уровням (больше — раньше в очереди):
//   1. deferStreak > 0 — позицию откладывали N циклов подряд (прямой долг);
//   2. «возраст» проверки самой позиции (watch_items.last_checked_at);
//      новые позиции (никогда не проверялись) — в голове очереди;
//   3. срочность: чем ближе старт события, тем выше (см. URGENCY_* в config);
//   4. давность данных события и стабильный seed-шаффл.
//
// ВАЖНО (фикс «две позиции не проверялись 39 часов»): пункт 2 НЕ должен ставить
// в голову позиции с РАВНЫМ возрастом произвольно. У позиций, проверенных в
// одном и том же цикле (а они проверяются пачкой), возраст совпадает с точностью
// до секунды, и при исчерпанном бюджете дальше шёл стабильный seed-порядок —
// хвост списка голодал не один цикл, а сутками. Поэтому при почти равном
// возрасте (в пределах ROTATION_SLACK_SEC) решают срочность и seed, а не
// микроразница в секундах.
const ROTATION_SLACK_SEC = 15 * 60;

// Срочность нужна именно боту, а не «равной очереди»: билеты появляются за
// дни до выступления, и событие «завтра» важнее события «через два месяца»,
// даже если оба формально просрочены одинаково. При этом срочность НЕ бьёт долг:
// позиция, отложенная в прошлом цикле, всё равно пойдёт раньше.
function urgencyBonus(startsAt, now) {
  let ts = startsAt;
  if (ts instanceof Date) ts = ts.getTime() / 1000;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const daysLeft = (n - now) / 86400;
  if (daysLeft < 0) return URGENCY_BONUS_MAX; // уже идёт/сегодня — максимум
  if (daysLeft >= URGENCY_WINDOW_DAYS) return 0;
  return Math.ceil(URGENCY_BONUS_MAX * (1 - daysLeft / URGENCY_WINDOW_DAYS));
}

function byDebt(items, lastChecked, seed, startsByUrl) {
  const now = Math.floor(Date.now() / 1000);
  const decorated = items.map((item) => {
    const ts = item.eventUrl ? lastChecked.get(item.eventUrl) : undefined;
    const eventAge = (!ts || !Number.isFinite(ts)) ? Infinity : Math.max(0, now - ts);
    // Возраст проверки самой позиции: NULL → никогда (максимальный долг).
    const ownTs = item.lastCheckedAt instanceof Date
      ? item.lastCheckedAt.getTime() / 1000
      : Number(item.lastCheckedAt);
    const ownAge = (!Number.isFinite(ownTs) || ownTs <= 0) ? Infinity : Math.max(0, now - ownTs);
    const startsAt = item.eventUrl ? startsByUrl?.get(item.eventUrl) : undefined;
    return {
      item,
      streak: Number(item.deferStreak) || 0,
      ownAge,
      eventAge,
      urgency: urgencyBonus(startsAt, now),
    };
  });
  const shuffled = rotateItems(decorated, seed);
  shuffled.sort((a, b) => {
    // 1. Долг по откладываниям.
    if (a.streak !== b.streak) return b.streak - a.streak;
    // 2. Давность проверки самой позиции (Infinity — новые, они первые).
    // «Никогда не проверялась» всегда первее проверенной.
    if (a.ownAge !== b.ownAge) {
      if (a.ownAge === Infinity) return -1;
      if (b.ownAge === Infinity) return 1;
      // В пределах допуска возраст считаем равным — решает срочность и seed.
      // Иначе позиции, проверенные в одном цикле, навсегда получают фиксированный
      // порядок и хвост списка не проверяется вовсе.
      if (Math.abs(a.ownAge - b.ownAge) > ROTATION_SLACK_SEC) {
        return b.ownAge - a.ownAge;
      }
    }
    // 3. Срочность: ближайшее по дате событие — раньше.
    if (a.urgency !== b.urgency) return b.urgency - a.urgency;
    // 4. Давность данных события.
    if (a.eventAge !== b.eventAge) {
      if (a.eventAge === Infinity) return -1;
      if (b.eventAge === Infinity) return 1;
      return b.eventAge - a.eventAge;
    }
    return 0;
  });
  return shuffled.map((d) => d.item);
}

// Планирование бюджета «на чат»: страховка от одного «жадного» пользователя,
// а НЕ основной механизм справедливости (он — в порядке обхода, см. byDebt).
//
// Правило: каждому чату с активными позициями гарантируется
// DETAIL_BUDGET_MIN_PER_CHAT, остаток делится пропорционально числу позиций.
// Порядок двухпроходный, чтобы инвариант «сумма квот ≤ бюджет» держался всегда:
//   1) floor по минимуму каждому (жадно, в порядке убывания числа позиций);
//   2) остаток — пропорционально позициям, дробные части приоритетнее.
//
// Почему так, а не «поровну» и не «чистая пропорция»:
//   • поровну при 16 единицах на 10 чатов даёт 1 единицу всем, но 6-позиционному
//     чату этого хватает только на 1 позицию из 6 — остальные пять голодают;
//   • чистая пропорция даёт семи чатам с одной позицией по 0 (floor от 0.76) —
//     они не проверяются НИКОГДА, что и случилось в проде.
// Комбинация «минимум всем + пропорция на остаток» не даёт ни нулевых квот, ни
// полного застоя маленьких чатов.
//
// Возвращает Map<chatId, perChatLimit>.
// Экспортируется для smoke-теста инварианта «сумма квот ≤ бюджета».
//
// `neverCheckedIds` — id позиций с `last_checked_at IS NULL`. Каждая такая
// позиция получает СВОЮ единицу сверх минимума чата (см. комментарий в теле).
export function planPerChatAllocation(items, total, { neverCheckedIds } = {}) {
  const counts = new Map();
  for (const i of items) counts.set(i.chatId, (counts.get(i.chatId) || 0) + 1);
  const plan = new Map();
  if (!counts.size) return plan;
  if (total <= 0) {
    for (const id of counts.keys()) plan.set(id, 0);
    return plan;
  }

  // ── 0) Гарантия НИКОГДА НЕ ПРОВЕРЕННЫМ позициям ───────────────────────────
  //
  // ЗАЧЕМ (прод 05.12.2026): `detail_denied = 0` за ВСЕ 3622 цикла, при этом
  // ~70 позиций сидели с долгом 210+, и у ВСЕХ `last_checked_at` был NULL —
  // они ни разу не проверялись. Механизм: byDebt ставит их первыми (справедливо),
  // но квота чата считается пропорционально ЧИСЛУ позиций, и её забирают
  // СОСЕДИ по чату. Позиция снова откладывается (`bumpWatchItemDefer`), долг
  // растёт, `lastCheckedAt` снова не ставится — замкнутый круг навсегда. У 5
  // чатов из алерта была РОВНО ОДНА позиция, тоже никогда не проверявшаяся.
  // Поднимать DETAIL_BUDGET бесполезно: он не выбирался (denied = 0).
  //
  // Поэтому невидимая позиция получает единицу ВНЕ пропорции — и эти единицы
  // снимаются с общего пула ПЕРВЫМИ, чтобы не отнять долю у здоровых позиций.
  // Новый подписчик перестаёт ждать за списком остальных.
  const newIds = new Set(Array.isArray(neverCheckedIds) ? neverCheckedIds : []);
  const newPerChat = new Map();
  if (newIds.size) {
    for (const i of items) {
      if (!newIds.has(i.id)) continue;
      newPerChat.set(i.chatId, (newPerChat.get(i.chatId) || 0) + 1);
    }
  }
  // Сколько единиц сможем отдать: не больше пула и не больше числа таких
  // позиций. Обещание соблюдается честно — «лишних» не выдумываем, если пула
  // не хватает (тогда позиция просто отложится, как и раньше).
  let newReserve = 0;
  for (const n of newPerChat.values()) newReserve += n;
  newReserve = Math.min(newReserve, total);
  let newLeft = newReserve;
  const newGrant = new Map();
  if (newReserve > 0) {
    // Порядок раздачи — по убыванию числа новых позиций в чате, а при
    // равенстве — стабильно по id, чтобы цикл был воспроизводимым.
    const orderedNew = [...newPerChat.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    for (const [id, n] of orderedNew) {
      if (newLeft <= 0) break;
      const give = Math.min(n, newLeft);
      newGrant.set(id, give);
      newLeft -= give;
    }
  }
  total -= newReserve;
  if (total <= 0) {
    for (const id of counts.keys()) plan.set(id, 0);
    for (const [id, give] of newGrant) plan.set(id, give);
    return plan;
  }

  const min = Math.max(1, DETAIL_BUDGET_MIN_PER_CHAT);
  // Больше позиций — раньше в очереди на гарантированный минимум.
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  for (const [id] of ordered) plan.set(id, 0);

  // 1) Гарантированный минимум.
  //
  // РАЗДАЁМ РАВНЫМИ ДОЛЯМИ, а не жадно «сколько влезет», если чатов много:
  // иначе первые в `ordered` (самые крупные списки) съедают весь пул
  // (03.12.2026: 62 чата, 31 позиция у первого → 3 единицы первому, 0 всем
  // остальным — маленькие чаты не проверяются НИКОГДА, ровно та болезнь, из-за
  // которой вводился минимум).
  //
  // Правило: каждому чату полагается floor(total / чатов), но не больше min и
  // не меньше 1 (если единиц хватает хоть на один чат). Остаток после этой
  // раздачи отдаётся по одному в порядке `ordered` — то есть крупным спискам,
  // которым нужнее. Если единиц МЕНЬШЕ трети числа чатов, floor даст 0 —
  // тогда падаем на жадную раздачу по одной, чтобы никто не остался ни с чем.
  let left = total;
  const chatCount = ordered.length;
  const fair = Math.floor(total / chatCount);
  if (fair >= 1) {
    const perChat = Math.max(1, Math.min(min, fair));
    for (const [id] of ordered) {
      if (left <= 0) break;
      const give = Math.min(perChat, left);
      plan.set(id, give);
      left -= give;
    }
  }
  // Жадная «доборка» единиц, которые остались (или не хватило деления целиком).
  for (const [id] of ordered) {
    if (left <= 0) break;
    const have = plan.get(id) || 0;
    if (have >= min) break;
    plan.set(id, have + 1);
    left -= 1;
  }

  // 2) Остаток — пропорционально числу позиций. Используем метод наибольших
  // остатков: раздаём floor, затем остаток достаётся чатам с самой большой
  // дробной частью (при равенстве — тому, у кого больше позиций).
  if (left > 0) {
    const N = items.length;
    const shares = ordered.map(([id, n]) => {
      const exact = (left * n) / N;
      return { id, n, whole: Math.floor(exact), frac: exact - Math.floor(exact) };
    });
    let rest = left;
    for (const s of shares) {
      if (rest <= 0) break;
      const give = Math.min(s.whole, rest);
      plan.set(s.id, plan.get(s.id) + give);
      rest -= give;
    }
    shares.sort((a, b) => b.frac - a.frac || b.n - a.n || a.id - b.id);
    let i = 0;
    while (rest > 0 && shares.length) {
      plan.set(shares[i % shares.length].id, plan.get(shares[i % shares.length].id) + 1);
      rest -= 1;
      i += 1;
    }
  }
  // Инвариант: сумма квот НИКОГДА не больше бюджета. Проверяем на месте —
  // дробные округления в двух проходах иначе могли выдать лишнюю единицу
  // (и тогда «на чат» ограничивал бы не то, что задумано). Если сумма больше —
  // срезаем хвостом по убыванию квоты, чтобы уменьшить именно «жадных».
  let sum = 0;
  for (const v of plan.values()) sum += v;
  if (sum > total) {
    let excess = sum - total;
    const byQuota = [...plan.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    for (const [id, quota] of byQuota) {
      if (excess <= 0) break;
      const cut = Math.min(quota, excess);
      plan.set(id, quota - cut);
      excess -= cut;
    }
  }
  // Добавляем резерв новичкам ПОСЛЕ инварианта: он вычтен из `total` выше,
  // поэтому сумма «пропорциональная часть + резерв» по-прежнему = исходному
  // total. Так новичок не может отобрать единицу, уже отданную пропорцией.
  for (const [id, give] of newGrant) plan.set(id, (plan.get(id) || 0) + give);
  return plan;
}

// Все формы ключа одного события: текущая (с местом), прежняя БЕЗ места (записи,
// созданные до добавления места в ключ) и заглушка «всё событие» (`ev:<t>:*`).
// keyParts даёт префикс `ev:<название>:`, день — второй сегмент.
function keyForms(dedupeKey) {
  const p = keyParts(dedupeKey);
  if (!p) return [dedupeKey];
  const forms = new Set([dedupeKey, `${p.prefix}${p.day}`, `${p.prefix}*`]);
  return [...forms];
}

async function alreadyNotified(chatId, dedupeKey) {
  // Спрашиваем ВСЕ формы: иначе после добавления места в ключ уже доставленное
  // событие считалось бы новым (антидубль по старому ключу не совпал) и
  // пользователь получил бы второй экземпляр уведомления.
  const keys = keyForms(dedupeKey);
  const row = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(
      eq(notifications.chatId, chatId),
      keys.length > 1
        ? sql`${notifications.dedupeKey} IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`
        : eq(notifications.dedupeKey, dedupeKey),
    ))
    .get();
  return !!row;
}

async function isMuted(chatId, dedupeKey) {
  // Заглушка ставится без дня и без места (`ev:<название>:*`), но в базе могут
  // лежать и старые дневные строки. Сравниваем все формы ключа одним `IN`:
  // дневной, «всё событие» и прежний ключ без места.
  const keys = keyForms(dedupeKey);
  const row = await db
    .select({ id: mutedEvents.id })
    .from(mutedEvents)
    .where(and(
      eq(mutedEvents.chatId, chatId),
      keys.length > 1
        ? sql`${mutedEvents.dedupeKey} IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`
        : eq(mutedEvents.dedupeKey, dedupeKey),
    ))
    .all();
  if (!row.length) return false;
  // Отмечаем ФАКТ срабатывания: по этой метке уборка (sweepMutedEvents) решает,
  // что заглушка месяц не нужна. Пишем отдельным UPDATE, без `await`-ожидания
  // результата отправки: ошибка записи не должна мешать антидублю работать.
  const now = Math.floor(Date.now() / 1000);
  try {
    await db
      .update(mutedEvents)
      .set({ lastHitAt: sql`max(COALESCE(${mutedEvents.lastHitAt}, 0), ${now})` })
      .where(inArray(mutedEvents.id, row.map((r) => r.id)))
      .run();
  } catch { /* метка — вспомогательная, сбой не ломает отправку */ }
  return true;
}

// Ключи заглушённых событий чата на ТОТ ЖЕ день, что и `dedupeKey`. Нужно только
// для диагностики (mute.near-miss): по такой строке в логе видно, что человек
// глушил именно этот день, но название или сам день в ключе разошлись.
//
// День — ВТОРОЙ сегмент (`ev:<название>:<день>[:<место>]`), а не последний:
// хвост места (город/площадка) добавился позже, и срез по последнему ':' дал бы
// площадку вместо дня. Название содержит ':', поэтому режем по префиксу и
// суффиксу, а не split и не LIKE («_»/«%» в названии — подстановки).
async function findMutedSameDay(chatId, dedupeKey) {
  const p = keyParts(dedupeKey);
  if (!p) return [];
  const namePrefix = p.prefix;
  const day = p.day;
  if (!day) return [];
  const rows = await db
    .select({ dedupeKey: mutedEvents.dedupeKey })
    .from(mutedEvents)
    .where(and(
      eq(mutedEvents.chatId, chatId),
      sql`substr(${mutedEvents.dedupeKey}, 1, ${namePrefix.length}) = ${namePrefix}`,
    ))
    .limit(20)
    .all();
  return rows
    .map((r) => r.dedupeKey)
    .filter((k) => keyParts(k)?.day === day)
    .slice(0, 5);
}

async function upsertEvent(ev) {
  const now = Math.floor(Date.now() / 1000);
  // Страховка: карточка без source/uid — это не событие, а заглушка от
  // неудачного запроса (см. инцидент «NOT NULL constraint failed: events.source»).
  // Пишем в отчёт как пустой результат, а не роняем позицию исключением.
  if (!ev || !ev.source || !ev.uid) {
    record.emptyResult();
    return null;
  }
  const existing = await findByUid(ev.source, ev.uid);
  // Дополнительные даты с продажей («на какие даты есть билеты») в таблицу
  // events не пишем — это карточка уведомления, а не состояние события. Но при
  // повторной проверке из базы их взять негде, поэтому помним последние
  // значения в памяти процесса: после рестарта пропадут (карточка покажет
  // только основную дату — хуже, но не сломано).
  rememberEventDates(ev);
  // Город события приводим к слаг-канону ('Минск'/'минск'/'minsk' → 'minsk'):
  // разные источники отдают либо метку, либо слаг, а сверки городов — по слагам.
  const evCity = citySlugFrom(ev.city);
  if (!existing) {
    // Прошедшее событие сразу сохраняем как ended: источники отдают старые
    // сеансы с isSaleOpen=true, иначе такие строки навсегда остаются «в продаже».
    const sale = settledSaleState(ev.onSale, ev.status, ev.startsAt, now);
    const [row] = await db
      .insert(events)
      .values({
        source: ev.source,
        uid: ev.uid,
        title: ev.title,
        venue: ev.venue,
        city: evCity,
        dateText: ev.dateText,
        startsAt: ev.startsAt,
        url: ev.url,
        image: ev.image,
        priceFrom: ev.priceFrom,
        priceTo: ev.priceTo,
        currency: ev.currency,
        onSale: sale.onSale,
        status: sale.status,
        lastCheckedAt: now,
      })
      .returning();
    // Проверено в этом цикле: остальные чаты с тем же событием запрос не делают
    // (см. checkedThisCycle выше).
    markCheckedThisCycle(ev.source, ev.uid);
    return { row: withExtraDates(row), wasOnSale: false };
  }
  const nextStartsAt = ev.startsAt || existing.startsAt;
  const sale = settledSaleState(ev.onSale, ev.status, nextStartsAt, now);
  // Название НИКОГДА не затираем пустым: schedule API «афиши» отдаёт карточку
  // с `name: item.name || ''`, и пустой title ломал notificationKey
  // (`ev:<норм. название>:<день>`) — событие получало второе уведомление как
  // «новое». Пустой title также означает «источник не дал данных», а не «название
  // стёрли», поэтому оставляем прежнее значение.
  await db
    .update(events)
    .set({
      title: ev.title || existing.title,
      venue: ev.venue || existing.venue,
      city: evCity || existing.city,
      dateText: ev.dateText || existing.dateText,
      startsAt: ev.startsAt || existing.startsAt,
      url: ev.url || existing.url,
      image: ev.image || existing.image,
      priceFrom: ev.priceFrom || existing.priceFrom,
      priceTo: ev.priceTo || existing.priceTo,
      currency: ev.currency || existing.currency,
      onSale: sale.onSale,
      status: sale.status,
      updatedAt: now,
      lastCheckedAt: now,
    })
    .where(eq(events.id, existing.id))
    .run();
  markCheckedThisCycle(ev.source, ev.uid);
  return {
    row: withExtraDates({ ...existing, ...ev, city: evCity || existing.city, onSale: sale.onSale, status: sale.status, startsAt: nextStartsAt, id: existing.id }),
    wasOnSale: existing.onSale,
  };
}

// ── Кэш детальных запросов ВНУТРИ цикла ───────────────────────────────────
//
// ЗАЧЕМ (прод 05.12.2026): у 120 чатов ключевики пересекаются почти полностью,
// но детальная страница события запрашивалась ДЛЯ КАЖДОГО ЧАТА отдельно.
// `freshEventUids()` строится ОДИН раз в начале цикла из `events.lastCheckedAt`,
// а параллельные воркеры (CHECK_CONCURRENCY=4) не видят свежую запись соседа —
// итог: одно и то же событие у 20 чатов = до 20 запросов к сайту за цикл, и
// каждое ещё списывает по единице бюджета (отсюда 2506 perChatDenied).
//
// Здесь — дедуп на уровне ПРОЦЕССА: как только событие реально прочитано
// (upsertEvent или явный «не в продаже» в refill), его ключ `<source>:<uid>`
// попадает в мапу, и остальные чаты в ЭТОМ ЖЕ цикле запрос не делают и бюджет
// не тратят. Мапа очищается в начале runCheck — между циклами свежесть по-прежнему
// определяется `lastCheckedAt` из базы (3-часовой порог).
const checkedThisCycle = new Set();
function markCheckedThisCycle(source, uid) {
  if (source && uid) checkedThisCycle.add(`${source}:${uid}`);
}
function isCheckedThisCycle(source, uid) {
  return Boolean(source && uid && checkedThisCycle.has(`${source}:${uid}`));
}

// Дополнительные даты с продажей по «uid события + площадка» (см. upsertEvent).
//
// Ключ обязан включать площадку: у «афиши» uid — это `<slug>@<город>`, один на
// ВСЕ кинотеатры города, а сеансы у них разные. С ключом по одному uid карточка
// «Мира» получала даты того кинотеатра, что прочитали последним (у «Билли и мир
// магии» 29.12 10:15 в АртКинотеатре — это его сеансы, не «Мира»).
const EVENT_DATES = new Map();
const EVENT_DATES_MAX = 5000;

function eventDatesKey(uid, venue) {
  return `${uid}|${normText(venue || '')}`;
}

function withExtraDates(row) {
  const d = row && EVENT_DATES.get(eventDatesKey(row.uid, row.venue));
  return d ? { ...row, extraDates: d } : row;
}

// Запомнить дополнительные даты события по uid+площадка (повторная проверка из
// базы их не содержит — они приходят только от источника). Хранилище маленькое:
// событий с несколькими датами в продаже немного, а лишние записи вытесняем.
function rememberEventDates(ev) {
  if (!ev || !ev.uid || !Array.isArray(ev.extraDates) || !ev.extraDates.length) return;
  if (EVENT_DATES.size >= EVENT_DATES_MAX) {
    const oldest = EVENT_DATES.keys().next().value;
    if (oldest !== undefined) EVENT_DATES.delete(oldest);
  }
  EVENT_DATES.set(eventDatesKey(ev.uid, ev.venue), ev.extraDates);
}

// Позиция-площадка «афиши» получает только карточку про СВОЮ площадку.
//
// В events одна строка на событие (`<slug>@<город>`), а фильм идёт в десятках
// кинотеатров: venue в строке — тот, что записал последний путь. Добор
// (refillStaleEvents) перечитывает событие БЕЗ привязки к площадке
// (`preferredVenueId` не передаётся), поэтому карточка собирается по первому
// объекту расписания, а получателем становилась позиция-площадка «Мир» — по
// совпадению venue в устаревшей строке либо по истории уведомлений
// (notifications.watch_item_id). Свои пути (checkVenueItem, runVenueCrawl) строят
// карточку из данных СВОЕЙ площадки и сверяют known.venue; в доборе сверки не
// было — прод 28.12.2026: подписка на «Мир» получила «Билли и мир магии» с
// датами, временем и ценой АртКинотеатра ТЦ Европа. Сверяем ПО НАЗВАНИЮ
// (sameVenueRow), как в checkVenueItem. Названия нет — не фильтруем; не
// «афиша» — тоже не наше дело (там событие принадлежит одной площадке).
function venueRecipientMatches(rec, row, source) {
  if (source !== 'afisha') return true;
  const foundBy = rec && rec.foundBy;
  if (!foundBy || foundBy.kind !== 'venue') return true;
  const venueName = String(foundBy.title || foundBy.query || '').trim();
  if (!venueName) return true;
  return sameVenueRow(row, venueName);
}

// ── Перечитывание событий из БАЗЫ, независимо от поиска ─────────────────────
//
// ПРОБЛЕМА (прод 03.12.2026): событие проверялось только тогда, когда его снова
// вернул ПОИСК по ключевику. А выдача поиска меняется и отдаёт ~5 событий на
// любой запрос. Итог: из 845 событий за сутки перечитывалось 49 (afisha 13/323,
// ticketpro 26/463). Событие, найденное один раз, замирало с данными на момент
// находки — старт продаж у него пропускался, дата переноса не замечалась.
//
// Второй эффект ещё хуже: перечитывались ТОЛЬКО дешёвые/повторно находимые
// события, так что бюджет не исчерпывался (detail_denied=0), а событий не
// обновлялось. То есть «не хватило бюджета» тут вообще не при чём.
//
// РЕШЕНИЕ: каждый цикл, ПОСЛЕ позиций, добираем «протухшие» события и
// перечитываем их напрямую по сохранённой ссылке — тем же кодом, что и позиции
// kind='event' (checkEventItem по сути), с уведомлением через notifyIfDue.
//
// Что считается протухшим: возраст lastCheckedAt больше recheckInterval()
// ЕГО ЖЕ срочности (горячее — 1 ч, ближнее — 3 ч, дальнее — сутки). Это тот же
// расчёт, что у позиций: одно правило, а не два — иначе горячее событие в базе
// обновлялось бы «раз в сутки», хотя позиция по нему проверяется ежечасно.
//
// Кому отправлять уведомление: у события нет «своего» чата. Берём чаты, чьи
// АКТИВНЫЕ позиции-ключевики находят это событие (по названию), плюс чаты, уже
// получавшие по нему уведомление (чтобы узнали про перенос/переезд/новые даты).
// Город фильтруется cityMatchesWatch — той же функцией, что в обходе площадок.
//
// Бюджет: отдельный кошелёк, как у очереди площадок: позиции его не видят.
// Потолок REFILL_EVENTS_PER_CYCLE — иначе 845 событий каждый цикл.
async function refillStaleEvents({ budget }) {
  const limit = Math.min(REFILL_EVENTS_PER_CYCLE, budget.left());
  if (limit <= 0) return 0;
  const now = Math.floor(Date.now() / 1000);
  // Кандидаты: будущие (или только что прошедшие) события, где lastCheckedAt
  // старее самого короткого интервала — дальше отсортируем точно по срочности.
  // Худший порог (1 ч) заведомо покрывает остальные (3 ч, сутки).
  const coarseCutoff = now - RECHECK_HOT_SECONDS;
  let rows;
  try {
    rows = await db
      .select()
      .from(events)
      .where(and(
        sql`(${events.lastCheckedAt} IS NULL OR ${events.lastCheckedAt} < ${coarseCutoff})`,
        sql`(${events.startsAt} IS NULL OR ${events.startsAt} > ${now - PAST_EVENT_GRACE_SEC})`,
        sql`${events.status} <> 'cancelled'`,
      ))
      .orderBy(asc(events.lastCheckedAt))
      .limit(REFILL_SCAN_LIMIT)
      .all();
  } catch (e) {
    console.warn('refill: candidates query failed:', e && e.message || e);
    return 0;
  }
  // Точный фильтр по срочности. Сортируем «СРОЧНОЕ ПЕРВЫМ»: горячее событие
  // (≤7 дней, интервал 1 ч) важнее проверять чаще, чем залежь прошлого месяца.
  //
  // РАНЬШЕ сортировали по возрасту `lastCheckedAt` (самое старое первым). Это
  // оказалось пробкой: событие, которое больше нигде не проверяется (нет ни
  // позиции, ни ключевика), каждый цикл остаётся самым старым — 19 сеансов
  // «Аладдина» не прочитаны 813 часов и вечно занимали голову очереди. Замер
  // 06.12.2026: 843 события просрочены, при потолке 6 за цикл это ~77 циклов
  // оборота, а горячие не обновлялись по часу.
  //
  // Порядок: сначала по интервалу перепроверки (горячее=1ч < ближнее=3ч <
  // дальнее=сутки), внутри группы — самое просроченное первым.
  const due = rows
    .filter((e) => needsRecheck(e, now))
    .map((e) => ({ e, interval: recheckInterval(e, now), age: now - (Number(e.lastCheckedAt) || 0) }))
    .sort((a, b) => (a.interval - b.interval) || (b.age - a.age))
    .slice(0, limit)
    .map((x) => x.e);
  if (!due.length) return 0;

  // Кому слать. Собираем один раз на пачку: ВСЕ позиции, включая выключенные.
  //
  // Выключенная позиция-СОБЫТИЕ — это НЕ отписка: её гасит сам бот
  // (`deactivatePastEventItems`), когда дата прошла. Если событие перенесли на
  // новую дату, человеку надо об этом сказать — поэтому `kind='event'` сверяем
  // по ссылке без требования `active`. Ключевики и площадки, наоборот, требуют
  // `active`: «выключил — молчит» — это выбор человека.
  let watchers = [];
  try {
    watchers = await db
      .select({ id: watchItems.id, chatId: watchItems.chatId, source: watchItems.source, query: watchItems.query, city: watchItems.city, kind: watchItems.kind, title: watchItems.title, eventUrl: watchItems.eventUrl, active: watchItems.active })
      .from(watchItems)
      .all();
  } catch (e) {
    console.warn('refill: watchers query failed:', e && e.message || e);
  }
  const watchersById = new Map(watchers.map((w) => [w.id, w]));
  const norm = (s) => normText(String(s || ''));

  let refreshed = 0;
  let notified = 0;
  for (const ev of due) {
    if (budget.left() <= 0) break;
    budget.spend(1);
    // Перечитываем ТОЛЬКО если у события есть ссылка. У ticketpro uid = URL
    // события, у afisha uid = '<slug>@<city>' и url — страница события.
    const targetUrl = ev.url || (ev.source === 'ticketpro' ? ev.uid : null);
    if (!targetUrl) continue;
    // Плановое перечитывание дальнего предпродажного события (раз в сутки).
    // Считаем здесь, по факту попытки, а не в needsRecheck: в needsRecheck
    // заглядывает и фильтр кандидатов refill (одно и то же событие считалось
    // каждый цикл, пока стояло в очереди), и проверки позиций.
    if (isFarPresale(ev, now)) record.presaleSkipped();
    let fresh = null;
    try {
      if (ev.source === 'afisha') {
        const { onSale, event } = await fetchAfishaCityAvailability(targetUrl, ev.city || null);
        fresh = onSale && event ? event : null;
        if (!fresh) {
          // Не в продаже — это тоже ОТВЕТ: событие надо записать как nosale,
          // иначе оно навсегда останется «в продаже» и будет жечь бюджет.
          await db.update(events)
            .set({ onSale: false, status: 'nosale', lastCheckedAt: now, updatedAt: now })
            .where(eq(events.id, ev.id))
            .run();
          // «Не в продаже» — тоже прочитано: остальные чаты в цикле не повторяют.
          markCheckedThisCycle(ev.source, ev.uid);
          refreshed += 1;
          continue;
        }
      } else if (ev.source === 'ticketpro') {
        fresh = await fetchTicketproEventDetails(targetUrl);
      } else if (ev.source === 'bezkassira') {
        fresh = await fetchBezkassiraEventDetails(targetUrl);
      }
    } catch (e) {
      // Ошибка одного события не должна ломать пачку: главное — не пометить
      // его «проверенным», иначе оно выпадет из обхода до следующего интервала.
      console.warn('refill failed:', ev.id, ev.source, e && e.message || e);
      continue;
    }
    if (!fresh) {
      // Источник ответил, но данных нет (страница удалена/событие снято). Не
      // помечаем «проверенным»: возможно, это временный 500/404. Но и жечь
      // бюджет на нём каждый цикл нельзя — отсюда сдвиг lastCheckedAt,
      // чтобы вернуться к нему по обычному интервалу, а не сразу.
      await db.update(events)
        .set({ lastCheckedAt: now })
        .where(eq(events.id, ev.id))
        .run();
      continue;
    }
    const up = await upsertEvent(fresh);
    refreshed += 1;
    if (!up || !up.row) continue;
    // Сравнение с источником — «было не в продаже, стало в продаже» — это и есть
    // то, что notificationKey/notifyIfDue отсеют сами (антидубль по ключу).
    // Здесь только выбираем получателей и вызываем отправку.
    const hay = norm(`${ev.title} ${ev.venue || ''}`);
    const recipients = new Map();
    // Получатель добавляется ТОЛЬКО если карточка про его площадку (см.
    // venueRecipientMatches): «Мир» не получает карточку АртКинотеатра. Слот
    // чата при этом не занимается — иначе ключевик того же чата, идущий
    // следом, тоже не получил бы эту карточку.
    const addRecipient = (chatId, rec) => {
      if (recipients.has(chatId)) return;
      if (!venueRecipientMatches(rec, up.row, ev.source)) {
        logSkip({
          id: rec.watchId || null,
          reason: 'venue-mismatch',
          detail: { chatId, want: rec.foundBy && (rec.foundBy.title || rec.foundBy.query), got: up.row && up.row.venue },
        });
        return;
      }
      recipients.set(chatId, rec);
    };
    // Слаг события и его «вид» для строгой сверки с запросом.
    const evSlug = eventSlug(ev.uid || ev.url);
    const evShape = { title: ev.title, venue: ev.venue || '', city: ev.city, uid: ev.uid, url: ev.url, slug: evSlug };
    for (const w of watchers) {
      // Площадки и события (kind='venue'/'event') тоже годятся в «владельца»
      // уведомления: кнопка «🔕 Больше не уведомлять» берёт из позиции только
      // её id (по нему находится чат), а глушится всегда СОБЫТИЕ, а не позиция.
      // Раньше здесь брались только kind='query', и refill-уведомления шли
      // с `watchId = null` — БЕЗ кнопки заглушки (в проде 05.12.2026 пришло
      // «Безымянная звезда» с URL вместо кнопки).
      //
      // ИСТОЧНИК проверяем для ВСЕХ видов позиций, не только для query.
      // Раньше площадки/события отбирались одной подстрокой `hay.includes(key)`,
      // без сверки источника: afisha-площадка «Мир» (query='мир') совпадала с
      // hay=«владимир пресняков дворец спорта минск» у TICKETPRO-события и
      // становилась владельцем уведомления — отсюда «🔎 Найдено по площадке
      // «Мир»» под концертом с Дворца спорта (06.12.2026). Позиция source='all'
      // подходит ко всем источникам.
      if (w.source !== 'all' && w.source !== ev.source) {
        // Считаем только реальные совпадения по названию — иначе в счётчик
        // попали бы все позиции чужих источников, которые и так ни при чём.
        const key = norm(w.query);
        if (key && hay.includes(key)) record.refillSourceSkipped();
        continue;
      }
      if (w.kind === 'event') {
        // Идентичность события — по ССЫЛКЕ (слаг), а не по названию: сайт
        // переименовывает события, а слаг остаётся. `active` не требуем:
        // позиция-событие гаснет САМА, когда дата прошла (это не отписка), а
        // перенос на новую дату — как раз повод прислать карточку.
        const itemSlug = eventSlug(w.eventUrl);
        if (!itemSlug || !evSlug || itemSlug !== evSlug) continue;
      } else if (w.kind === 'venue') {
        if (!w.active) continue;
        // Площадка ↔ название площадки события, с транслитом («Бельведер»).
        // Берём venue СВЕЖЕЙ карточки (`up.row`), а не устаревшей строки: у
        // одного фильма в городе одна строка events, и её venue меняется от
        // того, какой путь записал последним. По свежему названию позиция
        // «Мир» находится, даже если в строке лежал АртКинотеатр.
        if (!strictTextMatches(w.query || '', { venue: up.row.venue || ev.venue || '' })) continue;
      } else {
        if (!w.active) continue;
        // Сверка СТРОГАЯ (lib/match.js). Раньше здесь была подстрока
        // `hay.includes(query)`: запрос «мир» совпадал с «владимир пресняков
        // дворец спорта» и делал чужую подписку «владельцем» уведомления
        // (прод 06.12.2026).
        if (!strictTextMatches(w.query || '', evShape)) continue;
      }
      // Сохраняем id позиции: первый подходящий и есть «источник» уведомления.
      // Вместе с id держим САМУ позицию (kind/title/query): карточка подписывает
      // уведомление «найдено по слову/площадке/событию», и читать её из базы
      // ради подписи незачем — это был лишний SELECT на каждое уведомление
      // (кэш notifyOwnerCache). Здесь позиция уже выбрана по источнику, поэтому
      // подпись гарантированно совпадает с тем, кто событие принёс.
      addRecipient(w.chatId, { city: w.city, watchId: w.id, foundBy: { kind: w.kind, title: w.title, query: w.query } });
    }
    // Чаты, которым событие приходило раньше (узнают про новые даты/перенос).
    //
    // Получатель берётся ТОЛЬКО по происхождению: `notifications.watch_item_id`
    // — это позиция, которая событие принесла. Ветка истории перестаёт быть
    // догадкой («у чата есть хоть один активный ключевик»).
    //
    // РАНЬШЕ здесь бралась ЛЮБАЯ позиция чата (без active, без kind, без
    // сверки названия), и хватало одного активного ключевика, чтобы получить
    // событие, к которому он отношения не имеет. Прод 09.12.2026: подписка
    // «Цветы для Элджернона (Минск)» получила «Еврейское счастье» — дата
    // сменилась на 2027-02-02, dedupe-ключ стал другим, антидубль не сработал.
    //
    // Строки без watch_item_id (записаны до миграции 0026) пропускаем: чем это
    // событие было принесено — неизвестно, а угадывать нельзя. Новая карточка
    // по такому событию придёт, как только его настоящая подписка снова его
    // найдёт (или если оно само есть в активном ключевике выше).
    try {
      const prev = await db
        .select({ chatId: notifications.chatId, watchItemId: notifications.watchItemId })
        .from(notifications)
        .where(eq(notifications.eventId, ev.id))
        .all();
      for (const p of prev) {
        if (!p.watchItemId) { record.refillUnrelatedSkipped(); continue; }
        const owner = watchersById.get(p.watchItemId);
        // Позиция удалена или выключена — чат больше не подписчик.
        if (!owner || !owner.active) { record.refillUnrelatedSkipped(); continue; }
        if (owner.source !== 'all' && owner.source !== ev.source) { record.refillSourceSkipped(); continue; }
        addRecipient(owner.chatId, {
          city: owner.city || null,
          watchId: owner.id,
          foundBy: { kind: owner.kind, title: owner.title, query: owner.query },
        });
      }
    } catch { /* база может не ответить — тогда шлём только «нашедшим» */ }
    for (const [chatId, rec] of recipients) {
      if (!cityMatchesWatch(rec.city, up.row)) continue;
      try {
        // watchId нужен для кнопки «🔕 Больше не уведомлять»: без него карточка
        // уходит без неё (см. ticketKeyboard). Раньше здесь всегда был null.
        if (await notifyIfDue(chatId, up.row, rec.watchId || null, rec.foundBy || null)) notified += 1;
      } catch (e) {
        if (isBlockedError(e)) { await markChatBlocked(chatId); continue; }
        console.warn('refill notify failed:', ev.id, chatId, e && e.message || e);
      }
    }
  }
  if (refreshed) record.eventRefilled(refreshed);
  if (notified) record.notifiedRefill(notified);
  return refreshed;
}

// Отправка уведомления с учётом лимитов Telegram.
//
// 429 (Too Many Requests) — это НЕ ошибка контента, а просьба подождать
// `parameters.retry_after` секунд. Без явной обработки такой ответ попадал в
// ветку «photo failed, fallback to text», повторная отправка снова получала 429
// и исключение улетало наружу: строка в notifications не записывалась, а
// антидубль не мешал — то есть уведомление терялось до следующего перечитывания
// страницы (для presale-события это сутки). Ждём и повторяем ОДИН раз.
const RATE_LIMIT_MAX_WAIT_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendWithRateLimit(sendFn) {
  try {
    return await sendFn();
  } catch (e) {
    const retryAfter = Number(e && e.parameters && e.parameters.retry_after);
    if (!Number.isFinite(retryAfter) || retryAfter <= 0) throw e;
    const waitMs = Math.min(RATE_LIMIT_MAX_WAIT_MS, retryAfter * 1000);
    console.warn(`telegram rate limit: retry in ${waitMs}ms`);
    await sleep(waitMs);
    return sendFn();
  }
}

// Позиция, которая нашла событие, — ради строки «🔎 Найдено по слову/площадке».
//
// В notifyIfDue приходит только watchId (он нужен и для кнопки заглушки), но
// чтобы подписать карточку, нужны kind/query/title позиции. id у нас уже есть,
// поэтому читаем строку лениво — только когда карточка реально дойдёт до
// отправки (после антидубля и заглушки), и один раз на чат за цикл.
//
// ЗАЧЕМ кэш: обход площадок зовёт notifyIfDue из pending десятки раз, а обход
// событий «добора» — тоже; лишний SELECT на каждое уведомление ничем не оправдан.
// Живёт один цикл (resetNotifyOwnerCache в runCheck), как и venueCityCache.
const notifyOwnerCache = new Map(); // watchId -> { item, expires }
const NOTIFY_OWNER_CACHE_MS = 5 * 60 * 1000;

function resetNotifyOwnerCache() {
  notifyOwnerCache.clear();
}

async function watchItemForNotify(id) {
  if (!id) return null;
  const now = Date.now();
  const hit = notifyOwnerCache.get(id);
  if (hit && hit.expires > now) return hit.item;
  let item = null;
  try {
    item = (await db
      .select({ id: watchItems.id, kind: watchItems.kind, query: watchItems.query, title: watchItems.title })
      .from(watchItems)
      .where(eq(watchItems.id, id))
      .get()) || null;
  } catch {
    item = null; // база не ответила — карточка уйдёт без строки «найдено по»
  }
  notifyOwnerCache.set(id, { item, expires: now + NOTIFY_OWNER_CACHE_MS });
  return item;
}

async function notifyIfDue(chatId, ev, watchId, foundByHint = null) {
  if (!ev.onSale || ev.status === 'cancelled') return false;
  // Строка могла прийти напрямую из базы (свежая проверка) — дополнительных
  // дат в ней нет, берём их из памяти по uid.
  if (!ev.extraDates && ev.uid) ev = withExtraDates(ev);
  const dedupeKey = notificationKey(ev);
  // Проверка антидубля — ДО любых сетевых вызовов. Раньше она стояла позже
  // неявно (afishaWorkingEventUrl внутри), а сам вызов был после неё; но при
  // повторных «бесплатных» проверках каждое уже отправленное событие всё равно
  // доходило до этого места и тратило запрос к странице. Здесь выходим сразу.
  if (await alreadyNotified(chatId, dedupeKey)) return false;
  // Событие заглушено кнопкой «🔕 Больше не уведомлять». Заглушка живёт по
  // НАЗВАНИЮ, а не по позиции: неважно, какая подписка событие нашла — «театр»
  // или подписка на площадку. И по названию БЕЗ ДНЯ: человек глушит спектакль,
  // а не сеанс, поэтому новая дата глушённого спектакля тоже не приходит
  // (isMuted сверяет и дневной ключ, и ключ события целиком).
  if (await isMuted(chatId, dedupeKey)) {
    muteHit({ chatId, dedupeKey });
    return false;
  }
  // Заглушка не нашлась, но у чата есть глушёные события НА ТОТ ЖЕ ДЕНЬ — это
  // самый вероятный случай «нажал, а пришло снова»: ключ разошёлся в названии
  // или дне. Пишем пару в лог (только debug), чтобы причину видеть без БД.
  if (logEnabled.debug) {
    try {
      const sameDay = await findMutedSameDay(chatId, dedupeKey);
      if (sameDay.length) muteNearMiss({ chatId, dedupeKey, dateText: ev.dateText, title: ev.title, mutedKeys: sameDay });
    } catch { /* лог не должен ломать отправку */ }
  }
  // Чат заблокировал бота: отправка всё равно ответит 403. Раз в сутки всё же
  // пробуем (пользователь мог вернуться) — но без падения позиции.
  if (!(await shouldProbeBlockedChat(chatId))) return false;
  // Ссылка на событие «афиши» может вести на «битую» страницу 24afisha.by (500) —
  // подменяем на рабочую (bycard.by), чтобы кнопка «Купить билеты» открывалась.
  let out = ev;
  if (ev.source === 'afisha' && ev.url) {
    try {
      out = { ...ev, url: await afishaWorkingEventUrl(ev.url) };
    } catch { /* оставляем исходную ссылку */ }
  }
  // «Найдено по слову/площадке» — тестовая фича, пока только у владельца
  // (showsFoundLine). Позицию читаем ТОЛЬКО когда строку действительно будем
  // показывать: остальным чатам лишний SELECT в обходе площадок не нужен.
  //
  // foundByHint передаёт вызывающий, когда сам знает, какая позиция принесла
  // событие (добор refillStaleEvents — там позиция уже отобрана по источнику).
  // В остальных путях (обход площадок, проверка позиций) hint = null, и позиция
  // читается из базы по watchId — там watchId и есть нашедшая позиция.
  const foundBy = showsFoundLine(chatId)
    ? (foundByHint || (watchId ? await watchItemForNotify(watchId) : null))
    : null;
  const caption = ticketCaption(out, foundBy);
  const kb = ticketKeyboard(out, watchId, dedupeKey);
  // Telegram отклоняет разметку с 400 «Bad Request: can't parse entities», если
  // в названии/площадке/городе события оказался незакрытый `<`, `&` или битый
  // `<a …>` из чужого HTML. Раньше это ДВАЖДЫ уходило в catch (первая отправка
  // и текстовый фолбэк), а `catch (e2) throw e2` ронял позицию — отсюда «ошибки
  // за сутки при пустом failingItems»: у каждой упавшей позиции failStreak
  // сбрасывался следующим успехом. Вторая попытка идёт БЕЗ parse_mode: текст
  // остаётся читаемым (только без жирного), зато уведомление доставляется.
  // 403 (заблокировал бота) сюда НЕ попадает — он обрабатывается отдельно ниже.
  const isParseError = (err) =>
    Number(err && err.code) === 400 && /parse entities|can't parse|unsupported start tag|unclosed/i.test(String(err && err.description || err && err.message || ''));
  try {
    // Картинка — только если она есть; иначе сразу текстом. Без `out.image`
    // раньше вызывался `sendPhoto` с пустым `photo`: 400 на каждом событии без
    // картинки. Теперь `sendMessage` — это основной путь, а не фолбэк.
    if (out.image) {
      try {
        await sendWithRateLimit(() => api.sendPhoto({
          chat_id: chatId,
          photo: out.image,
          caption,
          parse_mode: 'HTML',
          reply_markup: kb,
        }));
      } catch (e) {
        if (isBlockedError(e)) throw e;
        if (isParseError(e)) {
          console.warn('caption parse error, resending plain:', e.message);
          await sendWithRateLimit(() => api.sendPhoto({
            chat_id: chatId,
            photo: out.image,
            caption,
            reply_markup: kb,
          }));
        } else {
          // Картинка по внешней ссылке может не загрузиться — шлём текстом.
          console.warn('photo failed, fallback to text:', e.message);
          await sendWithRateLimit(() => api.sendMessage({
            chat_id: chatId,
            text: caption + `\n\n${out.url}`,
            parse_mode: 'HTML',
            reply_markup: kb,
          }));
        }
      }
    } else {
      await sendWithRateLimit(() => api.sendMessage({
        chat_id: chatId,
        text: caption,
        parse_mode: 'HTML',
        reply_markup: kb,
      }));
    }
  } catch (e) {
    // 403 — пользователь заблокировал бота. Это не сбой контента и не повод
    // слать текстом: помечаем чат и выходим. Иначе каждая позиция этого чата
    // падала (в проде: 216 «ошибок» в сутки от двух заблокировавших).
    if (isBlockedError(e)) {
      await markChatBlocked(chatId);
      console.warn(`[checker] chat ${chatId} заблокировал бота — позиции приостановлены до разблокировки`);
      return false;
    }
    // Нераспознанный Telegram 400 на разметке (текстовый путь выше без картинки).
    // Повторяем БЕЗ parse_mode, а не только текстом: «сырые» `<a …>` из названия
    // лучше показать явно, чем потерять уведомление (и уронить позицию).
    if (isParseError(e)) {
      console.warn('message parse error, resending plain:', e.message);
      try {
        await sendWithRateLimit(() => api.sendMessage({
          chat_id: chatId,
          text: caption,
          reply_markup: kb,
        }));
      } catch (e3) {
        if (isBlockedError(e3)) {
          await markChatBlocked(chatId);
          console.warn(`[checker] chat ${chatId} заблокировал бота — позиции приостановлены до разблокировки`);
          return false;
        }
        throw e3;
      }
    } else {
      // Текст с разметкой не прошёл по другой причине — последняя попытка
      // плоским текстом, иначе уведомление теряется до следующего перечитывания.
      console.warn('send failed, fallback to text:', e.message);
      try {
        await sendWithRateLimit(() => api.sendMessage({
          chat_id: chatId,
          text: caption + `\n\n${out.url}`,
          reply_markup: kb,
        }));
      } catch (e2) {
        if (isBlockedError(e2)) {
          await markChatBlocked(chatId);
          console.warn(`[checker] chat ${chatId} заблокировал бота — позиции приостановлены до разблокировки`);
          return false;
        }
        throw e2;
      }
    }
  }
  // Отправка прошла — если чат был помечен заблокированным, пометку снимаем
  // (пользователь вернулся).
  await markChatDeliverable(chatId);
  try {
    await db.insert(notifications).values({ chatId, eventId: ev.id, dedupeKey, watchItemId: watchId || null }).run();
  } catch {
    // уникальность (chat, dedupeKey) уже соблюдена конкурентным циклом
  }
  return true;
}

// Пора ли перечитывать уже известное событие. Интервал ЗАВИСИТ ОТ СРОЧНОСТИ:
// задача бота — поймать старт продаж раньше пользователя, поэтому горячие
// события (старт скоро) опрашиваются часто, а далёкие — редко.
//
//   старт <= 7 дней   → RECHECK_HOT_SECONDS   (1 час — билеты появляются/исчезают быстро)
//   старт 8–14 дней   → RECHECK_SECONDS       (3 часа)
//   старт дальше      → RECHECK_PRESALE_SECONDS (сутки), и только если не в продаже
//
// Уже в продаже событие тоже надо перечитывать: билеты могут закончиться и
// снова появиться (возвраты), а перенос/отмена меняют статус. Поэтому для
// горячих интервал одинаков независимо от onSale.
//
// Событие с неизвестной датой — обычный RECHECK_SECONDS (данных мало, угадывать
// нельзя).
const RECHECK_PRESALE_SECONDS = 24 * 60 * 60;
function recheckInterval(known, now) {
  let ts = known.startsAt;
  if (ts instanceof Date) ts = ts.getTime() / 1000;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) {
    // Дата неизвестна: если не в продаже — тоже сутки (проверяли выше), иначе обычный.
    return known.onSale ? RECHECK_SECONDS : RECHECK_PRESALE_SECONDS;
  }
  const daysLeft = (n - now) / 86400;
  if (daysLeft <= RECHECK_HOT_DAYS) return RECHECK_HOT_SECONDS;
  if (daysLeft <= RECHECK_PRESALE_HORIZON_DAYS) return RECHECK_SECONDS;
  // Дальше горизонта: в продаже — перечитываем реже, но всё равно раз в сутки
  // (возвраты билетов возможны даже за месяц до события).
  return RECHECK_PRESALE_SECONDS;
}

// Дальнее предпродажное событие: старт известен и дальше горизонта
// (RECHECK_PRESALE_HORIZON_DAYS), а билетов ещё нет. Такие перечитываются раз
// в сутки (RECHECK_PRESALE_SECONDS), см. recheckInterval.
function isFarPresale(known, now) {
  if (!known || known.onSale) return false;
  let ts = known.startsAt;
  if (ts instanceof Date) ts = ts.getTime() / 1000;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return false;
  return (n - now) / 86400 > RECHECK_PRESALE_HORIZON_DAYS;
}

function needsRecheck(known, now) {
  if (!known || !known.lastCheckedAt) return true;
  const ts = known.lastCheckedAt instanceof Date
    ? known.lastCheckedAt.getTime() / 1000
    : known.lastCheckedAt;
  const age = now - ts;
  const interval = recheckInterval(known, now);
  if (age >= interval) return true;
  return false;
}

// Ссылка на площадку «афиши» умерла (slug переименовали на сайте → 404): без
// починки позиция молча ничего не проверяет (fetchAfishaVenueEvents → venue=null).
// Ищем площадку по названию позиции. Совпадение принимаем только если оно
// однозначное: имя содержит ВСЕ токены названия, покрыто не меньше 75% слов и
// нет конкурента с таким же счётом. Иначе — не угадываем (лучше лог, чем
// подмена одной площадки другой: «Молодёжный театр» vs «Молодёжный театр эстрады»).
function venueNameScore(title, name) {
  const tokens = normText(title).split(' ').filter((t) => t.length >= 3);
  if (!tokens.length) return 0;
  if (!matchesQueryTokens(title, name)) return 0;
  const hay = normText(name);
  // Покрытие считаем по обоим видам — как и matchesQueryTokens: иначе
  // «Бельведер» ↔ «Belvedere» проходит проверку выше, но даёт covered=0 и
  // возвращает 0, и латинские площадки никогда не чинятся.
  const hayLatin = translitRu(name);
  const covered = tokens.filter((t) => hay.includes(t) || hayLatin.includes(translitRu(t))).length;
  if (covered / tokens.length < 0.75) return 0;
  // Штраф за лишние слова в названии площадки: «Мир» (1 слово) сильнее совпадает
  // с кинотеатром «Мир», чем «Джаз-клуб Евгения Владимирова».
  const words = hay.split(' ').filter((w) => w.length >= 3);
  const extra = words.filter((w) => !tokens.some((t) => w.includes(t) || t.includes(w))).length;
  return covered * 10 - extra * 3;
}

// Числовой id площадки из её slug/URL («332-zasluzhennyj-…» → 332). Слаг на
// сайте меняется (площадку переименовывают), а id остаётся навсегда — поэтому
// именно он спасает позицию, когда slug уже мёртв.
function afishaVenueIdFromSlug(slugOrUrl) {
  const s = String(slugOrUrl || '');
  const m = /\/object\/(\d+)-/.exec(s) || /^(\d+)-/.exec(s);
  return m ? m[1] : null;
}

// Совпадает ли строка events с площадкой позиции.
//
// Штатный вид «Мира» в базе — venue='Мир' и id только в uid события
// (`dvornyashki-2d@minsk`), поэтому сравнивать по id из строки невозможно.
// Зато у площадки есть НАЗВАНИЕ, а у события из обхода площадки — та же строка
// `venue` (имя площадки). Сверяем нормализованное имя, убирая родовые слова
// («кинотеатр»), чтобы «Кинотеатр Мир» и «Мир» считались одним и тем же, а
// «Киев» — нет. Если названия сравнить нельзя, считаем строку «своей»:
// лучше лишний раз сходить на сайт, чем молча отправить чужой кинотеатр.
//
// `venueName` — строка, а не объект площадки: объект превращался в
// «[object object]» и сверка всегда отвечала «чужое» (см. вызовы).
//
// ГРАБЛИ: `\b` в JS — это граница по [A-Za-z0-9_], кириллица в `\w` НЕ входит,
// поэтому `\bкинотеатр\b` не срабатывал ВООБЩЕ: «Кинотеатр Мир» оставался
// «кинотеатр мир» и не совпадал с «Мир». Границы считаем юникодными.
// «Арт Кинотеатр ТЦ Европа» и «АртКинотеатр ТЦ Европа» — одна площадка.
const VENUE_ART_CINEMA_RE = /(?<![\p{L}\p{N}])арт[\s-]?кинотеатр(?![\p{L}\p{N}])/gu;
const VENUE_GENERIC_RE = /(?<![\p{L}\p{N}])(кинотеатр|kt|к_т|kino|cinema|artkinoteatr)(?![\p{L}\p{N}])/gu;
// Имя карточки и имя позиции приходят из РАЗНЫХ ответов афиши (schedule
// `objects[].name` и выдача поиска `objects[].name`), поэтому кавычки/дефисы/
// скобки в них могут отличаться («Кинотеатр «Мир»» vs «Кинотеатр Мир»).
// Без этой чистки считалось бы «чужая площадка» и карточка молча терялась.
function stripVenueName(s) {
  return normText(s)
    .replace(VENUE_ART_CINEMA_RE, ' ')
    .replace(VENUE_GENERIC_RE, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function sameVenueRow(row, venueName) {
  if (!row || !venueName) return true;
  const a = stripVenueName(row.venue);
  const b = stripVenueName(venueName);
  if (!a || !b) return true;
  return a === b;
}

async function resolveAfishaVenueUrl(item) {
  const title = String(item.title || item.query || '').trim();
  if (!title) return null;
  const currentSlug = afishaVenueSlugFromUrl(item.eventUrl || '');
  const currentId = afishaVenueIdFromSlug(currentSlug);
  try {
    // Поиск по названию позиции, а если он пуст — по названию без уточнения в
    // скобках. Причина: «Белорусский государственный молодёжный театр (Малая
    // сцена)» поиск не находит ВООБЩЕ (на сайте зал называется «Малый зал»),
    // а по «…молодёжный театр» находятся оба зала — и нужный опознаётся по id.
    const candidates = [title];
    const withoutParen = title.replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (withoutParen && withoutParen !== title) candidates.push(withoutParen);
    let venues = [];
    for (const q of candidates) {
      const res = await searchAfisha(q);
      if (res.venues && res.venues.length) { venues = res.venues; break; }
    }
    const city = item.city || null;
    // Тот же числовой id, что в мёртвой ссылке, — самый надёжный признак: имя
    // могло измениться («Белорусский государственный молодёжный театр» →
    // «… (Большой зал)», slug — «zasluzhennyj-kollektiv-…» → «belorusskij-…»),
    // а id площадки не меняется. Без этой ветки обе площадки Молодёжного театра
    // получали ОДИНАКОВЫЙ счёт 34 и отбрасывались как «неоднозначные» — по 180
    // раз за 2 дня каждая.
    if (currentId) {
      const same = venues.find((v) => afishaVenueIdFromSlug(v.uid || v.url || '') === currentId);
      if (same && same.url) {
        const venue = await fetchAfishaVenue(same.url);
        const listing = afishaVenueListingUrl(venue);
        if (listing) return listing;
      }
    }
    const scored = venues
      .map((v) => ({ v, score: venueNameScore(title, v.name || '') }))
      .filter((x) => x.score > 0)
      .filter((x) => {
        if (!city || city === 'all') return true;
        const vCity = venueCityFromSlug(x.v.uid || '');
        return !vCity || vCity === city;
      })
      .sort((a, b) => b.score - a.score);
    if (!scored.length) return null;
    // «Неоднозначно» — только если конкуренты РАЗНЫЕ площадки. У одного театра
    // бывают залы («Большой зал» / «Малый зал» с одинаковым счётом): выбрать
    // любой правильнее, чем не чинить ссылку вообще — иначе позиция висит
    // мёртвой навсегда и каждый цикл пишет «dead link».
    if (scored.length > 1 && scored[1].score >= scored[0].score) {
      const best = scored[0].score;
      const tied = scored.filter((x) => x.score === best);
      const sameTheatre = tied.every((x) => {
        const a = afishaVenueIdFromSlug(x.v.uid || '');
        return a === afishaVenueIdFromSlug(tied[0].v.uid || '');
      });
      if (!sameTheatre) return null;
    }
    const venue = await fetchAfishaVenue(scored[0].v.url);
    return afishaVenueListingUrl(venue);
  } catch (e) {
    console.warn('venue url resolve failed:', title, e && e.message || e);
    return null;
  }
}

// Проверка позиции-ключевика: поиск по источникам + детали найденных событий.
//
// `fresh` — Map<`<source>:<uid>`, true> уже перечитанных за последние 3 часа
// событий (см. freshEventUids в lib/watch.js). Он нужен, чтобы НЕ списывать
// единицу бюджета за событие, которое всё равно пропустим как свежее.
// Раньше `trySpend` стоял до этой проверки: единица сгорала впустую, а у
// позиции в долге её не оставалось (прод 04.12.2026: 2852 отказа
// perChatDenied при 23% расходе пула — ограничение было в порядке списания,
// а не в размере пула).
async function checkQueryItem(item, budget, ph, fresh = new Map()) {
  let notified = 0;
  const now = Math.floor(Date.now() / 1000);
  const sources = item.source === 'all' || !item.source ? ['afisha', 'ticketpro', 'bezkassira'] : [item.source];
  const city = item.city || null;

  for (const src of sources) {
    if (src === 'ticketpro') {
      const found = await ph.measure('search.ticketpro', () => cachedSearch('ticketpro', item.query, () => searchTicketpro(item.query)));
      // Окно СДВИГАЕТСЯ от цикла к циклу (см. rotationWindow в lib/search-cache.js):
      // раньше всегда проверялись первые 10, и хвост выдачи не видел никто.
      const win = rotationWindow('ticketpro', item.query, found.length, MAX_RESULTS_PER_QUERY);
      if (found.length > MAX_RESULTS_PER_QUERY) record.resultsTruncated('ticketpro');
      for (const ref of found.slice(win.start, win.end)) {
        const known = await findByUid('ticketpro', ref.uid);
        if (known && known.onSale) {
          // Событие уже в базе и в продаже — запроса к сайту нет, платного
          // расхода бюджета тоже: отмечаем как «уведомление без запроса».
          if (await ph.measure('notify', () => notifyIfDue(item.chatId, known, item.id))) { record.notifiedFree(); notified++; }
          continue;
        }
        if (known && known.lastCheckedAt) {
          const ts = known.lastCheckedAt instanceof Date
            ? known.lastCheckedAt.getTime() / 1000
            : known.lastCheckedAt;
          if (now - ts < RECHECK_SECONDS) continue;
        }
        // Свежесть проверяем ДО списания: событие, которое перечитывали недавно,
        // единицу бюджета не тратит. Раньше trySpend стоял выше, и она сгорала.
        if (fresh.get(`ticketpro:${ref.uid}`)) continue;
        // Событие уже прочитано в ЭТОМ цикле другим чатом (та же выдача —
        // типичный случай при 120 подписчиках): сетевого запроса и бюджета нет.
        if (isCheckedThisCycle('ticketpro', ref.uid)) {
          const k = await findByUid('ticketpro', ref.uid);
          if (k && await ph.measure('notify', () => notifyIfDue(item.chatId, k, item.id))) { record.notifiedFree(); notified++; }
          continue;
        }
        if (!budget.trySpend(1, item.chatId)) continue;
        // Полные данные + реальный статус (у ticketpro JSON-LD не помечает
        // отмену/перенос) — берём со страницы события.
        const ev = await ph.measure('detail.ticketpro', () => fetchTicketproEventDetails(ref.url));
        if (!ev) continue;
        // Если выбран конкретный город — фильтруем по городу площадки.
        if (!cityMatchesWatch(city, ev)) continue;
        const up = await upsertEvent(ev);
        if (!up) continue;
        if (await ph.measure('notify', () => notifyIfDue(item.chatId, up.row, item.id))) notified++;
      }
      continue;
    }
    if (src === 'bezkassira') {
      // Источник на паузе после серии сбоев: НЕ кэшируем пустую выдачу — иначе
      // ложное «пусто» переживёт саму паузу (см. isBezkassiraPaused).
      const paused = isBezkassiraPaused();
      if (paused) record.sourceSkipped('bezkassira');
      const found = await ph.measure('search.bezkassira', () => cachedSearch('bezkassira', item.query, () => searchBezkassira(item.query), { cache: !paused }));
      // Скользящее окно: за несколько циклов просматривается вся выдача.
      const win = rotationWindow('bezkassira', item.query, found.length, MAX_RESULTS_PER_QUERY);
      if (found.length > MAX_RESULTS_PER_QUERY) record.resultsTruncated('bezkassira');
      for (const ref of found.slice(win.start, win.end)) {
        const known = await findByUid('bezkassira', ref.uid);
        if (known && known.onSale) {
          if (await ph.measure('notify', () => notifyIfDue(item.chatId, known, item.id))) { record.notifiedFree(); notified++; }
          continue;
        }
        if (known && known.lastCheckedAt) {
          const ts = known.lastCheckedAt instanceof Date
            ? known.lastCheckedAt.getTime() / 1000
            : known.lastCheckedAt;
          if (now - ts < RECHECK_SECONDS) continue;
        }
        // Свежесть — до списания бюджета (см. ticketpro-ветку выше).
        if (fresh.get(`bezkassira:${ref.uid}`)) continue;
        // Уже прочитано в этом цикле другим чатом — без запроса и бюджета.
        if (isCheckedThisCycle('bezkassira', ref.uid)) {
          const k = await findByUid('bezkassira', ref.uid);
          if (k && await ph.measure('notify', () => notifyIfDue(item.chatId, k, item.id))) { record.notifiedFree(); notified++; }
          continue;
        }
        if (!budget.trySpend(1, item.chatId)) continue;
        const ev = await ph.measure('detail.bezkassira', () => fetchBezkassiraEventDetails(ref.url));
        if (!ev) continue;
        // Если выбран конкретный город — фильтруем по городу события.
        if (!cityMatchesWatch(city, ev)) continue;
        const up = await upsertEvent(ev);
        if (!up) continue;
        if (await ph.measure('notify', () => notifyIfDue(item.chatId, up.row, item.id))) notified++;
      }
      continue;
    }
    if (src === 'afisha') {
      const { events: refs, venues } = await ph.measure('search.afisha', () => cachedSearch('afisha', item.query, () => searchAfisha(item.query)));
      // Скользящее окно: за ceil(len/MAX) циклов просматривается вся выдача, а
      // размер окна не растёт (нагрузка на сайты та же — см. rotationWindow).
      const win = rotationWindow('afisha', item.query, refs.length, MAX_RESULTS_PER_QUERY);
      if (refs.length > MAX_RESULTS_PER_QUERY) record.resultsTruncated('afisha');
      // СВЕРКА выдачи — только по окну, которое реально пойдёт в работу.
      // `search[type]=1` отдаёт нечёткие сопутствующие результаты (прод
      // 09.12.2026: «imperial orchestra» → фильм «Сказочные выходные»), а
      // позиция-СОБЫТИЕ уходила проверять чужой URL. Сверять всю выдачу сразу —
      // это десятки бесполезных запросов на промах кэша; окно — ровно то, что
      // нужно, и ровно так же, как «списываем после решения» в бюджете.
      // НЕ фильтруем по названию: поиск «афиши» законно матчит и текст анонса
      // («Достоевский» → «Идиот») — сверка учитывает и его.
      const windowRefs = await ph.measure('search.afisha.verify', () => filterAfishaSearchEvents(item.query, refs.slice(win.start, win.end)));
      for (const ref of windowRefs) {
        // uid city-aware: ищем/создаём запись <slug>@<city>.
        const uid = afishaUidForCity(ref.uid, city);
        const known = await findByUid('afisha', uid);
        if (known && known.onSale) {
          if (await ph.measure('notify', () => notifyIfDue(item.chatId, known, item.id))) { record.notifiedFree(); notified++; }
          continue;
        }
        if (known && known.lastCheckedAt) {
          const ts = known.lastCheckedAt instanceof Date
            ? known.lastCheckedAt.getTime() / 1000
            : known.lastCheckedAt;
          if (now - ts < RECHECK_SECONDS) continue;
        }
        // Свежесть — до списания бюджета (см. ticketpro-ветку выше). uid
        // «афиши» city-aware, поэтому проверяем ровно тот же ключ, что в events.
        if (fresh.get(`afisha:${uid}`)) continue;
        // Уже прочитано в этом цикле другим чатом — без запроса и бюджета.
        if (isCheckedThisCycle('afisha', uid)) {
          const k = await findByUid('afisha', uid);
          if (k && await ph.measure('notify', () => notifyIfDue(item.chatId, k, item.id))) { record.notifiedFree(); notified++; }
          continue;
        }
        if (!budget.trySpend(1, item.chatId)) continue;
        // Наличие по городу — через schedule API (надёжно, включая кино).
        // По умолчанию (city не задан) проверяем только город из URL результата
        // (обычно Минск), НЕ все города, чтобы не создавать поток запросов.
        const targetCity = (city && city !== 'all') ? city : afishaCityFromUrl(ref.url);
        const { onSale, event: ev } = await ph.measure('detail.afisha', () => withCityProbe(
          (onProbe) => fetchAfishaCityAvailability(ref.url, targetCity, onProbe),
        ));
        if (!onSale || !ev) continue;
        // Если выбран конкретный город — фильтруем по фактическому городу события.
        // Фолбэк по JSON-LD подменяет сегмент города в URL, а сайт может отдать
        // событие другого города (напр. могилёвский спектакль по ссылке /minsk/):
        // без этой сверки уведомление уходит на «минскую» позицию. Та же проверка,
        // что и в ветках ticketpro/bezkassira выше.
        if (!cityMatchesWatch(city, ev)) continue;
        const up = await upsertEvent(ev);
        if (!up) continue;
        if (await ph.measure('notify', () => notifyIfDue(item.chatId, up.row, item.id))) notified++;
      }
      // Площадки из того же поиска: афиша ищет и по названиям площадок, поэтому
      // запрос «РТБД», «Театр кукол», «Бельведер» отдаёт объект (площадку), а не
      // событие. Без этой ветки такие подписки никогда не срабатывали.
      // Обхода здесь нет: только постановка в venue_queue, обход — runVenueCrawl.
      await ph.measure('enqueue.venues', () => notifyFromAfishaVenues(item, venues, city));
    }
  }
  return notified;
}

// Проверка наличия события «Афиши» по городу (schedule API, при city='all' —
// до MAX_CITY_PROBES городов). Источник сам сообщает, сколько запросов к городам
// он сделал (onProbe), иначе в статистику попал бы «1 город на позицию».
// Вторая метрика — сколько всего позиций-событий вообще запрашивалось.
async function withCityProbe(promise, onProbe = () => record.cityProbe(1)) {
  try {
    const res = await promise(onProbe);
    return res || { onSale: false, event: null };
  } catch (e) {
    throw e;
  }
}

// Площадки из результатов поиска «афиши» → уведомления по их событиям.
//
// Раньше здесь же был и обход: фильтр → slice(0, MAX_VENUE_RESULTS_PER_QUERY) →
// сразу fetchAfishaVenueEvents с троттлингом в Set по времени запуска процесса.
// Прод показал, что от этого толку мало: за сутки 85 обходов против 1296
// отказов троттлинга, а `venueQuotaHit` рос 3 раза за КАЖДЫЙ цикл (всегда одни и
// те же площадки из головы выдачи, хвост — никогда).
//
// Теперь функция только РЕГИСТРИРУЕТ кандидатов в очереди (venue_queue), а сами
// обходы делает runVenueCrawl() в начале цикла, с бюджетом на весь цикл. Площадка,
// которую не успели или которую отложила срочность, не теряется — у неё есть dueAt.
// Ротация выдачи больше не нужна: ротацию делает планировщик (по dueAt).
async function notifyFromAfishaVenues(item, venues, city) {
  if (!Array.isArray(venues) || !venues.length) return 0;
  const now = Math.floor(Date.now() / 1000);
  let added = 0;
  // Разные позиции-ключевики («театр» и «Театр») находят ОДНИ И ТЕ ЖЕ площадки.
  // Без этой защиты каждая такая позиция заводила свою запись очереди, и один и
  // тот же сайт обходился два-три раза за цикл (в проде: 13 записей на 9
  // уникальных площадок). Ключ — URL площадки, а не позиция. Запись при этом
  // «достаётся» всем подходящим позициям: при обходе уведомления улетают всем
  // чатам, чей поиск её нашёл (см. recipients в runVenueCrawl).
  const seen = new Set();
  for (const v of venues) {
    if (!v || !v.url) continue;
    // Точный город площадки знает только сама площадка; если пользователь выбрал
    // конкретный город — отбираем по городу из slug (см. venueCityFromSlug).
    if (city && city !== 'all') {
      const vCity = venueCityFromSlug(v.uid || '');
      if (vCity && vCity !== city) continue;
    }
    // Поиск афиши матчит и по другим полям, поэтому сверяем имя площадки с
    // токенами запроса. Сравнение с транслитом: «Бельведер» → «Belvedere».
    if (!matchesQueryTokens(item.query, v.name || '')) continue;
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    // Новая площадка обходится в ЭТОМ цикле (dueAt = сейчас), потому что цикл
    // читает очередь уже после обхода позиций (см. порядок в runCheck).
    if (await enqueueVenue({ watchItemId: item.id, chatId: item.chatId, venue: v, dueAt: now })) added += 1;
  }
  if (added) record.queryVenueEnqueued(added);
  // Возвращаем число НОВЫХ записей очереди: уведомления по площадкам отправит
  // runVenueCrawl (площадке из поиска нужен обход, а не мгновенная отправка).
  // Ноль здесь означал «позиция ничего не сделала» и мешал бы будущему учёту.
  return added;
}

// Площадка в очереди не открылась → пробуем понять, переименовали её или она умерла.
//
// Проблема, которую это решает: сайт меняет slug'и («5148-brestskij-teatr-kukol» →
// «5148-zasluzhennyj-kollektiv-respubliki-belarus-brestskij-teatr-kukol»). Поиск
// находит НОВЫЙ slug, enqueueVenue создаёт для него ОТДЕЛЬНУЮ запись (ключ —
// item+slug), а старая 404-запись остаётся навсегда: каждые 1–12 часов она тратит
// запрос и поднимает счётчик «битых». В проде одна такая давала 40 срабатываний
// за сутки при 4 реальных записях.
//
// Ищем по НАЗВАНИЮ (title), а не по slug: название переживает переименование.
// Принимаем только однозначное совпадение — та же логика, что в
// resolveAfishaVenueUrl для позиций kind='venue': лучше не чинить, чем подменить
// одну площадку другой («Молодёжный театр» vs «Молодёжный театр эстрады»).
//
// Возвращает { url } новую ссылку или null, если починить не удалось.
async function tryRepairVenueSlug(row) {
  const title = String(row.title || '').trim();
  if (!title) return null;
  try {
    const { venues } = await searchAfisha(title);
    const currentSlug = String(row.slug || '');
    const scored = (venues || [])
      .filter((v) => v && v.url && String(v.uid || '') !== currentSlug)
      .map((v) => ({ v, score: venueNameScore(title, v.name || '') }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (!scored.length) return null;
    // Неоднозначно — не угадываем (иначе можно переключить на чужую площадку).
    if (scored.length > 1 && scored[1].score >= scored[0].score) return null;

    const found = scored[0].v;
    const renamed = await renameVenue(row.id, {
      slug: String(found.uid || ''),
      url: found.url,
      title: found.name || title,
    });
    if (!renamed) return null;
    console.log(`[checker] venue slug repaired: ${currentSlug} -> ${found.uid}`);
    return { url: found.url };
  } catch (e) {
    console.warn('venue slug repair failed:', row.slug, e && e.message || e);
    return null;
  }
}

// Город получателя записи venue_queue.
//
// В очереди хранится только watch_item_id, а сам город позиции — в watch_items.
// Спрашиваем его один раз на цикл и запоминаем в памяти процесса: обход
// рассылает уведомления десяткам записей, и запрос на каждую незачем.
// Кэш живёт один цикл (resetVenueCityCache в runCheck) — иначе старый город
// пережил бы правку позиции в мини-приложении.
const venueCityCache = new Map(); // watchItemId -> { city, expires }

function resetVenueCityCache() {
  venueCityCache.clear();
}

async function watchItemCity(id) {
  if (!id) return null;
  const now = Date.now();
  const hit = venueCityCache.get(id);
  if (hit && hit.expires > now) return hit.city;
  let city = null;
  try {
    const row = await db
      .select({ city: watchItems.city })
      .from(watchItems)
      .where(eq(watchItems.id, id))
      .get();
    city = row ? row.city || null : null;
  } catch {
    city = null; // база не ответила — не фильтруем, уведомление важнее
  }
  venueCityCache.set(id, { city, expires: now + VENUE_CITY_CACHE_MS });
  return city;
}

// Должен ли этот получатель получить событие площадки.
//
// ЗАЧЕМ: раньше обход рассылал события площадки ВСЕМ позициям, чей поиск её
// нашёл, не спрашивая город получателя. В проде гомельский спектакль «451 градус
// по Фаренгейту» пришёл по минской подписке на «Театр»: город позиции
// фильтровался только на этапе постановки площадки в очередь — по slug, а у
// площадок без города в slug эта проверка не срабатывала вовсе.
async function crawlRecipientWantsCity(recipient, ev) {
  // Нет позиции — нет и города, по которому фильтровать. Раньше watchItemCity(null)
  // возвращал null, а cityMatchesWatch(null, ev) = true, и событие уходило БЕЗ
  // проверки города. Это была дыра в обходе площадок (в проде её маскировало то,
  // что watch_item_id в venue_queue не бывает NULL, но полагаться на это нельзя).
  if (!recipient || !recipient.watchItemId) {
    record.venueCitySkipped();
    logSkip({
      id: recipient && recipient.watchItemId || null,
      reason: 'city-no-item',
      detail: { chatId: recipient && recipient.chatId, venue: recipient && recipient.slug },
    });
    return false;
  }
  const city = await watchItemCity(recipient.watchItemId);
  if (cityMatchesWatch(city, ev)) return true;
  record.venueCitySkipped();
  logSkip({
    id: recipient.watchItemId,
    reason: 'city-mismatch',
    detail: { chatId: recipient.chatId, venue: recipient.slug, watchCity: city, evCity: ev.city || null },
  });
  return false;
}

// Обход площадок из очереди — в начале цикла, с общим лимитом на цикл.
//
// Берём до VENUE_QUEUE_PER_CYCLE записей с наступившим dueAt, обходим их
// детерминированно (fetchAfishaVenueEvents), уведомления шлём ПОСЛЕ обхода — иначе
// отправка внутри цикла съедала бы бюджет обхода (именно так терялись площадки).
// Сдвиг dueAt делается ДО обхода: если обход упадёт, запись не останется
// «просроченной навсегда».
async function runVenueCrawl({ budget }) {
  const now = Math.floor(Date.now() / 1000);
  // Ждёт ли что-то обхода вообще — нужно для honest-статистики «сколько в очереди».
  const waiting = await dueVenueCount(now);
  if (waiting) record.venueQueueWaiting(waiting);
  // Берём просроченные, а если их меньше лимита — ДОБИРАЕМ ближайшие по сроку.
  // Иначе на тихом часу (4 площадки к обходу при лимите 12) цикл простаивал,
  // хотя бюджет был свободен. Добор не ломает приоритет: просроченные идут первыми.
  const rows = await dueVenues(VENUE_QUEUE_PER_CYCLE, now);
  if (rows.length < VENUE_QUEUE_PER_CYCLE) {
    const extra = await upcomingVenues(VENUE_QUEUE_PER_CYCLE - rows.length, now);
    if (extra.length) {
      rows.push(...extra);
      record.venueQueueEarly(extra.length);
    }
  }
  if (!rows.length) return 0;

  const crawlStartedMs = Date.now();
  const deadline = crawlStartedMs + VENUE_CRAWL_BUDGET_MS;
  // Уведомления копим здесь, а не шлём на месте: отправка — сетевой вызов
  // Telegram, он не должен отнимать время у обхода площадок.
  const pending = [];
  // Один и тот же URL площадки может стоять в очереди от нескольких позиций
  // («театр» и «Театр» ищут одно и то же). Страницу обходим ОДИН раз, а
  // уведомления рассылаем всем заинтересованным чатам.
  const byUrl = new Map();
  let crawled = 0;

  // ── Шаг 1: группировка по URL ──────────────────────────────────────────────
  // Один и тот же URL площадки может стоять в очереди от нескольких позиций
  // («театр» и «Театр» ищут одно и то же). Группируем заранее, чтобы скачать
  // страницу ОДИН раз и разослать уведомления всем получателям.
  for (const row of rows) {
    const group = byUrl.get(row.url);
    if (group) group.push(row);
    else byUrl.set(row.url, [row]);
  }

  // ── Шаг 2: скачивание страниц — ПАРАЛЛЕЛЬНО ────────────────────────────────
  // Раньше площадки обходились строго последовательно, и цикл упирался в сумму
  // времени всех страниц: в проде один обход занимал 56 секунд на 4 площадки.
  // Страницы независимы, поэтому качаем их параллельно (не больше
  // VENUE_CRAWL_CONCURRENCY одновременно — вежливость к сайту важнее скорости).
  // Обработка событий ниже идёт ПОСЛЕДОВАТЕЛЬНО: там расходуется бюджет, и
  // параллельный расход сделал бы счётчики недетерминированными.
  const urls = [...byUrl.keys()];
  const fetched = new Map();
  let cursor = 0;
  // Сколько URL не успели скачать из-за времени. Их НЕ трогаем в шаге 3: у них
  // нет страницы, и проверка «page === null» приняла бы это за «площадка не
  // открылась» → failVenueGroup с backoff до 12 ч на ЖИВУЮ площадку.
  const notFetched = new Set();
  // deadline общий на всю фазу скачивания, а не на каждый запрос: 16 площадок по
  // 3 запроса с таймаутом 4 с при 3 воркерах — это до 60 с суммарно.
  //
  // ГРАБЛИ: метрика «обход площадок N% от лимита» считает ТОЛЬКО время этой
  // функции, а не всю стоимость цикла. Поэтому «10% от лимита» в отчёте не
  // значит «обход дешёвый»: 1925 мс из 20 000 — это сумма по 1053 обходам, то
  // есть ~2 мс на обход, за которые не скачивается даже одна страница. Основную
  // цену платит обработка событий ниже (база на каждое событие + upsert +
  // отправка уведомлений) и она в VENUE_CRAWL_BUDGET_MS не входит вовсе.
  const worker = async () => {
    while (cursor < urls.length) {
      if (Date.now() > deadline) { record.venueCrawlTruncated('time'); return; }
      const url = urls[cursor++];
      try {
        fetched.set(url, await fetchAfishaVenueEvents(url));
      } catch (e) {
        console.warn('venue queue crawl failed:', url, e && e.message || e);
        fetched.set(url, null);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(VENUE_CRAWL_CONCURRENCY, urls.length) }, worker));
  for (const url of urls) if (!fetched.has(url)) notFetched.add(url);
  if (notFetched.size) {
    // Уже обойдённые успели подтянуть срок в шаге 3; остальным ставим «скоро»,
    // чтобы их взял следующий цикл (иначе dueAt останется просроченным и они
    // снова встанут в голову списка — но это уже не потеря, а просто порядок).
    for (const url of notFetched) {
      const group = byUrl.get(url) || [];
      for (const r of group) {
        // Не трогаем уже «битую» запись: её не скачали из-за дедлайна, а не
        // потому, что площадка ожила. Иначе отметка failing и счётчик сбоев
        // сбрасывались бы просто от нехватки времени в цикле.
        await rescheduleVenue(r.id, { dueAt: now + VENUE_RETRY_DEFERRED_SEC, cursor: r.cursor || 0, failing: !!r.failing });
      }
    }
  }

  // ── Шаг 3: обработка событий — последовательно, с бюджетом ────────────────
  for (const row of rows) {
    // Площадку, которую не успели скачать, пропускаем ЦЕЛИКОМ: страницы нет, а
    // «нет страницы» ниже означает «сайт не открылся» → failVenueGroup с backoff
    // до 12 ч на ЖИВУЮ площадку. Дедлайн здесь больше не проверяем: обрыв
    // обработки посреди группы оставлял остальные строки с просроченным dueAt, и
    // именно это выглядело в отчёте как «отложено по бюджету 1052».
    if (notFetched.has(row.url)) continue;
    if (budget.left() <= 0) { record.venueCrawlTruncated('budget'); break; }
    const group = byUrl.get(row.url);
    if (!group || group[0] !== row) {
      // Не первая запись своей группы — страница уже обработана, здесь только
      // получателя добавляют (см. pending внутри обработки первой записи).
      continue;
    }

    const page = fetched.get(row.url);
    let venue = page ? page.venue : null;
    let found = page ? page.events : [];
    if (!venue) {
      // Площадка не открылась. Причин две, и обрабатывать их надо по-разному:
      //   1. slug ПЕРЕИМЕНОВАЛИ на сайте (частое: «5148-brestskij-teatr-kukol» →
      //      «5148-zasluzhennyj-…-brestskij-teatr-kukol»). Тогда поиск по названию
      //      найдёт новый адрес — подменяем slug и обходим сразу, без backoff.
      //      Иначе мёртвая запись висит в очереди вечно и «битых» растёт: в проде
      //      одна такая давала 40 срабатываний за сутки.
      //   2. Временный сбой сети/сайта — тут нужен backoff, иначе долбёж каждый цикл.
      const renamed = await tryRepairVenueSlug(row);
      if (renamed) {
        record.venueQueueRenamed();
        // Перечитываем уже по новому адресу в этом же цикле.
        try {
          const retry = await fetchAfishaVenueEvents(renamed.url);
          if (retry.venue) {
            venue = retry.venue;
            found = retry.events;
            // Ключ группы остаётся СТАРЫМ (row.url): по нему ниже ищутся
            // получатели и вызывается rescheduleVenue. Удалять запись из byUrl
            // нельзя — вторая половина группы ссылается на этот же ключ.
          }
        } catch { /* ниже уйдёт в backoff */ }
      }
      if (!venue) {
        // 404 «Model not found» — постоянная причина: площадки больше нет в
        // каталоге. Локальная проверка (удалённый парсер 404 не различает)
        // позволяет после VENUE_404_DROP_AFTER подряд таких сбоев удалить
        // строки очереди и один раз показать это в дневной сводке. Лишний
        // запрос к API делаем только на пороговой попытке: до неё исход
        // «404 или временный сбой» всё равно ни на что не влияет.
        const attemptNo = Math.max(0, Number(row.failCount) || 0) + 1;
        const notFound = attemptNo >= VENUE_404_DROP_AFTER
          ? await afishaVenueNotFound(row.url)
          : false;
        // ГРАБЛИ: VENUE_QUERY_RECHECK_MS — в МИЛЛИСЕКУНДАХ, а dueAt — в
        // СЕКУНДАХ. Без деления на 1000 запись уезжала на +41 день.
        //
        // Помечаем ВСЮ группу (все строки с этим url), а не только первую:
        // страницу качали один раз на группу, значит и провал общий. Иначе
        // вторая строка оставалась с failing=0 и просроченным dueAt, и
        // следующий цикл снова шёл на тот же мёртвый адрес — в проде это дало
        // 40 «сбоев площадок» за сутки при 2 реально битых.
        const failInfo = await failVenueGroup(row.url, { notFound });
        record.venueQueueFailed();
        if (failInfo.dropped) {
          record.venueQueueDropped(failInfo.rows);
          console.warn(`[checker] venue gone (404), dropped ${failInfo.rows} queue row(s): ${row.url}`);
        }
        continue;
      }
    }

    record.queryVenueTried();
    crawled += 1;
    record.venueEventsSeen(found.length);

    // Свежие идут первыми — тогда при исчерпании бюджета обрабатываем то, что
    // скоро начнётся, а не сетку с прошлого месяца.
    const fresh = found.filter((ev) => !isPastEvent(ev.startsAt, now));
    record.venueEventPastSkipped(found.length - fresh.length);
    fresh.sort((a, b) => (Number(a.startsAt) || Infinity) - (Number(b.startsAt) || Infinity));

    // Продолжаем с курсора, если он задан и ещё влезает в сетку; иначе сначала.
    const start = row.cursor > 0 && row.cursor < fresh.length ? row.cursor : 0;
    const slice = fresh.slice(start, start + MAX_VENUE_EVENTS);
    if (start + MAX_VENUE_EVENTS < fresh.length) record.venueEventsTruncated();

    // Дешёвая разведка ДО планирования: сколько событий этого среза реально
    // требует запроса. Уже в продаже (known.onSale) и «свежие» (needsRecheck=false)
    // обходятся без сети и без бюджета — именно они дают уведомления. Если таких
    // событий больше, чем осталось бюджета, площадку лучше поставить в начало
    // следующего цикла, чем обработать половину: иначе курсор уедет вперёд, а
    // непроверенный хвост среза перезапишется на следующем круге.
    const preview = [];
    let needsWork = 0;
    for (const ev of slice) {
      const known = await findByUid('afisha', ev.uid);
      // Уже прочитано в этом цикле (другой площадкой/ключевиком) — считаем
      // «бесплатным»: страницу не читаем, бюджет не тратим, но получателям
      // уведомление отправим по данным из базы (см. checkedThisCycle).
      const free = !!known && (known.onSale || !needsRecheck(known, now) || isCheckedThisCycle('afisha', ev.uid));
      preview.push({ ev, known, free });
      if (!free) needsWork += 1;
    }
    // Частичная обработка вместо «всё или ничего». Раньше площадка с 30 событиями
    // откладывалась ЦЕЛИКОМ, когда бюджета хватало на 20 — и так каждый цикл, до
    // бесконечности (в проде deferred=6 при свободных 17 единицах). Теперь берём
    // столько событий, сколько влезает, и запоминаем курсор: следующая порция —
    // на следующем витке, хвост не теряется.
    const affordable = Math.min(needsWork, budget.left());
    if (affordable <= 0) {
      // Две РАЗНЫЕ причины, и путать их нельзя (в проде это вечно выглядело как
      // «отложено ≈ обойдено»):
      //   1. needsWork === 0 — все события среза уже в базе и либо в продаже,
      //      либо свежие. Это НЕ долг и НЕ «отложено по бюджету»: площадку
      //      перечитываем по обычной срочности, а не через 5 минут. Иначе
      //      очередь всегда «просрочена», и её обход зациклен.
      //   2. budget.left() <= 0 — бюджет обхода правда кончился, а работа есть.
      //      Вот это — долг: короткий срок и счётчик deferred.
      const noWork = needsWork <= 0;
      const nextDue = noWork
        ? now + Math.round(venueIntervalMs(fresh.map((ev) => ev.startsAt), now) / 1000)
        : now + VENUE_RETRY_DEFERRED_SEC;
      for (const r of byUrl.get(row.url)) {
        await rescheduleVenue(r.id, { dueAt: nextDue, cursor: start, failing: false });
      }
      // Бесплатные уведомления (событие уже в базе и в продаже) отправляем сразу —
      // они не требуют бюджета.
      for (const p of preview) {
        if (!p.free || !p.known) continue;
        for (const r of byUrl.get(row.url)) pending.push({ row: r, ev: p.known, free: true });
      }
      if (!noWork) {
        record.venueCrawlDeferred();
        record.venueQueueDeferred();
      }
      continue;
    }

    // Бюджета хватает на весь срез — планируем следующий обход и обрабатываем.
    // Иначе обработаем урезанную порцию и оставим курсор на непрочитанном.
    const limited = affordable < needsWork;
    let consumed = 0;
    let lastIndex = start - 1;
    for (let i = 0; i < preview.length; i++) {
      if (preview[i].free) { lastIndex = start + i; continue; }
      if (consumed >= affordable) break;
      consumed += 1;
      lastIndex = start + i;
    }
    // Курсор — позиция в ПОЛНОМ списке fresh, а не в slice. Считать «slice
    // закончился → начинай сначала» нельзя, пока порция урезана: иначе при
    // бюджете, которого не хватает на всю сетку, курсор каждый цикл сбрасывался
    // в 0 и площадка заново обходила те же первые события (уведомления не
    // повторялись благодаря антидублю, но бюджет сгорал впустую).
    const reachedEnd = lastIndex + 1 >= fresh.length;
    const nextCursor = (reachedEnd && !limited) ? 0 : lastIndex + 1;
    // При нехватке бюджета возвращаемся скоро (долг, а не расписание).
    const nextDue = limited
      ? now + VENUE_RETRY_DEFERRED_SEC
      : now + Math.round(venueIntervalMs(fresh.map((ev) => ev.startsAt), now) / 1000);
    if (limited) { record.venueCrawlDeferred(); record.venueQueueDeferred(); }
    // Планируем следующий обход ДО самой работы: падение внутри не оставит запись
    // в состоянии «просрочена, обходим каждый цикл». Остальные записи этой же
    // площадки (другие позиции) получают тот же срок — сайт уже обойдён.
    for (const r of byUrl.get(row.url)) {
      await rescheduleVenue(r.id, { dueAt: nextDue, cursor: nextCursor, failing: false });
    }

    let spentHere = 0;
    for (const { ev, known, free } of preview) {
      // Получатели — все позиции, чей поиск нашёл эту площадку.
      const targets = byUrl.get(row.url);
      if (free) {
        // Карточка — из ДАННЫХ ЭТОЙ ПЛОЩАДКИ (ev), а не из строки базы (known).
        // В events одна строка на событие (`<slug>@<город>`), а кино играет его
        // в десятках залов: venue в строке — тот, что записал последний путь
        // (обычно «ближайший сеанс» из pages/events, т.е. чужой кинотеатр).
        // Прод 10.12.2026: подписка на площадку «Мир» получила карточку с
        // «Комсомольца» и его временем сеанса. known решает только «было в
        // продаже / свежее», подпись же обязана совпадать с обойдённой площадкой.
        const card = {
          ...(known || {}),
          ...ev,
          id: known && known.id,
          image: ev.image || (known && known.image) || null,
          // Обход строит событие ТОЛЬКО при открытом сеансе — значит оно в
          // продаже, даже если чужой путь записал в строку nosale.
          onSale: true,
          status: 'onsale',
        };
        if (known && known.onSale) {
          // В pending кладём только то, что ещё НЕ отправлено этому чату.
          // Без этой проверки каждое уже доставленное «в продаже» событие
          // возвращалось в очередь уведомлений на каждом цикле, и notifyIfDue
          // (антидубль + запрос за рабочей ссылкой) вызывался заново 24 раза за
          // цикл — это и растягивало цикл с 30 до 280 секунд.
          let queued = 0;
          for (const r of targets) {
            if (await alreadyNotified(r.chatId, notificationKey(card))) continue;
            if (!(await crawlRecipientWantsCity(r, card))) continue;
            pending.push({ row: r, ev: card, free: true });
            queued += 1;
          }
          if (!queued) record.skippedFresh();
        } else {
          // Не в продаже, но прочитано в этом цикле: страницу не читаем, однако
          // отправить по свежим данным из базы всё равно нужно — иначе у второго
          // чата уведомление потеряется до следующего цикла.
          let queued = 0;
          for (const r of targets) {
            if (!known) break;
            if (await alreadyNotified(r.chatId, notificationKey(card))) continue;
            if (!(await crawlRecipientWantsCity(r, card))) continue;
            pending.push({ row: r, ev: card, free: true });
            queued += 1;
          }
          if (!queued) record.skippedFresh();
        }
        continue;
      }
      if (spentHere >= affordable) break;
      // Бюджет тратим один раз на событие (страницу читаем одну).
      // Квоту «на чат» здесь НЕ применяем: она — про справедливое деление между
      // ПОЗИЦИЯМИ списка, а тут мы уже внутри позиции-ключевика, которая свою
      // квоту получила в runCheck. Иначе у чата с квотой 2 из 4 найденных им
      // площадок проверялись только 2, и остальные не проверялись НИКОГДА
      // (в проде: item 84 — квота 2, площадок 4).
      budget.spend(1);
      spentHere += 1;
      const up = await upsertEvent(ev);
      if (!up) continue;
      for (const r of targets) {
        if (!(await crawlRecipientWantsCity(r, up.row))) continue;
        pending.push({ row: r, ev: up.row });
      }
    }
    // Счётчики отложенного роста НЕ здесь: они пишутся в двух реальных точках
    // откладывания (нет бюджета на весь срез и урезанная порция). Здесь стоял
    // `if (deferred)` с несуществующей переменной — ReferenceError на каждом
    // проходе цикла, который ловился внешним try/catch: обход молча падал
    // после первой группы, а уведомления остальных площадок не уходили.
  }

  if (crawled) record.venueQueueCrawled(crawled);
  record.venueCrawlRun(Date.now() - crawlStartedMs);
  record.queryVenueSkipped(Math.max(0, waiting - rows.length));
  // Сколько РАЗНЫХ площадок сейчас помечено битыми. Счётчик venueQueueFailed
  // суммирует события за сутки: одна мёртвая запись, которую переопрашивают
  // каждые 1–12 часов, давала «40 битых» при четырёх реальных. В отчёте нужно
  // именно это число — сколько площадок не работает прямо сейчас.
  record.venueQueueFailingNow(await failingVenueCount());

  // Отправка уведомлений — после обхода, чтобы не тратить его бюджет.
  let notified = 0;
  for (const { row, ev, free } of pending) {
    try {
      if (await notifyIfDue(row.chatId, ev, row.watchItemId)) {
        // free = событие уже лежало в базе в продаже, страницу не читали и
        // бюджет не тратили — это «уведомление без запроса к сайту».
        if (free) record.notifiedFree();
        notified += 1;
      }
    } catch (e) {
      console.warn('venue queue notify failed:', row.slug, e && e.message || e);
    }
  }
  return notified;
}

async function checkEventItem(item, budget, ph = phaseTimer()) {
  const url = item.eventUrl;
  if (!url) return 0;
  const now = Math.floor(Date.now() / 1000);
  const isAfisha = /24afisha\.by|bycard\.by/.test(url);
  const city = item.city || null;
  // Сколько единиц бюджета ушло на сетевые запросы внутри позиции. Нужно,
  // чтобы runCheck не путал «потратила 0» с честным отказом (см. ниже).
  let unitSpent = 0;

  if (/bezkassira\.by/i.test(url)) {
    // Свежую запись перечитывать не нужно: notifyIfDue по ней либо уже сработал,
    // либо не сработает (нет продажи) — поэтому просто выходим.
    const known = await findEventByUrl(url);
    if (known && !needsRecheck(known, now)) {
      record.skippedFresh();
      logSkip({ id: item.id, reason: 'fresh' });
      // Уведомление НЕ требует бюджета: данные уже в базе, запроса нет. Раньше
      // здесь стоял просто return, и «свежее, но не отправленное» терялось до
      // следующего перечитывания страницы (в проде — сутки для presale-событий).
      if (await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    // Событие уже прочитано в этом цикле (та же ссылка у другого чата) —
    // сетевого запроса и бюджета нет, только отправка.
    if (known && isCheckedThisCycle(known.source || 'bezkassira', known.uid)) {
      if (await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    // Бюджет тратится после проверки на свежесть: повторной записи страницы нет.
    if (budget && !budget.trySpend(1, item.chatId)) {
      record.noBudget();
      logSkip({ id: item.id, reason: 'no-budget' });
      // Продажа могла стать известна раньше — отправляем бесплатно, а не ждём.
      if (known && await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    // Единица оплачена и страница сейчас будет прочитана — позиция тратит
    // бюджет даже если в базе ещё нет записи события.
    if (budget) {
      unitSpent += 1;
      item.unitsSpent = unitSpent;
    }
    const ev = await ph.measure('detail.bezkassira', () => fetchBezkassiraEventDetails(url));
    if (!ev) {
      record.emptyResult();
      return 0;
    }
    const up = await upsertEvent(ev);
    if (!up) {
      record.emptyResult();
      return 0;
    }
    if (!(await notifyIfDue(item.chatId, up.row, item.id))) {
      record.notOnSale();
      return 0;
    }
    return 1;
  }

  if (!isAfisha) {
    const known = await findEventByUrl(url);
    if (known && !needsRecheck(known, now)) {
      record.skippedFresh();
      logSkip({ id: item.id, reason: 'fresh' });
      if (await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    // Уже прочитано в этом цикле — без запроса и бюджета (см. checkedThisCycle).
    if (known && isCheckedThisCycle(known.source || 'ticketpro', known.uid)) {
      if (await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    // УЖЕ В ПРОДАЖЕ И НЕ ТРЕБУЕТ ПЕРЕЧИТЫВАНИЯ: страницу не открываем вообще,
    // бюджет не тратим — только уведомление по данным из базы.
    // ЗАЧЕМ (прод 05.12.2026): 56 позиций-событий у обычных людей проверяются
    // ОДНОЙ страницей, а не поиском. У этих чатов квота 1–3, и каждый такой
    // показ кромсал её впустую — отсюда вечный долг 177 при detail_denied=0.
    // Ключевики этот путь уже имели (known.onSale → continue), прямые ссылки —
    // нет, и честную квоту сдерживала только пересрочка needsRecheck.
    if (known && known.onSale && !needsRecheck(known, now)) {
      record.skippedFresh();
      logSkip({ id: item.id, reason: 'fresh-onsale' });
      if (await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    if (budget && !budget.trySpend(1, item.chatId)) {
      record.noBudget();
      logSkip({ id: item.id, reason: 'no-budget' });
      if (known && await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
    if (budget) {
      unitSpent += 1;
      item.unitsSpent = unitSpent;
    }
    // У Ticketpro городского выбора нет: один запрос страницы = одна «проверка».
    //
    // ВАЖНО: здесь НЕЛЬЗЯ оборачивать вызов в withCityProbe. Тот хелпер сделан
    // для «афиши» и при неудаче подменяет результат на { onSale: false, event: null }.
    // Функция ticketpro возвращает КАРТОЧКУ события, а не пару {onSale, event},
    // поэтому подстановка проходила проверку `if (!ev)` и уходила в upsertEvent
    // без source/uid → «NOT NULL constraint failed: events.source» на каждом цикле
    // (в проде: 14 ошибок в сутки у позиции с исчезнувшим со сайта событием).
    const ev = await ph.measure('detail.ticketpro', () => fetchTicketproEventDetails(url));
    if (!ev) {
      record.emptyResult();
      return 0;
    }
    const up = await upsertEvent(ev);
    if (!up) {
      record.emptyResult();
      return 0;
    }
    return (await ph.measure('notify', () => notifyIfDue(item.chatId, up.row, item.id))) ? 1 : 0;
  }

  // Наличие по городу берём из schedule API «афиши» (надёжно, включая кино).
  // city = null → только город из URL события (обычно Минск), НЕ все города (иначе
  // будет лишний поток запросов к 24afisha).
  // city = 'brest' → только Брест; city = 'all' → все города до первого onSale.
  const targetCity = city === 'all' ? 'all' : (city || afishaCityFromUrl(url));
  // Уже прочитано в этом цикле (та же ссылка у другого чата) — schedule API не
  // дёргаем и бюджет не тратим, только отправляем по данным базы.
  {
    const knownAfi = await findEventByUrl(url);
    if (knownAfi && isCheckedThisCycle('afisha', knownAfi.uid)) {
      if (await notifyIfDue(item.chatId, knownAfi, item.id)) { record.notifiedFree(); return 1; }
      return 0;
    }
  }
  // Ссылка на страницу события могла быть «битой» (SSR 500 на 24afisha.by) —  // чиним её в позиции (bycard.by), чтобы кнопка «Открыть» работала. Результат
  // проверки кэшируется, так что повторно страница не запрашивается.
  try {
    const fixed = await afishaWorkingEventUrl(url);
    if (fixed && fixed !== item.eventUrl) await updateWatchItemLocation(item.id, { eventUrl: fixed });
  } catch { /* не критично для проверки наличия */ }
  if (budget && !budget.trySpend(1, item.chatId)) {
    record.noBudget();
    logSkip({ id: item.id, reason: 'no-budget' });
    return 0;
  }
  if (budget) {
    unitSpent += 1;
    item.unitsSpent = unitSpent;
  }
  const { onSale, event: ev } = await ph.measure('detail.afisha', () => withCityProbe(
    (onProbe) => fetchAfishaCityAvailability(url, targetCity, onProbe, afishaVenueIdFromSlug(afishaVenueSlugFromUrl(url))),
  ));
  if (!onSale) {
    // «Нет продажи» — это полноценный ответ, повторять его для других чатов в
    // этом же цикле незачем. uid city-aware, поэтому берём тот же, что в базе.
    const known = await findEventByUrl(url);
    if (known) markCheckedThisCycle('afisha', known.uid);
    record.notOnSale();
    logSkip({ id: item.id, reason: 'no-sale', detail: { city: targetCity } });
    return 0;
  }
  if (!ev) {
    record.emptyResult();
    logSkip({ id: item.id, reason: 'no-event' });
    return 0;
  }
  // Карточка должна быть тем же событием, за которым следим. Позиция-событие
  // знает название (`watch_items.title` строится из страницы при добавлении), а
  // карточка несёт название с сайта. Несовпадение значит, что проверяли чужой
  // URL или карточка собралась по другому событию (прод 09.12.2026: позиция
  // «Цветы для Элджернона (Минск)» → фильм «Дворняшка»).
  const expectedTitle = String(item.title || '').trim();
  if (expectedTitle && ev.title && !afishaTitlesMatch(expectedTitle, ev.title)) {
    record.emptyResult();
    logSkip({ id: item.id, reason: 'title-mismatch', detail: { expected: expectedTitle, got: ev.title } });
    console.warn(`[checker] afisha event mismatch: position «${expectedTitle}» → card «${ev.title}» (${url})`);
    return 0;
  }
  const up = await upsertEvent(ev);
  if (!up) {
    record.emptyResult();
    return 0;
  }
  return (await notifyIfDue(item.chatId, up.row, item.id)) ? 1 : 0;
}

async function checkVenueItem(item, budget, ph = phaseTimer()) {
  const url = item.eventUrl || '';
  // Площадка Ticketpro: лента событий площадки + детали (статус отмены/переноса
  // есть только на странице события).
  if (/ticketpro\.by/i.test(url)) {
    let notified = 0;
    const now = Math.floor(Date.now() / 1000);
    const links = await ph.measure('detail.venue', () => fetchTicketproVenueEventLinks(url));
    for (const link of links.slice(0, MAX_VENUE_EVENTS)) {
      const uid = link.url.replace(/[?#].*$/, '');
      const known = await findByUid('ticketpro', uid);
      if (known && known.onSale) {
        if (await notifyIfDue(item.chatId, known, item.id)) notified++;
        continue;
      }
      if (known && !needsRecheck(known, now)) continue;
      if (!budget.trySpend(1, item.chatId)) continue;
      const ev = await ph.measure('detail.ticketpro', () => fetchTicketproEventDetails(link.url));
      if (!ev) continue;
      const up = await upsertEvent(ev);
      if (!up) continue;
      if (await notifyIfDue(item.chatId, up.row, item.id)) notified++;
    }
    return notified;
  }
  // Организатор BezKassira (аналог площадки): следим за событиями /organises/….
  if (/bezkassira\.by/i.test(url)) {
    let notified = 0;
    const now = Math.floor(Date.now() / 1000);
    const links = await ph.measure('detail.bezkassira', () => fetchBezkassiraOrganizerEventLinks(url));
    for (const link of links.slice(0, MAX_VENUE_EVENTS)) {
      const uid = link.uid;
      const known = await findByUid('bezkassira', uid);
      if (known && known.onSale) {
        if (await notifyIfDue(item.chatId, known, item.id)) notified++;
        continue;
      }
      if (known && !needsRecheck(known, now)) continue;
      if (!budget.trySpend(1, item.chatId)) continue;
      const ev = await ph.measure('detail.bezkassira', () => fetchBezkassiraEventDetails(link.url));
      if (!ev) continue;
      const up = await upsertEvent(ev);
      if (!up) continue;
      if (await notifyIfDue(item.chatId, up.row, item.id)) notified++;
    }
    return notified;
  }
  if (!/24afisha\.by|bycard\.by/.test(url)) {
    return checkQueryItem(item, budget, ph);
  }
  // Площадка «афиши»: старая страница /ru/<city>/events/<slug> не работает, поэтому
  // берём мероприятия из двух API (v3-страница площадки + schedule для кино), см.
  // fetchAfishaVenueEvents. Город площадки определяется бэкендом — выбирать вручную
  // не нужно.
  let notified = 0;
  const now = Math.floor(Date.now() / 1000);
  let { venue, events: found } = await ph.measure('detail.venue', () => fetchAfishaVenueEvents(url));
  // Ссылка могла «умереть»: slug площадки переименовали на сайте → 404 и позиция
  // молча ничего не проверяет. Пробуем найти площадку по названию и починить URL.
  if (!venue) {
    const fixed = await ph.measure('detail.venue', () => resolveAfishaVenueUrl(item));
    if (fixed && fixed !== item.eventUrl) {
      const retry = await ph.measure('detail.venue', () => fetchAfishaVenueEvents(fixed));
      if (retry.venue) {
        await updateWatchItemLocation(item.id, { eventUrl: fixed, city: retry.venue.citySlug || undefined });
        venue = retry.venue;
        found = retry.events;
        console.log(`[checker] venue url repaired: ${item.id} -> ${fixed}`);
      }
    }
    if (!venue) {
      console.warn(`[checker] venue not resolved (dead link?): ${item.id} ${url}`);
      return notified;
    }
  }
  // Починка позиций, добавленных до правки площадок: ссылка вела на нерабочую
  // страницу площадки, город мог быть выбран вручную. Приводим к рабочим данным.
  try {
    const listing = afishaVenueListingUrl(venue);
    const newCity = venue.citySlug || null;
    const urlChanged = listing && listing !== item.eventUrl;
    if (urlChanged || newCity !== (item.city || null)) {
      await updateWatchItemLocation(item.id, {
        eventUrl: listing || undefined,
        city: newCity,
      });
    }
  } catch (e) {
    console.warn('venue meta update failed:', e && e.message || e);
  }
  // Сетка площадки отдаёт и прошедшие сеансы (у кино — весь день целиком).
  // Событие, начавшееся больше суток назад, проверять бессмысленно: пропускаем
  // ДО запросов к базе, чтобы не тратить цикл.
  //
  // Позиция-площадка — это обычная позиция списка, а не «обход площадок из
  // поиска» (notifyFromAfishaVenues → venue_queue). Поэтому счётчики обхода
  // (venueCrawlTruncated/venueCrawlDeferred) здесь НЕ трогаем: раньше они
  // писались и тут, и в runVenueCrawl, и в отчёте «обход прерван по бюджету N»
  // смешивало два разных механизма. Траты же идут из общего кошелька позиции
  // (scoped), и его лимит проверяется ниже перед каждым запросом.
  let processed = 0;
  record.venueEventsSeen(found.length);
  // Прошедшие отсекаем ДО запросов к базе, ближайшие идут первыми (как в
  // runVenueCrawl): иначе на длинной сетке MAX_VENUE_EVENTS срезал случайный
  // хвост, а не самые срочные сеансы.
  const freshFound = found
    .filter((ev) => {
      if (isPastEvent(ev.startsAt, now)) { record.venueEventPastSkipped(); return false; }
      return true;
    })
    .sort((a, b) => (Number(a.startsAt) || Infinity) - (Number(b.startsAt) || Infinity));
  // Лимит считаем по ПРОСМОТРЕННЫМ событиям, а не только по потратившим бюджет:
  // «свежие» (needsRecheck=false) и уже в продаже тратят запрос к базе на
  // findByUid, но `processed` не растут — без этого счётчика большая сетка
  // делала неограниченное число чтений за цикл.
  let seen = 0;
  for (const ev of freshFound) {
    if (processed >= MAX_VENUE_EVENTS || seen >= MAX_VENUE_EVENTS * 4) {
      record.venueEventsTruncated();
      break;
    }
    seen++;
    const known = await findByUid('afisha', ev.uid);
    // «Бесплатный» путь отдаёт данные ИЗ БАЗЫ: одна строка events на событие и
    // venue в ней — тот кинотеатр, что был сохранён последним. Если позиция
    // следит за площадкой, а в базе чужая площадка — не отправляем по базе, а
    // идём перечитывать: иначе подписка на «Мир» снова получит «Киев»
    // (прод, 07.12.2026).
    //
    // ГРАБЛИ: сверка шла ТОЛЬКО когда у площадки есть числовой id в слаге, а у
    // «Мира» его нет (`kinoteatr-mir-minsk`) — проверка молча отключалась, и
    // подписка на «Мир» получила карточку «Комсомольца» (прод, 10.12.2026).
    // Сравниваем по НАЗВАНИЮ: обход только что вернул `venue.name`, сравнивать
    // есть что — id для этого не нужен.
    const knownIsOurs = !known || sameVenueRow(known, venue.name);
    if (known && known.onSale && knownIsOurs) {
      if (await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); notified++; }
      continue;
    }
    if (known && !knownIsOurs) {
      // Строка в базе — чужая площадка: перечитываем и перезаписываем своим venue.
      if (budget.left() <= 0) { record.noBudget(); break; }
      budget.spend(1, item.chatId);
      processed++;
      const up = await upsertEvent(ev);
      if (!up) continue;
      if (await notifyIfDue(item.chatId, up.row, item.id)) notified++;
      continue;
    }
    if (known && !needsRecheck(known, now)) continue;
    // Уже прочитано в этом цикле (другая позиция-площадка или ключевик нашли то
    // же событие) — бюджет не тратим, только отправляем по данным базы.
    if (isCheckedThisCycle('afisha', ev.uid)) {
      if (known && await notifyIfDue(item.chatId, known, item.id)) { record.notifiedFree(); notified++; }
      continue;
    }
    // Бюджет позиции исчерпан: выходим из её сетки (остальное — в следующем
    // цикле; позиция при этом считается проверенной и долг не растёт). Счётчики
    // обхода площадок из очереди здесь не трогаем — см. комментарий выше.
    if (budget.left() <= 0) { record.noBudget(); break; }
    budget.spend(1, item.chatId);
    processed++;
    const up = await upsertEvent(ev);
    if (!up) continue;
    if (await notifyIfDue(item.chatId, up.row, item.id)) notified++;
  }
  return notified;
}

// Главная точка входа.
// Возвращает { skipped | checked, notified, failed }.
export async function runCheck({ force = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  if (!force) {
    const last = Number(await getMeta('lastCheckAt')) || 0;
    if (now - last < CHECK_INTERVAL_MIN * 60) return { skipped: true };
  }

  const startedMs = Date.now();
  // Отметку «цикл начался» ставим СРАЗУ после проверки интервала, а не в конце.
  //
  // Раньше она писалась только последней строкой runCheck. Если что-то ДО цикла
  // позиций бросало исключение (например, запрос активных позиций к занятой базе),
  // отметка не обновлялась — и внешний /health через STALE_CHECK_MIN давал 503
  // «опрос встал», хотя cron жив и просто не смог начать цикл. Теперь /health
  // видит свежую отметку, а о провале сообщает сторож cron.js (упавший runCheck).
  try {
    await setMeta('lastCheckAt', String(now));
  } catch (e) {
    console.warn('lastCheckAt save failed:', e && e.message || e);
  }
  // Одноразовая починка данных после исправления наличия BezKassira.
  try {
    await resetStaleBezkassiraOnSale();
  } catch (e) {
    console.warn('bezkassira on-sale reset failed:', e && e.message || e);
  }
  // Одноразовая починка: прошедшие события не могут быть «в продаже».
  try {
    await resetPastEventsOnSale();
  } catch (e) {
    console.warn('past events reset failed:', e && e.message || e);
  }
  // Периодическая (раз в сутки) уборка «воскресших» прошедших событий: см.
  // sweepPastEventsOnSale. Без сетевых запросов, один UPDATE.
  try {
    await sweepPastEventsOnSale();
  } catch (e) {
    console.warn('past events sweep failed:', e && e.message || e);
  }
  // Дневная уборка мёртвых заглушек (`muted_events`): событие прошло или неделю
  // не в продаже — глушить больше нечего, строка только копится (см.
  // sweepMutedEvents в lib/watch.js). Без сетевых запросов.
  try {
    const removedMuted = await sweepMutedEventsDaily();
    if (removedMuted) console.log(`[checker] мёртвых заглушек удалено: ${removedMuted}`);
  } catch (e) {
    console.warn('muted events sweep failed:', e && e.message || e);
  }
  // Уборка «сиротских» уведомлений: у чатов, удаливших все позиции, история
  // `notifications` продолжала делать их получателями добора (прод 09.12.2026:
  // 103 карточки за сутки человеку без подписок). Свежие записи (14 дней)
  // не трогаются — человек мог просто переделать список.
  try {
    const sweptNotif = await sweepOrphanNotifications();
    if (sweptNotif.removed) {
      console.log(`[checker] уведомлений без подписок убрано: ${sweptNotif.removed} у ${sweptNotif.chats} чатов`);
    }
  } catch (e) {
    console.warn('orphan notifications sweep failed:', e && e.message || e);
  }
  // Дневная уборка справочника событий (см. sweepEventsDaily в lib/watch.js):
  // прошедшие (>7 дней) и «ничьи» (>30 дней, ни одной подписки). Без неё очередь
  // перечитывания строится по возрасту и сироты занимают её голову навсегда
  // (замер 06.12.2026: 385 прошедших + 130 сирот из 868 строк).
  try {
    const swept = await sweepEventsDaily();
    if (swept.past || swept.orphan) {
      console.log(`[checker] событий убрано: прошедших ${swept.past}, сирот ${swept.orphan}`);
    }
  } catch (e) {
    console.warn('events sweep failed:', e && e.message || e);
  }
  // Позиции по УЖЕ ПРОШЕДШИМ событиям выключаем: проверять их нечем (isPastEvent
  // отсекает до запросов), а каждая такая висит с растущим долгом и занимает
  // слот в byDebt — в starve-watchdog это выглядит как голод (прод 05.12.2026:
  // 6 позиций с долгом 209 при прошедших событиях). Допуск тот же, что у
  // isPastEvent, — берём из PAST_EVENT_GRACE_SEC.
  try {
    const offPast = await deactivatePastEventItems(PAST_EVENT_GRACE_SEC);
    if (offPast) console.log(`[checker] позиций по прошедшим событиям выключено: ${offPast}`);
  } catch (e) {
    console.warn('past event items sweep failed:', e && e.message || e);
  }
  // Серии провалов у позиций, которые давно не проверялись, неактуальны: их
  // чат мог заблокировать бота, и failStreak замирает на историческом пике.
  // Без этого в отчёте висело «падает 71 раз подряд» у позиции, которую
  // неделю не трогали (см. clearStaleFailStreaks в lib/watch.js).
  try {
    const cleared = await clearStaleFailStreaks();
    if (cleared) console.log(`[checker] устаревшие серии провалов сброшены: ${cleared}`);
  } catch (e) {
    console.warn('stale fail streak sweep failed:', e && e.message || e);
  }
  // Долг у позиций заблокированных чатов тоже неактуален: они не проверяются
  // и не могут его отработать (см. clearBlockedChatDebt в lib/watch.js).
  try {
    const cleared = await clearBlockedChatDebt();
    if (cleared) console.log(`[checker] долг заблокированных чатов сброшен: ${cleared}`);
  } catch (e) {
    console.warn('blocked chat debt sweep failed:', e && e.message || e);
  }
  // Одноразовая нормализация города событий к слагам.
  try {
    await normalizeEventCities();
  } catch (e) {
    console.warn('event city normalization failed:', e && e.message || e);
  }
  // Одноразовая чистка дублей с легаси-uid (slug без @city).
  try {
    await dedupeLegacyAfishaUids();
  } catch (e) {
    console.warn('legacy afisha uid dedupe failed:', e && e.message || e);
  }
  // Уборка мёртвых заглушек и check_log — раз в сутки, без сетевых запросов.
  try {
    await pruneCheckLog();
  } catch (e) {
    console.warn('check_log prune failed:', e && e.message || e);
  }
  const items = await activeWatchItems();
  // Бюджеты опроса: счётчики утилизации живут в lib/budget.js (см. checkLog ниже).
  resetBudgetStats();
  resetSearchCacheStats();
  resetRotationStats();
  // Внутрицикловый кэш «событие уже прочитано» — живёт ровно один цикл (см.
  // checkedThisCycle выше). Между циклами свежесть определяется lastCheckedAt.
  checkedThisCycle.clear();
  // Раскладка времени по фазам — сбрасывается вместе с остальными счётчиками
  // цикла, иначе суммы копились бы между циклами.
  phaseTotals.reset();
  // Города позиций, запомненные при рассылке событий площадок, живут один цикл:
  // иначе правка позиции в мини-приложении не применилась бы до рестарта.
  resetVenueCityCache();
  // Позиции, найденные для строки «🔎 Найдено по …» в карточке, — тоже на цикл:
  // переименованная позиция должна попасть в следующую карточку сразу.
  resetNotifyOwnerCache();
  // Два «кошелька» из одного DETAIL_BUDGET: обход площадок из поиска получает
  // резерв, остальное (обычные позиции + позиции-площадки) — общий пул. Так хвост
  // списка позиций (и площадки) не голодает из-за кейвордов, которые идут раньше
  // по списку (см. VENUE_BUDGET_RESERVE в lib/config.js).
  // Внутри каждого кошелька действует лимит НА ЧАТ (см. planPerChatAllocation):
  // один пользователь с 15 ключевиками не может съесть весь бюджет цикла.
  const plainTotal = DETAIL_BUDGET - VENUE_BUDGET_RESERVE;
  const perChatPlan = planPerChatAllocation(items, plainTotal);
  const budget = budgetTracker(plainTotal);
  // Горячие позиции (событие уже скоро) получают СВОЙ кошелёк — долю пула.
  //
  // Без него «концерт завтра» конкурирует за единицу с «спектаклем через два
  // месяца», и общая очередь отдаёт её далёкому событию — старт продаж ближнего
  // можно пропустить. Доля небольшая (не больше трети обычного пула), чтобы
  // далёкие позиции не остались голодными вовсе: они, в отличие от горячих,
  // ничего не теряют от задержки в час.
  //
  // Расход общий (budget) — горячий кошелёк лишь ОГРАНИЧИВАЕТ горячие позиции
  // так же, как per-chat квота ограничивает чат. Поэтому лимит DETAIL_BUDGET
  // остаётся прежним, меняется только порядок раздачи.
  const hotTotal = Math.max(0, Math.min(
    HOT_BUDGET_MAX,
    Math.floor(plainTotal * HOT_BUDGET_SHARE),
  ));
  const hotBudget = budgetTracker(hotTotal);
  // Кошелёк обхода площадок из очереди (резерв из DETAIL_BUDGET).
  // Тратится ТОЛЬКО в runVenueCrawl — позиции его не видят, поэтому и не могут
  // выесть: ключевики получают plainTotal, резерв ждёт свой обход.
  const venueBudget = budgetTracker(VENUE_BUDGET_RESERVE);
  // Квоты чатов ЖИВЫЕ: показываем кошельку per-chat Map и пересчитываем её по
  // ходу цикла (setQuota). Зачем пересчёт: квота считается из числа позиций, а
  // «количество позиций» ничего не говорит о их полезности — в проде у чата
  // было 16 позиций, из которых 14 падали с исключением каждый цикл. Такой чат
  // получал самую большую квоту (и съедал её, ничего не проверив), а соседние
  // чаты с двумя живыми позициями получали минимум и ждали сутками. Поэтому:
  //   • в план идут только «здоровые» позиции (без долга и без серии падений);
  //   • у чата, у которого позиции откладывались (deferStreak > 0), квота
  //     растёт на число отложенных — иначе долг невозможно «отработать»:
  //     план на следующем цикле снова её уменьшит.
  //
  // Позиции заблокированных чатов в расчёт НЕ входят вовсе: они не проверяются
  // и не могут истратить ни одной единицы. Раньше они попадали в план по числу
  // позиций и в сумму долга — от этого росли чужие квоты (план делится на всех)
  // и самому заблокированному чату начислялся «долг», который он никогда не
  // отработает: в проде три query-позиции заблокированного чата висели с
  // deferStreak 1 и «не проверялись 45 часов», и разбор советовал поднять им
  // приоритет. Приоритет тут не при чём — уведомление некуда доставить.
  // Кто вообще может получить уведомление. Считается ДО плана квот: план
  // делит пул между чатами, и заблокированный чат не должен занимать в нём
  // долю (его позиции не проверяются и ни одной единицы не тратят).
  //
  // ВАЖНО (прод 2026-11-11): раньше Map объявлялась НИЖЕ, после первого
  // использования, — `const` в temporal dead zone → ReferenceError
  // «Cannot access 'deliverable' before initialization» в КАЖДОМ цикле,
  // циклы не стартовали сутки (в отчёте «циклов за сутки: 0»). Объявляй её
  // только здесь, до первого чтения.
  const deliverable = new Map();
  for (const item of items) {
    if (deliverable.has(item.chatId)) continue;
    try {
      deliverable.set(item.chatId, await isChatDeliverable(item.chatId));
    } catch {
      deliverable.set(item.chatId, true);
    }
  }
  const effectiveItems = items.filter((i) =>
    (Number(i.deferStreak) || 0) === 0 && deliverable.get(i.chatId) !== false);
  let healthy = effectiveItems;
  try {
    healthy = (await healthyActiveWatchItems()).filter((i) => deliverable.get(i.chatId) !== false);
  } catch (e) {
    console.warn('healthy items query failed:', e && e.message || e);
  }
  // Позиции С ДОЛГОМ — тоже часть формы чата для плана.
  //
  // БЕЗ ЭТОГО квота чата, где все позиции в долге, ВСЕГДА 0: `healthy` и
  // `effectiveItems` фильтруют `deferStreak = 0`, и если таких нет, то
  // `plainPlan.get(chatId)` = undefined → 0 → `starved` → +1 к долгу. В проде
  // 05.12.2026 так стояли ВСЕ 26 чатов с долгом 226+: по одной позиции, каждая
  // в долге, `last_checked_at` — 46 часов назад. Пул при этом тратился на 30 из
  // 90 (`detail_denied = 0`). Голодание было не из-за нехватки бюджета, а
  // потому что такой чат в план не попадал ВООБЩЕ (проверено симуляцией на
  // реальной форме: 26 чатов с квотой 0 и до, и после правки без этой строки).
  //
  // Собираем по id, а не конкатенацией: `healthy` — это ПОДМНОЖЕСТВО
  // `effectiveItems` (оба фильтруют `deliverable` и `deferStreak = 0`, разница
  // только в `failStreak`). Конкатенация посчитала бы здоровые позиции дважды
  // и исказила пропорцию (чат получал бы квоту в два раза больше).
  const plannedById = new Map();
  for (const i of healthy) plannedById.set(i.id, i);
  for (const i of effectiveItems) if (!plannedById.has(i.id)) plannedById.set(i.id, i);
  // Долговые позиции в форму тоже: именно они делают чат «чатом с позицией».
  // Это НЕ меняет приоритет (его задаёт byDebt), — только форму для квоты.
  for (const i of items) {
    if (deliverable.get(i.chatId) === false) continue;
    if (!plannedById.has(i.id)) plannedById.set(i.id, i);
  }
  const planned = perChatPlan.size ? [...plannedById.values()] : effectiveItems;
  // Позиции, которые НИ РАЗУ не проверялись (`last_checked_at IS NULL`) — им
  // planPerChatAllocation выдаёт собственную единицу вне пропорции: иначе они
  // откладываются вечно, а долг растёт (прод 05.12.2026, долг 213 у позиций с
  // NULL `last_checked_at`). Берём из `items`, а не из `planned`: позиция с
  // долгом не попадает в `healthy` (там фильтр `deferStreak = 0`), и именно
  // она — самый частый случай.
  const neverCheckedIds = items
    .filter((i) => !i.lastCheckedAt && deliverable.get(i.chatId) !== false)
    // Позиция, уже обработанная без списания бюджета (defer_reason = 'free'),
    // проверяется и без персональной единицы: не резервируем её под неё.
    .filter((i) => (i.deferReason || '') !== 'free')
    .map((i) => i.id);
  // В planPerChatAllocation важна только форма «столько-то позиций у чата»,
  // поэтому подходят любые строки с полями chatId/kind.
  const plainPlan = planPerChatAllocation(planned, plainTotal, { neverCheckedIds });

  const quotaMap = new Map();
  for (const i of items) {
    if (quotaMap.has(i.chatId)) continue;
    // Заблокированный чат не проверяется — квота ему не нужна (0, а не минимум 1).
    if (deliverable.get(i.chatId) === false) {
      quotaMap.set(i.chatId, 0);
      continue;
    }
    const base = plainPlan.get(i.chatId) || 0;
    // Потолок на чат: один список не забирает весь пул, даже если остальных
    // мало. Без него «31 позиция» при 3–4 чатах съедала всё, и соседи получали 0.
    quotaMap.set(i.chatId, Math.min(DETAIL_BUDGET_MAX_PER_CHAT, base));
  }

  // ЖЁСТКИЙ ИНВАРИАНТ: сумма квот чатов ≤ обычного пула.
  //
  // Две раздачи (план по здоровым + долг) считаются независимо, поэтому по
  // отдельности каждая не выходит за половину пула, а ВМЕСТЕ могут: чат, у
  // которого часть позиций «здорова», получает и план, и долг. Проверено на
  // симуляции формы прода: 36 единиц пула → сумма квот 54. Без этой страховки
  // `budget.left()` исчерпывался бы раньше, чем кончатся квоты, и чаты с
  // остатком квоты получали бы detailDenied — то же голодание, только молча.
  //
  // Срезаем с крупнейших квот (им легче перенести на следующий цикл, позиции
  // всё равно идут первыми в byDebt).
  {
    let sum = 0;
    for (const v of quotaMap.values()) sum += v;
    let excess = sum - plainTotal;
    if (excess > 0) {
      for (const [chatId, q] of [...quotaMap.entries()].sort((a, b) => b[1] - a[1])) {
        if (excess <= 0) break;
        // Резерв новичкам неприкосновенен: его единицы — единственный способ
        // для позиции с `last_checked_at IS NULL` когда-либо пройти проверку
        // (см. правило 6 в AGENTS.md). Срезаем только «сверх резерва».
        const keep = newPerChat.get(chatId) || 0;
        const cuttable = Math.max(0, q - keep);
        const cut = Math.min(cuttable, excess);
        if (cut <= 0) continue;
        quotaMap.set(chatId, q - cut);
        excess -= cut;
      }
    }
    // Если после неприкосновенного резерва срез не всё покрыл (бюджет меньше
    // числа новичков — пул физически меньше), срезаем остаток как раньше:
    // инвариант важнее резерва, иначе `budget.left()` уйдёт в минус и откажет
    // всем, включая здоровые позиции.
    if (excess > 0) {
      for (const [chatId, q] of [...quotaMap.entries()].sort((a, b) => b[1] - a[1])) {
        if (excess <= 0) break;
        const cut = Math.min(q, excess);
        quotaMap.set(chatId, q - cut);
        excess -= cut;
      }
    }
  }
  // Квота чата живёт весь цикл (см. ниже walletFor). Кошелёк читает её из
  // quotaMap, поэтому изменение квоты в этом же цикле подхватывается сразу —
  // это нужно, когда соседняя позиция того же чата падает/откладывается.
  const chatQuota = (chatId) => quotaMap.get(chatId) ?? Infinity;
  // Фактический расход по чатам за цикл. Квота — свойство ЦИКЛА, поэтому
  // кошельки ведутся здесь, а не пересоздаются на каждой позиции: иначе квота
  // обнулялась бы у каждой позиции и «лимит на чат» не ограничивал бы ничего
  // (именно так и было: per_chat_denied=18 при квотах 1..3).
  const chatWallets = new Map();
  const walletFor = (chatId) => {
    let w = chatWallets.get(chatId);
    if (!w) {
      // countStats: false — кошелёк чата вложен в общий пул: единицу списывают
      // ОБА кошелька (см. scoped ниже), поэтому глобальные счётчики должен
      // вести ровно один из них, иначе detailSpent/perChatDenied удвоятся.
      // Отказы по квоте чата при этом всё равно нужны — их пишем вручную ниже.
      //
      // quotaMap (Map) вместо числа: квота чата ещё может измениться в этом же
      // цикле (долг/падения соседних позиций), а кошелёк один на весь цикл.
      w = budgetTracker(Infinity, { perChat: quotaMap, countStats: false });
      chatWallets.set(chatId, w);
    }
    return w;
  };
  let notified = 0;
  let failed = 0;

  cycleStart({ items, perChatPlan, plainTotal, venueTotal: VENUE_BUDGET_RESERVE });

  // Порядок обхода — по «долгу» позиции (см. byDebt): отложенные дольше всех
  // идут первыми. Seed по-прежнему сдвигается каждый цикл (для равных по долгу)
  // и живёт в meta, чтобы перезапуск процесса не «прибивал» обход к первому.
  const offset = await nextRotationOffset(items.length);
  const { lastChecked, starts } = await lastCheckedByUrl();
  // Свежие события (перечитаны < 3 ч назад) — одним запросом на цикл. Нужны,
  // чтобы не списывать единицу бюджета за событие, которое всё равно пропустим
  // (см. checkQueryItem и freshEventUids).
  let freshEventMap = new Map();
  try {
    freshEventMap = await freshEventUids();
  } catch (e) {
    console.warn('fresh event uids failed:', e && e.message || e);
  }
  const ordered = byDebt(items, lastChecked, offset, starts);

  // Чаты, которые заблокировали бота, не проверяем: уведомление всё равно не
  // доставится (Telegram отвечает 403), а поиск билетов — сетевые запросы к
  // трём сайтам на каждую позицию. Раньше такая позиция каждый цикл падала с
  // ошибкой, и в статистике это выглядело как «сломалось 216 раз за сутки»
  // (в проде все 356 item.failed за 3 дня — это два заблокировавших чата).
  // Пометка живёт в users.blocked_at, раз в сутки ей даётся пробная отправка.
  //
  // Сам Map `deliverable` посчитан выше, ДО плана квот (иначе план раздувается
  // заблокированными чатами), — здесь только то, что требует этот цикл.
  resetBlockedCache();
  // Сколько позиций реально дойдёт до проверки. Нужно для honest-статистики:
  // позиции заблокированных чатов не проверяются вообще, и считать их
  // «проверенными» значит показывать в отчёте работу, которой не было.
  const delivered = ordered.filter((i) => deliverable.get(i.chatId)).length;

  // Одна позиция. Вынесено из цикла, чтобы позиции можно было проверять
  // параллельно (см. CHECK_CONCURRENCY): тело одинаковое, а воркеры просто
  // вызывают его для разных элементов.
  const checkOneItem = async (item) => {
    const itemStartedMs = Date.now();
    const ph = phaseTimer();
    if (!deliverable.get(item.chatId)) {
      record.blockedChat();
      logSkip({ id: item.id, reason: 'chat-blocked', detail: { chat: item.chatId } });
      return;
    }
    try {
      record.itemChecked();
      // Кошелёк чата живёт весь цикл: квота тратится общая, а не на позицию.
      // Общий пул тоже конечен — траты идут в оба кошелька.
      const limit = chatQuota(item.chatId);
      const wallet = walletFor(item.chatId);
      // Горячая позиция (событие уже скоро) — за счёт своего кошелька. Это НЕ
      // дополнительный «обход квоты чата»: квота чата действует на обе ветки
      // одинаково (см. scoped ниже), поэтому «31 позиция у одного чата» больше
      // единиц не получит.
      const hot = isHotItem(item, { starts }, now);
      const pool = hot ? hotBudget : budget;
      // Позиция отложена, если истратить уже нечего — пул (общий или горячий)
      // или квота чата.
      const starved = limit <= 0 || wallet.leftFor(item.chatId) <= 0 || pool.left() <= 0;
      const scoped = starved ? null : {
        // Тратим из трёх кошельков одновременно: квота чата, свой пул и (для
        // горячих) горячий кошелёк, вложенный в общий пул. Сначала проверяем все,
        // потом списываем — иначе единица могла бы уйти в один кошелёк и не
        // уйти в другой.
        //
        // Счётчики ведёт ТОЛЬКО обычный пул (budget), кошелёк чата и горячий
        // кошелёк созданы с countStats: false. Иначе одна и та же единица
        // попадала бы в detailSpent дважды и «расход бюджета» в отчёте был бы
        // завышен.
        //
        // leftFor(item.chatId), а не left(): кошелёк чата общий на цикл и
        // создаётся один раз; left() у него — это вообще не остаток чата.
        left: () => Math.min(wallet.leftFor(item.chatId), budget.left(), hot ? hotBudget.left() : Infinity),
        trySpend: (n = 1) => {
          if (wallet.leftFor(item.chatId) < n) {
            record.perChatDenied();
            return false;
          }
          if (budget.left() < n) {
            record.detailDenied();
            return false;
          }
          // Горячему кошельку не хватило — это НЕ отказ чату и НЕ исчерпание
          // общего пула: горячих позиций на цикл больше, чем доля пула. Отказ
          // по ним просто откладывает позицию (она отработает в следующий цикл,
          // когда горячий кошелёк свободен).
          if (hot && hotBudget.left() < n) {
            record.hotDenied();
            return false;
          }
          wallet.spend(n, item.chatId);
          budget.spend(n);
          if (hot) hotBudget.spend(n);
          return true;
        },
        spend: (n = 1) => {
          wallet.spend(n, item.chatId);
          budget.spend(n);
          if (hot) hotBudget.spend(n);
        },
      };
      let got = 0;
      // Сколько единиц бюджета позиция реально потратила в этом цикле. Нужно,
      // чтобы отличить ДВА разных «долга» (прод 05.12.2026):
      //   • spent = 0 и данные свежие — единицу списывать было не за что
      //     (никакого сетевого запроса не нужно), а долг всё равно нарастал.
      //     25 позиций у девяти чатов сидели с долгом 177 при ДВУХ запросах
      //     мусора за сутки и нулевом `detail_denied`. Это не дефицит бюджета:
      //     их просто некому было «отработать».
      //   • spent = 0, но перед списанием искали — `trySpend` вернул false:
      //     это честный отказ квоты (perChatDenied + noBudget), и долг должен
      //     расти, иначе byDebt не поднимет их в очередь.
      let spent = 0;
      // Был ли реальный отказ бюджета уже ПОСЛЕ общей проверки starved
      // (например, соседний воркер успел потратить квоту чата или пул между
      // проверкой и списанием). Такой отказ — не «свежие данные».
      let refused = false;
      // Оборачиваем scoped, а не базовый кошелёк: `spend` может прийти и из
      // checkVenueItem (там единица списывается после проверки left()).
      const scopedCounted = starved || !scoped ? null : {
        ...scoped,
        spend: (n = 1) => { spent += n; scoped.spend(n); },
        trySpend: (n = 1) => {
          const ok = scoped.trySpend(n);
          if (ok) spent += n;
          else refused = true;
          return ok;
        },
      };
      if (!starved) {
        if (item.kind === 'event') got = await checkEventItem(item, scopedCounted, ph);
        // Позиция-площадка тратит общий пул (резерв — только для обхода из поиска).
        else if (item.kind === 'venue') got = await checkVenueItem(item, scopedCounted, ph);
        else got = await checkQueryItem(item, scopedCounted, ph, freshEventMap);
      }
      // Ручные списания внутри позиции (после отдельного trySpend/left в ветках
      // прямой ссылки и площадок) обёртка не видит — берём их из счётчика
      // позиции. `scopedCounted` нет, только когда starved (тогда и not важно).
      if (scopedCounted && item.unitsSpent) spent += item.unitsSpent;
      notified += got;

      // Долг позиции: отложенным он растёт (приоритет на следующие циклы),
      // проверенным сбрасывается. Так «голодная» позиция обгонит соседей, даже
      // если у её чата мало квоты, — независимо от размера чата.
      //
      // БЕЗОПАСНАЯ ПОЗИЦИЯ (spent === 0, отказа не было): бюджет был, но
      // проверка не требовала единицы, потому что данные свежие. Долг снимаем
      // и пишем исход в defer_reason = 'free'. Раньше долг тут рос: прод
      // 05.12.2026 — 25 позиций у 9 чатов с долгом 177 при detail_denied=0 и
      // hot_denied=0 (ни одного отказа за сутки). Из-за этого сторож «голодных»
      // поднимал тревогу не о голоде, а о свежих данных, и советовал поднимать
      // бюджет, который никто не исчерпывал.
      if (starved) {
        // Никогда не проверенную позицию откладывать НЕЛЬЗЯ: каждая такая
        // отмена — +1 к долгу и снова `last_checked_at = NULL`. Раньше именно
        // это давало вечный долг 213 при `detail_denied = 0`. Если квота чата
        // не пускает, поднимаем её на одну единицу и пробуем ещё раз —
        // planPerChatAllocation уже зарезервировал единицу для новичка, так что
        // это не «обход лимита», а его фактическое исполнение.
        const neverChecked = !item.lastCheckedAt;
        if (neverChecked && (limit <= 0 || wallet.leftFor(item.chatId) <= 0)) {
          quotaMap.set(item.chatId, (quotaMap.get(item.chatId) ?? 0) + 1);
          logSkip({ id: item.id, reason: 'new-quota-topup', detail: { chatQuota: limit } });
        }
        await bumpWatchItemDefer(item.id, 'no-budget');
        record.noBudget();
        logSkip({ id: item.id, reason: 'no-budget', detail: { chatQuota: limit, hot } });
        // Долг = право на единицу бюджета в СЛЕДУЮЩЕМ цикле. Поднимаем квоту
        // чата сразу: иначе план («квота по числу позиций») снова урежет её, и
        // отложенная позиция не сможет долг отработать никогда (в проде так
        // две позиции не проверялись 39 часов при пустом deferStreak).
        // Кошелёк чата читает квоту из quotaMap на лету — setQuota не нужен.
        quotaMap.set(item.chatId, (quotaMap.get(item.chatId) ?? 0) + 1);
      } else if (spent > 0) {
        await markWatchItemChecked(item.id);
      } else if (refused) {
        // Бюджет отказал уже внутри позиции (гонка с соседним воркером или
        // исчерпание квоты на середине обхода). Это не «свежие данные»: долг
        // растёт, позиция получит приоритет в следующем цикле. Раньше такой
        // случай уходил в resetWatchItemDebt как 'free' и долг молча терялся.
        // record.noBudget() здесь НЕ зовём: ветки checkEventItem уже пишут его
        // сами на отказе trySpend — иначе один отказ считался бы дважды.
        await bumpWatchItemDefer(item.id, 'no-budget');
        quotaMap.set(item.chatId, (quotaMap.get(item.chatId) ?? 0) + 1);
      } else {
        // Отказа в бюджете не было, единицу тратить было не за что.
        // Сбрасываем долг, НЕ подменяя отметку последней проверки: если данные
        // и правда свежие, lastCheckedAt уже верный, а выдумывать его нельзя.
        // resetWatchItemDebt пишет defer_reason = 'free' — по нему отчёт и
        // диагностика отличают такую позицию от «залипшей» (см. lib/stats.js).
        await resetWatchItemDebt(item.id);
        if ((Number(item.deferStreak) || 0) > 0) record.deferBypassed();
      }

      itemDone({
        id: item.id,
        kind: item.kind,
        chatId: item.chatId,
        outcome: starved ? 'deferred' : (got > 0 ? 'notified' : 'check'),
        ms: Date.now() - itemStartedMs,
        notified: got,
        detail: item.kind === 'query' ? item.query : (item.eventUrl || item.title || undefined),
        phases: ph.phases,
      });
    } catch (e) {
      failed++;
      record.errorItem();
      // Фаза, на которой упала позиция: measure() помечает ошибку тегом ДО
      // выхода из стека (phaseTimer.measure), потому что здесь ph.current уже
      // пуст. Если ошибка пришла вне measure — остаётся 'unknown', как раньше.
      const errPhase = (e && e.phaseTag) || ph.current;
      itemFailed({ id: item.id, kind: item.kind, chatId: item.chatId, err: e, ms: Date.now() - itemStartedMs, phase: errPhase });
      console.warn('check failed for item', item.id, e.message);
      // След ошибки для суточной диагностики: watch_items обнуляет failCount/
      // failPhase первым успехом, поэтому разовые сбои без этой записи не видны
      // ни в отчёте, ни в AI-разборе (см. check_log.error_samples).
      record.errorSample(errPhase, e);
      // Провал позиции не делает её «должной» (долг — про бюджет), но и
      // расходовать квоту чата на следующих циклах она не должна: квота
      // считается по ЗДОРОВЫМ позициям (см. healthyActiveWatchItems). Растёт
      // счётчик провалов подряд; успешная проверка его сбрасывает.
      try {
        // phase + текст ошибки — вместе с серией, чтобы отчёт и AI-разбор
        // могли сказать «19 ошибок: 14 × notify (can't parse entities)», а не
        // только число. errPhase — фаза, на которой позиция упала.
        await bumpWatchItemFailures(item.id, { phase: errPhase, err: e });
        // И отдаём освободившуюся единицу соседям того же чата — иначе она
        // остаётся «списанной» за сломанной позицией до конца цикла. Кошелёк
        // читает квоту из quotaMap на лету, отдельный setQuota не нужен.
        const next = (quotaMap.get(item.chatId) ?? 0) - 1;
        quotaMap.set(item.chatId, Math.max(0, next));
      } catch (e2) {
        console.warn('fail streak update failed:', e2 && e2.message || e2);
      }
    }
  };

  // Параллельная проверка позиций.
  //
  // Зачем: замер фаз (CHECK_LOG_PHASES) показал, что поиск — 87% цикла
  // (afisha 44%, ticketpro 24%, bezkassira 19%), а обращения к базе — 3%.
  // То есть цикл почти всё время ЖДЁТ сеть, и последовательный обход в никуда
  // тратит эти секунды. Пять воркеров сжимают ожидание, не увеличивая число
  // запросов: тот же запрос, просто следующий начинается раньше.
  //
  // Почему это безопасно без блокировок:
  //   • бюджет (budget/quotaMap) — обычные числа в памяти, а `trySpend`
  //     синхронный: между проверкой и списанием нет `await`, поэтому два
  //     воркера не могут списать одну единицу дважды (event loop однопоточный);
  //   • `chatWallets.get/set` тоже синхронны;
  //   • SQLite (better-sqlite3) синхронный — запросы выстраиваются в очередь
  //     сами, а база занимает всего 3% цикла;
  //   • порядок обхода byDebt сохраняется при постановке задач в очередь,
  //     поэтому «должные» позиции всё равно начинаются первыми.
  // CHECK_CONCURRENCY=1 возвращает ровно прежнее поведение.
  const concurrency = Math.max(1, CHECK_CONCURRENCY);
  if (concurrency === 1) {
    for (const item of ordered) await checkOneItem(item);
  } else {
    let cursor = 0;
    const worker = async () => {
      while (cursor < ordered.length) {
        const item = ordered[cursor++];
        await checkOneItem(item);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ordered.length) }, worker));
  }

  // ОБХОД ПЛОЩАДОК ИЗ ОЧЕРЕДИ — после позиций.
  //
  // Почему после, а не до: позиции-ключевики тем же поиском только что поставили
  // в очередь свежих кандидатов (dueAt = сейчас), и обход в начале цикла брал бы
  // вчерашний список, а новых площадок ждал бы до следующего раза. Бюджет обхода
  // отдельный (venueBudget) и позиции его не трогают, поэтому очередь не
  // голодает от того, что идёт второй.
  try {
    // Убираем записи площадок удалённых/выключенных позиций (FK в SQLite нет).
    await pruneVenueQueue(items.map((i) => i.id));
    // И записи, которые дублируют живую площадку: переименованный slug заводит
    // новую строку, а старая 404 остаётся навсегда (в проде так накопилось
    // больше битых, чем живых). Чистим ПЕРЕД обходом, чтобы мёртвые не ели
    // бюджет этого же цикла.
    const superseded = await dropSupersededVenues();
    if (superseded) {
      console.log(`[checker] venue queue: удалено дублей ${superseded}`);
      record.venueQueueDropped(superseded);
    }
    // Кошелёк чата здесь не нужен: обход тратит отдельный venueBudget, а квота
    // «на чат» действует на позиции списка, не на площадки внутри позиции.
    notified += await runVenueCrawl({ budget: venueBudget });
  } catch (e) {
    console.warn('venue queue crawl failed:', e && e.message || e);
  }

  // ПЕРЕЧИТЫВАНИЕ СОБЫТИЙ ИЗ БАЗЫ — после позиций и после площадок.
  //
  // Почему отдельная фаза, а не часть позиций: событие в базе не принадлежит
  // ни одной позиции. Если перечитывать его только по запросу ключевика, оно
  // обновляется лишь когда ПОИСК снова вернул его в выдачу — а выдача меняется
  // (прод 03.12.2026: за сутки проверено 49 событий из 845, то есть старт
  // продаж у известного события можно пропустить целиком). Здесь тот же код
  // чтения, что у позиций, но по ссылке из базы и по общему кошельку.
  //
  // Бюджет отдельный (как у очереди площадок): голодные позиции не должны
  // отнимать у этой фазы последние единицы, и наоборот.
  try {
    const refillBudget = budgetTracker(REFILL_EVENTS_PER_CYCLE);
    const refilled = await refillStaleEvents({ budget: refillBudget });
    if (refilled) console.log(`[checker] событий перечитано из базы: ${refilled}`);
  } catch (e) {
    console.warn('event refill failed:', e && e.message || e);
  }

  await setMeta('lastCheckAt', String(now));

  // Логируем цикл в check_log (для ежедневной статистики). Сбой записи не роняет проверку.
  record.searchCache(snapshotSearchCacheStats());
  const usage = snapshotBudgetStats();
  const cache = snapshotSearchCacheStats();
  // Ротация окна поиска: сколько раз окно сдвигалось и сколько запросов прошло
  // выдачу целиком. Считается только для отчёта «сколько хвоста реально видно».
  const rotation = snapshotRotationStats();
  // Источник на паузе — это НЕ «билетов нет»: пишем отдельной строкой в лог,
  // чтобы такое молчаливое выключение было видно при разборе, неинвазивно.
  const skippedBez = record.live().sourceSkippedBezkassira;
  if (skippedBez) console.warn(`[checker] bezkassira на паузе (circuit breaker): позиций без поиска ${skippedBez}`);
  const durationMs = Date.now() - startedMs;
  cycleSummary({
    durationMs,
    checked: delivered,
    notified,
    failed,
    usage,
    cache,
    ordered,
    perChatPlan,
  });
  // Куда ушло время цикла. Половина цикла НЕ покрыта фазами (обращения к базе,
  // разбор, планирование) — она выводится отдельной строкой `outside`, чтобы
  // «31 с» не приписывались сети, когда на самом деле это SQLite.
  if (CHECK_LOG_PHASES) {
    const rows = phaseTotals.snapshot();
    const covered = rows.reduce((a, r) => a + r.total, 0);
    for (const r of rows) {
      console.log(
        `[check] ${ts()} phase tag=${r.tag} n=${r.n} total=${r.total} ` +
        `avg=${r.avg} max=${r.max} pct=${Math.round((r.total / durationMs) * 100)}`,
      );
    }
    console.log(
      `[check] ${ts()} phase.cycle ms=${durationMs} covered=${covered} ` +
      `outside=${Math.max(0, durationMs - covered)} ` +
      `outsidePct=${Math.round((Math.max(0, durationMs - covered) / durationMs) * 100)}`,
    );
  }
  try {
    await db.insert(checkLog).values({
      // checked = сколько позиций РЕАЛЬНО прошли через проверку. Раньше писали
      // items.length, то есть включали и позиции заблокированных чатов, которые
      // пропускаются сразу: «проверено позиций 2992» при 22 позициях в цикле
      // выглядело как много работы, хотя 9 из 22 каждый раз пропускались.
      checked: delivered,
      notified,
      failed,
      durationMs: Date.now() - startedMs,
      detailSpent: usage.detailSpent,
      detailDenied: usage.detailDenied,
      cityProbes: usage.cityProbes,
      cityChecks: usage.cityChecks,
      cityProbesMax: usage.cityProbesMax,
      queryVenuesTried: usage.queryVenuesTried,
      queryVenuesSkipped: usage.queryVenuesSkipped,
      venueQueued: usage.venueQueued,
      venueQueueWaiting: usage.venueQueueWaiting,
      venueQueueCrawled: usage.venueQueueCrawled,
      venueQueueFailed: usage.venueQueueFailed,
      venueQueueEarly: usage.venueQueueEarly,
      venueQueueDeferred: usage.venueQueueDeferred,
      venueQueueRenamed: usage.venueQueueRenamed,
      venueQueueFailingNow: usage.venueQueueFailingNow,
      venueQueueDropped: usage.venueQueueDropped,
      venueCitySkipped: usage.venueCitySkipped,
      venueQuotaHit: usage.venueQuotaHit,
      venueCrawlTruncated: usage.venueCrawlTruncated,
      venueCrawlTimeTruncated: usage.venueCrawlTimeTruncated,
      venueCrawlBudgetTruncated: usage.venueCrawlBudgetTruncated,
      venueCrawlDeferred: usage.venueCrawlDeferred,
      venueCrawlMs: usage.venueCrawlMs,
      venueCrawlRuns: usage.venueCrawlRuns,
      venueEventsTruncated: usage.venueEventsTruncated,
      venueEventsSeen: usage.venueEventsSeen,
      venueEventsPastSkipped: usage.venueEventsPastSkipped,
      resultsTruncated: usage.resultsTruncated,
      resultsTruncatedAfisha: usage.resultsTruncatedAfisha,
      resultsTruncatedTicketpro: usage.resultsTruncatedTicketpro,
      resultsTruncatedBezkassira: usage.resultsTruncatedBezkassira,
      searchCacheHits: usage.searchCacheHits,
      searchCacheMisses: usage.searchCacheMisses,
      searchCacheJoins: usage.searchCacheJoins,
      searchWindowRotated: rotation.rotated,
      searchWindowFull: rotation.full,
      presaleSkipped: usage.presaleSkipped,
      perChatDenied: usage.perChatDenied,
      hotDenied: usage.hotDenied,
      deferBypassed: usage.deferBypassed,
      skippedFresh: usage.skippedFresh,
      noBudget: usage.noBudget,
      emptyResult: usage.emptyResult,
      notOnSale: usage.notOnSale,
      errorItems: usage.errorItems,
      blockedChat: usage.blockedChat,
      eventRefilled: usage.eventRefilled,
      notifiedRefill: usage.notifiedRefill,
      refillSourceSkipped: usage.refillSourceSkipped,
      refillUnrelatedSkipped: usage.refillUnrelatedSkipped,
      errorSamples: usage.errorSamples && usage.errorSamples.length
        ? JSON.stringify(usage.errorSamples)
        : null,
    }).run();
  } catch (e) {
    console.warn('check log insert failed:', e && e.message || e);
  }

  return { checked: items.length, notified, failed };
}
