// Обработка данных из Mini App (WebApp.sendData).
//
// Важно: `web_app_data` — это поле объекта Message, а не отдельный тип апдейта.
// Платформа вызывает только модули-хендлеры с именами типов апдейтов, поэтому эта
// логика живёт в lib/ и вызывается из handlers/message.js при message.web_app_data.
//
// Формат payload (data): { a: 'add' | 'del', ... }
//   add: { a:'add', k:'query'|'event'|'venue', s:'all'|'afisha'|'ticketpro', q:'запрос',
//          u?:'url события/площадки', t?:'название', c?:'город'|'all', g?:'категория события',
//          m?:'url постера' }
//   del: { a:'del', id: <id позиции> }
import { api } from '../api.js';
import { addWatchItem, removeWatchItem, KIND_LABEL } from './watch.js';
import { watchLimitText } from './menus.js';
import { sendFreshReplyKeyboard } from './reply.js';
import { fetchAfishaVenue, afishaVenueListingUrl, afishaWorkingEventUrl } from './sources/afisha.js';

export const ALLOWED_KINDS = ['query', 'event', 'venue'];
export const ALLOWED_SOURCES = ['all', 'afisha', 'ticketpro', 'bezkassira'];

// Разрешённые символы в слаге города (латиница, цифры, дефис/подчёркивание).
const CITY_SLUG_RE = /^[a-z0-9\-_]+$/;

function sanitizeCity(c) {
  if (c === 'all') return 'all';
  const s = String(c || '').trim().toLowerCase();
  return CITY_SLUG_RE.test(s) ? s : null;
}

// Категория события — свободный текст с мини-приложения (кино/театр/концерт/…):
// режем пробелы и лишнюю длину, чтобы в БД не попал мусор.
function sanitizeCategory(cat) {
  const s = String(cat || '').trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, 60) : null;
}

// Постер с мини-приложения — только абсолютный http(s) URL, иначе null.
function sanitizeImage(img) {
  const s = String(img || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? s : null;
  } catch {
    return null;
  }
}

export async function handleWebAppData(chatId, rawData) {
  if (!chatId) return;
  console.log('[webapp] handling for chat', chatId, 'raw:', rawData);

  let payload = {};
  try {
    payload = JSON.parse(rawData || '{}');
  } catch {
    await api.sendMessage({ chat_id: chatId, text: '⚠️ Не удалось разобрать данные из мини-приложения.' });
    return;
  }

  if (payload.a === 'add') {
    const kind = ALLOWED_KINDS.includes(payload.k) ? payload.k : 'query';
    const source = ALLOWED_SOURCES.includes(payload.s) ? payload.s : 'all';
    let city = sanitizeCity(payload.c);
    let eventUrl = payload.u || null;
    // Площадка «афиши»: уточняем настоящий город площадки и канонизируем ссылку
    // на рабочую страницу /ru/object/<slug> (старая …/events/<slug> не работает).
    if (kind === 'venue' && source === 'afisha' && eventUrl) {
      try {
        const venue = await fetchAfishaVenue(eventUrl);
        if (venue) {
          city = sanitizeCity(venue.citySlug) || city;
          eventUrl = afishaVenueListingUrl(venue) || eventUrl;
        }
      } catch (e) {
        console.warn('[webapp] afisha venue resolve failed:', e && e.message || e);
      }
    }
    // Событие «афиши»: ссылка на страницу может быть «битой» (SSR 500 на 24afisha.by) —
    // заменяем на рабочую, чтобы кнопка «Открыть» в списке вела куда надо.
    if (kind === 'event' && source === 'afisha' && eventUrl) {
      try {
        eventUrl = await afishaWorkingEventUrl(eventUrl);
      } catch (e) {
        console.warn('[webapp] afisha event url resolve failed:', e && e.message || e);
      }
    }
    try {
      const res = await addWatchItem({
        chatId,
        kind,
        source,
        query: payload.q,
        eventUrl,
        title: payload.t || null,
        city,
        category: sanitizeCategory(payload.g),
        image: payload.m ? sanitizeImage(payload.m) : null,
      });
      if (!res) {
        await api.sendMessage({ chat_id: chatId, text: '⚠️ Пустой запрос — нечего добавить.' });
        return;
      }
      // Лимит подписок на чат (см. MAX_WATCH_ITEMS_PER_CHAT): существующие
      // позиции остаются и проверяются как раньше, но новую не принимаем.
      if (res.limitReached) {
        await sendFreshReplyKeyboard(chatId, watchLimitText(res));
        console.log('[webapp] add rejected: limit', res.limit, 'count', res.count, 'chat', chatId);
        return;
      }
      const label = res.row.title || res.row.query;
      const text = res.duplicate
        ? `«${label}» уже есть в списке отслеживания.`
        : `✅ Добавлено: «${label}» (${KIND_LABEL[res.row.kind]}).`;
      await sendFreshReplyKeyboard(chatId, text);
      console.log('[webapp] add OK for chat', chatId, 'kind', kind, 'dup', !!res.duplicate, '->', label);
    } catch (e) {
      console.error('[webapp] add FAILED for chat', chatId, ':', e && e.message || e);
      try {
        await api.sendMessage({ chat_id: chatId, text: '⚠️ Не удалось добавить. Попробуйте ещё раз.' });
      } catch {}
    }
    return;
  }

  if (payload.a === 'del') {
    await removeWatchItem(chatId, Number(payload.id));
    await sendFreshReplyKeyboard(chatId, '🗑 Позиция удалена из списка отслеживания.');
    return;
  }
}
