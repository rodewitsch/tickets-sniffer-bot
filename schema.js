import { sqliteTable, integer, text, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// Пользователи (чат = пользователь для личного бота; поддерживаем и группы).
// blocked_at — когда Telegram ответил 403 «bot was blocked by the user». Пока
// пометка свежая, позиции чата не проверяются (см. lib/delivery.js): отправка
// всё равно упадёт, а поиск билетов для того, кто их не увидит, — пустая работа.
// Раз в сутки делается одна пробная отправка: пользователь мог вернуться.
export const users = sqliteTable('users', {
  chatId: integer('chat_id').primaryKey(),
  username: text('username'),
  firstName: text('first_name'),
  createdAt: integer('created_at').default(sql`(unixepoch())`),
  lastSeenAt: integer('last_seen_at').default(sql`(unixepoch())`),
  blockedAt: integer('blocked_at'),
});

// Отслеживаемые позиции.
// kind:   query  — ключевое слово (поиск по всем источникам или выбранному)
//         event  — конкретное событие (проверяем его страницу напрямую)
//         venue  — площадка (следим за всеми событиями площадки)
// source: all | afisha | ticketpro
// city:   город-слаг ('minsk' | 'brest' | …), 'all' — следить во всех городах,
//         NULL — город не выбран (по умолчанию город события из его URL).
// category: тип/категория события (кино/театр/концерт/…), если известна на момент
//         добавления (для kind='event'). Хранится для показа в списке отслеживания.
// image:   URL постера события/площадки (для kind='event'/'venue'), если известен на
//         момент добавления из мини-приложения. Хранится для показа в списке
//         отслеживания (аналог карточки поиска).
export const watchItems = sqliteTable(
  'watch_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    chatId: integer('chat_id').notNull(),
    kind: text('kind').notNull().default('query'),
    source: text('source').notNull().default('all'),
    query: text('query').notNull(),
    eventUrl: text('event_url'),
    title: text('title'),
    city: text('city'),
    category: text('category'),
    image: text('image'),
    active: integer('active', { mode: 'boolean' }).default(true),
    createdAt: integer('created_at').default(sql`(unixepoch())`),
    // Последний цикл, в котором позиция реально проверялась (unix-секунды).
    // Нужно для справедливого планирования: порядок обхода — по «долгу» позиции
    // (сколько циклов её откладывали), а не по давности данных её события.
    // NULL — позиция ещё ни разу не проверялась (идёт в первую очередь).
    lastCheckedAt: integer('last_checked_at'),
    // Сколько циклов подряд позицию откладывали из-за бюджета. Каждый пропуск
    // повышает приоритет, успешная проверка сбрасывает в 0. Благодаря этому
    // «голодная» позиция дождётся бюджета, даже если у соседа больше позиций.
    deferStreak: integer('defer_streak').default(0),
    // Чем закончилась ПОСЛЕДНЯЯ попытка получить бюджет в цикле, когда долг не
    // удалось отработать: 'no-budget' (искали, но единицы не нашлось) или
    // 'free' (данные были свежими, сетевой запрос не требовался — долг просто
    // некому было списать). Нужно, чтобы вторая причина не накапливала долг:
    // 05.12.2026 из 145 позиций 27 имели долг 177 при «последней проверке
    // 2.5 суток назад», а новых записей уведомлений не было / сутки — это был
    // именно 'free'. Разовые сбросы не помогают: долг набирается за 29 часов.
    deferReason: text('defer_reason'),
    // Сколько циклов подряд позиция ПАДАЛА с исключением. Сбрасывается успешной
    // проверкой. Долгом (deferStreak) падение не считается — причина не в
    // распределении бюджета, — но квоту бюджета оно тоже не должно раздувать:
    // в проде 16 позиций одного чата падали каждый цикл, съедая его квоту, и
    // остальные позиции этого же чата не проверялись никогда (см.
    // healthyActiveWatchItems в lib/watch.js).
    failStreak: integer('fail_streak').default(0),
    // ПОЧЕМУ позиция упала. Раньше ошибка жила только в `console.warn`
    // (см. itemFailed в lib/checker-log.js), а в отчёт и AI-разбор уходило одно
    // число `failed`: «19 ошибок за сутки» нельзя было разложить ни по фазе
    // (поиск / страница события / отправка в Telegram), ни по тексту, ни по
    // конкретной позиции. failStreak к этому негоден: он сбрасывается первым
    // успехом, поэтому «разовые» сбои по разным адресам давали failed=19 при
    // пустом failingItems.
    //   failPhase — тег фазы на момент падения (search.afisha, notify, …);
    //   failError — короткий текст последней ошибки (обрезан в lib/watch.js);
    //   failCount — сколько падений накопилось с последнего успеха. Растёт и
    //     при сброшенном failStreak (см. clearStaleFailStreaks), чтобы было
    //     видно ЧАСТОТУ, а не только «серия»;
    //   failAt — unix-время последнего падения.
    failPhase: text('fail_phase'),
    failError: text('fail_error'),
    failCount: integer('fail_count').default(0),
    failAt: integer('fail_at'),
  },
  (t) => [
    index('idx_watch_chat').on(t.chatId, t.active),
  ],
);

// Кэш найденных событий.
// Для afisha uid = slug события, для ticketpro = URL события.
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    source: text('source').notNull(),
    uid: text('uid').notNull(),
    title: text('title').notNull(),
    venue: text('venue'),
    city: text('city'),
    dateText: text('date_text'),
    startsAt: integer('starts_at'),
    url: text('url').notNull(),
    image: text('image'),
    priceFrom: text('price_from'),
    priceTo: text('price_to'),
    currency: text('currency').default('BYN'),
    onSale: integer('on_sale', { mode: 'boolean' }).default(false),
    status: text('status').default('unknown'), // unknown | onsale | nosale | cancelled | ended
    firstSeenAt: integer('first_seen_at').default(sql`(unixepoch())`),
    updatedAt: integer('updated_at').default(sql`(unixepoch())`),
    lastCheckedAt: integer('last_checked_at'),
  },
  (t) => [
    uniqueIndex('uidx_events_source_uid').on(t.source, t.uid),
  ],
);

// Кто и когда уже получил уведомление о событии (антидубль).
// dedupeKey = 'ev:<нормализованное название>:<день события>' — так одно и то же
// событие у разных агрегаторов не даёт двух уведомлений одному чату.
export const notifications = sqliteTable(
  'notifications',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    chatId: integer('chat_id').notNull(),
    eventId: integer('event_id'),
    // Какая ПОЗИЦИЯ принесла событие ("происхождение"). Без этого поля добор
    // (refillStaleEvents) не мог отличить «чат получает событие, потому что оно
    // ещё в его подписке» от «когда-то получил и больше не следит» — и 09.12.2026
    // прислал „Еврейское счастье“ подписчику «Цветов для Элджернона».
    // NULL — строки, записанные до миграции 0026: происхождение неизвестно.
    watchItemId: integer('watch_item_id'),
    dedupeKey: text('dedupe_key').notNull(),
    sentAt: integer('sent_at').default(sql`(unixepoch())`),
  },
  (t) => [
    uniqueIndex('uidx_notif_chat_key').on(t.chatId, t.dedupeKey),
  ],
);

// События, о которых пользователь попросил больше не уведомлять
// (кнопка «🔕 Больше не уведомлять» под карточкой уведомления).
//
// Зачем отдельная таблица, а не активность позиции: подписка бывает на ключевое
// слово («театр»), которое ловит ДЕСЯТКИ событий. Нажатие на «не уведомлять» под
// одним из них означает «этот спектакль мне не нужен», а не «перестань следить
// за театром вообще». Раньше кнопка деактивировала всю позицию — и слово
// отключалось целиком, хотя человеку его театр по-прежнему интересен.
//
// Ключ — dedupeKey, а не event_id: это ТА ЖЕ единица, что у антидубля
// (notificationKey в lib/checker.js = 'ev:<нормализованное название>:<день>'),
// поэтому:
//   • одно и то же событие у разных агрегаторов глушится одной записью;
//   • заглушка не привязана к позиции — событие не придёт, даже если его найдёт
//     другая подписка того же чата;
//   • переименование/переезд события (новый event_id, тот же спектакль и дата)
//     продолжает быть заглушённым.
export const mutedEvents = sqliteTable(
  'muted_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    chatId: integer('chat_id').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    // Название и дата — только для показа человеку («что я заглушил»), на логику
    // не влияют: сравнение всегда по dedupeKey.
    title: text('title'),
    dateText: text('date_text'),
    mutedAt: integer('muted_at').default(sql`(unixepoch())`),
    // Когда заглушка последний раз СРАБОТАЛА (остановила уведомление) — ставится
    // в `isMuted()` в lib/checker.js. Только по этому полю и удаляются старые
    // заглушки: если событие месяц не пыталось прийти, глушить больше нечего.
    lastHitAt: integer('last_hit_at').default(sql`(unixepoch())`),
  },
  (t) => [
    uniqueIndex('uidx_muted_chat_key').on(t.chatId, t.dedupeKey),
  ],
);

// Обращения владельцу («✍️ Сообщить об ошибке / пожелание»).
// Раньше текст обращения просто уходил в STATS_CHAT_ID, и ответить на него
// было некому: под карточкой не было кнопки, а пересылка не хранилась.
// Теперь каждое обращение — строка с id, и владелец отвечает КНОПКОЙ
// «Ответить» прямо под обращением (см. lib/feedback.js).
//   chatId    — кто написал (получатель ответа);
//   ownerMsgId/messageId — какие сообщения в чате владельца: карточка обращения
//               и открытая форма ответа. Нужны, чтобы разметку диалога
//               держать в meta (после перезапуска и в cron-процессе).
//   replyText — что владелец ответил (для «уже отвечено» и повторной отправки);
//   status    — open | answered.
export const feedback = sqliteTable(
  'feedback',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    chatId: integer('chat_id').notNull(),
    authorName: text('author_name'),
    authorUsername: text('author_username'),
    text: text('text').notNull(),
    createdAt: integer('created_at').default(sql`(unixepoch())`),
    ownerMsgId: integer('owner_msg_id'),
    messageId: integer('message_id'),
    replyText: text('reply_text'),
    answeredAt: integer('answered_at'),
    status: text('status').notNull().default('open'),
  },
  (t) => [
    index('idx_feedback_status').on(t.status, t.createdAt),
  ],
);

// Журнал циклов проверки (для ежедневной статистики): одна строка на выполненный
// цикл. checked/notified/failed — счётчики позиций, уведомлений и ошибок цикла.
// Поля budget_* — утилизация бюджетов опроса за цикл (см. lib/budget.js):
// сколько «деталей» израсходовано/отказано, сколько упёрлось в лимиты площадок
// и городских проверок. Так в статистике видно, хватает ли бюджета.
export const checkLog = sqliteTable(
  'check_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    startedAt: integer('started_at').default(sql`(unixepoch())`),
    checked: integer('checked').notNull().default(0),
    notified: integer('notified').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    durationMs: integer('duration_ms').default(0),
    detailSpent: integer('detail_spent').default(0),
    detailDenied: integer('detail_denied').default(0),
    // Городские проверки: сколько запросов к городам сделано (cityProbes), сколько
    // позиций-событий ими проверено (cityChecks) и максимум на одну позицию.
    cityProbes: integer('city_probes').default(0),
    cityChecks: integer('city_checks').default(0),
    cityProbesMax: integer('city_probes_max').default(0),
    queryVenuesTried: integer('query_venues_tried').default(0),
    queryVenuesSkipped: integer('query_venues_skipped').default(0),
    // Очередь площадок (venue_queue): поставлено за цикл, сколько ждало обхода,
    // сколько реально обошли и сколько записей оказались «битыми» (отложены).
    venueQueued: integer('venue_queued').default(0),
    venueQueueWaiting: integer('venue_queue_waiting').default(0),
    venueQueueCrawled: integer('venue_queue_crawled').default(0),
    venueQueueFailed: integer('venue_queue_failed').default(0),
    // Добор площадок заранее и откладывание из-за бюджета (курсор сохранён).
    venueQueueEarly: integer('venue_queue_early').default(0),
    venueQueueDeferred: integer('venue_queue_deferred').default(0),
    // Площадку переименовали на сайте — slug обновлён вместо вечного backoff.
    venueQueueRenamed: integer('venue_queue_renamed').default(0),
    // Событие площадки из очереди не отправлено: позиция следит за другим городом
    // (раньше город получателя в обходе не проверялся вовсе).
    venueCitySkipped: integer('venue_city_skipped').default(0),
    // Снимок: сколько РАЗНЫХ площадок битые прямо сейчас (не сумма за сутки).
    venueQueueFailingNow: integer('venue_queue_failing_now').default(0),
    // Сколько записей очереди площадок удалено как мёртвые (переименованный
    // дубль или площадка, стабильно отвечающая 404 «Model not found»).
    venueQueueDropped: integer('venue_queue_dropped').default(0),
    // Сколько раз в поиске нашлось >= MAX_VENUE_RESULTS_PER_QUERY площадок.
    venueQuotaHit: integer('venue_quota_hit').default(0),
    // Обход площадок прерван: всего / по времени / из-за бюджета; сколько отложено.
    venueCrawlTruncated: integer('venue_crawl_truncated').default(0),
    venueCrawlTimeTruncated: integer('venue_crawl_time_truncated').default(0),
    venueCrawlBudgetTruncated: integer('venue_crawl_budget_truncated').default(0),
    venueCrawlDeferred: integer('venue_crawl_deferred').default(0),
    venueCrawlMs: integer('venue_crawl_ms').default(0),
    venueCrawlRuns: integer('venue_crawl_runs').default(0),
    venueEventsTruncated: integer('venue_events_truncated').default(0),
    venueEventsSeen: integer('venue_events_seen').default(0),
    venueEventsPastSkipped: integer('venue_events_past_skipped').default(0),
    // Поиск отдал больше MAX_RESULTS_PER_QUERY результатов. Разбито по
    // источникам: у «афиши» площадки из хвоста доходят через venue_queue, а у
    // ticketpro/bezkassira добора нет — там хвост реально теряется.
    resultsTruncated: integer('results_truncated').default(0),
    resultsTruncatedAfisha: integer('results_truncated_afisha').default(0),
    resultsTruncatedTicketpro: integer('results_truncated_ticketpro').default(0),
    resultsTruncatedBezkassira: integer('results_truncated_bezkassira').default(0),
    // Кэш поиска: попадания (сэкономленные запросы к сайтам), промахи и
    // «присоединения» к уже идущему запросу (см. lib/search-cache.js).
    searchCacheHits: integer('search_cache_hits').default(0),
    searchCacheMisses: integer('search_cache_misses').default(0),
    searchCacheJoins: integer('search_cache_joins').default(0),
    // Ротация окна выдачи поиска (см. rotationWindow в lib/search-cache.js):
    // сколько раз окно сдвинулось и сколько запросов за цикл прошло выдачу целиком.
    searchWindowRotated: integer('search_window_rotated').default(0),
    searchWindowFull: integer('search_window_full').default(0),
    // Плановые перечитывания дальних предпродажных событий (не в продаже, старт
    // дальше RECHECK_PRESALE_HORIZON_DAYS — интервал раз в сутки). Имя колонки
    // историческое: это НЕ пропуск, а фактические проверки (см. refillStaleEvents).
    presaleSkipped: integer('presale_skipped').default(0),
    // Отказы в бюджете из-за лимита НА ЧАТ (а не общего исчерпания цикла).
    perChatDenied: integer('per_chat_denied').default(0),
    // Отказы ГОРЯЧЕЙ позиции: не хватило её кошелька (см. HOT_BUDGET_* в
    // lib/checker.js). Отдельный счётчик — чтобы в отчёте «горячий пул кончился»
    // не смешивалось с «у чата мало квоты»: лечится разными настройками.
    hotDenied: integer('hot_denied').default(0),
    // Позиции, у которых долг ОТРАБОТАН без сетевого запроса (данные были
    // свежими). С дефицитом бюджета не связано — см. defer_reason в watch_items.
    deferBypassed: integer('defer_bypassed').default(0),
    // Исходы проверки позиций — ответ на «почему позиция ничего не проверила».
    skippedFresh: integer('skipped_fresh').default(0),
    noBudget: integer('no_budget').default(0),
    emptyResult: integer('empty_result').default(0),
    notOnSale: integer('not_on_sale').default(0),
    errorItems: integer('error_items').default(0),
    // Позиции не проверялись: их чат заблокировал бота (Telegram 403). Отдельный
    // счётчик, а не error_items: это не сбой, а отсутствие адресата (lib/delivery.js).
    blockedChat: integer('blocked_chat').default(0),
    // Перечитывание событий ИЗ БАЗЫ, независимо от поиска (refillStaleEvents в
    // lib/checker.js): сколько событий обновили и сколько уведомлений отправили.
    // Раньше события перечитывались только когда их снова возвращал поиск —
    // за сутки из 845 обновлялось 49.
    eventRefilled: integer('event_refilled').default(0),
    notifiedRefill: integer('notified_refill').default(0),
    // Добор (refillStaleEvents) не отдал событие позиции ДРУГОГО источника.
    // Не потеря и не ошибка — намеренная фильтрация: раньше afisha-площадка
    // «Мир» становилась «владельцем» ticketpro-события, и карточка концерта
    // с Дворца спорта была подписана «🔎 Найдено по площадке «Мир»».
    refillSourceSkipped: integer('refill_source_skipped').default(0),
    // Добор не отдал событие, потому что ни одна позиция чата с ним не связана
    // (проверка названия/слайда/URL). Отличает «нечего доставлять» от «всё отправили»:
    // рост счётчика = фильтр слишком строгий, ноль при падении уведомлений — наоборот.
    refillUnrelatedSkipped: integer('refill_unrelated_skipped').default(0),
    // Ошибки позиций ЗА ЦИКЛ: JSON [{ phase, error, count }] (lib/budget.js →
    // record.errorSample). failStreak/failCount/failPhase в watch_items
    // обнуляются первым же успехом, поэтому разовые сбои («6 ошибок за сутки»)
    // без этой колонки не видны ни в отчёте, ни в AI-разборе.
    errorSamples: text('error_samples'),
  },
  (t) => [
    index('idx_check_log_started').on(t.startedAt),
  ],
);

// Служебные ключ/значение (время последней проверки и т.п.).
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value'),
});

// Очередь площадок, найденных ПОИСКОМ по ключевому слову (не путать с позициями
// kind='venue' — те пользователь добавил сам и они лежат в watch_items).
//
// Зачем очередь: раньше кандидаты жили только внутри одного вызова
// notifyFromAfishaVenues. Площадку, которую отложил троттлинг
// (VENUE_QUERY_RECHECK_MS) или срезал MAX_VENUE_RESULTS_PER_QUERY, приходилось
// искать заново на следующем цикле — и она снова могла не попасть в тройку.
// В проде это давало 1296 «пропущено по троттлингу» против 85 реальных обходов.
// Теперь найденная площадка кладётся сюда с dueAt и обходится в свой срок.
//
// dueAt — когда площадку можно обходить снова (unix-секунды). Растёт тратами:
// обход (обновили события) → +interval; троттлинг/бюджет → +backoff.
// cursor — сколько событий площадки уже обойдено за последний обход: позволяет
// продолжать длинную сетку с того же места, а не проверять первые MAX_VENUE_EVENTS.
export const venueQueue = sqliteTable(
  'venue_queue',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // Позиция-ключевик, из поиска которой нашлась площадка.
    watchItemId: integer('watch_item_id').notNull(),
    // Чат-получатель уведомлений (= watch_items.chat_id на момент постановки).
    chatId: integer('chat_id').notNull(),
    slug: text('slug').notNull(),
    url: text('url').notNull(),
    title: text('title'),
    // Ссылка вела на 404/не открывалась — повторим позже, но с backoff.
    failing: integer('failing', { mode: 'boolean' }).default(false),
    // Сколько подряд неудачных обходов (сбрасывается успехом). По нему растёт
    // backoff 1 ч → 3 ч → 12 ч и решается, когда площадка признана мёртвой.
    failCount: integer('fail_count').default(0),
    cursor: integer('cursor').default(0),
    // С какого момента площадку можно обходить (unix-секунды).
    dueAt: integer('due_at').notNull().default(0),
    // Последний реальный обход (для статистики «сколько площадок ждут»).
    lastCrawledAt: integer('last_crawled_at'),
    createdAt: integer('created_at').default(sql`(unixepoch())`),
  },
  (t) => [
    uniqueIndex('uidx_venue_queue_item_slug').on(t.watchItemId, t.slug),
    index('idx_venue_queue_due').on(t.dueAt),
  ],
);
