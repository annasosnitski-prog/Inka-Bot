import type { NextApiRequest, NextApiResponse } from 'next';
import { getMasterTelegramId } from '../../lib/masterTelegramId';
import {
  upsertClient,
  createClient,
  findAllClientRecordsByTelegramId,
  resolveActiveProjects,
} from '../../lib/airtable';
import type { ClientRecord } from '../../lib/airtable';
import { runExtractor } from '../../lib/extractor';
import { mergeClientCard, isBooked } from '../../lib/clientCardMerge';
import { getNextStep, getCardPatchForStep, getEffectivePickedSlotId, isEarlyConsultation } from '../../lib/stateMachine';
import type { ClientCard, MessageSignals, NextStep } from '../../lib/stateMachine';
import { runResponder } from '../../lib/responder';
import { runAdmin } from '../../lib/admin';
import { appendDialogTurn, consecutiveInkaSteps, inkaRepliesSinceStep, lastInkaStep, parseDialogHistory, recentDialogForModel } from '../../lib/dialogLog';
import { getAvailableSlots, bookSlot, formatSlotForDisplay, detectSlotLocale, filterSlotsByPreference, hasSlotPreference } from '../../lib/calendar';
import type { BookingType, AvailableSlot } from '../../lib/calendar';
import {
  sendTelegramMessage,
  sendTelegramHtml,
  escapeHtml,
  clientContactLinks,
  forwardTelegramMessage,
  pickVisionTelegramPhoto,
} from '../../lib/telegramApi';
import { getDepositAmount, getMasterProfile } from '../../lib/masters';
import { getCampaign } from '../../lib/campaigns';
import {
  routeCampaign,
  activateCampaign,
  pauseCampaign,
  askCampaignReturn,
  confirmCampaignReturn,
  declineCampaignReturn,
  applyCampaignAnswer,
  parseCampaignData,
  serializeCampaignData,
  buildCampaignHandoffNotification,
  buildCampaignSlotBookedNotification,
  buildCampaignNoSlotsNotification,
  buildCampaignSlotsDeclinedNotification,
  getCampaignDeclinedSlotIds,
  type CampaignRouting,
} from '../../lib/campaignFlow';

// Master's own Telegram ID — admin/test mode detection.
// Admin requests are handled by the dedicated admin module below and do not
// enter the client state machine unless /client mode was explicitly enabled.
// telegram_id мастера — свой для каждого деплоя (см. MASTER_NAME в lib/admin.ts
// про аналогичный параметр имени). По умолчанию — текущий деплой (Аня).
const MASTER_TELEGRAM_ID = getMasterTelegramId();

// Шаги, ответ клиенту на которых обещает передачу мастеру: пинг мастеру
// отправляется ДО ответа и проверяется (см. deliverToMaster).
const GATED_HANDOFF_STEPS = new Set<string>([
  'master_contact_requested',
  'reschedule_requested_ping_master',
  'campaign_handoff',
  'campaign_slots_declined_waiting',
  'payment_screenshot_received',
  'new_project_after_booking',
  'slot_change_requested_waiting',
  'no_more_slots_waiting',
]);
// Шаги, которые при повторе подряд означают, что диалог буксует.
const LOOP_GUARD_STEPS = new Set<string>([
  'ask_idea', 'ask_placement', 'ask_size', 'ask_existing_tattoo_or_skin',
  'ask_phone', 'ask_name', 'ask_contact_channel', 'slot_held_ask_contacts',
  'ask_wants_to_book', 'clarify_booking_intent', 'clarify_service_fit',
  'show_tattoo_slots', 'show_consultation_slots', 'unclear_slot_choice',
  'slot_taken_pick_again', 'slot_preference_clarify', 'no_more_slots_waiting',
]);
const BOOKING_STEPS = new Set<string>(['confirm_slot_awaiting_payment', 'confirm_consultation_booked', 'campaign_confirm_slot']);

// Сообщения клиенту при недоставке пинга мастеру: язык по последнему
// сообщению клиента (иврит / кириллица / иначе английский).
type NoticeKind = 'handoff' | 'screenshot' | 'booking' | 'photo' | 'voice' | 'unsupported' | 'error';
const NOTICES: Record<'ru' | 'he' | 'en', Record<NoticeKind, string>> = {
  ru: {
    handoff: 'Не получилось передать это мастеру прямо сейчас. Напиши мне ещё раз чуть позже, и я попробую снова.',
    screenshot: 'Не получилось передать скрин мастеру прямо сейчас. Пришли его, пожалуйста, ещё раз чуть позже.',
    booking: 'Запись закреплена, но я не уверена, что мастер уже получил уведомление. Он увидит её в календаре.',
    photo: 'Не получилось передать это фото мастеру прямо сейчас. Пришли его, пожалуйста, ещё раз чуть позже.',
    voice: 'Я пока не умею слушать голосовые — напиши текстом.',
    unsupported: 'я пока понимаю только текст и фото 🙂 опиши, пожалуйста, идею словами или пришли референс картинкой.',
    error: 'что-то пошло не так на моей стороне 🙏 напиши, пожалуйста, чуть позже — я уже разбираюсь.',
  },
  he: {
    handoff: 'לא הצלחתי להעביר את זה למאסטר ברגע זה. כתבו לי שוב קצת מאוחר יותר ואנסה שוב.',
    screenshot: 'לא הצלחתי להעביר את הצילום למאסטר ברגע זה. שלחו אותו שוב קצת מאוחר יותר, בבקשה.',
    booking: 'ההזמנה נשמרה, אבל אני לא בטוחה שהמאסטר כבר קיבל הודעה. ההזמנה כבר ביומן.',
    photo: 'לא הצלחתי להעביר את התמונה למאסטר ברגע זה. שלחו אותה שוב קצת מאוחר יותר, בבקשה.',
    voice: 'אני עדיין לא יודעת להקשיב להודעות קוליות, אפשר לכתוב בטקסט? 🙏',
    unsupported: 'כרגע אני מבינה רק טקסט ותמונות 🙂 אפשר לתאר את הרעיון במילים או לשלוח רפרנס בתמונה.',
    error: 'משהו השתבש אצלי 🙏 אפשר לכתוב שוב עוד כמה דקות? אני כבר בודקת.',
  },
  en: {
    handoff: "I couldn't pass this to the master right now. Please write me again a bit later and I'll try again.",
    screenshot: "I couldn't pass the screenshot to the master right now. Please send it again a bit later.",
    booking: "Your booking is saved, but I'm not sure the master has been notified yet. They will see it in the calendar.",
    photo: "I couldn't pass this photo to the master right now. Please send it again a bit later.",
    voice: "I can't listen to voice messages yet, please write it as text.",
    unsupported: 'For now I understand only text and photos 🙂 please describe the idea in words or send a reference picture.',
    error: 'Something went wrong on my side 🙏 please write again in a few minutes, I am already on it.',
  },
};
// Текста нет (голосовое, стикер) или он без букв — язык по language_code
// Telegram, иначе русский. Раньше клиент на иврите на голосовое получал
// ответ по-русски.
function failureNotice(kind: NoticeKind, clientText: string | null, telegramLanguageCode?: string | null): string {
  const t = clientText ?? '';
  let lang: 'ru' | 'he' | 'en';
  if (/[\u0590-\u05FF]/.test(t)) lang = 'he';
  else if (/[а-яё]/i.test(t)) lang = 'ru';
  else if (/[a-z]/i.test(t)) lang = 'en';
  else {
    const code = (telegramLanguageCode ?? '').toLowerCase();
    lang = code.startsWith('he') || code === 'iw' ? 'he' : code.startsWith('en') ? 'en' : 'ru';
  }
  return NOTICES[lang][kind];
}

function minNonNull(...values: Array<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  return nums.length ? Math.min(...nums) : null;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(200).json({ ok: true, info: 'inka-bot webhook alive' });
  }

  // Защита вебхука. Если задан TELEGRAM_WEBHOOK_SECRET (и тот же secret_token
  // передан в setWebhook), принимаем только запросы самого Telegram.
  const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
  if (webhookSecret && req.headers['x-telegram-bot-api-secret-token'] !== webhookSecret) {
    console.warn('Telegram webhook: wrong or missing secret token, update ignored');
    return res.status(200).json({ ok: true });
  }

  const update = req.body;
  const message = update?.message;

  if (!message) {
    console.log('No message in update:', JSON.stringify(update));
    return res.status(200).json({ ok: true });
  }

  console.log('Incoming Telegram update:', JSON.stringify(message));

  // ТОЛЬКО ЛИЧНЫЕ ЧАТЫ. Бот состоит в лог-группе (см. lib/dialogLog.ts) как
  // администратор, поэтому Telegram доставляет сюда и сообщения, написанные
  // ВНУТРИ этой группы другими участниками. Без этой проверки такое
  // сообщение раньше прогонялось через клиентский пайплайн и ответ уходил
  // ПРЯМО В ГРУППУ (в топик General) — ломая смысл группы как одностороннего
  // зеркала. Группы/супергруппы/каналы полностью игнорируем.
  if (message.chat?.type !== 'private') {
    return res.status(200).json({ ok: true });
  }

  const telegramId = message.from?.id;
  const chatId = message.chat?.id;

  // В настоящем личном чате chat.id всегда равен from.id. Поддельный запрос
  // на вебхук мог бы выдать себя за мастера (from.id = id мастера) и
  // получить ответ admin-режима (карточки и телефоны клиентов) в свой чат.
  if (telegramId && chatId && Number(chatId) !== Number(telegramId)) {
    console.warn('Telegram webhook: chat.id != from.id in a private chat, update ignored');
    return res.status(200).json({ ok: true });
  }

  if (message.voice) {
    if (chatId) {
      await sendTelegramMessage(chatId, failureNotice('voice', null, message.from?.language_code ?? null));
    }
    return res.status(200).json({ ok: true });
  }

  if (!telegramId) {
    return res.status(200).json({ ok: true });
  }

  const username = message.from?.username ?? '';
  const firstName = message.from?.first_name ?? '';
  // Язык интерфейса Telegram клиента — запасной сигнал для Responder-а,
  // когда у хода вообще нет текста клиента для определения языка (деplink
  // /start, фото без подписи). См. lib/responderPrompt.txt, раздел ЯЗЫК.
  const telegramLanguageCode: string | null = message.from?.language_code ?? null;
  const hasPhoto = !!message.photo;
  const photoFileId = hasPhoto ? pickVisionTelegramPhoto(message.photo)?.file_id ?? null : null;
  const photoCaption: string | null = message.caption ?? null;
  let messageText: string | null = message.text ?? message.caption ?? null;
  // Клиент поделился контактом кнопкой Telegram (часто так оставляют номер).
  // Раньше это считалось «неподдерживаемым типом» и номер терялся.
  if (!messageText && message.contact?.phone_number) {
    const contactName = [message.contact.first_name, message.contact.last_name].filter(Boolean).join(' ');
    messageText = `${message.contact.phone_number}${contactName ? ` ${contactName}` : ''}`;
  }

  // DEEP LINK КАМПАНИЙ. Telegram доставляет "/start <payload>" как обычное
  // текстовое сообщение при переходе по ссылке t.me/bot?start=<payload>.
  // Распознаём ЗДЕСЬ, до Extractor — иначе "/start color_texture" ушло бы
  // в обычный пайплайн как бессмысленная "идея тату" (см. lib/campaigns.ts,
  // lib/campaignFlow.ts). Неизвестный/неактивный payload безопасно не
  // активирует кампанию — campaignActivationId останется null и клиент
  // просто попадёт в обычную воронку с пустым первым сообщением.
  let campaignActivationId: string | null = null;
  let isStartCommand = false;
  let startPayload: string | null = null;
  if (messageText === '/start' || (messageText && messageText.startsWith('/start '))) {
    isStartCommand = true;
    const payload = messageText.slice('/start'.length).trim();
    startPayload = payload || null;
    const campaign = getCampaign(payload);
    if (campaign) campaignActivationId = campaign.id;
    messageText = null;
  }

  // Метка /start сохраняется в last_message как есть, даже если она не
  // совпала ни с одной активной кампанией — иначе произвольная метка
  // источника (например t.me/bot?start=insta_anya для инстаграма) теряется
  // и мастеру не видно, откуда пришёл клиент.
  const lastMessageForRecord =
    messageText ??
    (isStartCommand ? `[/start ${startPayload ?? ''}]`.trim() : '[клиент прислал фото без подписи]');

  const isAdminSender = telegramId === MASTER_TELEGRAM_ID;
  const clientLabel = firstName || username || String(telegramId);

  // РЕЖИМ-ПЕРЕКЛЮЧАТЕЛЬ: команды /client и /admin.
  // Перехватываются ЗДЕСЬ, до Extractor и до основного пайплайна —
  // это не сообщение клиента, это управляющая команда. Работает
  // ТОЛЬКО для isAdminSender (привязано к telegram_id, не к тексту
  // команды) — с другого аккаунта эти слова ничего не делают и уйдут
  // в обычный Extractor как непонятный текст.
  if (isAdminSender && (messageText === '/client' || messageText === '/admin')) {
    const newMode = messageText === '/client' ? 'yes' : null;
    try {
      await upsertClient(telegramId, { force_client_mode: newMode });
      const confirmText =
        newMode === 'yes'
          ? 'окей, теперь отвечаю тебе как обычному клиенту. /admin — вернуть обратно.'
          : 'вернула админ-режим.';
      if (chatId) {
        await sendTelegramMessage(chatId, confirmText);
      }
    } catch (modeErr) {
      console.error('Mode switch failed:', modeErr);
      if (chatId) {
        await sendTelegramMessage(chatId, 'не получилось переключить режим, глянь логи.');
      }
    }
    return res.status(200).json({ ok: true });
  }

  // НЕТЕКСТОВЫЕ / НЕПОДДЕРЖИВАЕМЫЕ ТИПЫ СООБЩЕНИЙ.
  // Голосовые уже отбиты выше своим отдельным сообщением. Всё остальное
  // без текста и без фото — стикер, видео, документ, аудио, гео, контакт,
  // опрос и т.п. — Extractor разбирать не умеет, а пустой прогон пайплайна
  // тратит вызовы OpenAI и может записать в карточку "пустое" сообщение,
  // сбивая состояние. Даём единый мягкий фолбэк и выходим, как с голосом.
  // Фото без подписи сюда НЕ попадает (hasPhoto=true) — у него своя ветка
  // handle_photo_no_caption внутри пайплайна.
  //
  // Мастера (isAdminSender) НЕ отбиваем этим фолбэком — её сообщения
  // (в т.ч. пересылки без текста) должны дойти до admin-обработчика ниже.
  // /start (campaignActivationId распознан выше, messageText уже обнулён)
  // тоже не должен попадать в этот фолбэк — иначе переход по кампейн-ссылке
  // отвечал бы "я понимаю только текст и фото" вместо запуска воронки.
  if (!messageText && !hasPhoto && !isAdminSender && !isStartCommand) {
    if (chatId) {
      await sendTelegramMessage(chatId, failureNotice('unsupported', null, telegramLanguageCode));
    }
    return res.status(200).json({ ok: true });
  }

  // Ставим true только после того, как клиент реально получил ответ на этот
  // ход (шаг 10) — используется в catch ниже, чтобы не оставить клиента без
  // вообще никакого ответа при сбое (OpenAI/Airtable/Calendar), и чтобы не
  // слать ему дублирующий "что-то пошло не так" после уже отправленного ответа.
  let clientReplySent = false;
  let campaignPhotoForwardFailed = false;

  try {
    // 1. Найти ВСЕ проекты этого telegram_id. Клиент может вести до двух
    // независимых татуировок одновременно — вторая заводит себе отдельную
    // строку в Airtable (см. п.2b ниже и lib/clientCardMerge.ts), а не
    // перезаписывает первую. Разбор, какая запись главная, а какая —
    // второй активный проект (если есть), в lib/airtable.ts:resolveActiveProjects
    // — там же объяснение, почему primary не фильтруется по "закрытости".
    const allRecords = await findAllClientRecordsByTelegramId(telegramId);
    const { primary: primaryRecord, secondary: secondaryRecord } = resolveActiveProjects(allRecords);

    let existing: ClientRecord | null = primaryRecord;
    let currentCard = recordToClientCard(telegramId, existing?.fields ?? {});
    // Мастер сам записывает на сеанс (Платон): старая карточка с прямой
    // записью на тату не должна увести клиента в маршрут с предоплатой.
    if (getMasterProfile().tattooBooking === 'master' && currentCard.direct_tattoo_allowed === 'yes') {
      currentCard = { ...currentCard, direct_tattoo_allowed: 'no', consultation_needed: 'yes' };
    }

    // 1c. АКТИВАЦИЯ/ПЕРЕКЛЮЧЕНИЕ КАМПАНИИ. Распознанный выше валидный
    // /start <campaign_id> всегда полностью заменяет campaign-состояние
    // карточки — даже если кампания уже была активна (переключение на
    // другую кампанию не должно смешивать собранные наборы полей). Пустой/
    // неизвестный/неактивный /start НЕ трогает существующий campaign_id —
    // campaignActivationId в этом случае просто null.
    if (campaignActivationId) {
      currentCard = activateCampaign(currentCard, campaignActivationId);
    }

    // 1c-2. МЕТКА РЕКЛАМНОЙ ССЫЛКИ (lead_source). Отдельно от кампаний выше:
    // /start-payload, который НЕ совпал с активной campaign (например
    // he_project/he_coverup с лендинга Платона в Google Ads — см.
    // pages/index.tsx), сохраняем как есть при первом касании, чтобы мастеру
    // было видно, с какой рекламной кнопки пришёл клиент. Пишем только на
    // деплое Платона (getMasterProfile().id==='platon') — поле lead_source
    // есть только в его Airtable-базе; у Ани отправка неизвестного ключа
    // поля сломала бы весь upsert.
    if (
      isStartCommand &&
      startPayload &&
      !campaignActivationId &&
      !currentCard.lead_source &&
      getMasterProfile().id === 'platon'
    ) {
      currentCard = { ...currentCard, lead_source: startPayload };
    }

    // 1b. ПОСЛЕДНИЕ РЕПЛИКИ ПЕРЕПИСКИ — контекст этого хода для Extractor
    // и Responder. currentCard — агрегат фактов, а recentHistory позволяет
    // понять, на какой именно последний вопрос клиент отвечает коротким
    // "да", "нет", "ок" и т.п.
    let recentHistory = recentDialogForModel(parseDialogHistory(existing));

    // 1a. ADMIN-РЕЖИМ. Мастер, если она не переключилась в клиентский путь
    // командой /client, обрабатывается отдельным admin-модулем — БЕЗ
    // клиентского Extractor / state machine / Responder.
    if (isAdminSender && currentCard.force_client_mode !== 'yes') {
      try {
        const adminResult = await runAdmin({
          text: messageText,
          masterTelegramId: telegramId,
          photoFileId,
          forwardFromId:
            message.forward_from?.id ?? message.forward_origin?.sender_user?.id ?? null,
          forwardName:
            message.forward_from?.first_name ??
            message.forward_sender_name ??
            message.forward_origin?.sender_user?.first_name ??
            null,
        });
        if (chatId && adminResult.reply) {
          if (adminResult.html) await sendTelegramHtml(chatId, adminResult.reply);
          else await sendTelegramMessage(chatId, adminResult.reply);
        }
      } catch (adminErr) {
        console.error('Admin handler error:', adminErr);
        if (chatId) {
          await sendTelegramMessage(
            chatId,
            'не получилось ответить — OpenAI сейчас недоступен (ошибка на их стороне). попробуй через минуту.'
          );
        }
      }
      return res.status(200).json({ ok: true });
    }

    // 2. EXTRACTOR — разобрать сообщение клиента на поля и transient-сигналы,
    // относительно самого свежего активного проекта. Если есть второй
    // активный проект — даём Extractor-у его краткую сводку (не полную
    // карточку): без неё сообщение, которое на самом деле про ВТОРОЙ
    // проект, но не звучит как явное "начинаю новую тату" (например,
    // обычный уточняющий вопрос про уже забронированный проект, пока
    // primary — второй, ещё не забронированный), могло бы уйти в
    // is_new_project_request=false просто потому, что модель не в курсе,
    // что второй проект вообще существует.
    const otherProjectSummary = secondaryRecord
      ? (() => {
          const c = recordToClientCard(telegramId, secondaryRecord.fields);
          return { idea: c.idea, placement: c.placement, category: c.category, lead_status: c.lead_status };
        })()
      : null;

    // CAMPAIGN MODE: вычисляем, какой campaign-field сейчас ожидается, ДО
    // вызова Extractor-а — это и есть тот вопрос, на который отвечает
    // (или не отвечает) текущее сообщение клиента (см. lib/campaignFlow.ts
    // routeCampaign — currentCard уже отражает состояние ПОСЛЕ прошлого
    // хода, поэтому "что ещё не собрано" = "что мы спросили прошлым
    // сообщением").
    const campaignRoutingBefore: CampaignRouting | null = currentCard.campaign_id
      ? routeCampaign(currentCard)
      : null;

    // CAMPAIGN MODE: АВТОМАТИЧЕСКИЙ ВОЗВРАТ. Только когда карточка СЕЙЧАС в
    // обычной воронке (campaign_id=null), но была поставлена на паузу из
    // кампании (campaign_last_id) — даём Extractor-у title/offer той
    // кампании, чтобы он мог узнать явный возврат к ней (campaign_return_signal,
    // см. lib/campaignFlow.ts askCampaignReturn/confirmCampaignReturn и
    // campaignExtractorOverlay.txt). Тот же сигнал на следующий ход, когда
    // card.campaign_return_pending='yes', читается уже как прямой ответ на
    // вопрос Инки, а не как новое упоминание темы — см. блок переключения ниже.
    const lastCampaignForExtractor =
      !currentCard.campaign_id && currentCard.campaign_last_id
        ? getCampaign(currentCard.campaign_last_id)
        : null;

    // CAMPAIGN MODE: пока карточка собирает required_info/optional_info,
    // любое присланное фото пересылаем мастеру СРАЗУ, а не только
    // упоминаем "yes" в текстовой сводке позже — ей нужно реально увидеть
    // фото (например крупный план кожи), а не знать факт его отправки.
    // Независимо от итогового nextStep этого хода (поле может быть принято
    // или не принято Extractor-ом как достаточно крупное/близкое).
    if (campaignRoutingBefore?.pendingField && hasPhoto && chatId && message.message_id) {
      try {
        campaignPhotoForwardFailed = !(await forwardTelegramMessage(MASTER_TELEGRAM_ID, chatId, message.message_id));
      } catch (campaignPhotoForwardErr) {
        campaignPhotoForwardFailed = true;
        console.error('Campaign field photo forward failed:', campaignPhotoForwardErr);
      }
    }

    // Сколько прошло с последней активности по карточке — для распознавания
    // возврата с новым запросом (Extractor, раздел 7).
    const lastActivityMs = existing?.fields?.updated_at ? new Date(existing.fields.updated_at).getTime() : NaN;
    const hoursSinceLastMessage = Number.isFinite(lastActivityMs)
      ? (Date.now() - lastActivityMs) / 3_600_000
      : null;

    let extracted = await runExtractor({
      currentCard,
      messageText,
      hasPhoto,
      photoCaption,
      isAdminSender,
      recentHistory,
      photoFileId,
      otherActiveProject: otherProjectSummary,
      hoursSinceLastMessage,
      activeCampaign: campaignRoutingBefore
        ? {
            title: campaignRoutingBefore.campaign.title,
            offer: campaignRoutingBefore.campaign.offer,
            pendingField: campaignRoutingBefore.pendingField,
          }
        : null,
      lastCampaign: lastCampaignForExtractor
        ? { title: lastCampaignForExtractor.title, offer: lastCampaignForExtractor.offer }
        : null,
    });

    // Референс тату вне обязательного кампейн-поля (выше уже пересылается для него, см. выше) раньше
    // мастеру вообще не передавался и нигде не сохранялся — dialog_history
    // держит только текст (lib/dialogLog.ts), а Telegram после обработки сообщения
    // сам файл уже не вернёт. Без сохранения в Airtable — просто пересылка
    // самого сообщения мастеру, как и для кампейн-поля выше.
    let referencePhotoForwardFailed = false;
    if (
      extracted.photo_purpose === 'reference' &&
      hasPhoto &&
      chatId &&
      message.message_id &&
      !campaignRoutingBefore?.pendingField
    ) {
      try {
        referencePhotoForwardFailed = !(await forwardTelegramMessage(MASTER_TELEGRAM_ID, chatId, message.message_id));
      } catch (referencePhotoForwardErr) {
        referencePhotoForwardFailed = true;
        console.error('Reference photo forward failed:', referencePhotoForwardErr);
      }
    }

    // CAMPAIGN MODE: АВТОМАТИЧЕСКОЕ ПЕРЕКЛЮЧЕНИЕ туда-обратно между кампанией
    // и обычной воронкой (см. lib/campaignFlow.ts). Сделано ДО mergeClientCard/
    // applyCampaignAnswer, чтобы весь остальной пайплайн этого хода уже видел
    // актуальный campaign_id — переключение не ждёт следующего сообщения.
    //
    // Выход ИЗ активной кампании — мгновенный, тем же ходом: кампания и так
    // ничего не бронирует до хэндоффа, терять нечего.
    //
    // Возврат В кампанию — НЕ мгновенный: к этому моменту клиент мог уже уйти
    // в обычную платную бронь (цена, слот), и тихо подменить её кампейн-веткой
    // было бы потерей реального заказа. Поэтому сначала Инка явно спрашивает
    // (askCampaignReturn → NEXT_STEP campaign_return_confirm), и только когда
    // клиент подтверждает ЭТИМ ЖЕ сигналом на следующий ход — переключение
    // применяется по-настоящему (confirmCampaignReturn). Неясный/отрицательный
    // ответ снимает вопрос, не трогая текущий заказ (declineCampaignReturn).
    let campaignSwitchedThisTurn = false;
    if (currentCard.campaign_id && extracted.campaign_exit_signal) {
      currentCard = pauseCampaign(currentCard);
      campaignSwitchedThisTurn = true;
    } else if (!currentCard.campaign_id && currentCard.campaign_return_pending === 'yes') {
      currentCard = extracted.campaign_return_signal
        ? confirmCampaignReturn(currentCard)
        : declineCampaignReturn(currentCard);
    } else if (!currentCard.campaign_id && currentCard.campaign_last_id && extracted.campaign_return_signal) {
      currentCard = askCampaignReturn(currentCard);
    }

    // 2b. ВТОРОЙ АКТИВНЫЙ ПРОЕКТ. Не относится к campaign-режиму (карточка
    // кампании не ведёт tattoo-воронку, второй проект там не имеет смысла)
    // — для активной кампании весь этот блок пропускается целиком.
    //
    // Для обычного клиента: сообщение не про самый свежий проект
    // (is_new_project_request) — но прежде чем считать, что начинается ещё
    // (третий) проект, проверяем: может, оно про уже существующий ВТОРОЙ
    // активный проект клиента (переключение между двумя, а не новый).
    // Второй прогон Extractor-а стоит дороже одного сообщения, но это
    // редкий ход — переключение между проектами, а не каждое сообщение.
    let isCreatingSecondProject = false;
    if (currentCard.campaign_id) {
      // no-op — campaign cards never run the second-project hand-off logic.
    } else if (extracted.is_new_project_request && secondaryRecord) {
      const secondaryCard = recordToClientCard(telegramId, secondaryRecord.fields);
      const secondaryHistory = recentDialogForModel(parseDialogHistory(secondaryRecord));
      const extractedForSecondary = await runExtractor({
        currentCard: secondaryCard,
        messageText,
        hasPhoto,
        photoCaption,
        isAdminSender,
        recentHistory: secondaryHistory,
        photoFileId,
      });
      if (!extractedForSecondary.is_new_project_request) {
        // Действительно про второй проект — переключаем весь ход на него.
        extracted = extractedForSecondary;
        currentCard = secondaryCard;
        recentHistory = secondaryHistory;
        existing = secondaryRecord;
      }
      // Иначе: не подошло ни к одному из двух активных — это уже третий,
      // независимый проект. Третьего одновременного проекта мы не ведём —
      // extracted остаётся посчитанным относительно primaryRecord, и ниже
      // это уходит в уже существующий hand-off (new_project_after_booking /
      // second_project_flagged), как раньше.
    } else if (extracted.is_new_project_request && !secondaryRecord && isBooked(currentCard)) {
      // Единственный активный проект уже забронирован, а клиент заводит
      // НЕЗАВИСИМУЮ вторую татуировку — даём ей отдельную запись вместо
      // разового пинга мастеру без дальнейшего ведения (см. историю в PR
      // с first-cut второго проекта). Сид — пустая карточка с сохранёнными
      // личными полями: mergeClientCard увидит isBooked(seed)===false и
      // соберёт проектные поля из extracted, не трогая бронь primaryRecord.
      const seed = recordToClientCard(telegramId, {});
      seed.phone = currentCard.phone;
      seed.client_name = currentCard.client_name;
      seed.first_tattoo = currentCard.first_tattoo;
      seed.contact_channel = currentCard.contact_channel;
      seed.social_link = currentCard.social_link;
      // social_asked гейтит вопрос "скинь инстаграм?" по card.social_asked
      // (см. getNextStep), а не по наличию social_link — без этого бот
      // переспросил бы то, что уже знает про человека, а не про проект.
      seed.social_asked = currentCard.social_asked;
      currentCard = seed;
      recentHistory = [];
      existing = null;
      isCreatingSecondProject = true;
    }

    // 3. Слить новую карточку. mergeClientCard умеет реально сбрасывать
    // проектные поля при явной новой идее и защищает уже забронированный
    // проект от перезаписи второй татуировкой. campaign_id/campaign_collected/
    // campaign_handoff_sent не упомянуты ни в одной ветке mergeClientCard,
    // поэтому переживают слияние как есть (через `...current`).
    let mergedCard: ClientCard = mergeClientCard(currentCard, extracted, {
      hasPhotoThisMessage: hasPhoto,
      photoHasCaption: hasPhoto && !!photoCaption,
    });

    // CAMPAIGN MODE: сворачиваем ответ клиента на campaignRoutingBefore.pendingField
    // в campaign_collected. Делается отдельно от mergeClientCard (которая не
    // знает о кампаниях) — см. lib/campaignFlow.ts applyCampaignAnswer.
    // Пропускаем, если этим же сообщением произошло переключение туда/обратно
    // (campaignSwitchedThisTurn) — campaignRoutingBefore.pendingField тогда
    // описывает вопрос ДО переключения и не про него было это сообщение.
    if (campaignRoutingBefore && !campaignSwitchedThisTurn) {
      mergedCard = applyCampaignAnswer(
        mergedCard,
        campaignRoutingBefore.pendingField,
        extracted.campaign_field_answer
      );
    }

    const signals: MessageSignals = {
      is_admin_sender: isAdminSender,
      is_prompt_injection: extracted.is_prompt_injection,
      is_out_of_scope: extracted.is_out_of_scope,
      is_wrong_layout: extracted.is_wrong_layout,
      client_picked_slot_id: extracted.client_picked_slot_id,
      client_wants_other_slots: extracted.client_wants_other_slots,
      client_asks_for_more_slots: extracted.client_asks_for_more_slots,
      client_wants_to_reschedule: extracted.client_wants_to_reschedule,
      client_confirms_booking: extracted.client_confirms_booking,
      service_fit: extracted.service_fit,
      service_fit_reason: extracted.service_fit_reason,
      service_fit_needs_master_judgment: extracted.service_fit_needs_master_judgment,
      is_new_project_request: extracted.is_new_project_request,
      photo_purpose: extracted.photo_purpose,
      campaign_field_answer: extracted.campaign_field_answer,
      // Мягкий следующий шаг в конце цены (quote_price / ценность+цена) —
      // тоже «вопрос про запись», поэтому отдельный ask_wants_to_book сразу
      // следом не нужен: считаем ближайший из этих шагов.
      booking_cta_replies_ago: minNonNull(
        inkaRepliesSinceStep(parseDialogHistory(existing), 'ask_wants_to_book'),
        inkaRepliesSinceStep(parseDialogHistory(existing), 'quote_price'),
        inkaRepliesSinceStep(parseDialogHistory(existing), 'offer_value_before_price')
      ),
      // Страховка на случай промаха Extractor: вопросительный знак в
      // сообщении значит, что сначала нужен ответ, а не вопрос про запись.
      client_has_open_question: extracted.client_has_open_question || lastMessageForRecord.includes('?'),
      client_undecided: extracted.client_undecided,
      // Модель описывает отклик, решает код: двоякость считается только когда
      // последней репликой Инки был именно вопрос про запись. Так уточнение
      // не повторяется два раза подряд, а «ок» после цены не трогается.
      booking_reply_ambiguous:
        extracted.booking_reply_ambiguous === true &&
        ['ask_wants_to_book', 'quote_price', 'offer_value_before_price'].includes(
          lastInkaStep(parseDialogHistory(existing)) ?? ''
        ),
      client_wants_master_contact: extracted.client_wants_master_contact,
      // Клиент сам спрашивает, когда можно прийти / какие окна — тогда время
      // показывается раньше телефона (см. bookingContactsOrSlots). Страховка
      // регуляркой на случай промаха Extractor.
      client_wants_consultation: extracted.client_wants_consultation === true,
      last_inka_step: lastInkaStep(parseDialogHistory(existing)),
      client_asks_for_slots:
        extracted.client_asks_for_slots === true ||
        /когда\s+(можно\s+)?(прийти|придти|записаться)|какие\s+(есть\s+)?(даты|окна|дни|свободные)|когда\s+(у\s+(него|не[её]|мастера)\s+)?(есть\s+)?(свободн|окн)|покажи(те)?\s+(окна|даты|время|свободн)/i.test(messageText ?? '') ||
        /מתי\s+(אפשר|אפשרי|יש|פנוי)|מה\s+(יש\s+)?פנוי|איזה\s+(ימים|תאריכים|שעות|זמנים)\s+(יש|פנוי)|יש\s+(תור|תורים|מקום|זמן|חלון|חלונות)\s+(פנוי|ב|השבוע|לשבוע)|when\s+(can\s+i\s+come|are\s+you\s+free)|(free|available)\s+(slots|dates|times)/i.test(messageText ?? ''),
      undecided_replies_ago: inkaRepliesSinceStep(parseDialogHistory(existing), 'undecided_followup_chat'),
    };

    // Клиент ответил на вопрос Инки о связи с мастером (номер/канал) — это
    // продолжение того же обращения, а не новая тема: остаёмся на шаге и
    // передаём мастеру контакт.
    const contactAnswerToMaster =
      !signals.client_wants_master_contact &&
      lastInkaStep(parseDialogHistory(existing)) === 'master_contact_requested' &&
      !!(extracted.phone || extracted.contact_channel);
    if (contactAnswerToMaster) signals.client_wants_master_contact = true;

    // СТРАХОВКА: Extractor получает recentHistory и обычно сам верно
    // связывает короткий ответ с последним вопросом Инки, но не всегда —
    // единичный сбой распознавания на этом шаге отправляет клиента в
    // тупик (ask_wants_to_book повторяется бесконечно). Код применяет
    // fallback ТОЛЬКО когда по currentCard точно видно, что клиент стоит
    // именно на вопросе "хочешь записаться?" (цена уже показана,
    // wants_to_book ещё null) — тот же контекст, что даёт getNextStep
    // ниже, поэтому false positive на "нет" в ответ на СОВСЕМ ДРУГОЙ
    // вопрос (имя/соцсеть/что угодно) здесь исключён: тогда это условие
    // просто не выполняется. "ок"/"окей" намеренно НЕ считаются
    // согласием — это нейтральный отклик, не явное "да".
    // Короткое "да"/"нет" — ответ на вопрос про запись, только если этот
    // вопрос был последним ответом Инки. После quote_price или
    // price_followup_chat последней была реплика про цену, и "не, ..." там —
    // не отказ от записи. undefined — старая история без отметок шагов,
    // ведём себя как раньше.
    const lastStep = lastInkaStep(parseDialogHistory(existing));
    const stuckOnWantsToBook =
      signals.client_confirms_booking === null &&
      currentCard.wants_to_book === null &&
      (!!currentCard.price_quoted || currentCard.price_explained === 'yes') &&
      (lastStep === undefined || lastStep === 'ask_wants_to_book' || lastStep === 'clarify_booking_intent');

    if (stuckOnWantsToBook && messageText) {
      const lower = messageText.toLowerCase().trim();
      const yesPatterns = [
        'да', 'ага', 'хочу', 'давай', 'конечно', 'запиши', 'записывай',
        'записаться', 'хочу записаться', 'запишите', 'запишите меня',
        'можно записаться', 'хочу забронировать', 'бронируй', 'го',
        'yes', 'yep', 'sure', 'lets go',
        // Иврит: у Платона большинство клиентов пишут на иврите, а
        // страховка раньше знала только русский.
        'כן', 'בטח', 'יאללה', 'אשמח', 'סגור', 'סבבה', 'רוצה לקבוע',
        'בוא נקבע', 'בואי נקבע', 'תקבע', 'תקבעי', 'קבע', 'נקבע', 'מעולה',
      ];
      // Окончательный отказ. Всё, что похоже на "подумаю/позже/не знаю" —
      // не отказ, а неопределённость (client_undecided), wants_to_book
      // остаётся пустым.
      const noPatterns = [
        'нет', 'не', 'не надо', 'не хочу', 'нет, спасибо', 'не буду',
        'no', 'no thanks',
        'לא', 'לא תודה', 'לא רוצה', 'לא צריך',
      ];
      const undecidedPatterns = [
        'пока нет', 'не сейчас', 'подумаю', 'позже', 'ещё подумаю', 'еще подумаю',
        'потом', 'пока думаю', 'не уверен', 'не уверена', 'пока не знаю', 'не знаю',
        'посмотрим',
        'not now', 'maybe later', 'later', 'not sure', "i'll think",
        'אחשוב', 'אני אחשוב', 'אני אחשוב על זה', 'לא יודע', 'לא יודעת',
        'אולי', 'אולי אחר כך', 'נראה', 'עוד לא', 'לא עכשיו', 'אחר כך', 'בהמשך',
      ];

      const matchesYes = yesPatterns.some(
        (p) => lower === p || lower.startsWith(p + ' ') || lower.startsWith(p + ',') || lower.startsWith(p + '!')
      );
      const matchesNo = noPatterns.some(
        (p) => lower === p || lower.startsWith(p + ' ') || lower.startsWith(p + ',')
      );

      const matchesUndecided = undecidedPatterns.some(
        (p) => lower === p || lower.startsWith(p + ' ') || lower.startsWith(p + ',') || lower.startsWith(p + '.')
      );

      if (matchesUndecided && !matchesYes) {
        signals.client_undecided = true;
        console.log('CODE OVERRIDE: client_undecided = true (pattern match, ask_wants_to_book context)');
      } else if (matchesYes && !matchesNo) {
        signals.client_confirms_booking = 'yes';
        console.log('CODE OVERRIDE: client_confirms_booking = yes (pattern match, ask_wants_to_book context)');
      } else if (matchesNo && !matchesYes) {
        signals.client_confirms_booking = 'no';
        console.log('CODE OVERRIDE: client_confirms_booking = no (pattern match, ask_wants_to_book context)');
      }
    }

    // Согласие записаться без слова "да": клиент после цены прислал телефон
    // (бот предлагал оставить номер) или прямо спросил, когда можно прийти /
    // когда консультация. Раньше такие реплики оставались в чат-шагах цены:
    // Инка писала "записала, передала мастеру", но запись и пинг не создавались.
    if (
      signals.client_confirms_booking === null &&
      currentCard.wants_to_book === null &&
      (!!currentCard.price_quoted || currentCard.price_explained === 'yes') &&
      currentCard.price_shown === 'yes' &&
      !signals.client_undecided &&
      // Телефон должен быть именно в этом сообщении: Extractor может вернуть
      // номер, уже лежащий в карточке, — тогда возвращающийся клиент без
      // решения записывался бы на любую реплику.
      // Вопрос «что есть / когда можно» после цены — тоже согласие увидеть
      // время (PR #97: окна раньше телефона).
      (signals.client_asks_for_slots ||
        (extracted.phone && (messageText ?? '').replace(/\D/g, '').length >= 9) ||
        /когда\s+(можно\s+)?(прийти|придти|записаться)|как\s+(можно\s+)?записаться|какие\s+(есть\s+)?(даты|окна|свободные)|когда\s+(будет\s+)?консультаци|(хочу|можно)\s+(записаться|на консультаци)/i.test(messageText ?? '') ||
        /מתי\s+(אפשר|אפשרי|יש)|יש\s+(תור|תורים|מקום|זמן|חלון|חלונות)|(לקבוע|לתאם)\s+(תור|ייעוץ|יעוץ|פגישה)|when\s+can\s+i\s+(come|book)|any\s+(free\s+)?(slots|dates)/i.test(messageText ?? ''))
    ) {
      signals.client_confirms_booking = 'yes';
      console.log('CODE OVERRIDE: client_confirms_booking = yes (телефон или вопрос "когда прийти" после цены)');
    }

    // 4. STATE MACHINE — первый проход с тем, что уже знаем
    // (slot_options из Airtable могут быть устаревшими — сейчас
    // только определяем, в какую сторону движется диалог).
    let nextStep = getNextStep(mergedCard, signals);

    // Agreeing to the master under an unresolved needs_clarification lock
    // routes straight into the consultation slot sequence (see getNextStep/
    // getCardPatchForStep) — mirror that here too so THIS turn's calendar
    // lookup below actually fires instead of waiting for the card patch
    // (computed later) to catch up on the next message.
    if (mergedCard.service_fit === 'needs_clarification' && signals.client_wants_master_contact) {
      mergedCard = { ...mergedCard, consultation_needed: 'yes' };
    }
    // Same for a consultation the client asked for before the diagnosis is
    // complete (isEarlyConsultation) — the calendar lookup below needs the route now.
    if (!mergedCard.campaign_id && isEarlyConsultation(mergedCard, signals)) {
      mergedCard = { ...mergedCard, consultation_needed: 'yes' };
    }

    // CAMPAIGN MODE: тот же routing, что произвёл nextStep выше (чистая
    // функция, повторный вызов безопасен) — нужен, чтобы знать, КАКОЕ
    // campaign-поле сейчас спрашивается, для Responder-а и уведомления
    // мастеру. Не путать с campaignRoutingBefore (это было ДО слияния
    // ответа клиента в карточку).
    const campaignRouting: CampaignRouting | null = mergedCard.campaign_id
      ? routeCampaign(mergedCard, signals)
      : null;
    const campaignSelfBooksSlots = campaignRouting?.campaign.booking_mode === 'self_book_slot';

    // 5. CALENDAR — подгружаем АКТУАЛЬНЫЙ список слотов только когда
    // текущий state действительно находится в слот-флоу. Раньше одного
    // routeChosen + phone было достаточно, поэтому уже забронированный
    // клиент мог зря триггерить календарь на любом follow-up сообщении.
    // Слоты показываем на языке клиента (иврит/русский/английский).
    const slotLocale = detectSlotLocale(lastMessageForRecord, telegramLanguageCode);
    let liveCard = mergedCard;
    let slotsDisplay: string[] | null = null;
    let rawSlots: AvailableSlot[] | null = null;
    // Отклонённые окна клиента в листе ожидания: сохраняем их в карточке,
    // даже если для выбора шага слоты на этом ходу пустые (см. ниже).
    let preservedDeclinedSlotIds: string[] | null = null;

    const hasPhone = !!mergedCard.phone;
    const routeChosen =
      mergedCard.direct_tattoo_allowed === 'yes' || mergedCard.consultation_needed === 'yes';
    const slotLookupSteps: NextStep[] = [
      'show_tattoo_slots',
      'show_consultation_slots',
      'no_more_slots_waiting',
      'waiting_slots_followup_chat',
      'slot_taken_pick_again',
      'unclear_slot_choice',
      'confirm_slot_awaiting_payment',
      'confirm_consultation_booked',
      // Кампейн-эквиваленты (см. lib/campaignFlow.ts, booking_mode:
      // self_book_slot) — отдельный тег [КАМПЕЙН], тот же механизм.
      'campaign_show_slots',
      'campaign_no_slots',
      'campaign_confirm_slot',
    ];
    // Без телефона календарь тоже нужен, если клиент сам спросил про время
    // (слоты раньше телефона) или список уже показан и он из него выбирает.
    // На шагах сбора контактов с таким вопросом подгружаем слоты, чтобы
    // второй проход getNextStep мог показать время сразу.
    const contactSteps: NextStep[] = ['ask_phone', 'ask_name', 'ask_contact_channel'];
    const slotsBeforePhone =
      !!signals.client_asks_for_slots ||
      mergedCard.lead_status === 'slots_shown' ||
      mergedCard.lead_status === 'slots_shown_clarifying';
    const needsFreshSlots =
      (routeChosen && (hasPhone || slotsBeforePhone) && slotLookupSteps.includes(nextStep)) ||
      (routeChosen && !!signals.client_asks_for_slots && contactSteps.includes(nextStep)) ||
      (campaignSelfBooksSlots && slotLookupSteps.includes(nextStep));

    // Если первый проход уже валидно подтвердил бронь по списку, который
    // реально показывали клиенту, не пересчитываем подтверждение по свежему
    // top-N: настоящую проверку занятости делает bookSlot() по event id.
    const alreadyConfirmed =
      nextStep === 'confirm_slot_awaiting_payment' ||
      nextStep === 'confirm_consultation_booked' ||
      nextStep === 'campaign_confirm_slot';

    if (needsFreshSlots) {
      const slotType: BookingType = campaignSelfBooksSlots
        ? 'campaign'
        : mergedCard.direct_tattoo_allowed === 'yes'
          ? 'tattoo'
          : 'consultation';
      // Don't re-offer slots this exact client already declined. Regular
      // funnel: slot_options survives a decline unchanged (see
      // getCardPatchForStep 'slot_change_requested_waiting'/'no_more_slots_waiting')
      // so it's only meaningful here once the card is actually in a
      // waiting cycle — otherwise (e.g. unclear_slot_choice/slot_taken_pick_again,
      // reached straight from lead_status='slots_shown') it's the
      // CURRENTLY offered batch and must not be excluded. Campaign funnel
      // tracks its own accumulator separately (campaign_collected never
      // gets cleared on decline, see getCampaignDeclinedSlotIds).
      const isWaitingCycle =
        mergedCard.lead_status === 'waiting_slots' || mergedCard.lead_status === 'waiting_slots_pinged';
      const excludeIds = campaignSelfBooksSlots
        ? getCampaignDeclinedSlotIds(mergedCard)
        : isWaitingCycle
          ? mergedCard.slot_options
          : null;
      try {
        const slots = await getAvailableSlots(slotType, 3, excludeIds);
        // В листе ожидания slot_options — это уже отклонённые окна (их
        // исключаем выше). Если новых нет, не затираем этот список пустым:
        // иначе на следующем сообщении исключать нечего, и клиенту снова
        // показываются те же отклонённые окна (реальный баг: клиент
        // отказался от пн–ср, а бот по кругу присылал пн–ср).
        if (isWaitingCycle && !campaignSelfBooksSlots && slots.length === 0) {
          preservedDeclinedSlotIds = mergedCard.slot_options;
        }
        liveCard = { ...mergedCard, slot_options: slots.map((s) => s.id) };
        slotsDisplay = slots.map((sl) => formatSlotForDisplay(sl, slotLocale));
        rawSlots = slots;
        if (!alreadyConfirmed) {
          nextStep = getNextStep(liveCard, signals);
        }
      } catch (calErr) {
        console.error('Calendar lookup failed, falling back to no slots:', calErr);
        if (!alreadyConfirmed) {
          if (isWaitingCycle && !campaignSelfBooksSlots) preservedDeclinedSlotIds = mergedCard.slot_options;
          liveCard = { ...mergedCard, slot_options: null };
          nextStep = getNextStep(liveCard, signals);
        }
      }
    }

    // 5b. ПОДБОР ПОД ПОЖЕЛАНИЕ. Клиент в слот-флоу назвал дни/время ("чт/пт
    // около 13-14", "3-4 декабря"). Раньше бот показывал ближайшие три окна
    // независимо от пожелания и по кругу предлагал их снова. Теперь ищем
    // окна под пожелание; нашлись — показываем их, нет — передаём мастеру
    // именно это пожелание, а не повторяем неподходящий список.
    const slotPreference = extracted.slot_preference ?? null;
    const inSlotFlow =
      mergedCard.lead_status === 'slots_shown' ||
      mergedCard.lead_status === 'slots_shown_clarifying' ||
      mergedCard.lead_status === 'waiting_slots' ||
      mergedCard.lead_status === 'waiting_slots_pinged' ||
      nextStep === 'show_tattoo_slots' ||
      nextStep === 'show_consultation_slots';
    const preferenceSteps: NextStep[] = [
      'show_tattoo_slots',
      'show_consultation_slots',
      'unclear_slot_choice',
      'slot_preference_clarify',
      'slot_change_requested_waiting',
      'no_more_slots_waiting',
      'waiting_slots_followup_chat',
    ];
    if (
      !mergedCard.campaign_id &&
      routeChosen &&
      inSlotFlow &&
      !signals.client_picked_slot_id &&
      hasSlotPreference(slotPreference) &&
      preferenceSteps.includes(nextStep)
    ) {
      const prefType: BookingType = mergedCard.direct_tattoo_allowed === 'yes' ? 'tattoo' : 'consultation';
      try {
        const pool = await getAvailableSlots(prefType, 40, null);
        const matched = filterSlotsByPreference(pool, slotPreference).slice(0, 3);
        if (matched.length > 0) {
          liveCard = { ...mergedCard, chosen_slot_id: null, slot_options: matched.map((sl) => sl.id) };
          slotsDisplay = matched.map((sl) => formatSlotForDisplay(sl, slotLocale));
          rawSlots = matched;
          preservedDeclinedSlotIds = null;
          nextStep = prefType === 'tattoo' ? 'show_tattoo_slots' : 'show_consultation_slots';
          console.log('Slot preference matched', { count: matched.length, slotPreference });
        } else if (nextStep === 'show_tattoo_slots' || nextStep === 'show_consultation_slots' || nextStep === 'unclear_slot_choice' || nextStep === 'slot_preference_clarify') {
          // Под пожелание ничего нет: не показываем неподходящие окна снова,
          // а передаём пожелание мастеру (лист ожидания). Отклонённые/
          // показанные окна остаются в карточке как исключённые.
          liveCard = { ...mergedCard, slot_options: mergedCard.slot_options };
          slotsDisplay = null;
          rawSlots = null;
          preservedDeclinedSlotIds = mergedCard.slot_options;
          nextStep = 'slot_change_requested_waiting';
          console.log('Slot preference: no match, handing to master', { slotPreference });
        }
      } catch (prefErr) {
        console.error('Slot preference lookup failed (keeping previous step):', prefErr);
      }
    }

    // 6. БРОНИРОВАНИЕ — если шаг подтверждает запись, реально
    // переименовываем событие в календаре. Если бронирование не
    // удалось (слот увели секунду назад) — откатываем на повторный
    // выбор, не притворяясь, что всё прошло гладко.
    // Окно — либо выбранное этим сообщением, либо удержанное раньше, пока
    // клиент оставлял контакты (slot_held_ask_contacts). Считаем по карточке
    // ДО обновления слотов: удержанное окно было в показанном списке.
    const bookingSlotId = mergedCard.campaign_id
      ? signals.client_picked_slot_id
      : getEffectivePickedSlotId(mergedCard, signals);
    if (
      (nextStep === 'confirm_slot_awaiting_payment' ||
        nextStep === 'confirm_consultation_booked' ||
        nextStep === 'campaign_confirm_slot') &&
      bookingSlotId
    ) {
      const slotType: BookingType =
        nextStep === 'confirm_slot_awaiting_payment'
          ? 'tattoo'
          : nextStep === 'campaign_confirm_slot'
            ? 'campaign'
            : 'consultation';
      // Удержанное окно могло выпасть из свежего top-3 (появилось более
      // раннее) — ищем его в расширенном списке ДО брони (после брони оно
      // уже занято и в выдачу не попадёт), чтобы не потерять дату для
      // подтверждения и напоминаний об оплате.
      if (slotType !== 'campaign' && !(liveCard.slot_options ?? []).includes(bookingSlotId)) {
        try {
          const wider = await getAvailableSlots(slotType, 20);
          const held = wider.find((sl) => sl.id === bookingSlotId);
          if (held) {
            rawSlots = [...(rawSlots ?? []), held];
            slotsDisplay = [...(slotsDisplay ?? []), formatSlotForDisplay(held, slotLocale)];
            liveCard = { ...liveCard, slot_options: [...(liveCard.slot_options ?? []), bookingSlotId] };
          }
        } catch (lookupErr) {
          console.error('Held slot lookup failed (booking continues):', lookupErr);
        }
      }
      const result = await bookSlot(
        bookingSlotId,
        slotType,
        liveCard.client_name || clientLabel,
        liveCard.phone
      );

      if (!result.success) {
        console.log('Booking failed, refetching slots:', result.error);
        const freshSlots = await getAvailableSlots(slotType, 3).catch(() => []);
        liveCard = {
          ...liveCard,
          chosen_slot_id: null,
          slot_options: freshSlots.map((s) => s.id),
        };
        slotsDisplay = freshSlots.map((sl) => formatSlotForDisplay(sl, slotLocale));
        nextStep = nextStep === 'campaign_confirm_slot' ? 'campaign_show_slots' : 'slot_taken_pick_again';
      } else {
        const pickedIndex = liveCard.slot_options?.indexOf(bookingSlotId) ?? -1;
        const pickedDisplay = pickedIndex >= 0 ? slotsDisplay?.[pickedIndex] ?? null : null;
        const isTattooBooking = nextStep === 'confirm_slot_awaiting_payment';
        const isCampaignBooking = nextStep === 'campaign_confirm_slot';
        const isConsultationBooking = nextStep === 'confirm_consultation_booked';
        const pickedStartIso =
          (isTattooBooking || isCampaignBooking) && pickedIndex >= 0
            ? rawSlots?.[pickedIndex]?.start ?? null
            : null;
        liveCard = {
          ...liveCard,
          chosen_slot_id: bookingSlotId,
          booked_slot_display: pickedDisplay,
          booked_slot_start_iso: pickedStartIso,
          payment_reminder_sent: null,
          // Любая реальная бронь (тату/кампания/консультация) помечается
          // booked_at — источник для ежедневной сводки о новых записях
          // (findRecentBookings/buildNewBookingsDigest), не только для
          // напоминаний об оплате.
          booked_at:
            isTattooBooking || isCampaignBooking || isConsultationBooking
              ? new Date().toISOString()
              : liveCard.booked_at,
          payment_reminder_early_sent: isTattooBooking ? null : liveCard.payment_reminder_early_sent,
        };
      }
    }

    // 7. Патч от state machine (статусы/спам-счётчик/сброс слота) —
    // считаем по финальному nextStep, не по первому черновому.
    const patch = getCardPatchForStep(nextStep, liveCard, signals);
    let finalCard: ClientCard = { ...liveCard, ...patch };
    if (
      preservedDeclinedSlotIds &&
      (finalCard.lead_status === 'waiting_slots' || finalCard.lead_status === 'waiting_slots_pinged')
    ) {
      finalCard = { ...finalCard, slot_options: preservedDeclinedSlotIds };
    }

    // 8. Сохранить в Airtable. Сбой сохранения не должен лишать клиента
    // ответа на текущий ход.
    const photosCountIncrement = hasPhoto ? 1 : 0;
    const fieldsToSave = clientCardToAirtableFields(finalCard, {
      username,
      name: firstName,
      last_message: lastMessageForRecord,
      photos_count: currentCard.photos_count + photosCountIncrement,
    });

    try {
      if (isCreatingSecondProject) {
        // Независимый второй проект — ОБЯЗАТЕЛЬНО новая запись. upsertClient
        // здесь не подходит: без явного recordId он сам найдёт по telegram_id
        // и перезапишет первую, уже забронированную строку этого клиента.
        const record = await createClient({
          telegram_id: Number(telegramId),
          ...fieldsToSave,
          lead_status: finalCard.lead_status,
          spam_count: 0,
        });
        // existing по-прежнему null с шага 2b (там это означало "истории
        // ещё нет, читать неоткуда") — но appendDialogTurn ниже пишет ПО
        // этому же аргументу, и на null он молча ничего не делает (см.
        // dialogLog.ts). Без этого первая реплика нового проекта и ответ
        // на неё никогда не попали бы в его dialog_history.
        existing = record;
        console.log('Airtable: created second-project record', { recordId: record.id, nextStep });
      } else {
        const { record } = await upsertClient(
          telegramId,
          fieldsToSave,
          { lead_status: finalCard.lead_status, spam_count: 0 },
          existing?.id
        );
        console.log('Airtable saved:', { recordId: record.id, nextStep });
      }
    } catch (saveErr) {
      console.error('Airtable save failed (non-fatal — client still gets a reply for this turn):', saveErr);
      // Карточка не сохранилась: на следующем сообщении бот не вспомнит
      // телефон/выбор клиента. Раньше об этом знал только лог Vercel.
      try {
        await sendTelegramMessage(
          MASTER_TELEGRAM_ID,
          `⚠️ Не сохранилась карточка клиента (telegram_id=${telegramId}, шаг ${nextStep}): ${sanitizeErrorForMaster(saveErr)}. Последнее сообщение: "${lastMessageForRecord}"`
        );
      } catch (alertErr) {
        console.error('Save-failure alert to master failed:', alertErr);
      }
    }

    // 9. RESPONDER — написать живой ответ клиенту.
    // Для фото без текста даём responder-у хотя бы назначение изображения,
    // если Extractor его уверенно определил.
    const responderLastMessageBase =
      messageText ??
      (extracted.photo_purpose === 'payment_proof'
        ? '[клиент прислал подтверждение оплаты]'
        : extracted.photo_purpose === 'reference'
          ? '[клиент прислал референс по тату]'
          : hasPhoto
            ? '[клиент прислал фото без подписи]'
            : null);

    // На фото старой тату/шрама модель могла заметить то, что видно глазом
    // (см. extractor.txt, skin_visual_hint) — не факт, а подсказка, которую
    // Responder должен проговорить и переспросить, а не молча принять.
    const responderLastMessage = extracted.skin_visual_hint
      ? `${responderLastMessageBase ?? ''}\n[на фото видно: ${extracted.skin_visual_hint}]`.trim()
      : responderLastMessageBase;

    // ЗАЩИТА ОТ ЗАЦИКЛИВАНИЯ. Сколько раз подряд Инка уже отвечала этим же
    // шагом. Responder получает число и на повторе меняет подход, а на
    // третьем подряд одинаковом шаге мастеру уходит пинг: клиент застрял, и
    // дальше лучше подключиться человеку (реальный случай: клиент на иврите
    // ходил по кругу между списком окон и «назови номер»).
    const stepRepeatCount = consecutiveInkaSteps(parseDialogHistory(existing), nextStep);
    const isStuckLoop = LOOP_GUARD_STEPS.has(nextStep) && stepRepeatCount === 2;

    const replyText = await runResponder({
      nextStep,
      clientCard: finalCard,
      lastClientMessage: responderLastMessage,
      recentHistory,
      slotsDisplay,
      campaign: campaignRouting?.campaign ?? null,
      campaignPendingField: campaignRouting?.pendingField ?? null,
      // Only meaningful (and only non-null) on campaign_return_confirm —
      // names the paused campaign so Responder can phrase the yes/no
      // question naturally instead of vaguely.
      lastCampaign: nextStep === 'campaign_return_confirm' ? getCampaign(finalCard.campaign_last_id) : null,
      telegramLanguageCode,
      stepRepeatCount,
    });

    // 9b. РЕКВИЗИТЫ ПРЕДОПЛАТЫ. На шаге подтверждения тату дописываем
    // реквизиты ДЕТЕРМИНИРОВАННО из env, а не через LLM.
    let finalReply = replyText;
    if (nextStep === 'confirm_slot_awaiting_payment') {
      const payBlock = buildPaymentDetailsBlock();
      if (payBlock) {
        finalReply = replyText ? `${replyText}\n\n${payBlock}` : payBlock;
      } else {
        // PAYMENT_BIT и PAYMENT_BANK не заданы — buildPaymentDetailsBlock
        // сама это уже логирует (console.warn), но лог никто не читает в
        // моменте: клиент тем временем получает подтверждение брони БЕЗ
        // реквизитов и не может оплатить. Будим мастера напрямую.
        try {
          await sendTelegramMessage(
            MASTER_TELEGRAM_ID,
            '⚠️ PAYMENT_BIT и PAYMENT_BANK не заданы — клиенту отправлено подтверждение брони без реквизитов оплаты. Проверь переменные окружения в Vercel.'
          );
        } catch (payAlertErr) {
          console.error('Payment-details-missing alert to master failed:', payAlertErr);
        }
      }
    }

    // Все уведомления мастеру о клиенте идут со ссылками «написать»:
    // с телефона мастер не может искать клиента по Telegram-id.
    const sendMasterNote = (text: string): Promise<boolean> =>
      sendTelegramHtml(
        MASTER_TELEGRAM_ID,
        `${escapeHtml(text)}\n\nНаписать: ${clientContactLinks(telegramId, username, finalCard.phone ?? '')}`
      );

    // Уведомления мастеру собираются ДО ответа клиенту и уходят с одной
    // повторной попыткой. "gated" — ответ клиенту обещает передачу ("передала
    // скрин/просьбу мастеру"): если пинг не доставлен, клиенту честно
    // говорим, что не вышло, а в лог пишем не шаг передачи, чтобы следующая
    // просьба отправилась заново. Остальные пинги (бронь уже закреплена,
    // второй проект, кампания) не меняют ответ, но тоже идут с проверкой
    // результата и пишут ошибку в лог при недоставке.
    const notifyLabel = finalCard.client_name || clientLabel;
    const who = username ? `${notifyLabel} (@${username})` : notifyLabel;
    // Просьба о разговоре с мастером пингует его один раз подряд: пока
    // Инка уже ответила "передала", повторные сообщения не спамят мастера.
    const repeatMasterContact =
      nextStep === 'master_contact_requested' &&
      lastInkaStep(parseDialogHistory(existing)) === 'master_contact_requested';
    const contactDetails = [
      finalCard.phone ? `телефон ${finalCard.phone}` : null,
      finalCard.contact_channel === 'whatsapp' ? 'удобнее вотсап' : finalCard.contact_channel === 'telegram' ? 'удобнее телеграм' : null,
    ]
      .filter(Boolean)
      .join(', ');
    const mainNote: string | null =
      nextStep === 'campaign_handoff' && campaignRouting
        ? buildCampaignHandoffNotification(campaignRouting.campaign, finalCard.campaign_collected ?? {}, notifyLabel, username)
        : nextStep === 'campaign_slots_declined_waiting' && campaignRouting
          // Inka только что спросила, что не подошло (день/время) —
          // lastMessageForRecord и есть этот ответ клиента.
          ? buildCampaignSlotsDeclinedNotification(campaignRouting.campaign, notifyLabel, username, lastMessageForRecord)
          : repeatMasterContact
            ? contactAnswerToMaster && contactDetails
              ? `📞 ${who} оставил(а) контакт для связи: ${contactDetails}.`
              : null
            : buildMasterNotification(
              nextStep,
              notifyLabel,
              username,
              lastMessageForRecord,
              contactDetails,
              recentHistory
                .filter((t) => t.from === 'client')
                .slice(-4)
                .map((t) => `"${t.text}"`)
                .join(' · ')
            );

    const extraNotes: string[] = [];
    if (isStuckLoop) {
      extraNotes.push(
        `🔁 ${who} застрял(а): Инка третий раз подряд на шаге «${nextStep}». Лучше написать клиенту самому.${contactDetails ? ` Контакт: ${contactDetails}.` : ''} Последнее сообщение: "${lastMessageForRecord}"`
      );
    }
    if (isCreatingSecondProject) {
      extraNotes.push(
        `🆕 ${who} начал(а) второй, независимый проект при активной записи. Текущая бронь не изменена — веду второй проект отдельно, как обычного нового клиента.`
      );
    }
    if (campaignRouting && nextStep === 'campaign_confirm_slot') {
      extraNotes.push(
        buildCampaignSlotBookedNotification(
          campaignRouting.campaign,
          finalCard.campaign_collected ?? {},
          notifyLabel,
          username,
          finalCard.booked_slot_display ?? 'см. календарь [КАМПЕЙН]'
        )
      );
    }
    if (campaignRouting && nextStep === 'campaign_no_slots' && liveCard.campaign_collected?.__no_slots_pinged !== '1') {
      extraNotes.push(buildCampaignNoSlotsNotification(campaignRouting.campaign, notifyLabel, username));
    }
    if (!mainNote && extraNotes.length === 0 && pingOnEveryMessage()) {
      extraNotes.push(buildGenericMessagePing(notifyLabel, username, lastMessageForRecord));
    }

    const deliverToMaster = async (text: string, forwardClientMessage = false): Promise<boolean> => {
      for (let attempt = 0; attempt < 1; attempt++) {
        try {
          if (await sendMasterNote(text)) {
            if (forwardClientMessage && chatId && message.message_id) {
              // Без самого скрина "передала" было бы неправдой.
              if (!(await forwardTelegramMessage(MASTER_TELEGRAM_ID, chatId, message.message_id))) return false;
            }
            return true;
          }
        } catch (deliverErr) {
          console.error('Master notification attempt failed:', deliverErr);
        }
      }
      console.error(`Master notification NOT delivered (step ${nextStep})`);
      return false;
    };

    let loggedStep: string = nextStep;
    if (mainNote) {
      const delivered = await deliverToMaster(mainNote, nextStep === 'payment_screenshot_received');
      if (!delivered && GATED_HANDOFF_STEPS.has(nextStep)) {
        finalReply = failureNotice(nextStep === 'payment_screenshot_received' ? 'screenshot' : 'handoff', lastMessageForRecord, telegramLanguageCode);
        loggedStep = 'master_handoff_failed';
      } else if (!delivered && BOOKING_STEPS.has(nextStep)) {
        finalReply = `${finalReply}\n\n${failureNotice('booking', lastMessageForRecord, telegramLanguageCode)}`.trim();
      }
    }
    for (const note of extraNotes) {
      const delivered = await deliverToMaster(note);
      if (!delivered && BOOKING_STEPS.has(nextStep) && !mainNote) {
        finalReply = `${finalReply}\n\n${failureNotice('booking', lastMessageForRecord, telegramLanguageCode)}`.trim();
      }
    }

    // 10. Отправить ответ, если он не пустой.
    if (campaignPhotoForwardFailed) {
      finalReply = `${finalReply}\n\n${failureNotice('photo', lastMessageForRecord, telegramLanguageCode)}`.trim();
    }
    if (referencePhotoForwardFailed) {
      finalReply = `${finalReply}\n\n${failureNotice('photo', lastMessageForRecord, telegramLanguageCode)}`.trim();
    }
    let replyDelivered = false;
    if (chatId && finalReply) {
      replyDelivered = await sendTelegramMessage(chatId, finalReply);
      clientReplySent = true;
      if (!replyDelivered) console.error('Client reply NOT delivered by Telegram; not recording it in dialog history');
    }

    // 10b. ЛОГ ДИАЛОГА. Недоставленный ответ в историю не пишем (иначе
    // история покажет его как отправленный), шаг тоже не записываем.
    await appendDialogTurn(
      existing,
      lastMessageForRecord,
      replyDelivered || !finalReply ? finalReply : null,
      replyDelivered || !finalReply ? loggedStep : undefined
    );
  } catch (err) {
    console.error('INKA-BOT pipeline error:', err);

    // ЗАЩИТА ОТ ТИХОГО ОТКАЗА. Раньше при сбое внутри пайплайна (протухший
    // OPENAI_API_KEY, Airtable/Calendar недоступны и т.п.) клиент не получал
    // вообще никакого ответа — ни штатного, ни сообщения об ошибке — а
    // Telegram всё равно получал 200 и не повторял доставку. Теперь клиент
    // хотя бы видит, что что-то не так, а мастер узнаёт сразу, а не по
    // жалобе клиента или логам Vercel постфактум.
    if (chatId && !clientReplySent) {
      try {
        await sendTelegramMessage(chatId, failureNotice('error', message.text ?? message.caption ?? null, message.from?.language_code ?? null));
      } catch (fallbackErr) {
        console.error('Fallback client message failed:', fallbackErr);
      }
    }
    try {
      await sendTelegramMessage(
        MASTER_TELEGRAM_ID,
        `⚠️ Сбой в обработке сообщения клиента (telegram_id=${telegramId}): ${sanitizeErrorForMaster(err)}`
      );
    } catch (notifyErr) {
      console.error('Error notification to master failed:', notifyErr);
    }
  }

  return res.status(200).json({ ok: true });
}

// Короткое, безопасное для пересылки мастеру описание ошибки: тип + сообщение,
// с вырезанными секретами (на случай, если текст ошибки случайно содержит
// значение токена/ключа — например из сетевого клиента), и обрезкой длины,
// чтобы не прислать Ане стектрейс в личку.
function sanitizeErrorForMaster(err: unknown): string {
  let msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const secrets = [
    process.env.AIRTABLE_TOKEN,
    process.env.TELEGRAM_BOT_TOKEN,
    process.env.OPENAI_API_KEY,
    process.env.GOOGLE_PRIVATE_KEY,
    process.env.DIARY_SYNC_SECRET,
    process.env.CRON_SECRET,
  ].filter((v): v is string => !!v && v.length > 8);
  for (const secret of secrets) {
    msg = msg.split(secret).join('[скрыто]');
  }
  return msg.slice(0, 300);
}

// ----------------------------------------------------------
// ПОМОЩНИКИ: конвертация Airtable <-> ClientCard
// ----------------------------------------------------------

function recordToClientCard(
  telegramId: number,
  fields: Record<string, any>
): ClientCard {
  return {
    telegram_id: telegramId,
    intent: fields.intent ?? 'unclear',
    lead_status: fields.lead_status ?? 'new',
    category: fields.category ?? null,
    idea: fields.idea ?? null,
    size: fields.size ?? null,
    placement: fields.placement ?? null,
    first_tattoo: fields.first_tattoo ?? null,
    existing_tattoo: fields.existing_tattoo ?? null,
    direct_tattoo_allowed: fields.direct_tattoo_allowed ?? null,
    consultation_needed: fields.consultation_needed ?? null,
    active_work_time_estimate: fields.active_work_time_estimate ?? null,
    price_quoted: fields.price_quoted ?? null,
    price_explained: fields.price_explained ?? null,
    price_factors: fields.price_factors ?? null,
    price_shown: fields.price_shown ?? null,
    wants_to_book: fields.wants_to_book ?? null,
    decline_followup_asked: fields.decline_followup_asked ?? null,
    decline_reason_asked: fields.decline_reason_asked ?? null,
    phone: fields.phone ?? null,
    client_name: fields.client_name ?? null,
    contact_channel: fields.contact_channel ?? null,
    social_link: fields.social_link ?? null,
    social_asked: fields.social_asked ?? null,
    payment_status: fields.deposit_status ?? null,
    client_type: fields.client_type ?? null,
    skin_notes: fields.skin_notes ?? null,
    spam_count: fields.spam_count ?? 0,
    chosen_slot_id: fields.chosen_slot_id ?? null,
    slot_options: parseSlotOptions(fields.slot_options),
    booked_slot_display: fields.booked_slot_display ?? null,
    booked_slot_start_iso: fields.booked_slot_start_iso ?? null,
    payment_reminder_sent: fields.payment_reminder_sent ?? null,
    booked_at: fields.booked_at ?? null,
    payment_reminder_early_sent: fields.payment_reminder_early_sent ?? null,
    reference_asked: fields.reference_asked ?? null,
    value_shown: fields.value_shown ?? null,
    photos_count: fields.photos_count ?? 0,
    has_photo_this_message: false,
    photo_has_caption: false,
    force_client_mode: fields.force_client_mode ?? null,
    service_fit: fields.service_fit ?? null,
    second_project_flagged: fields.second_project_flagged ?? null,
    campaign_id: fields.campaign_id ?? null,
    lead_source: fields.lead_source ?? null,
    old_photo_asked: fields.old_photo_asked ?? null,
    old_photo_followup_asked: fields.old_photo_followup_asked ?? null,
    ...(() => {
      const { collected, handoff_sent, last_id, return_pending } = parseCampaignData(fields.campaign_data);
      return {
        campaign_collected: collected,
        campaign_handoff_sent: handoff_sent,
        campaign_last_id: last_id,
        campaign_return_pending: return_pending,
      };
    })(),
  };
}

function parseSlotOptions(raw: any): string[] | null {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.split(',').map((s) => s.trim());
  }
  return null;
}

function clientCardToAirtableFields(
  card: ClientCard,
  extra: {
    username: string;
    name: string;
    last_message: string;
    photos_count: number;
  }
): Record<string, any> {
  return {
    username: extra.username,
    // name — отображаемое имя. Пока клиент сам не назвал имя, берём
    // Telegram-профиль; client_name хранится отдельно как подтверждённое.
    name: card.client_name || extra.name,
    client_name: card.client_name,
    last_message: extra.last_message,
    updated_at: new Date().toISOString(),
    intent: card.intent,
    lead_status: card.lead_status,
    category: card.category,
    idea: card.idea,
    size: card.size,
    placement: card.placement,
    first_tattoo: card.first_tattoo,
    existing_tattoo: card.existing_tattoo,
    direct_tattoo_allowed: card.direct_tattoo_allowed,
    consultation_needed: card.consultation_needed,
    price_quoted: card.price_quoted,
    price_explained: card.price_explained,
    price_factors: card.price_factors,
    price_shown: card.price_shown,
    wants_to_book: card.wants_to_book,
    decline_followup_asked: card.decline_followup_asked,
    decline_reason_asked: card.decline_reason_asked,
    phone: card.phone,
    contact_channel: card.contact_channel,
    social_link: card.social_link,
    social_asked: card.social_asked,
    deposit_status: card.payment_status,
    skin_notes: card.skin_notes,
    spam_count: card.spam_count,
    chosen_slot_id: card.chosen_slot_id,
    slot_options: card.slot_options ? card.slot_options.join(',') : '',
    booked_slot_display: card.booked_slot_display,
    booked_slot_start_iso: card.booked_slot_start_iso,
    payment_reminder_sent: card.payment_reminder_sent,
    booked_at: card.booked_at,
    payment_reminder_early_sent: card.payment_reminder_early_sent,
    reference_asked: card.reference_asked,
    value_shown: card.value_shown,
    photos_count: extra.photos_count,
    force_client_mode: card.force_client_mode,
    service_fit: card.service_fit,
    second_project_flagged: card.second_project_flagged,
    campaign_id: card.campaign_id,
    campaign_data: serializeCampaignData(card),
    old_photo_asked: card.old_photo_asked,
    old_photo_followup_asked: card.old_photo_followup_asked,
    // Only sent on Платон's deploy — see the lead_source assignment above
    // for why (field doesn't exist in Anya's Airtable base).
    ...(getMasterProfile().id === 'platon' ? { lead_source: card.lead_source } : {}),
  };
}

// Сообщение клиента в листе ожидания похоже на новое пожелание по дню/времени
// (цифра, день недели на иврите/русском/английском).
const WAITING_PREFERENCE_RE =
  /\d|יום|ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת|понедельн|вторник|сред[ау]|четверг|пятниц|суббот|воскресен|\b(mon|tue|wed|thu|fri|sat|sun)/i;

// Текст уведомления мастеру для шагов, где Ане нужно что-то узнать или сделать.
function buildMasterNotification(
  step: NextStep,
  clientLabel: string,
  username: string,
  lastMessage: string,
  contactDetails = '',
  clientHistory = ''
): string | null {
  const who = username ? `${clientLabel} (@${username})` : clientLabel;
  switch (step) {
    case 'confirm_slot_awaiting_payment':
      return `🎨 Новая бронь ТАТУ — ${who}. Слот закреплён, клиент ждёт реквизиты для предоплаты ${getDepositAmount()}₪.`;
    case 'confirm_consultation_booked':
      return getMasterProfile().consultationMode === 'in_person'
        ? `🗓 Новая КОНСУЛЬТАЦИЯ — ${who}. Слот забронирован. Бот адрес клиенту не называл: свяжись с клиентом сам, подтверди консультацию и сообщи точный адрес.`
        : `🗓 Новая КОНСУЛЬТАЦИЯ — ${who}. Слот забронирован. Напиши клиенту в выбранный им канал в назначенное время.`;
    case 'payment_screenshot_received':
      return `💰 ${who} прислал скрин предоплаты — проверь сумму и подтверди оплату (скрин переслан ниже).`;
    case 'new_project_after_booking':
      return `🆕 ${who} написал про вторую тату при активной записи. Текущая бронь не изменена. Новый запрос: ${lastMessage}`;
    case 'reschedule_requested_ping_master':
      return `🔄 ${who} просит перенести запись — напиши насчёт нового времени.`;
    case 'all_done':
      return `⏸ ${who} после озвученной цены не готов(а) записываться сейчас. Его слова: "${lastMessage}"`;
    case 'master_contact_requested':
      return `💬 ${who} хочет поговорить с тобой напрямую — напиши сам.${contactDetails ? ` Контакт: ${contactDetails}.` : ' Номера и канала пока нет — Инка спросила, ответ придёт отдельным сообщением.'} Последнее сообщение: "${lastMessage}"`;
    case 'slot_change_requested_waiting':
      // Reached only right after Inka asked what doesn't fit (day/time) and
      // whether there's a preference (see NextStep slot_preference_clarify)
      // — lastMessage here IS that answer, in the client's own words.
      // Пожелание клиент часто дописывает следующими сообщениями («четверг
      // или пятница» → «около 13-14»), поэтому прикладываем последние
      // реплики клиента и контакт — иначе мастеру нечего искать.
      return `⏳ ${who} посмотрел(а) предложенные времена, но ни одно не подошло. Предпочтение по дню/времени: "${lastMessage}"${clientHistory ? `\nПоследние сообщения клиента: ${clientHistory}` : ''}${contactDetails ? `\nКонтакт: ${contactDetails}.` : ''}\nПодходящих вариантов пока нет, спишись, когда появятся.`;
    case 'waiting_slots_followup_chat':
      // Клиент уже в листе ожидания и назвал новые дни/время — без пинга
      // мастер этого не узнает (раньше такие уточнения терялись).
      return WAITING_PREFERENCE_RE.test(lastMessage)
        ? `⏳ ${who} (лист ожидания) уточнил(а) пожелание по времени: "${lastMessage}"${contactDetails ? `\nКонтакт: ${contactDetails}.` : ''}`
        : null;
    case 'no_more_slots_waiting':
      return `⏳ ${who} в листе ожидания — подходящих слотов сейчас нет.${contactDetails ? ` Контакт: ${contactDetails}.` : ''}`;
    default:
      return null;
  }
}

function pingOnEveryMessage(): boolean {
  return process.env.PING_MASTER_ON_ALL_MESSAGES === '1';
}

function buildGenericMessagePing(clientLabel: string, username: string, messageText: string): string {
  const who = username ? `${clientLabel} (@${username})` : clientLabel;
  return `📩 ${who}: ${messageText}`;
}

// Блок реквизитов предоплаты, собранный из env-переменных.
export function buildPaymentDetailsBlock(): string | null {
  const bit = (process.env.PAYMENT_BIT ?? '').trim();
  const bank = (process.env.PAYMENT_BANK ?? '').trim();
  if (!bit && !bank) {
    console.warn('PAYMENT_BIT / PAYMENT_BANK not set — payment details block skipped');
    return null;
  }

  const lines = [`реквизиты для предоплаты ${getDepositAmount()}₪ (на выбор):`];
  if (bit) lines.push(`📱 Bit: ${bit}`);
  if (bank) lines.push(`🏦 банковский перевод: ${bank}`);
  lines.push('после оплаты пришли, пожалуйста, скрин 🙏');
  return lines.join('\n');
}
