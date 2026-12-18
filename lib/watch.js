// CRUD отслеживаемых позиций + снапшот для Mini App.
import { db } from '../db.js';
import { watchItems, notifications, users, venueQueue as venueQueueTable, mutedEvents, feedback, meta, events } from '../schema.js';
import { eq, and, desc, inArray, sql } from '../db.js';
import { normText } from './util.js';
import { MINIAPP_URL, MAX_WATCH_ITEMS_PER_CHAT } from './config.js';

export const KIND_LABEL = {
  query: 'ключевое слово',
  event: 'событие',
  venue: 'площадка',
};

export const SOURCE_LABEL = {
  all: 'все источники',
  afisha: 'Афиша',
  ticketpro: 'Ticketpro',
  bezkassira: 'BezKassira',
};

export async function addWatchItem({ chatId, kind = 'query', source = 'all', query, eventUrl = null, title = null, city = null, category = null, image = null }) {
  const q = String(query || '').trim();
  if (!q) return null;
  const citySlug = city && city !== 'all' ? String(city).trim() : city;
  // Смотрим ВСЕ позиции чата, а не только активные. Иначе выключенная позиция
  // (например, после нажатия «🔕 Больше не уведомлять» на старую карточку)
  // при повторном добавлении создавала ВТОРУЮ такую же строку, и так копились
  // дубли: у владельца слова «театр» было три записи (id 59, 301, 302),
  // из которых ни одна не работала. Дубль ищем среди всех.
  const allItems = await db
    .select()
    .from(watchItems)
    .where(eq(watchItems.chatId, chatId))
    .all();
  const sameKey = (i) => i.kind === kind
    && normText(i.query) === normText(q)
    && (i.city || null) === (citySlug || null);

  // Активная такая позиция — настоящий дубль, ничего не меняем.
  const dup = allItems.find((i) => i.active && sameKey(i));
  // Дубль важнее лимита: если позиция уже есть, добавление ничего не меняет,
  // и говорить «достигнут предел» было бы неправдой.
  if (dup) return { row: dup, duplicate: true };

  // Есть ВЫКЛЮЧЕННАЯ — оживляем её, а не плодим новую строку. Обновляем и
  // поля из свежего запроса (источник, ссылку, название, картинку): человек
  // добавляет заново — значит хочет именно текущий вариант.
  const dormant = allItems.find((i) => !i.active && sameKey(i));
  if (dormant) {
    const [row] = await db
      .update(watchItems)
      .set({
        active: true,
        source,
        eventUrl,
        title: title || q,
        category,
        image,
        // Долг/прогресс прежней жизни к новой не относятся: со старым
        // deferStreak позиция снова выглядела бы «голодной».
        deferStreak: 0,
        deferReason: null,
        failStreak: 0,
      })
      .where(eq(watchItems.id, dormant.id))
      .returning();
    return { row, duplicate: false, reactivated: true };
  }

  const existing = allItems.filter((i) => i.active);
  // Лимит подписок на чат (см. MAX_WATCH_ITEMS_PER_CHAT). Проверяем ПОСЛЕ
  // дубля и ТОЛЬКО при добавлении: существующие позиции не трогаем, поэтому
  // чат, у которого уже больше лимита, продолжает работать как раньше, но
  // новых не получает, пока не удалит лишние.
  if (existing.length >= MAX_WATCH_ITEMS_PER_CHAT) {
    return { limitReached: true, limit: MAX_WATCH_ITEMS_PER_CHAT, count: existing.length };
  }

  const [row] = await db
    .insert(watchItems)
    .values({ chatId, kind, source, query: q, eventUrl, title: title || q, city: citySlug, category, image })
    .returning();
  return { row, duplicate: false };
}

export async function listWatchItems(chatId) {
  return db
    .select()
    .from(watchItems)
    .where(and(eq(watchItems.chatId, chatId), eq(watchItems.active, true)))
    .orderBy(desc(watchItems.createdAt))
    .all();
}

export async function removeWatchItem(chatId, id) {
  await db.delete(watchItems).where(and(eq(watchItems.id, id), eq(watchItems.chatId, chatId))).run();
}

// ── «Больше не уведомлять» про КОНКРЕТНОЕ событие ───────────────────────────
//
// Отдельно от позиций: подписка на слово «театр» ловит десятки спектаклей, и
// заглушить один из них не значит отказаться от театра. Ключ — dedupeKey, та же
// единица, что у антидубля уведомлений (notificationKey в lib/checker.js),
// поэтому одно событие с разных агрегаторов глушится одной записью.
//
// moveWatchItemToMuted: под карточкой уведомления лежит кнопка с id ПОЗИЦИИ
// (watchId). Для позиции-события/площадки это и есть «это событие»; для
// ключевика событие определяется карточкой, поэтому dedupeKey приходит из неё.

// ── Разбор ключа события ────────────────────────────────────────────────────
//
// Формат: `ev:<название>:<день>[:<место>]`, день — число или `*`/`nodate`.
// Название САМО содержит ':', поэтому «последний сегмент» — это не день:
// делим по префиксу и суффиксу (from/to), а не lastIndexOf/split.
export function keyParts(dedupeKey) {
  const key = String(dedupeKey || '');
  if (key.slice(0, 3) !== 'ev:') return null;
  const from = 3;
  const to = key.indexOf(':', from);           // конец названия
  if (to < 0) return null;                      // без дня — не наш ключ
  const dayEnd = key.indexOf(':', to + 1);      // конец дня (или -1 — места нет)
  return {
    name: key.slice(from, to),
    day: dayEnd < 0 ? key.slice(to + 1) : key.slice(to + 1, dayEnd),
    // Общий префикс `ev:<название>:` — по нему снимаем ВСЕ заглушки события,
    // и дневные, и «без даты», и новые с местом.
    prefix: key.slice(0, to + 1),
  };
}

/**
 * Ключ заглушки СОБЫТИЯ БЕЗ ДАТЫ и БЕЗ МЕСТА — `ev:<название>:*`.
 *
 * Раньше заглушка жила по дню (`ev:<название>:<день>`, см. notificationKey), и один
 * спектакль с шестью датами приходилось глушить шесть раз: «Плетёный муж» в проде
 * лежал шестью строками (20764…20781), «Рождение империи» — четырьмя. Человек жмёт
 * «больше не уведомлять» про СПЕКТАКЛЬ, а не про сеанс. Место тоже отбрасываем:
 * заглушка глушит событие с этим названием во всех залах и городах.
 *
 * Формат с «*» вместо дня выбран специально: он не совпадает с дневным ключом
 * никогда (там всегда число или 'nodate'), и по ключу видно, что перед нами
 * заглушка «всего события».
 */
export function eventMuteKey(dedupeKey) {
  const p = keyParts(dedupeKey);
  return p ? `${p.prefix}*` : '';
}

/**
 * Заглушить событие целиком — все его даты.
 *
 * Пишем ОДНУ строку с ключом без дня. Дневные строки того же события в БД (от
 * предыдущих нажатий) больше не мешают: чекер сверяет только этот ключ, а в
 * списке они схлопываются по названию (dedupeByTitle).
 */
export async function muteEventTitle({ chatId, dedupeKey, title, dateText }) {
  const key = eventMuteKey(dedupeKey);
  if (!chatId || !key) return false;
  await db
    .insert(mutedEvents)
    .values({ chatId, dedupeKey: key, title: title || null, dateText: dateText || null })
    .onConflictDoNothing({ target: [mutedEvents.chatId, mutedEvents.dedupeKey] })
    .run();
  return key;
}

/**
 * Список заглушённого для показа: по одной строке на событие.
 *
 * В БД на одно событие может лежать несколько строк: «главная» без дня плюс
 * легаси-строки по дням (до перехода на заглушку всего события). Показывать их
 * по отдельности бессмысленно — снимутся они тоже вместе (unmuteEventsByTitle).
 * Поэтому схлопываем по нормализованному названию и отдаём самую свежую строку.
 */
export async function listMutedEvents(chatId, limit = 50) {
  const rows = await db
    .select()
    .from(mutedEvents)
    .where(eq(mutedEvents.chatId, chatId))
    .orderBy(desc(mutedEvents.mutedAt))
    .all();
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = normText(r.title || '') || `#${r.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Снять заглушку со ВСЕХ ДАТ события (по его ключу — с днём или без).
 * Возвращает название снятого события или null, если глушить было нечего.
 */
export async function unmuteEventTitle(chatId, dedupeKey) {
  const p = keyParts(dedupeKey);
  if (!chatId || !p) return null;
  // Снимаем по префиксу `ev:<название>:`, поэтому задеваются и «главная» строка
  // (`:*`), и легаси-строки по дням, и новые строки с местом. Сравниваем через
  // substr, а НЕ через LIKE: в ключе бывает место, а «_»/«%» в LIKE —
  // подстановочные символы, и название с ними LIKE понял бы неправильно.
  const prefix = p.prefix;
  const rows = await db
    .select()
    .from(mutedEvents)
    .where(and(
      eq(mutedEvents.chatId, chatId),
      sql`substr(${mutedEvents.dedupeKey}, 1, ${prefix.length}) = ${prefix}`,
    ))
    .all();
  if (!rows.length) return null;
  for (const r of rows) {
    await db.delete(mutedEvents).where(and(eq(mutedEvents.id, r.id), eq(mutedEvents.chatId, chatId))).run();
  }
  return rows[0].title || null;
}

/** Снять заглушку у события целиком по id строки из списка. */
export async function unmuteEvent(chatId, id) {
  const row = await db
    .select()
    .from(mutedEvents)
    .where(and(eq(mutedEvents.id, Number(id)), eq(mutedEvents.chatId, chatId)))
    .get();
  if (!row) return null;
  // Снимаем и «главную» строку, и легаси-строки по дням: иначе заглушка
  // «вернётся» следующей же проверкой события на другую дату.
  return unmuteEventTitle(chatId, row.dedupeKey);
}

/** Снять ВСЕ заглушки чата. */
export async function unmuteAllEvents(chatId) {
  await db.delete(mutedEvents).where(eq(mutedEvents.chatId, chatId)).run();
}

// ── Уборка «остывших» заглушек ──────────────────────────────────────────────
//
// ОДНО правило: заглушка удаляется, только если её проверка перед отправкой
// (isMuted в lib/checker.js) не срабатывала за последние 30 дней. Т.е. событие
// месяц не пыталось прийти чату — глушить больше нечего, и строка только копится.
//
// Отсчёт идёт по `last_hit_at` (обновляется В МОМЕНТ СРАБАТЫВАНИЯ), а не по
// `muted_at`: важно не «когда нажал», а «когда последний раз реально остановило
// уведомление». Живое событие, которое глушат снова и снова, держит строку
// вечно; прошедшее событие перестаёт срабатывать и через месяц исчезает.
//
// Раньше здесь были эвристики по состоянию страницы сайта (прошло / неделю не в
// продаже / нет в базе). Они удаляли заглушку по СТРАНИЦЕ, а не по факту её
// ненужности: событие возвращалось в уведомления, человек глушил повторно.

// Дневной шаг уборки: запускается из runCheck, но не чаще раза в сутки
// (в meta, как у остальных уборок — переживает рестарт).
const META_MUTED_SWEEP = 'mutedEventsSweepAt';
const MUTED_SWEEP_INTERVAL_SEC = 24 * 60 * 60;
// Заглушка удаляется, если проверка не срабатывала 30 дней.
const MUTED_IDLE_DAYS = 30;
// Ограничения запросов: заглушек обычно десятки, но IN по тысячам строк в SQLite
// упирается в лимит параметров — режем аккуратно.
const MUTED_CLEANUP_BATCH = 900;

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Удаляет заглушки, которые не срабатывали MUTED_IDLE_DAYS дней.
 *
 * Один запрос без чтения `events`. Возвращает `{ removed, checked }`.
 */
export async function sweepMutedEvents() {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - MUTED_IDLE_DAYS * 86400;
  // Старые строки без last_hit_at (до миграции 0024) считаем по muted_at:
  // «срабатывал тогда же, когда глушили» — консервативно, ничего не удаляет раньше
  // месяца после установки.
  const stale = await db
    .select({ id: mutedEvents.id })
    .from(mutedEvents)
    .where(sql`COALESCE(${mutedEvents.lastHitAt}, ${mutedEvents.mutedAt}, 0) < ${cutoff}`)
    .all();
  if (!stale.length) return { removed: 0, checked: 0 };

  let removed = 0;
  for (const part of chunks(stale.map((r) => r.id), MUTED_CLEANUP_BATCH)) {
    const res = await db
      .delete(mutedEvents)
      .where(inArray(mutedEvents.id, part))
      .run();
    removed += res.changes ?? 0;
  }
  return { removed, checked: stale.length };
}

/**
 * Дневная обёртка: `sweepMutedEvents` не чаще раза в сутки.
 * Отдельно от `sweepMutedEvents`, чтобы ручные скрипты могли гонять уборку без
 * метки. Бросать исключение наружу не должна — вызывается из цикла проверки.
 */
export async function sweepMutedEventsDaily() {
  const now = Math.floor(Date.now() / 1000);
  const row = await db.select().from(meta).where(eq(meta.key, META_MUTED_SWEEP)).get();
  const last = Number(row && row.value) || 0;
  if (last && now - last < MUTED_SWEEP_INTERVAL_SEC) return 0;
  const { removed } = await sweepMutedEvents();
  await db
    .insert(meta)
    .values({ key: META_MUTED_SWEEP, value: String(now) })
    .onConflictDoUpdate({ target: meta.key, set: { value: String(now) } })
    .run();
  return removed;
}

// ── Уборка «сиротских» уведомлений у чатов без подписок ─────────────────────
//
// ПРОБЛЕМА (прод 09.12.2026): чат 459317658 удалил все позиции, но `notifications`
// с 31.08 живы (415 строк). `alreadyNotified` смотрит в эту таблицу, а не в
// `watch_items`, — а ветка добора `refillStaleEvents` считала его получателем и
// слала каждое новое событие: за сутки 103 карточки. Карточка при этом шла без
// кнопки «🔕», потому что id позиции для неё брался из `watch_items`, а он пуст.
//
// `notifications` — не «история ради истории»: без неё антидубль сработал бы
// повторно при возврате подписки (событие вернётся ещё раз). Поэтому:
//   • свежие записи (моложе NOTIF_ORPHAN_DAYS) НЕ трогаем — человек мог просто
//     переделать список на неделю;
//   • удаляем только у чатов, которых нет в `watch_items` ВООБЩЕ (включая
//     `active = 0`: выключенная позиция — это тоже подписка, её можно вернуть);
//   • об удалённых пишем в лог чека, чтобы «само пропало» не стало загадкой.
//
// `muted_events` не трогаем: заглушка — это воля человека («этого не хочу»), а
// не след подписки; у неё свой срок (30 дней без срабатывания, см. выше).
const NOTIF_ORPHAN_DAYS = 14;

/**
 * Удаляет уведомления чатов, у которых нет ни одной позиции.
 * Без сетевых запросов. Бросать исключение наружу не должна.
 *
 * @param {number} [idleDays] не трогать записи моложе N дней (дефолт 14)
 * @returns {Promise<{chats:number, removed:number}>}
 */
export async function sweepOrphanNotifications(idleDays = NOTIF_ORPHAN_DAYS) {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - Math.max(0, Number(idleDays) || 0) * 86400;
  // Чаты с позициями — любыми, не только активными.
  const withItems = await db
    .selectDistinct({ chatId: watchItems.chatId })
    .from(watchItems)
    .all();
  const keep = new Set(withItems.map((r) => r.chatId));
  const stale = await db
    .select({ chatId: notifications.chatId })
    .from(notifications)
    .where(sql`COALESCE(${notifications.sentAt}, 0) < ${cutoff}`)
    .all();
  const orphanChats = [...new Set(stale.map((r) => r.chatId))].filter((c) => !keep.has(c));
  if (!orphanChats.length) return { chats: 0, removed: 0 };

  let removed = 0;
  for (const part of chunks(orphanChats, MUTED_CLEANUP_BATCH)) {
    const res = await db
      .delete(notifications)
      .where(inArray(notifications.chatId, part))
      .run();
    removed += res.changes ?? 0;
  }
  return { chats: orphanChats.length, removed };
}

/**
 * Полное удаление всех данных пользователя: «Отключить бота».
 *
 * Удаляет ВСЁ, что бот о нём хранит, и в порядке, безопасном без внешних ключей
 * (в SQLite их нет, целостность держим в коде — см. AGENTS.md):
 *   1. venue_queue — очередь площадок: строки этого чата И строки его позиций
 *      (после удаления позиций они остались бы «сиротами» и обходились вечно);
 *   2. watch_items — все позиции (включая неактивные: пользователь просил стереть
 *      данные, а не спрятать их);
 *   3. notifications — история отправок (она нужна только для антидубля, а
 *      новому подписчику дублить уже не надо);
 *   4. feedback — обращения и ответы на них: это личная переписка, «стереть
 *      всё» включает и её (удаляются только обращения ЭТОГО чата);
 *   5. users — сама запись пользователя.
 *
 * Кэш событий (events) НЕ трогаем: это общий справочник по сайтам, а не данные
 * пользователя — те же события нужны остальным подписчикам.
 *
 * @returns {Promise<{watchItems:number, venueQueue:number, notifications:number, users:number}>}
 *   сколько строк удалено (для честного подтверждения в чате).
 */
export async function deleteAllUserData(chatId) {
  // Сначала берём id позиций: venue_queue ссылается на них, а не на чат.
  const own = await db
    .select({ id: watchItems.id })
    .from(watchItems)
    .where(eq(watchItems.chatId, chatId))
    .all();
  const ids = own.map((r) => r.id);

  let venueQueue = 0;
  if (ids.length) {
    const res = await db
      .delete(venueQueueTable)
      .where(sql`${venueQueueTable.chatId} = ${chatId} OR ${venueQueueTable.watchItemId} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`)
      .run();
    venueQueue = res.changes ?? 0;
  } else {
    const res = await db.delete(venueQueueTable).where(eq(venueQueueTable.chatId, chatId)).run();
    venueQueue = res.changes ?? 0;
  }

  const itemsRes = await db.delete(watchItems).where(eq(watchItems.chatId, chatId)).run();
  const notifRes = await db.delete(notifications).where(eq(notifications.chatId, chatId)).run();
  const mutedRes = await db.delete(mutedEvents).where(eq(mutedEvents.chatId, chatId)).run();
  const feedbackRes = await db.delete(feedback).where(eq(feedback.chatId, chatId)).run();
  const userRes = await db.delete(users).where(eq(users.chatId, chatId)).run();

  return {
    watchItems: itemsRes.changes ?? 0,
    venueQueue,
    notifications: notifRes.changes ?? 0,
    mutedEvents: mutedRes.changes ?? 0,
    feedback: feedbackRes.changes ?? 0,
    users: userRes.changes ?? 0,
  };
}

// Одна активная позиция по id — только если она принадлежит этому чату (FK в
// SQLite нет, владельца проверяем в коде). Нужна для отписки по ссылке-диплинку:
// чужой id или уже удалённая позиция дают null.
export async function getWatchItem(chatId, id) {
  if (!Number.isFinite(id)) return null;
  const row = await db
    .select()
    .from(watchItems)
    .where(and(eq(watchItems.id, id), eq(watchItems.chatId, chatId), eq(watchItems.active, true)))
    .get();
  return row || null;
}

export async function deactivateWatchItem(chatId, id) {
  await db
    .update(watchItems)
    .set({ active: false })
    .where(and(eq(watchItems.id, id), eq(watchItems.chatId, chatId)))
    .run();
}

// Точечно обновляет ссылку/город позиции. Нужно для позиций, добавленных до
// правки площадок «афиши»: их ссылка вела на нерабочую страницу площадки, а
// город мог быть выбран вручную. Когда чекер разрешает реальные данные площадки,
// он чинит и ссылку (рабочий фильтр афиши), и город.
export async function updateWatchItemLocation(id, { eventUrl, city } = {}) {
  const set = {};
  if (eventUrl) set.eventUrl = eventUrl;
  if (city !== undefined) set.city = city;
  if (!Object.keys(set).length) return;
  await db.update(watchItems).set(set).where(eq(watchItems.id, id)).run();
}

export async function activeWatchItems() {
  return db.select().from(watchItems).where(eq(watchItems.active, true)).all();
}

/**
 * Свежесть события по всем позициям, которые на него смотрят.
 *
 * ЗАЧЕМ (прод 04.12.2026): `checkQueryItem` списывал единицу бюджета ДО того,
 * как проверил, нужно ли вообще перечитывать событие. Проверка «свежее ли оно»
 * стояла сразу после `known.onSale`, но всё равно уже после `trySpend` — то
 * есть единица горела впустую, а у позиции в долге её не оставалось. За сутки
 * так набиралось 2852 отказа `perChatDenied` при 23% расходе пула: ограничение
 * было не в пуле, а в порядке списания.
 *
 * Возвращает Map<`<source>:<uid>`, true>, где uid — уже приведённый к ключу
 * `events.uid` (у «афиши» он city-aware: `<slug>@<city>`), поэтому вызывающий
 * код может спросить «это событие свежее?» без своего SQL на каждое событие.
 *
 * Единственный SQL на весь цикл: таблица `events` читается одним SELECT.
 */
export async function freshEventUids() {
  const now = Math.floor(Date.now() / 1000);
  const rows = await db
    .select({ source: events.source, uid: events.uid, lastCheckedAt: events.lastCheckedAt })
    .from(events)
    .all();
  const fresh = new Map();
  for (const r of rows) {
    if (!r.source || !r.uid) continue;
    let ts = r.lastCheckedAt;
    if (ts instanceof Date) ts = ts.getTime() / 1000;
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) continue;
    // Порог — 3 часа (RECHECK_SECONDS в lib/checker.js). Меньше он быть не
    // может: это тот же интервал, по которому чекер отсекает перечитывание.
    if (now - n < 3 * 60 * 60) fresh.set(`${r.source}:${r.uid}`, true);
  }
  return fresh;
}

// Отметить, что позиция реально проверена в этом цикле: сбрасываем «долг»
// И счётчик провалов подряд.
// Вызывается чекером после успешной проверки (в том числе если событие не в
// продаже — главное, что позицию обработали, бюджета она больше не требует).
export async function markWatchItemChecked(id, now = Math.floor(Date.now() / 1000)) {
  await db
    .update(watchItems)
    .set({
      lastCheckedAt: now,
      deferStreak: 0,
      deferReason: null,
      failStreak: 0,
      // Успешная проверка закрывает серию сбоев: последняя ошибка больше не
      // «текущее состояние», а частота (failCount) начнёт отсчёт заново.
      failPhase: null,
      failError: null,
      failCount: 0,
      failAt: null,
    })
    .where(eq(watchItems.id, id))
    .run();
}

// Позицию отложили из-за бюджета: растёт «долг», поэтому в следующем цикле она
// обгонит тех, кто бюджет получал. Ошибки не считаем «долгом» — их причина не в
// распределении бюджета.
export async function bumpWatchItemDefer(id, reason = 'no-budget') {
  await db
    .update(watchItems)
    .set({
      deferStreak: sql`COALESCE(${watchItems.deferStreak}, 0) + 1`,
      deferReason: reason,
    })
    .where(eq(watchItems.id, id))
    .run();
}

// Сбросить долг позиции, не трогая lastCheckedAt/failStreak.
// Нужен для входа в позицию, у которой долг набран по ложной причине
// (defer_reason = 'free'): её реально проверяли, просто данные были свежими
// и списывать единицу было не за что. Отметку проверки это не подменяет —
// пишется отдельным условием ниже, чтобы не притвориться, что сходили на сайт.
//
// ВАЖНО: причина ОБЯЗАНА сохраняться ('free') — именно по ней отчёт
// (stuckItems в lib/stats.js), collectDiagnostics и starve-watchdog отличают
// «позиция проверена, но ничего не тратила» от «позиция не проверялась вовсе».
// Раньше здесь писался NULL, фильтр `deferReason !== 'free'` не срабатывал, и
// с 05.12.2026 в «залипших» висело 50–60 позиций (отметка lastCheckedAt у
// бесплатной проверки намеренно не двигается).
export async function resetWatchItemDebt(id, reason = 'free') {
  await db
    .update(watchItems)
    .set({ deferStreak: 0, deferReason: reason })
    .where(eq(watchItems.id, id))
    .run();
}

// Ограничение длины текста ошибки в БД. Текст нужен для разбора («can't parse
// entities» или «SQLITE_BUSY»), а не как лог: длинные стек-трейсы раздувают
// таблицу и уходят в отчёт. Срезаем по границе символа (не по байту).
const FAIL_ERROR_MAX = 200;

function shortErrorText(err) {
  const raw = String((err && err.message) || err || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  return raw.length > FAIL_ERROR_MAX ? raw.slice(0, FAIL_ERROR_MAX - 1) + '…' : raw;
}

// +1 к счётчику провалов ПОДРЯД у позиции (для правила «частые ошибки = долг»).
// Вызывается из runCheck после item.failed; сбрасывается в markWatchItemChecked.
//
// Заодно сохраняем ПОЧЕМУ упало (phase + текст) и сколько падений накопилось:
// failStreak для этого не годится — он сбрасывается первым же успехом, поэтому
// «19 ошибок за сутки по разным позициям» давали пустой failingItems и текст
// ошибки видел только автор `console.warn`. failCount живёт отдельно и
// показывает частоту (сколько раз падало с последнего успеха).
export async function bumpWatchItemFailures(id, { phase = null, err = null, now = Math.floor(Date.now() / 1000) } = {}) {
  await db
    .update(watchItems)
    .set({
      failStreak: sql`COALESCE(${watchItems.failStreak}, 0) + 1`,
      failCount: sql`COALESCE(${watchItems.failCount}, 0) + 1`,
      failPhase: phase || null,
      failError: shortErrorText(err),
      failAt: now,
    })
    .where(eq(watchItems.id, id))
    .run();
}

/**
 * Снять устаревшие серии провалов у позиций, которые давно не проверялись.
 *
 * Зачем: failStreak — это «сколько раз подряд УПАЛО на последней серии», и он
 * сбрасывается только успешной проверкой. Позиции, которые перестали
 * проверяться вообще (например, их чат заблокировал бота), замирают с высоким
 * значением НАВСЕГДА: в отчёте 09.11 две площадки показывали 62 и 71 «падение
 * подряд», хотя с момента починки их не проверяли ни разу — они просто не
 * ходят в сеть, потому что у чата 403. Модель читала этот счётчик как «падает
 * каждый цикл прямо сейчас» и давала неверную рекомендацию «чини селектор».
 *
 * Счётчик — про ТЕКУЩЕЕ состояние, поэтому старые серии обнуляем: позиция без
 * проверки дольше суток уже не «падает подряд».
 *
 * @param {number} [maxAgeSec] возраст последней проверки, после которого серия неактуальна
 * @returns {Promise<number>} сколько строк обнулено
 */
export async function clearStaleFailStreaks(maxAgeSec = 24 * 60 * 60) {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeSec;
  // Гасим И серию, И сохранённую причину: замороженный `failPhase/error` у
  // позиции, которую сутки не трогали, читался бы как «падает прямо сейчас»
  // (та же ловушка, из-за которой обнуляется failStreak). failCount тоже
  // сбрасываем: он про текущую серию, а не про историю за всё время.
  const res = await db
    .update(watchItems)
    .set({ failStreak: 0, failPhase: null, failError: null, failCount: 0, failAt: null })
    .where(and(
      sql`(COALESCE(${watchItems.failStreak}, 0) > 0 OR COALESCE(${watchItems.failCount}, 0) > 0)`,
      sql`(${watchItems.lastCheckedAt} IS NULL OR ${watchItems.lastCheckedAt} < ${cutoff})`,
    ))
    .run();
  return res.changes ?? 0;
}

/**
 * Сбросить долг (deferStreak) у позиций чатов, которые заблокировали бота.
 *
 * Зачем: долг — это право на внеочередную единицу бюджета, когда позицию
 * отложили из-за нехватки квоты. Позициям заблокированного чата он не может
 * помочь НИКОГДА: они не проверяются, поэтому и «отработать» долг не могут.
 * Такие остатки накопились ДО того, как планировщик перестал их учитывать
 * (lib/checker.js): в проде три query-позиции висели с deferStreak 1 и
 * «не проверялись 45 часов», и разбор статистики советовал поднять им
 * приоритет — хотя причина в 403, а не в бюджете. Держим счётчик честным.
 *
 * @returns {Promise<number>} сколько строк обнулено
 */
export async function clearBlockedChatDebt() {
  const res = await db
    .update(watchItems)
    .set({ deferStreak: 0 })
    .where(and(
      sql`COALESCE(${watchItems.deferStreak}, 0) > 0`,
      sql`${watchItems.chatId} IN (SELECT ${users.chatId} FROM ${users} WHERE ${users.blockedAt} IS NOT NULL)`,
    ))
    .run();
  return res.changes ?? 0;
}

/**
 * Выключить позиции, которые следят за УЖЕ ПРОШЕДШИМ событием.
 *
 * Зачем (прод 05.12.2026): 6 позиций у 5 чатов висели с долгом 209 циклов, а их
 * события уже отыграны (status='ended', старт −1.8 и −7.8 дней). Проверять их
 * нечем: isPastEvent отсекает ДО запросов, а долг при этом растёт (позиция снова
 * и снова попадает в очередь и снова откладывается) — и в starve-watchdog это
 * выглядит как голод. Плюс каждая такая позиция занимает слот в byDebt.
 *
 * Позицию НЕ удаляем: на неё ссылаются notifications (история), а владелец может
 * захотеть посмотреть, на что человек подписывался. Просто active = 0 —
 * тот же смысл, что и ручное отключение: в Mini App пропадёт из списка.
 *
 * @param {number} graceSec — сколько ждать после старта (тот же допуск, что в
 *   isPastEvent: спектакль, начавшийся час назад, ещё не «прошедший»).
 * @returns {Promise<number>} сколько позиций выключено
 */
export async function deactivatePastEventItems(graceSec = 24 * 60 * 60) {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - graceSec;
  const res = await db
    .update(watchItems)
    .set({ active: false, deferStreak: 0, deferReason: null })
    .where(and(
      eq(watchItems.active, true),
      sql`${watchItems.eventUrl} IS NOT NULL`,
      sql`${watchItems.kind} IN ('event', 'venue')`,
      // URL → событие в базе: если оно прошедшее — позиция не нужна.
      sql`EXISTS (
        SELECT 1 FROM events e
        WHERE e.url = ${watchItems.eventUrl}
          AND e.starts_at IS NOT NULL AND e.starts_at > 0 AND e.starts_at < ${cutoff}
      )`,
    ))
    .run();
  return res.changes ?? 0;
}

/**
 * Дневная уборка справочника событий: прошедшее и «ничьё».
 *
 * ЗАЧЕМ (замер прода 06.12.2026): 868 строк `events`, из них 385 прошедших и
 * 130 не принадлежащих никому — ни позиции-событию, ни ключевику, ни истории
 * уведомлений. Они копились с самого начала: `events` пополняется любым
 * результатом поиска, а удаления не было ни одного. Вред не в объёме базы
 * (он крошечный), а в `refillStaleEvents`: очередь строится по `lastCheckedAt`
 * (самые старые первыми), и сироты, которые не проверяются ничем другим,
 * навсегда занимают голову очереди — 19 старых сеансов «Аладдина» (813 ч)
 * каждый цикл съедали часть потолка перечитывания.
 *
 * Правила:
 *   1. ПРОШЕДШИЕ (`starts_at < now - grace - 7 дней`, `status = 'ended'`):
 *      билетов на них уже не будет. Удаляем, но сначала обнуляем
 *      `notifications.event_id` — история отправок остаётся, она нужна для
 *      антидубля по `dedupe_key` (он от event_id не зависит), а ссылка на
 *      удалённую строку — нет.
 *   2. СИРОТЫ (`updated_at < now - ORPHAN_DAYS`), если нет ни активной
 *      позиции-события на тот же URL, ни активного ключевика, чей текст входит
 *      в название, ни подписки на площадку с этим названием. Иначе это живая
 *      подписка, которую нельзя трогать.
 *   3. Событие, у которого есть ЛЮБАЯ подписка на площадку (kind='venue' с
 *      заполненным event_url/названием) не трогаем — его перечитывает обход.
 *
 * Строку прошедшего события, на которую ссылается активная позиция-событие,
 * НЕ удаляем: `deactivatePastEventItems` уже выключила такую позицию, но если
 * человек вернёт её — данные должны быть на месте. Поэтому в условии стоит
 * `NOT EXISTS` по активным позициям.
 *
 * Бросать исключение наружу не должна — вызывается из цикла проверки.
 *
 * @returns {Promise<{past:number, orphan:number}>}
 */
const META_EVENTS_SWEEP = 'eventsSweepAt';
const EVENTS_SWEEP_INTERVAL_SEC = 24 * 60 * 60;
const PAST_EVENT_KEEP_DAYS = 7;
const ORPHAN_DAYS = 30;

export async function sweepEventsDaily({ graceSec = 24 * 60 * 60 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const mark = await db.select().from(meta).where(eq(meta.key, META_EVENTS_SWEEP)).get();
  const last = Number(mark && mark.value) || 0;
  if (last && now - last < EVENTS_SWEEP_INTERVAL_SEC) return { past: 0, orphan: 0 };

  // Живые подписки: активные позиции-события (по URL) и ключевики (по тексту).
  const active = await db
    .select({ id: watchItems.id, kind: watchItems.kind, source: watchItems.source, query: watchItems.query, eventUrl: watchItems.eventUrl, title: watchItems.title })
    .from(watchItems)
    .where(eq(watchItems.active, true))
    .all();
  const eventUrls = new Set(active.filter((i) => i.kind === 'event' && i.eventUrl).map((i) => i.eventUrl));
  const venueNames = active.filter((i) => i.kind === 'venue').map((i) => normText(i.query || i.title || '')).filter((s) => s.length >= 3);
  const queries = active
    .filter((i) => i.kind === 'query' && i.query)
    .map((i) => ({ key: normText(i.query), source: i.source }))
    .filter((q) => q.key.length >= 3);

  const pastCutoff = now - graceSec - PAST_EVENT_KEEP_DAYS * 86400;
  const orphanCutoff = now - ORPHAN_DAYS * 86400;

  const rows = await db
    .select({ id: events.id, source: events.source, url: events.url, title: events.title, onSale: events.onSale, status: events.status, startsAt: events.startsAt, updatedAt: events.updatedAt })
    .from(events)
    .where(sql`(${events.startsAt} IS NOT NULL AND ${events.startsAt} > 0 AND ${events.startsAt} < ${pastCutoff})
      OR COALESCE(${events.updatedAt}, ${events.firstSeenAt}) < ${orphanCutoff}`)
    .all();

  let past = 0;
  let orphan = 0;
  for (const ev of rows) {
    const isPast = Number(ev.startsAt) > 0 && Number(ev.startsAt) < pastCutoff;
    // Активная позиция-событие на это событие — не удаляем в любом случае.
    if (ev.url && eventUrls.has(ev.url)) continue;
    if (isPast) {
      await db.delete(events).where(eq(events.id, ev.id)).run();
      past += 1;
      continue;
    }
    // «Ничьё»: ни ключевик, ни площадка не найдут это событие заново.
    const title = normText(ev.title || '');
    const byQuery = queries.some((q) => (q.source === 'all' || q.source === ev.source) && title.includes(q.key));
    const byVenue = venueNames.some((n) => title.includes(n));
    if (byQuery || byVenue) continue;
    await db.delete(events).where(eq(events.id, ev.id)).run();
    orphan += 1;
  }

  // Ссылки истории уведомлений на удалённые строки — обнуляем ОДНИМ UPDATE:
  // dedupeKey от event_id не зависит, поэтому антидубль продолжится.
  if (past || orphan) {
    await db
      .update(notifications)
      .set({ eventId: null })
      .where(sql`${notifications.eventId} IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.id = ${notifications.eventId})`)
      .run();
  }

  await db
    .insert(meta)
    .values({ key: META_EVENTS_SWEEP, value: String(now) })
    .onConflictDoUpdate({ target: meta.key, set: { value: String(now) } })
    .run();
  return { past, orphan };
}

/**
 * Позиции, которые СЕЙЧАС более-менее «послушны» идее квоты по числу позиций:
 * активные, без долга и без серии падений. Нужно, чтобы 16 позиций одного чата
 * (из которых 14 падают каждый цикл) не означали «у чата огромная квота» —
 * иначе страдали остальные чаты.
 */
export async function healthyActiveWatchItems() {
  return db
    .select()
    .from(watchItems)
    .where(and(
      eq(watchItems.active, true),
      sql`COALESCE(${watchItems.deferStreak}, 0) = 0`,
      sql`COALESCE(${watchItems.failStreak}, 0) < 3`,
    ))
    .all();
}

// Компактный снапшот списка для передачи в Mini App через #-параметр кнопки.
export function miniAppUrl(items) {
  const snap = (items || []).map((i) => ({
    i: i.id,
    k: i.kind,
    s: i.source,
    t: i.title || i.query,
    c: i.city || null,
    g: (i.kind === 'event' && i.category) ? i.category : null,
    // URL страницы события/площадки — только для event/venue, чтобы Mini App мог
    // открыть страницу. Для keyword/query URL нет -> null.
    u: (i.kind === 'event' || i.kind === 'venue') ? (i.eventUrl || null) : null,
    // Постер события/площадки (аналог карточки поиска) — показываем превью в списке.
    // Для keyword/query постера нет -> null.
    m: (i.kind === 'event' || i.kind === 'venue') ? (i.image || null) : null,
  }));
  const encoded = encodeURIComponent(JSON.stringify(snap));
  const sep = MINIAPP_URL.includes('?') ? '&' : '#';
  return `${MINIAPP_URL}${sep}wl=${encoded}`;
}

export function miniAppConfigured() {
  return !MINIAPP_URL.includes('YOUR-USERNAME');
}
