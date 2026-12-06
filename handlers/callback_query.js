import { api } from '../api.js';
import { HELP, helpKeyboard, renderWatchlist, mainMenuKeyboard, mainReplyKeyboard, NO_LINK_PREVIEW, disableConfirmText, disableConfirmKeyboard, disabledText, renderMutedEvents, mutedEventsKeyboard, watchlistKeyboard, notificationKey, dayFromDateText, CALLBACK_DATA_TRUNCATED, watchLimitText } from '../lib/menus.js';
import { listWatchItems, removeWatchItem, getWatchItem, miniAppUrl, miniAppConfigured, SOURCE_LABEL, deleteAllUserData, muteEventTitle, listMutedEvents, unmuteEvent, unmuteAllEvents } from '../lib/watch.js';
import { addWatchItem } from '../lib/watch.js';
import { sendFreshReplyKeyboard } from '../lib/reply.js';
import {
  startFeedback, clearFeedback,
  FEEDBACK_PROMPT_TEXT, FEEDBACK_PROMPT_KEYBOARD,
  FEEDBACK_REPLY_PROMPT, FEEDBACK_REPLY_CANCEL_KEYBOARD,
  FEEDBACK_ANSWERED_PROMPT,
  getFeedback, startReply, clearReply,
} from '../lib/feedback.js';
import { STATS_CHAT_ID } from '../lib/config.js';
import { escapeHtml, stripTags } from '../lib/util.js';

// Название события из карточки уведомления — только для показа в списке
// заглушённого («что я выключил»). Заголовок карточки идёт третьей строкой
// после «🎫 Появились билеты!» и пустой строки (см. ticketCaption).
//
// Здесь НЕТ санитайзинга с последующим разэкранированием. Раньше было так:
//   candidate.replace(/<\/?[^>]+>/g, '')            ← «удалить теги»
//     .replace(/&lt;/g, '<') … .replace(/&#39;/g, "'")
// Это два бага сразу (CodeQL: js/incomplete-multi-character-sanitization и
// js/double-escaping):
//   • после удаления тегов строка СНОВА получала `<` из `&lt;`, то есть
//     «очищенная» строка могла содержать `<script` и HTML вообще;
//   • `&amp;lt;` превращался в `&lt;`, а затем в `<` — двойная расшифровка.
// Но эта строка никогда не уходит как HTML: получатель кладёт caption в
// `text` сообщения с parse_mode:'HTML' и сам вызывает escapeHtml (см.
// renderMutedEvents в lib/menus.js), поэтому возвращаем ЧИСТЫЙ ТЕКСТ:
// убираем теги (stripTags — до неподвижной точки) и расшифровываем
// HTML-сущности ОДИН раз. `<` остаётся символом и будет экранирован позже.
const CAPTION_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};
function decodeOnce(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    const key = body.toLowerCase();
    if (key.startsWith('#x')) return safeCodePoint(parseInt(key.slice(2), 16)) ?? m;
    if (key.startsWith('#')) return safeCodePoint(parseInt(key.slice(1), 10)) ?? m;
    return CAPTION_ENTITIES[key] ?? m;
  });
}
function safeCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return null;
  // Управляющие символы в подпись не нужны: они только портят вывод.
  if (code < 0x20 && code !== 0x09 && code !== 0x0a) return null;
  try { return String.fromCodePoint(code); } catch { return null; }
}

// Метка «значение в кнопку не влезло — возьми его из текста сообщения»
// (см. ticketKeyboard / proposeAddKeyboard в lib/menus.js). «!» не входит в
// base64url, поэтому метку нельзя спутать с настоящим ключом.
const TRUNCATED_KEY = CALLBACK_DATA_TRUNCATED;

// Ключ антидубля, восстановленный из подписи карточки.
//
// Зачем: callback_data ограничен 64 байтами, а ключ содержит нормализованное
// НАЗВАНИЕ события (у «Представление у Ёлки … Белоснежка …» он весил 256 байт
// в base64url). Такая кнопка ломала отправку ВСЕГО сообщения (400
// BUTTON_DATA_INVALID), поэтому длинные ключи в кнопку не кладутся.
//
// Карточка содержит то же, из чего ключ собран: 2-я строка — название
// (notificationKey нормализует его через normText), а дата — в строке «📅 …»,
// которая в точности равна events.dateText, то есть «ДД.ММ.ГГГГ ЧЧ:ММ».
// День считаем в UTC из этой даты. Если что-то не разобралось — возвращаем
// null: лучше не заглушить, чем заглушить не то событие.
function dedupeKeyFromCard(cardText) {
  const lines = String(cardText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  // ['🎫 Появились билеты!', '<b>Название</b>', '📅 …', '📍 …', '', '<i>источник</i>']
  const titleLine = lines[1].replace(/^<b>|<\/b>$/g, '');
  const title = decodeOnce(stripTags(titleLine)).replace(/\s+/g, ' ').trim();
  if (!title) return null;
  const dateLine = lines.find((l) => l.startsWith('📅')) || '';
  // День — ОДНОЙ функцией из lib/menus.js (та же, что в notificationKey): раньше
  // арифметика UTC+3 была скопирована здесь, и копии расходились — заглушка
  // ставилась на другой день, чем проверялась, и событие приходило снова.
  const day = dayFromDateText(dateLine);
  if (day == null) return null;
  // Место («📍 площадка, город») — часть ключа: без него одноимённые события
  // схлопнулись бы. Строку НЕ разбираем на части: notificationKey прогонит её
  // через ту же normText, что и чекер (eventPlace → «площадка, город»), поэтому
  // ключи совпадут байт-в-байт.
  const placeLine = lines.find((l) => l.startsWith('📍')) || '';
  const place = decodeOnce(stripTags(placeLine)).replace(/^📍\s*/, '').replace(/\s+/g, ' ').trim();
  // dateText задаём серединой этого дня (UTC+3): notificationKey предпочтёт его
  // и возьмёт ровно `day`.
  return notificationKey({ title, dateText: dayTextFromDay(day), startsAt: day * 86400 + 43200, venue: place });
}

// «ДД.ММ.ГГГГ 12:00» (UTC+3) для номера дня: валидный dateText, из которого
// dayFromDateText вернёт тот же день.
function dayTextFromDay(day) {
  const d = new Date((day * 86400 + 12 * 3600) * 1000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${d.getUTCFullYear()} 12:00`;
}

function titleFromNotification(cb) {
  const caption = cb.message?.caption || cb.message?.text || '';
  const lines = caption.split('\n').map((l) => l.trim()).filter(Boolean);
  // ['🎫 Появились билеты!', '<b>Название</b>', '📅 …', '📍 …'] — берём вторую.
  const candidate = lines[1] || '';
  const clean = decodeOnce(stripTags(candidate)).replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 200) : null;
}

// Дата из карточки — для списка заглушённого («🔕 Заглушённые события»).
// Только для показа; ключ заглушки считается из неё же (dedupeKeyFromCard).
function dateFromNotification(cb) {
  const caption = cb.message?.caption || cb.message?.text || '';
  const line = caption.split('\n').map((l) => l.trim()).find((l) => l.startsWith('📅'));
  return line ? decodeOnce(stripTags(line)).replace(/^📅\s*/, '').trim() || null : null;
}

// Правка сообщения, а при невозможности — новое сообщение. Bot API не умеет
// `deleteMessage` через api.js (метода там нет), поэтому «удалить и отправить»
// заменили этим: пользователь всё равно видит результат, а исключения на
// «message is not modified» тоже гасятся здесь.
async function editOrSend({ isEditable, chatId, msgId, text, parse_mode = 'HTML', reply_markup, link_preview_options }) {
  if (isEditable) {
    try {
      return await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode, reply_markup, link_preview_options });
    } catch { /* сообщение могло исчезнуть/не изменилось */ }
  }
  return api.sendMessage({ chat_id: chatId, text, parse_mode, reply_markup, link_preview_options });
}

export default async function (cb) {
  const data = cb.data || '';
  const chatId = cb.message?.chat?.id || cb.from?.id;
  const msgId = cb.message?.message_id;
  const isEditable = !!cb.message && cb.message.chat?.id != null && msgId != null;

  try {
    await api.answerCallbackQuery({ callback_query_id: cb.id });
  } catch { /* уже поздно */ }

  if (data === 'cancel:add') {
    // Отмена предложения «Добавить <слово> в отслеживание?». Вопрос снят —
    // убираем исходное сообщение с кнопками выбора источника, чтобы кнопки
    // «Везде/Афиша/Ticketpro/BezKassira» не оставались кликабельными.
    // Если удалить не вышло — просто снимем с него клавиатуру.
    if (isEditable) {
      try {
        await api.deleteMessage({ chat_id: chatId, message_id: msgId });
      } catch {
        try {
          await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
        } catch { /* сообщение могло уже измениться/исчезнуть */ }
      }
    }
    return;
  }

  if (data === 'help') {
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text: HELP, parse_mode: 'HTML', reply_markup: helpKeyboard() });
    } else {
      await api.sendMessage({ chat_id: chatId, text: HELP, parse_mode: 'HTML', reply_markup: helpKeyboard() });
    }
    return;
  }

  if (data === 'feedback:start') {
    // Включаем режим ввода обращения: следующее текстовое сообщение бот
    // отправит владельцу (см. handlers/message.js), а не предложит как ключевое слово.
    startFeedback(chatId);
    const text = FEEDBACK_PROMPT_TEXT;
    const kb = FEEDBACK_PROMPT_KEYBOARD;
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: kb });
    } else {
      await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: kb });
    }
    return;
  }

  if (data === 'feedback:cancel') {
    clearFeedback(chatId);
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text: 'Отменено 🙂', parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } });
    } else {
      await api.sendMessage({ chat_id: chatId, text: 'Отменено 🙂 Если понадобится помощь — напишите /help.' });
    }
    return;
  }

  // ── Владелец отвечает на обращение (кнопка под карточкой в STATS_CHAT_ID) ──
  //
  // Отвечать может только владелец: в чужом чате кнопки нет, а подделанный
  // callback_data не должен позволить писать от имени бота произвольному лицу.
  if (data.startsWith('fb:reply:')) {
    if (chatId !== STATS_CHAT_ID) return;
    if (!STATS_CHAT_ID) return;
    const id = Number(data.slice('fb:reply:'.length));
    const row = await getFeedback(id);
    if (!row) {
      if (isEditable) {
        await api.editMessageText({ chat_id: chatId, message_id: msgId, text: '⚠️ Обращение не найдено.', reply_markup: { inline_keyboard: [] } });
      }
      return;
    }
    // Режим ответа живёт в meta, а не только в памяти модуля: нажать «Ответить»
    // можно и после перезапуска бота (см. lib/feedback.js).
    await startReply(row.id, { messageId: null });
    const already = row.status === 'answered' ? `\n\n${FEEDBACK_ANSWERED_PROMPT}` : '';
    const promptText = FEEDBACK_REPLY_PROMPT
      + `\n\n<b>Кому:</b> ${escapeHtml(row.authorName || 'без имени')}`
      + (row.authorUsername ? ` @${escapeHtml(row.authorUsername)}` : '')
      + ` (id=${row.chatId})`
      + already;
    if (isEditable) {
      await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    }
    // Отдельное сообщение, чтобы исходная карточка обращения осталась в ленте
    // с номером и текстом, а форма ответа была ниже неё.
    await api.sendMessage({
      chat_id: chatId,
      text: promptText,
      parse_mode: 'HTML',
      reply_markup: FEEDBACK_REPLY_CANCEL_KEYBOARD,
    });
    return;
  }

  if (data === 'fb:cancel') {
    if (chatId !== STATS_CHAT_ID) return;
    await clearReply();
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text: 'Отменено 🙂 Ответ не отправлен.', reply_markup: { inline_keyboard: [] } });
    } else {
      await api.sendMessage({ chat_id: chatId, text: 'Отменено 🙂 Ответ не отправлен.' });
    }
    return;
  }

  if (data === 'wl:list') {
    const items = await listWatchItems(chatId);
    const text = renderWatchlist(items);
    // Кнопок удаления в списке больше нет: отписка — ссылкой 🔕 у каждой позиции,
    // а превью ссылок (страницы событий) отключено, чтобы не разворачивалась карточка.
    // «Заглушённые события» оставляем при любом исходе: это обратный путь, ради
    // которого человек и открывает список.
    const kb = items.length
      ? watchlistKeyboard()
      : mainMenuKeyboard(miniAppUrl(items), miniAppConfigured());
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: kb, link_preview_options: NO_LINK_PREVIEW });
    } else {
      await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: kb, link_preview_options: NO_LINK_PREVIEW });
    }
    return;
  }

  // Легаси-ветка: старые сообщения списка (до перехода на ссылки) ещё живут
  // в истории чатов с кнопками «❌ <название>». Оставляем, чтобы они работали.
  if (data.startsWith('del:')) {
    const id = Number(data.slice(4));
    await removeWatchItem(chatId, id);
    const items = await listWatchItems(chatId);
    const text = renderWatchlist(items);
    const kb = items.length ? undefined : mainMenuKeyboard(miniAppUrl(items), miniAppConfigured());
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: kb, link_preview_options: NO_LINK_PREVIEW });
    } else {
      await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: kb, link_preview_options: NO_LINK_PREVIEW });
    }
    // Обновляем reply-клавиатуру (кнопка Mini App) — свежий снапшот списка.
    await sendFreshReplyKeyboard(chatId, '🗑 Позиция удалена из списка отслеживания.');
    return;
  }

  // Подтверждение отписки по ссылке из списка: unsub:yes:<id> | unsub:no:<id>.
  if (data.startsWith('unsub:')) {
    const parts = data.split(':');
    const action = parts[1];
    const id = Number(parts[2]);
    // Владельца проверяем по chatId (FK в SQLite нет): чужая ссылка даст null.
    const item = await getWatchItem(chatId, id);
    const name = escapeHtml(item ? (item.title || item.query) : '');
    if (action === 'no') {
      const text = item
        ? `👍 Оставляю «${name}» в списке.`
        : '👍 Ничего не меняю.';
      if (isEditable) {
        await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } });
      } else {
        await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
      }
      return;
    }
    if (!item) {
      const text = '🤔 Эта позиция уже не отслеживается — возможно, вы отписались раньше.';
      if (isEditable) {
        await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } });
      } else {
        await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
      }
      return;
    }
    await removeWatchItem(chatId, id);
    const text = `🔕 Отписано: «${name}».`;
    // Промпт с кнопками убираем: правка его тем же текстом + отдельное сообщение
    // ниже давали два одинаковых «Отписано» в чате. Если удалить не вышло — снимаем
    // с промпта клавиатуру, чтобы кнопки ✅/↩️ не оставались кликабельными.
    if (isEditable) {
      try {
        await api.deleteMessage({ chat_id: chatId, message_id: msgId });
      } catch {
        try {
          await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
        } catch { /* сообщение могло исчезнуть */ }
      }
    }
    // Единственное подтверждение — сообщение со свежей reply-клавиатурой
    // (несёт свежий снапшот списка для Mini App), как у del:/mute:.
    await sendFreshReplyKeyboard(chatId, text);
    return;
  }

  if (data.startsWith('addq:')) {
    // Формат: addq:<source>:<base64url(query)> — так исходное слово не теряется.
    const parts = data.split(':');
    const source = parts[1];
    let query = '';
    try {
      query = Buffer.from(parts.slice(2).join(':'), 'base64url').toString('utf8').trim();
    } catch { query = ''; }
    // Метка «запрос в кнопку не влез — он есть в тексте сообщения»
    // (см. proposeAddKeyboard в lib/menus.js). Без этого длинный запрос давал
    // те же 400 BUTTON_DATA_INVALID на всё сообщение, что и у «Больше не
    // уведомлять»: кнопки выбора источника просто не отправлялись.
    if (query === TRUNCATED_KEY) {
      const msgText = cb.message?.text || '';
      const m = /Добавить «([\s\S]*)» в отслеживание/.exec(msgText);
      query = m ? decodeOnce(stripTags(m[1])).trim() : '';
    }
    if (!query) return;
    const res = await addWatchItem({ chatId, kind: 'query', source, query });
    // Лимит подписок на чат: исходное сообщение с кнопками всё равно убираем,
    // иначе человек будет жать «Везде/Афиша» и получать тот же отказ.
    if (res?.limitReached) {
      if (isEditable) {
        try {
          await api.deleteMessage({ chat_id: chatId, message_id: msgId });
        } catch {
          try {
            await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
          } catch { /* сообщение могло уже измениться/исчезнуть */ }
        }
      }
      await sendFreshReplyKeyboard(chatId, watchLimitText(res));
      return;
    }
    const text = res?.duplicate
      ? `«${query}» уже есть в списке отслеживания.`
      : `✅ Слежу за запросом «${query}» (${SOURCE_LABEL[source] || source}).`;
    if (isEditable) {
      // Убираем исходное сообщение с кнопками выбора источника — вопрос решён,
      // чтобы кнопки «Везде/Афиша/Ticketpro/Отмена» не оставались кликабельными.
      // Если удалить не вышло — просто снимем с него клавиатуру.
      try {
        await api.deleteMessage({ chat_id: chatId, message_id: msgId });
      } catch {
        try {
          await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
        } catch { /* сообщение могло уже измениться/исчезнуть */ }
      }
    }
    // Единственное подтверждение — сообщение со свежей reply-клавиатурой
    // (несёт свежий снапшот списка для Mini App). Текст выше не дублируем.
    await sendFreshReplyKeyboard(chatId, text);
    return;
  }

  // «🔕 Больше не уведомлять» — глушим КОНКРЕТНОЕ событие, а не подписку.
  //
  // Формат: mute:<watchId>:<base64url(dedupeKey)>. Раньше здесь деактивировалась
  // вся позиция, и нажатие под одним спектаклем выключало всё слово «театр» —
  // хотя человеку театр по-прежнему интересен, не нужен был именно этот спектакль.
  // Старые сообщения в чатах несут голый `mute:<id>` без ключа события: для них
  // сохраняем прежнее поведение (деактивация позиции), чтобы кнопка не «зависла»
  // и не начала глушить всё подряд.
  if (data.startsWith('mute:')) {
    const parts = data.split(':');
    const watchId = Number(parts[1]);
    let keyB64 = parts[2];
    // Длинный ключ в кнопку не влезает (Telegram: 64 байта на callback_data) —
    // тогда кнопка несёт `mute:<id>:!` («!» = восстановить ключ из карточки).
    // Обычный base64url-ключ «!» содержать не может, так что метка однозначна.
    if (keyB64 === TRUNCATED_KEY) keyB64 = '';
    let dedupeKey = '';
    if (keyB64) {
      try {
        dedupeKey = Buffer.from(keyB64, 'base64url').toString('utf8');
      } catch { dedupeKey = ''; }
    }

    // Владельца проверяем по chatId (FK в SQLite нет): чужая кнопка ничего не сделает.
    const item = Number.isFinite(watchId) ? await getWatchItem(chatId, watchId) : null;

    // Ключ не пришёл в кнопке — восстанавливаем из карточки: заголовок и дата
    // в ней те же, из которых notificationKey и строился. Редактировать карточку
    // может только сам бот, поэтому её текст — наши данные.
    //
    // Сюда же попадает ЛЕГАСИ-формат `mute:<id>` (без ключа): старые сообщения
    // с такой кнопкой ещё живут в истории чатов. Раньше ниже они выключали ВСЮ
    // позицию — так и выключилось слово «театр»: человек глушил один спектакль
    // на старой карточке, а переставала работать подписка целиком. Теперь ключ
    // восстанавливается из карточки, и глушится только само событие.
    if (!dedupeKey) {
      try {
        const fromCard = dedupeKeyFromCard(cb.message?.caption || cb.message?.text || '');
        if (fromCard) dedupeKey = fromCard;
      } catch { dedupeKey = ''; }
    }

    if (dedupeKey) {
      // Владелец позиции должен совпадать с нажавшим: иначе по чужой карточке
      // можно было бы заглушить событие у себя (безобидно) или выдать себя за
      // другого. Позиция могла быть уже удалена — тогда ориентируемся только на
      // chatId самого нажатия, он и так наш.
      const owner = item ? item.chatId : chatId;
      if (owner !== chatId) return;
      // Глушим СОБЫТИЕ ЦЕЛИКОМ (все его даты): человек жмёт «больше не уведомлять»
      // про спектакль, а не про сеанс. Раньше ключ содержал день, и на каждую
      // новую дату «Плетёного мужа» приходилось жать его заново — в базе владельца
      // накопилось 24 записи, из которых 6 — один и тот же спектакль.
      await muteEventTitle({ chatId, dedupeKey, title: titleFromNotification(cb), dateText: dateFromNotification(cb) });
      try {
        await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
      } catch { /* сообщение могло измениться */ }
      const text =
        '🔕 Больше не буду присылать уведомления про это событие — на все его даты.\n' +
        '<i>Ваши остальные подписки (в том числе по этому же слову) продолжают работать. ' +
        'Вернуть событие: «Помощь» → «Заглушённые события».</i>';
      await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML' });
      return;
    }

    // Ключ восстановить не удалось (карточка не наша или без даты). НИЧЕГО не
    // меняем: лучше не заглушить, чем выключить подписку, которую человек не
    // просил трогать, или заглушить не то событие. Раньше здесь стояло
    // deactivateWatchItem — именно это и убило слово «театр».
    try {
      await api.editMessageReplyMarkup({ chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    } catch { /* сообщение могло измениться */ }
    await api.sendMessage({
      chat_id: chatId,
      text: '🤔 Не удалось понять, о каком событии речь (сообщение старое).\n' +
        '<i>Подписка НЕ отключена. Чтобы больше не получать именно это событие, нажмите кнопку под свежим уведомлением.</i>',
      parse_mode: 'HTML',
    });
    return;
  }

  // ── «🔕 Заглушённые события»: список и снятие заглушек ─────────────────────
  // Обратный путь к кнопке «Больше не уведомлять»: без него человек, заглушивший
  // спектакль, не может вернуть его, не отключая подписку на слово целиком.
  //
  // ⚠️ Открытие/изменение экрана заглушек обёрнуто в try/catch. Раньше исключение
  // (например, «no such column: last_hit_at» на базе без накатанной миграции)
  // уходило только в console.error вебхука, а человек видел «нажал — ничего».
  // Теперь пользователь получает видимый отказ, а не мёртвую кнопку.
  if (data === 'muted:list' || data === 'muted:clear' || data.startsWith('muted:un:')) {
    try {
      let text;
      let rows;
      if (data === 'muted:list') {
        rows = await listMutedEvents(chatId);
        text = renderMutedEvents(rows);
      } else if (data === 'muted:clear') {
        await unmuteAllEvents(chatId);
        rows = [];
        text = '🔔 Готово: снова буду присылать уведомления про все ранее заглушённые события.';
      } else {
        const id = Number(data.slice('muted:un:'.length));
        // Владельца проверяет сам unmuteEvent (условие по chatId), чужой id безопасен.
        // Снимается всё событие целиком (вместе с легаси-строками по дням).
        const name0 = await unmuteEvent(chatId, id);
        rows = await listMutedEvents(chatId);
        const name = name0 ? `«${escapeHtml(name0)}»` : 'это событие';
        text = name0
          ? `🔔 Снова слежу: ${name} (на все даты).${rows.length ? '' : '\n\nЗаглушённых событий больше нет.'}`
          : '🤔 Этого события нет в списке заглушённых — возможно, уже включено.';
      }
      const kb = mutedEventsKeyboard(rows);
      await editOrSend({ isEditable, chatId, msgId, text, reply_markup: kb });
    } catch (err) {
      console.error('muted-events screen failed:', err && err.message || err);
      await editOrSend({
        isEditable, chatId, msgId,
        text: '⚠️ Не получилось открыть список заглушённых событий. Попробуйте ещё раз через минуту — я уже вижу ошибку.',
      }).catch(() => {});
    }
    return;
  }

  // ── «Отключить бота»: полное удаление данных пользователя ──────────────────
  // Три шага: account:disable → показываем подтверждение со счётчиком позиций;
  // :yes → удаляем и убираем клавиатуру; :no → возвращаем обычные кнопки.
  // Удаление необратимо, поэтому между кнопкой и удалением всегда стоит вопрос.
  if (data === 'account:disable') {
    const items = await listWatchItems(chatId);
    const text = disableConfirmText(items.length);
    const kb = disableConfirmKeyboard();
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: kb });
    } else {
      await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: kb });
    }
    return;
  }

  if (data === 'account:disable:no') {
    // Ничего не удаляем. Возвращаем обычный экран, чтобы в чате не остался
    // «страшный» вопрос с кнопкой удаления.
    const items = await listWatchItems(chatId);
    const text = '👍 Хорошо, ничего не удаляю. Продолжаю следить за билетами.';
    const kb = mainReplyKeyboard(miniAppUrl(items), miniAppConfigured());
    if (isEditable) {
      await api.editMessageText({ chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } });
      await api.sendMessage({ chat_id: chatId, text: 'Кнопки на месте 👇', reply_markup: kb });
    } else {
      await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', reply_markup: kb });
    }
    return;
  }

  if (data === 'account:disable:yes') {
    const counts = await deleteAllUserData(chatId);
    console.log(`[account] chat ${chatId} отключил бота: удалено позиций ${counts.watchItems}, очередки площадок ${counts.venueQueue}, уведомлений ${counts.notifications}`);
    // Снимаем кнопки со «страшного» вопроса правкой текста: метода `deleteMessage`
    // в api.js НЕТ (Proxy шлёт неизвестный метод в Bot API, получает not found и
    // бросает), поэтому `await api.deleteMessage(...)` в try падал всегда, а
    // следом падал и вызов ниже — пользователь не видел ни «Бот отключён», ни
    // снятой reply-клавиатуры. Теперь вопрос заменяется итогом, а не удаляется.
    await editOrSend({
      isEditable, chatId, msgId,
      text: disabledText(counts),
      reply_markup: { remove_keyboard: true },
    });
    return;
  }
}
