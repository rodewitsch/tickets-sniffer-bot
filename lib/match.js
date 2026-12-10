// Единый строгий матчер «запрос → событие» для сверки выдачи поиска.
//
// Зачем: старый `textMatchesQuery` (lib/util.js) считал совпадением ЛЮБОЙ токен
// запроса (≥2 символов) как ПОДСТРОКУ в склейке «название + площадка + город +
// слаг». Из-за этого токен «минск» (поле города) пропускал любое минское
// событие: прод 09.12.2026 — подписка «Цветы для Элджернона (Минск)» принесла
// «Еврейское счастье» из Музыкального театра.
//
// Правила (проверены таблицей из 39 кейсов, см. smoke.mjs):
//   • скобочная группа отбрасывается ТОЛЬКО если состоит из стоп-слов/городов —
//     города из неё становятся фильтром; иначе слова группы обязательны
//     («(Малая сцена)» нельзя терять, иначе подписка на малую сцену ловит зал);
//   • город — ФИЛЬТР, а не иголка: событие в другом известном городе отсекается,
//     но город сам по себе ничего не «доказывает»;
//   • иголки — значимые слова ≥4 символов; если таких нет, берутся слова ≥2
//     (только точное совпадение), иначе запрос «дом и я» пропускал бы всё;
//   • сравнение слова — по границам слов со стеммингом и транслитом, без
//     сравнения подстрокой («мир» НЕ совпадает с «владимир»);
//   • описание события — ОТДЕЛЬНАЯ стадия: сеть/404/пустой текст → событие
//     оставляем (fail-open), прочитанный текст без совпадения → отбрасываем.
//
// Модуль намеренно отдельный, а не часть lib/util.js: правило про город требует
// citySlugFrom/cityFromVenueTitle из lib/cities.js, а cities.js сам импортирует
// normText из util.js — импорт в обратную сторону дал бы цикл.
import { normText, translitRu } from './util.js';
import { CITY_LABELS, citySlugFrom, cityFromVenueTitle } from './cities.js';

// Служебные слова: не несут смысла в названии события.
const STOP = new Set([
  'для', 'и', 'в', 'во', 'на', 'с', 'со', 'по', 'из', 'о', 'об', 'от', 'до', 'за',
  'к', 'ко', 'у', 'при', 'только', 'лишь', 'везде',
  'the', 'of', 'and',
]);

// Квалификаторы официальных названий: сайты их сокращают или опускают
// («Белорусский государственный молодёжный театр» → «БГ молодёжный театр»,
// «Главная ёлка страны» → «Ёлки страны»). Такое слово НЕ обязано встретиться в
// карточке события. Остальные иглы обязаны — иначе запрос «Кай и Герда:
// Путешествие к снежной королеве» совпадал бы с «Путешествие к Снежной
// королеве» без самой Герды.
const OPTIONAL_STEMS = new Set(['belorussk', 'gosudarstvenn', 'glavn']);

// Окончания уже ЛАТИНСКИЕ: стемминг применяется после транслита. Старый набор
// (oj|yj|ij) после транслита недостижим («новогодний» → novogodni), поэтому
// формы «новогодний/новогоднее», «белорусский/белорусского» не сходились.
const RU_ENDINGS_LONG = /(ami|yami|ov|ev|akh|yam|am|ii|yi|oi|ogo|omu|ee|ie|aya|oe|ye)$/;
const RU_ENDINGS_SHORT = /[ayoeuyi]$/;

/** Упрощённый стем прилагательных/существительных (слово уже транслитерировано). */
export function stem(word) {
  let w = word;
  if (w.length > 6) w = w.replace(RU_ENDINGS_LONG, '');
  if (w.length > 4) w = w.replace(RU_ENDINGS_SHORT, '');
  return w;
}

// «Ядро» слова без конечной гласной — для равенства «елка/елки», «Тётки/тетки».
// Применяется ТОЛЬКО к равенству: как префикс это склеило бы «кино» и «кинотеатр».
const core = (st) => st.replace(/[ayoeuyi]$/, '');

/**
 * Слово-город? Возвращает слаг или ''.
 * `citySlugFrom` для незнакомого слова возвращает его же, поэтому одного его
 * мало — нужна проверка, что слаг есть в каталоге.
 */
function cityWordSlug(t) {
  const viaAdjective = cityFromVenueTitle(t);
  if (viaAdjective) return viaAdjective;
  const slug = citySlugFrom(t);
  return CITY_LABELS[slug] ? slug : '';
}

/**
 * Убирает `(…)` из запроса. Группа считается «подсказкой» (город/служебные
 * слова) и отбрасывается; её города возвращаются отдельно как фильтр.
 * Группа с содержательными словами остаётся — иначе уточнение терялось бы.
 */
function stripParens(s) {
  const cities = [];
  const text = String(s || '').replace(/\(([^()]*)\)/g, (m, inner) => {
    let trivial = true;
    for (const t of inner.split(/[^a-zа-я0-9]+/).filter(Boolean)) {
      if (STOP.has(t)) continue;
      const c = cityWordSlug(t);
      if (c) { cities.push(c); continue; }
      trivial = false;
    }
    return trivial ? ' ' : ` ${inner} `;
  });
  return { text, cities };
}

/**
 * Разбор запроса: обязательные иголки (стемы) + городской фильтр.
 * Экспортируется для тестов и диагностики.
 */
export function parseQuery(query) {
  const { text, cities } = stripParens(normText(query));
  const qCities = [...cities];
  const long = [];
  const short = [];
  for (const t of text.split(/[^a-zа-я0-9]+/)) {
    if (!t) continue;
    if (STOP.has(t)) continue;
    const c = cityWordSlug(t);
    if (c) { qCities.push(c); continue; }
    if (t.length >= 4) long.push(t);
    else if (t.length >= 2) short.push(t);
  }
  // Многословный запрос: короткие слова (<4) не иголки — «ор» в «оркестре».
  // Если длинных нет вовсе («дом и я»), берём короткие, но только на равенство.
  const content = long.length ? long : short;
  return { needles: content.map((t) => stem(translitRu(t))), cities: [...new Set(qCities)] };
}

// Слова текста в том же виде, что иголки.
function words(text) {
  const s = normText(text);
  if (!s) return [];
  return s.split(/[^a-zа-я0-9]+/).filter(Boolean).map((w) => stem(translitRu(w)));
}

// Расстояние 1 по вставке/удалению. Замена НЕ считается: «балет» ↔ «билет»
// не должны совпадать. Работает только для слов ≥5 символов.
function indel1(a, b) {
  const [sh, lo] = a.length <= b.length ? [a, b] : [b, a];
  if (lo.length - sh.length > 1) return false;
  let i = 0;
  for (const ch of lo) if (sh[i] === ch) i++;
  return i === sh.length;
}

function wordHit(needle, word) {
  return needle === word
    || core(needle) === core(word)
    // Словоформы: «элджернона» / «элджернон», но не подстрока в середине слова.
    || (needle.length >= 4 && word.length >= 4 && (word.startsWith(needle) || needle.startsWith(word)))
    // Составные слова: «цирк» → «белгосцирк».
    || (needle.length >= 4 && word.endsWith(needle))
    // Опечатки сайта: «републики» → «республики».
    || (needle.length >= 5 && indel1(needle, word));
}

function allHit(needles, ws) {
  const required = needles.filter((n) => !OPTIONAL_STEMS.has(n));
  // Запрос из одних квалификаторов («белорусский государственный») ни о чём
  // не говорит — такое не матчим.
  if (!required.length) return false;
  return required.every((n) => ws.some((w) => wordHit(n, w)));
}

/**
 * Слаг события из любого его представления: URL страницы или uid.
 *
 * Одно событие живёт под разными адресами: «афиша» — `/ru/<city>/event/<slug>`
 * (24afisha.by) и `/afisha/<city>/event/<slug>` (bycard.by), uid — `<slug>@<city>`;
 * ticketpro — `/ru/event/<slug>`; bezKassira — `/<slug>-<id>/`. Последний сегмент
 * пути (без `@city` и хвостового `/`) совпадает у всех форм и не зависит от хоста,
 * поэтому сверять события по нему безопасно.
 *
 * @param {string} value URL или uid
 * @returns {string} слаг в нижнем регистре ('' — если не разобрать)
 */
export function eventSlug(value) {
  let s = String(value || '').trim();
  if (!s) return '';
  s = s.replace(/[?#].*$/, '');
  const at = s.indexOf('@');
  if (at > 0) s = s.slice(0, at);
  s = s.replace(/\/+$/, '');
  const last = s.split('/').filter(Boolean).pop() || '';
  return last.trim().toLowerCase();
}

// Город события: сначала название площадки (оно главнее — площадка «афиши»
// хранит город каталога), затем поле city, затем слаг из uid `<slug>@<city>`,
// затем сегмент URL `/ru/<city>/event/…` или `/afisha/<city>/event/…`.
// Тот же порядок, что у cityMatchesWatch в lib/cities.js.
function eventCities(ev) {
  const out = [];
  const byVenue = cityFromVenueTitle(ev.venue);
  if (byVenue) out.push(byVenue);
  const byField = citySlugFrom(ev.city);
  if (byField && byField !== 'all') out.push(byField);
  const uid = String(ev.uid || '');
  const at = uid.indexOf('@');
  if (at > 0) {
    const c = citySlugFrom(uid.slice(at + 1));
    if (c && c !== 'all') out.push(c);
  }
  const url = String(ev.url || '');
  const m = /\/ru\/([a-z-]+)\/(?:event|events)\//.exec(url)
    || /\/afisha\/([a-z-]+)\/event\//.exec(url);
  if (m) {
    const c = citySlugFrom(m[1]);
    if (c && c !== 'all') out.push(c);
  }
  return [...new Set(out)];
}

/**
 * Подходит ли событие запросу.
 *
 * @param {string} query текст запроса позиции
 * @param {object} ev карточка события: `{ title, venue, city, slug, uid, url }`
 * @param {object} [opts]
 *   `descriptionStage: true` — разрешить стадию описания;
 *   `description: string` — текст описания. Пусто/отсутствует — совпадением НЕ
 *   считается: после успешного чтения страницы «текста нет» значит «проверить
 *   нечем», а пропускать непроверенное — это ровно тот баг, который чиним
 *   (прод 09.12.2026). Если страницу не удалось получить, вызывающий код решает
 *   сам — см. ticketproDescriptionMatches.
 * @returns {boolean}
 */
export function strictTextMatches(query, ev, opts = {}) {
  const e = ev || {};
  const { needles, cities: qCities } = parseQuery(query);

  // Город — фильтр. Сверяем только когда город события известен: неизвестный
  // город не доказательство чужого события (так же поступает cityMatchesWatch).
  if (qCities.length) {
    const have = eventCities(e);
    if (have.length && !qCities.every((c) => have.includes(c))) return false;
  }

  if (!needles.length) {
    // Запрос без содержательных слов (только город) — годится, если город
    // подтверждён; пустой запрос не матчит ничего.
    return qCities.length > 0 && eventCities(e).length > 0;
  }

  const hay = [
    ...words(e.title),
    ...words(e.venue),
    ...words(String(e.slug ?? '').replace(/[-_/]+/g, ' ')),
  ];
  if (allHit(needles, hay)) return true;

  if (!opts.descriptionStage) return false;
  const description = opts.description;
  if (description === undefined || description === null) return false;
  const descWords = words(description);
  if (!descWords.length) return false;
  return allHit(needles, descWords);
}
