// Учёт «бюджетов опроса» за один цикл проверки (см. lib/config.js).
//
// Бюджеты — это искусственные ограничения, чтобы один цикл не обошёл пол-сайта:
//   DETAIL_BUDGET         — сколько «деталей событий» можно запросить за цикл;
//                           часть бюджета резервируется под события площадок;
//                           внутри бюджета действует лимит «на чат»
//                           (см. budgetTracker({ perChat }));
//   MAX_CITY_PROBES       — сколько городских проверок делать внутри одной позиции;
//   MAX_VENUE_RESULTS_PER_QUERY — сколько площадок обходить по одному запросу;
//   MAX_VENUE_EVENTS      — сколько событий площадки обрабатывать;
//   VENUE_CRAWL_BUDGET_MS — время на обход площадок по одному запросу;
//   VENUE_QUERY_RECHECK_MS — «троттлинг» повторного обхода площадки.
//
// Модуль ничего не решает — только считает. Модуль держит состояние процесса, поэтому
// чекер обязан вызвать resetBudgetStats() в начале цикла и snapshotBudgetStats() —
// в конце, прежде чем писать строку в check_log.

/**
 * Счётчики утилизации бюджетов за текущий цикл. Все поля числовые и всегда
 * присутствуют — так их удобно писать в БД без «undefined».
 */
export function emptyBudgetStats() {
  return {
    // DETAIL_BUDGET: израсходовано «деталей» (budget.spend) и отказов из-за нехватки.
    detailSpent: 0,
    detailDenied: 0,
    // MAX_CITY_PROBES: сколько городских проверок (запрос на город) реально сделано.
    cityProbes: 0,
    // Сколько раз позиция-событие «афиши» проверялась (независимо от числа городов).
    cityChecks: 0,
    // Самый «жадный» одиночный опрос городов за цикл (0 — опроса не было).
    cityProbesMax: 0,
    // Сколько событий кэша проверено (независимо от типа) — база для «чеков на цикл».
    itemsChecked: 0,
    // Площадки из поиска (notifyFromAfishaVenues → очередь venue_queue).
    queryVenuesTried: 0,      // обошли площадку в этом цикле
    queryVenuesSkipped: 0,    // остались в очереди (срок ещё не пришёл)
    venueQuotaHit: 0,         // сколько раз площадок подошло >= MAX_VENUE_RESULTS_PER_QUERY
    // Очередь площадок (lib/venue-queue.js): сколько новых поставлено, сколько
    // ждало обхода, сколько реально обошли и сколько записей «битые».
    venueQueued: 0,
    venueQueueWaiting: 0,
    venueQueueCrawled: 0,
    venueQueueFailed: 0,
    // Добор: сколько площадок обошли ЗАРАНЕЕ (срок ещё не наступил), чтобы не
    // простаивать свободный бюджет. И сколько площадок отложено из-за нехватки
    // бюджета (курсор не двигаем — вернёмся к тому же месту).
    venueQueueEarly: 0,
    venueQueueDeferred: 0,
    // Площадку переименовали на сайте: slug обновлён вместо вечного backoff.
    venueQueueRenamed: 0,
    // СКОЛЬКО РАЗНЫХ площадок битые прямо сейчас (снимок, не сумма).
    venueQueueFailingNow: 0,
    // Удалено дублей: битые записи переименованных площадок, у которых уже
    // есть живая строка (см. dropSupersededVenues).
    venueQueueDropped: 0,
    // Событие площадки из очереди НЕ отправлено чату: позиция следит за другим
    // городом (город проверяется перед рассылкой, см. crawlRecipientWantsCity).
    venueCitySkipped: 0,
    // Уведомления, отправленные без запроса к сайту (событие уже в базе).
    notifiedFree: 0,
    venueCrawlTruncated: 0,   // обход прерван (сумма time + budget, для старых отчётов)
    venueCrawlTimeTruncated: 0,   // обход прерван по VENUE_CRAWL_BUDGET_MS
    venueCrawlBudgetTruncated: 0, // обход прерван из-за исчерпания DETAIL_BUDGET
    venueCrawlDeferred: 0,        // кандидатов не обошли из-за DETAIL_BUDGET (все продолжения)
    venueCrawlMs: 0,          // суммарное время обхода одной серии площадок по запросу
    venueCrawlRuns: 0,        // сколько таких серий было (для среднего)
    // MAX_VENUE_EVENTS: сколько раз обход событий площадки упёрся в лимит.
    venueEventsTruncated: 0,
    // Поиск отдал больше MAX_RESULTS_PER_QUERY результатов (хвост проверялся не весь).
    // Разбито по источникам, потому что цена разная: у "афиши" найденные площадки
    // уходят в venue_queue и обходятся позже, а у ticketpro/bezkassira добора нет —
    // там хвост теряется по-настоящему. Суммарное поле оставлено для старых отчётов.
    resultsTruncated: 0,
    resultsTruncatedAfisha: 0,
    resultsTruncatedTicketpro: 0,
    resultsTruncatedBezkassira: 0,
    // События площадок (kind='venue'): сколько отдал источник, сколько событий
    // пропущено как прошедшие и сколько упёрлось в лимит.
    venueEventsSeen: 0,
    venueEventsPastSkipped: 0,
    // Кэш поиска (lib/search-cache.js): попадания, промахи и «присоединились к
    // уже идущему запросу». Хиты — это сэкономленные запросы к сайтам.
    searchCacheHits: 0,
    searchCacheMisses: 0,
    searchCacheJoins: 0,
    // Плановое перечитывание дальнего предпродажного события (не в продаже,
    // старт дальше RECHECK_PRESALE_HORIZON_DAYS) — раз в сутки, а НЕ пропуск.
    // Считается по факту попытки в refillStaleEvents (lib/checker.js); раньше
    // звался из needsRecheck и считал одно событие каждый цикл.
    presaleSkipped: 0,
    // Отказ в бюджете из-за лимита НА ЧАТ (а не из-за общего исчерпания).
    perChatDenied: 0,
    // Отказ ГОРЯЧЕЙ позиции: не хватило её кошелька (см. HOT_BUDGET_* в
    // lib/checker.js). Это не ошибка и не «пул кончился» — позиция просто
    // подождёт следующий цикл, когда горячий кошелёк освободится. Отдельный
    // счётчик нужен, чтобы в отчёте «отложено по квоте» не смешивалось с
    // «горячий пул кончился»: лечится разными настройками.
    hotDenied: 0,
    // Позиции, у которых долг (deferStreak) ОТРАБОТАН без сетевого запроса:
    // пришла её очередь по byDebt и бюджет был, но данные оказались свежими, а
    // искать вручную (recheck) нечего — `trySpend` не вызывался, долг остался.
    // С ДЕФИЦИТОМ БЮДЖЕТА ЭТО НЕ СВЯЗАНО (05.12.2026: detail_denied=0,
    // hot_denied=0 при долге 177 у 25 позиций). Смотреть отдельно от
    // perChatDenied: здесь лечится не размером бюджета, а сбросом долга.
    deferBypassed: 0,
    // Исходы проверки позиций: сколько раз и по какой причине НЕ было сетевого
    // запроса (кэш/свежесть). Это главный ответ на вопрос «почему позиция ничего
    // не проверила» — без него в логах видно только расход бюджета.
    skippedFresh: 0,      // данные свежие (needsRecheck = false)
    noBudget: 0,          // не хватило бюджета (общий или на чат)
    emptyResult: 0,       // источник ничего не нашёл / вернул пусто
    notOnSale: 0,         // событие проверено, но не в продаже
    errorItems: 0,        // позиция упала с ошибкой
    // Позиция не проверялась: её чат заблокировал бота (Telegram 403). Это НЕ
    // ошибка — считать её в errorItems значит рисовать 🔴 там, где всё в порядке
    // (в проде так набегало 216 «ошибок» в сутки от двух пользователей).
    blockedChat: 0,
    // Источник пропущен за паузу после серии сбоев (circuit breaker, напр.
    // bezkassira). НЕ ошибка, но и НЕ «нет билетов»: без счётчика такая пауза
    // неотличима от пустой выдачи и не видна в отчёте.
    sourceSkippedBezkassira: 0,
    // Перечитывание событий из БАЗЫ (независимо от поиска, см. refillStaleEvents
    // в lib/checker.js): сколько событий перечитали и сколько уведомлений
    // отправили по их обновлённым данным.
    eventRefilled: 0,
    notifiedRefill: 0,
    // Добор нашёл событие, но позиции-площадки/события другого ИСТОЧНИКА не
    // получили его: раньше на них уходило уведомление с чужой подписью
    // («б) найдено по площадке «Мир»» прилетало на ticketpro-событие).
    refillSourceSkipped: 0,
    // Добор не отдал событие: ни одна позиция чата с ним не связана (сверка
    // названия/слага/URL). Видно, сколько карточек отсеял строгий фильтр.
    refillUnrelatedSkipped: 0,
    // Ошибки позиций за цикл: [{ phase, error, count }] (см. record.errorSample).
    // Пишется в check_log.error_samples, чтобы «6 ошибок за сутки» можно было
    // объяснить даже после того, как успех сбросил failCount в watch_items.
    errorSamples: [],
  };
}

let stats = emptyBudgetStats();

export function resetBudgetStats() {
  stats = emptyBudgetStats();
  return stats;
}

/** Текущие (живые) счётчики цикла берутся через snapshotBudgetStats() перед записью в check_log. */

/**
 * Счётчик расходования числового бюджета (DETAIL_BUDGET).
 * Работает как раньше: `budget.left()` больше 0 — можно тратить,
 * `budget.spend(1)` — списать, `budget.trySpend()` — списать, если есть место.
 *
 * Опционально ограничивает расход НА ЧАТ (`perChat`): общий кошелёк остаётся
 * тем же (`total`), но у каждого чата свой лимит. Когда лимит чата исчерпан,
 * трата уходит в `record.perChatDenied()` — это отличает «чату не хватило
 * квоты» от «бюджет цикла кончился» в статистике.
 *
 * `countStats: false` отключает запись в глобальные счётчики (`detailSpent`,
 * `detailDenied`, `perChatDenied`). Это нужно для ВЛОЖЕННЫХ кошельков: чекер
 * списывает единицу из двух кошельков сразу (кошелёк чата + общий пул), и без
 * этого флага одна и та же трата считалась бы в статистике дважды — «расход
 * бюджета» в отчёте был бы завышен вдвое, а AI-разбор делал бы вывод о
 * «постоянном упоре в потолок» из неверных цифр.
 *
 * @param {number} total        общий бюджет кошелька
 * @param {{perChat?: number, countStats?: boolean}} [opts]
 */
export function budgetTracker(total, { perChat = 0, countStats = true } = {}) {
  let left = total;
  const spentByChat = new Map();

  // Квота может быть задана НА КАЖДЫЙ ЧАТ отдельно (Map), а не одним числом для
  // всех: квота чата считается из числа ЕГО позиций (planPerChatAllocation), а
  // не из одной средней. Раньше кошелёк чата создавался с `perChat: quota`, где
  // quota бралась из плана — но если создавать его здесь, нужен именно
  // per-chat живой лимит, который можно ещё и пересчитать (`setPerChat`).
  //
  // ВАЖНО: Map берём ПО ССЫЛКЕ, а не копией (`new Map(perChat)`). Чекер меняет
  // квоту чата прямо в цикле через quotaMap.set(...): +1 при откладывании или
  // отказе, −1 при падении позиции — и ждёт, что кошелёк это увидит сразу
  // («кошелёк читает квоту из quotaMap на лету», см. lib/checker.js). С копией
  // эти правки не доходили до кошелька: квота чата оставалась жёстко равна
  // плану на весь цикл (прод 23.12.2026 — 20-позиционный чат копил долг).
  const quotas = perChat instanceof Map ? perChat : null;
  const quotaFor = (chatId) => {
    if (quotas) {
      const q = quotas.get(chatId);
      return q === undefined ? Infinity : q;
    }
    if (!perChat || chatId == null) return Infinity;
    return perChat;
  };

  const chatLeft = (chatId) => {
    if (chatId == null) return Infinity;
    const q = quotaFor(chatId);
    if (q === Infinity) return Infinity;
    return q - (spentByChat.get(chatId) || 0);
  };

  const charge = (n, chatId) => {
    left -= n;
    if (countStats) stats.detailSpent += n;
    if (chatId != null && (quotas || perChat)) {
      spentByChat.set(chatId, (spentByChat.get(chatId) || 0) + n);
    }
  };

  const spend = (n = 1, chatId = null) => {
    charge(n, chatId);
    return true;
  };

  const trySpend = (n = 1, chatId = null) => {
    if (chatLeft(chatId) < n) {
      if (countStats) stats.perChatDenied += 1;
      return false;
    }
    if (left < n) {
      if (countStats) stats.detailDenied += 1;
      return false;
    }
    charge(n, chatId);
    return true;
  };

  return {
    total,
    perChat,
    left: () => left,
    /** Сколько осталось у конкретного чата (Infinity, если лимита нет). */
    leftFor: (chatId) => chatLeft(chatId),
    /** Сколько уже истратил чат (для пересчёта квот на лету). */
    spentFor: (chatId) => spentByChat.get(chatId) || 0,
    /** Новый лимит чата (или снятие лимита — Infinity). */
    setQuota: (chatId, q) => {
      if (chatId == null) return;
      if (!quotas) throw new Error('budgetTracker: setQuota требует perChat=Map');
      quotas.set(chatId, Number.isFinite(q) ? Math.max(0, q) : Infinity);
    },
    spend,
    /** Можно ли потратить единицу; если нет — счётчик отказов растёт. */
    trySpend,
    /**
     * Списать без проверки лимита — но вернуть false, если потратить нельзя.
     * Синоним trySpend, оставлен для ясности в местах, где отказ обрабатывается
     * как «просто не сделали запрос».
     */
    forceSpend: trySpend,
  };
}

// Аккуратные «накопители»: чекер вызывает их точечно, без зависимости от local-переменных.
export const record = {
  /**
   * Одна проверка городов события: сколько городов реально опрошено. Шаг в 0
   * допустим (нет числового id / конкретный город без id) — тогда запроса к
   * schedule API не было, и «городской проверкой» это не считается: иначе
   * cityChecks разбавлялся бы пустыми проверками, а perCheck в отчёте врал.
   */
  cityProbe: (n = 1) => {
    const probes = Math.max(0, Math.trunc(Number(n) || 0));
    if (!probes) return;
    stats.cityChecks += 1;
    stats.cityProbes += probes;
    if (probes > stats.cityProbesMax) stats.cityProbesMax = probes;
  },
  /**
   * Позиция-событие «афиши» проверялась по городам (независимо от числа городов).
   * Вызывается из withCityProbe, в том числе при ошибке запроса — иначе
   * «городских проверок» в статистике было бы меньше, чем реальных обращений.
   * Ранее метод отсутствовал, хотя вызывался: любая проверка события «афиши»
   * падала с TypeError и попадала в failed.
   */
  cityChecks: () => { stats.cityChecks += 1; },
  itemChecked: () => { stats.itemsChecked += 1; },
  /** Отказ в бюджете из-за лимита НА ЧАТ (квота чата исчерпана). */
  perChatDenied: () => { stats.perChatDenied += 1; },
  /** Отказ горячей позиции: не хватило её кошелька (см. HOT_BUDGET_* в lib/checker.js). */
  hotDenied: () => { stats.hotDenied += 1; },
  /**
   * Долг позиции ОТРАБОТАН без единицы бюджета: пришла её очередь, получила
   * квоту, но данные оказались свежими и списывать было не за что. Долг при
   * этом снимается (resetWatchItemDebt); счетчик показывает, сколько раз это
   * случилось — чтобы "вечный долг" было видно отдельно от отказов.
   */
  deferBypassed: () => { stats.deferBypassed += 1; },
  /** Отказ в бюджете из-за исчерпания ОБЩЕГО пула цикла. */
  detailDenied: () => { stats.detailDenied += 1; },
  queryVenueTried: () => { stats.queryVenuesTried += 1; },
  queryVenueSkipped: (n = 1) => { stats.queryVenuesSkipped += Math.max(0, Number(n) || 0); },
  venueQuotaHit: () => { stats.venueQuotaHit += 1; },
  /** В очередь поставлены новые площадки (найдены поиском). */
  queryVenueEnqueued: (n = 1) => { stats.venueQueued += Math.max(0, Number(n) || 0); },
  /** Сколько записей ждало обхода к концу цикла (глубина «хвоста»). */
  venueQueueWaiting: (n = 0) => { stats.venueQueueWaiting = Math.max(0, Number(n) || 0); },
  /** Сколько площадок очередь реально обошла за цикл. */
  venueQueueCrawled: (n = 1) => { stats.venueQueueCrawled += Math.max(0, Number(n) || 0); },
  /** Площадка не открылась/не разобралась — отложена с backoff. */
  venueQueueFailed: () => { stats.venueQueueFailed += 1; },
  /** Площадку переименовали на сайте — slug заменён, запись не потеряна. */
  venueQueueRenamed: () => { stats.venueQueueRenamed += 1; },
  /** Снимок: сколько РАЗНЫХ площадок битые сейчас (не сумма за сутки). */
  venueQueueFailingNow: (n = 0) => { stats.venueQueueFailingNow = Math.max(0, Number(n) || 0); },
  /** Удалено битых дублей переименованных площадок. */
  venueQueueDropped: (n = 1) => { stats.venueQueueDropped += Math.max(0, Number(n) || 0); },
  /** Площадки обойдены ЗАРАНЕЕ (срок ещё не наступил) — чтобы не простаивать. */
  venueQueueEarly: (n = 1) => { stats.venueQueueEarly += Math.max(0, Number(n) || 0); },
  /** Площадка отложена: не хватило DETAIL_BUDGET на её события (курсор сохранён). */
  venueQueueDeferred: () => { stats.venueQueueDeferred += 1; },
  /**
   * Уведомление отправлено БЕЗ запроса к сайту: событие уже в базе и в продаже,
   * а перечитывать страницу не нужно. Такие отправки не должны зависеть от
   * DETAIL_BUDGET — иначе найденная продажа ждёт следующего цикла.
   */
  notifiedFree: () => { stats.notifiedFree += 1; },
  /** событие перечитано из базы (refillStaleEvents) */
  eventRefilled: (n = 1) => { stats.eventRefilled += Math.max(0, Number(n) || 0); },
  /** уведомление по данным, обновлённым refillStaleEvents */
  notifiedRefill: (n = 1) => { stats.notifiedRefill += Math.max(0, Number(n) || 0); },
  /** добор не отдал событие позиции другого источника (намеренная фильтрация) */
  refillSourceSkipped: (n = 1) => { stats.refillSourceSkipped += Math.max(0, Number(n) || 0); },

  /** добор: событие не связано ни с одной активной позицией чата */
  refillUnrelatedSkipped: (n = 1) => { stats.refillUnrelatedSkipped += Math.max(0, Number(n) || 0); },
  resultsTruncated: (source = null) => {
    stats.resultsTruncated += 1;
    if (source === 'afisha') stats.resultsTruncatedAfisha += 1;
    else if (source === 'ticketpro') stats.resultsTruncatedTicketpro += 1;
    else if (source === 'bezkassira') stats.resultsTruncatedBezkassira += 1;
  },
  /**
   * Обход площадок прерван. Причина обязательна: 'time' — упёрлись в
   * VENUE_CRAWL_BUDGET_MS, 'budget' — кончился DETAIL_BUDGET. Счётчики разные,
   * иначе в отчёте «прерван по времени» почти всегда врёт.
   */
  venueCrawlTruncated: (reason = 'time') => {
    stats.venueCrawlTruncated += 1;
    if (reason === 'budget') stats.venueCrawlBudgetTruncated += 1;
    else stats.venueCrawlTimeTruncated += 1;
  },
  /** Кандидат/продолжение не обошли из-за исчерпанного DETAIL_BUDGET (отложено). */
  venueCrawlDeferred: () => { stats.venueCrawlDeferred += 1; },
  /**
   * Событие площадки из очереди не отправлено: позиция получателя следит за
   * другим городом. Не потер и не ошибка — намеренная фильтрация.
   */
  venueCitySkipped: () => { stats.venueCitySkipped += 1; },
  venueCrawlRun: (ms) => {
    stats.venueCrawlRuns += 1;
    stats.venueCrawlMs += Math.max(0, Number(ms) || 0);
  },
  venueEventsTruncated: () => { stats.venueEventsTruncated += 1; },
  venueEventsSeen: (n) => { stats.venueEventsSeen += Math.max(0, Number(n) || 0); },
  /**
   * Событие площадки пропущено как прошедшее. Принимает число (одна площадка
   * отдаёт пачку прошедших сеансов — считать их по одному было бы дорого).
   */
  venueEventPastSkipped: (n = 1) => { stats.venueEventsPastSkipped += Math.max(0, Number(n) || 0); },
  /** Плановое перечитывание дальнего предпродажного события (раз в сутки). */
  presaleSkipped: () => { stats.presaleSkipped += 1; },
  /**
   * Запомнить ошибку позиции за цикл (фаза + короткий текст, с подсчётом) —
   * для суточной диагностики. failStreak/failCount/failPhase в watch_items
   * сбрасываются первым же успехом, поэтому разовые сбои без этого не попадают
   * ни в отчёт, ни в AI-разбор. Храним до 10 разных пар «фаза | текст» за цикл.
   */
  errorSample: (phase, err) => {
    const p = String(phase || 'unknown').slice(0, 60);
    const e = String((err && (err.message || err)) || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const found = stats.errorSamples.find((s) => s.phase === p && s.error === e);
    if (found) { found.count += 1; return; }
    if (stats.errorSamples.length < 10) stats.errorSamples.push({ phase: p, error: e, count: 1 });
  },
  /** Исходы проверки позиций (нужны для разбора «почему не проверилось»). */
  skippedFresh: () => { stats.skippedFresh += 1; },
  noBudget: () => { stats.noBudget += 1; },
  emptyResult: () => { stats.emptyResult += 1; },
  notOnSale: () => { stats.notOnSale += 1; },
  errorItem: () => { stats.errorItems += 1; },
  /** Позиция пропущена: чат заблокировал бота (не ошибка, см. lib/delivery.js). */
  blockedChat: () => { stats.blockedChat += 1; },
  /** Источник на паузе (circuit breaker) — выдача не запрошена, в check_log не пишется. */
  sourceSkipped: (source) => {
    if (source === 'bezkassira') stats.sourceSkippedBezkassira += 1;
  },
  /** Живой снапшот для этой диагностики (паузы источников в check_log нет). */
  live: () => ({ ...stats }),
  /**
   * Копирует счётчики кэша поиска (сбрасываются внутри search-cache, чтобы не
   * держать связность модулей). Вызывается чекером в конце цикла.
   */
  searchCache: ({ hits = 0, misses = 0, joins = 0 } = {}) => {
    stats.searchCacheHits = hits;
    stats.searchCacheMisses = misses;
    stats.searchCacheJoins = joins;
  },
};

/** Снимок счётчиков (копия) — кладётся в check_log. */
export function snapshotBudgetStats() {
  return { ...stats };
}
