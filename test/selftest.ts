// ============================================================
// INKA-BOT — self-test (детерминированная логика, без сети/LLM)
// Прогоняет "мозг" бота: state machine, патчи состояния, форматирование
// расписания/счёта и блок реквизитов. НЕ проверяет качество формулировок
// LLM и не ходит в Telegram/Airtable/Calendar — только чистую логику,
// где живут настоящие баги.
//
// Запуск:
//   npx tsc test/selftest.ts --outDir /tmp/inka-test --module commonjs \
//     --target es2020 --moduleResolution node --esModuleInterop --skipLibCheck
//   node /tmp/inka-test/test/selftest.js
// ============================================================

import { isIdeaUnsureText, wantsToBookText } from '../lib/clientIntent';
import {
  getNextStep,
  getCardPatchForStep,
  getEffectivePickedSlotId,
  isEarlyConsultation,
  type ClientCard,
  type MessageSignals,
  type NextStep,
} from '../lib/stateMachine';
import {
  formatSchedule,
  type ScheduleEvent,
  diaryEventId,
  buildDiaryEventSummary,
  buildDiaryEventDescription,
  computeEndNaive,
  tagsForRequest,
  tagOf,
  tagDisplayLabel,
  busyMarkerForTag,
  formatSlotForDisplay,
  detectSlotLocale,
  filterSlotsByPreference,
  isBotBooking,
  computeDayBlockInfo,
  familyOfTag,
  tagsInFamily,
  MASTER_CLOSED_MARKER,
  type AvailableSlot,
} from '../lib/calendar';
import { parseClientsPeriod, formatClientsList, formatClientLinkLine } from '../lib/adminClients';
import { formatInvoice, isScheduleRequest, isSlotCommandLine } from '../lib/admin';
import { formatDialogHistory, type DialogEntry } from '../lib/dialogLog';
import { parseAddSlotCommand, parseCloseCommand, parseDeleteCommand } from '../lib/addSlotParser';
import { isProjectRecordClosed, resolveActiveProjects } from '../lib/airtable';
import { getDepositAmount } from '../lib/masters';
import { anya } from '../lib/masters/anya';

// У Ани консультация очная (in_person); ветку «консультация в переписке»
// ядро всё ещё поддерживает — проверяем её, временно переключив профиль.
function withChatMode(fn: () => void) {
  const prev = anya.consultationMode;
  anya.consultationMode = 'chat';
  try { fn(); } finally { anya.consultationMode = prev; }
}
import { pickVisionTelegramPhoto } from '../lib/telegramApi';
import {
  shouldSendWarmLeadReminder,
  pickWaitingListSlotType,
} from '../lib/reminderWindows';

let passed = 0;
let failed = 0;

function ok(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(name: string, got: unknown, expect: unknown) {
  ok(name, got === expect, `got '${String(got)}' expected '${String(expect)}'`);
}

// ---- фабрики ----
function baseCard(over: Partial<ClientCard> = {}): ClientCard {
  return {
    telegram_id: 1, intent: 'booking', lead_status: 'estimated', category: 'small',
    idea: 'роза', size: '10см', placement: 'предплечье', first_tattoo: 'yes',
    existing_tattoo: 'no', consultation_needed: 'yes',
    active_work_time_estimate: '<=3h', price_quoted: '800₪', price_explained: 'yes',
    price_factors: null,
    // price_shown по умолчанию 'yes' в тестовой фабрике, как и social_asked
    // ниже — большинство тестов ходит воронку ПОСЛЕ quote_price и не должно
    // об него спотыкаться; тесты именно на price_shown переопределяют явно.
    price_shown: 'yes',
    wants_to_book: 'yes', phone: null,
    // decline_followup_asked по умолчанию null — тесты именно на
    // all_done/declined_followup_chat переопределяют явно.
    decline_followup_asked: null,
    decline_reason_asked: null,
    // client_name по умолчанию задано в тестовой фабрике — та же причина,
    // что и у остальных "спрошено один раз" полей ниже: большинство тестов
    // ходит воронку ПОСЛЕ ask_name и не должно об него спотыкаться; тесты
    // именно на ask_name переопределяют явно.
    client_name: 'Тест',
    // contact_channel по умолчанию 'telegram' в тестовой фабрике — та же
    // причина, что и у social_asked ниже: большинство тестов (в т.ч.
    // консультационных) ходит воронку ПОСЛЕ этого шага и не должно об него
    // спотыкаться; тесты именно на ask_contact_channel переопределяют явно.
    contact_channel: 'telegram',
    // social_asked по умолчанию 'yes' в тестовой фабрике — большинство
    // существующих тестов ходит воронку ПОСЛЕ шага ask_social и не должно
    // об него спотыкаться; тесты именно на ask_social переопределяют явно.
    social_link: null, social_asked: 'yes',
    // reference_asked по умолчанию 'yes' в тестовой фабрике, той же причине,
    // что и social_asked выше — большинство тестов ходит воронку ПОСЛЕ шага
    // ask_reference_photo (а photos_count по умолчанию 0) и не должно об
    // него спотыкаться; тесты именно на ask_reference_photo переопределяют
    // явно.
    reference_asked: 'yes',
    // value_shown по умолчанию 'yes' в тестовой фабрике, по той же причине:
    // большинство тестов ходит воронку ПОСЛЕ offer_value_before_price;
    // тесты именно на этот шаг переопределяют явно.
    value_shown: 'yes',
    client_type: '2_reference', skin_notes: null, spam_count: 0,
    chosen_slot_id: null, slot_options: ['ev1', 'ev2'], booked_slot_display: null,
    booked_slot_start_iso: null, photos_count: 0,
    has_photo_this_message: false, photo_has_caption: false, force_client_mode: null,
    booked_at: null, service_fit: null,
    second_project_flagged: null,
    campaign_id: null, campaign_collected: null, campaign_handoff_sent: null, campaign_last_id: null, campaign_return_pending: null, lead_source: null, old_photo_asked: null, old_photo_followup_asked: null,
    ...over,
  };
}
function sig(over: Partial<MessageSignals> = {}): MessageSignals {
  return {
    is_admin_sender: false, is_prompt_injection: false, is_out_of_scope: false,
    is_wrong_layout: false,
    client_picked_slot_id: null, client_wants_other_slots: false,
    client_asks_for_more_slots: false, client_wants_to_reschedule: false,
    client_confirms_booking: null, ...over,
  };
}
const step = (c: Partial<ClientCard>, s: Partial<MessageSignals> = {}): NextStep =>
  getNextStep(baseCard(c), sig(s));

// ================= STATE MACHINE =================
console.log('\n▶ getNextStep — booking flow & phone gate');
eq('tattoo без телефона → ask_phone', step({}), 'ask_phone');
eq('tattoo с телефоном → show_consultation_slots', step({ phone: '0501112233' }), 'show_consultation_slots');
eq('консультация без телефона → ask_phone',
  step({ consultation_needed: 'yes', category: 'large' }), 'ask_phone');
eq('консультация с телефоном → show_consultation_slots',
  step({ consultation_needed: 'yes', category: 'large', phone: '05011' }),
  'show_consultation_slots');
eq('нет цены → quote_price', step({ price_quoted: null, price_explained: null }), 'quote_price');
eq('цена есть, wants_to_book null → ask_wants_to_book',
  step({ wants_to_book: null }), 'ask_wants_to_book');
eq('явный отказ без причины → сначала ask_decline_reason, не all_done',
  step({ wants_to_book: 'no' }), 'ask_decline_reason');
eq('явный отказ С причиной сразу (client_has_open_question) → сразу all_done, без повторного вопроса',
  step({ wants_to_book: 'no' }, { client_has_open_question: true }), 'all_done');
eq('причину уже спрашивали (decline_reason_asked=yes) → all_done, не переспрашиваем снова',
  step({ wants_to_book: 'no', decline_reason_asked: 'yes' }), 'all_done');

console.log('\n▶ getNextStep — частота вопроса "хочешь записаться?"');
eq('вопрос про запись ещё не задавался → ask_wants_to_book',
  step({ wants_to_book: null }, { booking_cta_replies_ago: null }), 'ask_wants_to_book');
eq('только что спросили, клиент ответил вопросом → price_followup_chat',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 0 }), 'price_followup_chat');
eq('один ответ на вопросы после CTA → всё ещё без CTA',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 1 }), 'price_followup_chat');
eq('два ответа на вопросы после CTA → можно спросить снова',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 2 }), 'ask_wants_to_book');
eq('явное "хочу записаться" в price_followup_chat → дальше по воронке',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 1, client_confirms_booking: 'yes' }), 'ask_phone');
eq('явный отказ после ответа на вопросы, без причины → ask_decline_reason',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 1, client_confirms_booking: 'no' }), 'ask_decline_reason');
eq('открытый вопрос клиента, CTA ещё не было → ответ без CTA',
  step({ wants_to_book: null }, { booking_cta_replies_ago: null, client_has_open_question: true }), 'price_followup_chat');
eq('открытый вопрос клиента, интервал давно прошёл → всё равно ответ без CTA',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 5, client_has_open_question: true }), 'price_followup_chat');
eq('интервал не запускает CTA сам: цепочка вопросов → только ответы',
  [null, 0, 1, 2, 3].every((ago) =>
    step({ wants_to_book: null }, { booking_cta_replies_ago: ago, client_has_open_question: true }) === 'price_followup_chat'), true);
eq('нет открытого вопроса, но CTA был только что → без повтора',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 1, client_has_open_question: false }), 'price_followup_chat');
eq('явное "хочу записаться" вместе с вопросом → дальше по воронке',
  step({ wants_to_book: null }, { client_has_open_question: true, client_confirms_booking: 'yes' }), 'ask_phone');
console.log('\n▶ getNextStep — отказ, неопределённость, разговор с мастером');
eq('неопределённость ("подумаю") → не отказ и не вопрос про запись',
  step({ wants_to_book: null }, { client_undecided: true, booking_cta_replies_ago: 0 }), 'undecided_followup_chat');
eq('неопределённость не пишет wants_to_book = no',
  getCardPatchForStep('undecided_followup_chat', baseCard({ wants_to_book: null }), sig({ client_undecided: true, client_confirms_booking: null })).wants_to_book,
  undefined);
eq('после неопределённости к ask_wants_to_book не возвращаемся, даже через много ответов',
  step({ wants_to_book: null }, { undecided_replies_ago: 3, booking_cta_replies_ago: 5 }), 'undecided_followup_chat');
eq('после неопределённости открытый вопрос → ответ по существу',
  step({ wants_to_book: null }, { undecided_replies_ago: 1, booking_cta_replies_ago: 4, client_has_open_question: true }), 'price_followup_chat');
eq('если вопрос про запись задали ПОЗЖЕ неопределённости → интервал снова работает',
  step({ wants_to_book: null }, { undecided_replies_ago: 6, booking_cta_replies_ago: 3 }), 'ask_wants_to_book');
eq('явное "хочу записаться" после неопределённости → дальше по воронке',
  step({ wants_to_book: null }, { undecided_replies_ago: 1, client_confirms_booking: 'yes' }), 'ask_phone');
eq('двоякий отклик ("ок") сразу после вопроса про запись → одно уточнение',
  step({ wants_to_book: null }, { booking_reply_ambiguous: true, booking_cta_replies_ago: 1 }), 'clarify_booking_intent');
eq('двоякий отклик + открытый вопрос → ответ по существу, не уточнение',
  step({ wants_to_book: null }, { booking_reply_ambiguous: true, client_has_open_question: true, booking_cta_replies_ago: 1 }), 'price_followup_chat');
eq('двоякий отклик + "подумаю" → undecided важнее',
  step({ wants_to_book: null }, { booking_reply_ambiguous: true, client_undecided: true }), 'undecided_followup_chat');
eq('явное "да" важнее двоякости → дальше по воронке',
  step({ wants_to_book: null }, { booking_reply_ambiguous: true, client_confirms_booking: 'yes' }), 'ask_phone');
eq('без двоякости после недавнего CTA → прежнее поведение',
  step({ wants_to_book: null }, { booking_cta_replies_ago: 1 }), 'price_followup_chat');
eq('окончательный отказ, без причины → сначала ask_decline_reason',
  step({ wants_to_book: null }, { client_confirms_booking: 'no' }), 'ask_decline_reason');
eq('повторный отказ (причину уже спрашивали) → declined_followup_chat, не all_done',
  step(
    { wants_to_book: 'no', decline_followup_asked: 'yes', decline_reason_asked: 'yes' },
    { client_confirms_booking: 'no' }
  ), 'declined_followup_chat');
eq('конкретное сомнение (вопрос) → price_followup_chat, не отказ',
  step({ wants_to_book: null }, { client_has_open_question: true, client_undecided: true }), 'price_followup_chat');
eq('хочет поговорить с мастером → master_contact_requested (после цены)',
  step({ wants_to_book: null }, { client_wants_master_contact: true }), 'master_contact_requested');
eq('хочет поговорить с мастером → тоже до цены',
  step({ price_quoted: null, price_shown: null }, { client_wants_master_contact: true }), 'master_contact_requested');
eq('хочет поговорить с мастером при активной брони',
  step({ lead_status: 'consultation_booked' }, { client_wants_master_contact: true }), 'master_contact_requested');
eq('master_contact_requested не создаёт запись и не меняет статус',
  JSON.stringify(getCardPatchForStep('master_contact_requested', baseCard({ wants_to_book: null }), sig({ client_wants_master_contact: true }))),
  JSON.stringify(getCardPatchForStep('price_followup_chat', baseCard({ wants_to_book: null }), sig({}))));
eq('первое тату неизвестно → не блокирует запись, сразу телефон/имя',
  step({ phone: null, first_tattoo: null }), 'ask_phone');

console.log('\n▶ getNextStep — once yes, always yes (баг с живых тестов: "нет" на инстаграм после "хочу"');
console.log('  свалило клиента в all_done — у Extractor нет памяти переписки, чтобы понять, на что отвечает "нет")');
eq('wants_to_book уже yes, случайный сигнал "no" в ЭТОМ сообщении → всё равно едет дальше, не all_done',
  step({ wants_to_book: 'yes', phone: '05011' }, { client_confirms_booking: 'no' }),
  'show_consultation_slots');
eq('wants_to_book ещё null, сигнал "no" → всё-таки ask_decline_reason (это настоящий первый отказ)',
  step({ wants_to_book: null }, { client_confirms_booking: 'no' }), 'ask_decline_reason');
{
  const patchSticky = getCardPatchForStep(
    'show_consultation_slots',
    baseCard({ wants_to_book: 'yes' }),
    sig({ client_confirms_booking: 'no' })
  );
  eq('патч тоже не даёт "no" перезаписать уже сохранённый "yes"', patchSticky.wants_to_book, undefined);
}

console.log('\n▶ getNextStep — declined_followup_chat (не повторять "что-то останавливает?" на каждую реплику)');
eq('первый отказ, причина ещё не спрошена → ask_decline_reason',
  step({ wants_to_book: null }, { client_confirms_booking: 'no' }), 'ask_decline_reason');
eq('причину уже спрашивали и уже сказали all_done (decline_followup_asked=yes), клиент просто продолжает → declined_followup_chat',
  step({ wants_to_book: 'no', decline_followup_asked: 'yes', decline_reason_asked: 'yes' }), 'declined_followup_chat');
eq('уже спрашивали, но клиент явно передумал → едет дальше, не declined_followup_chat',
  step(
    { wants_to_book: 'no', decline_followup_asked: 'yes', decline_reason_asked: 'yes', phone: '05011' },
    { client_confirms_booking: 'yes' }
  ), 'show_consultation_slots');
{
  const patchAllDone = getCardPatchForStep('all_done', baseCard({ wants_to_book: 'no' }), sig());
  eq('патч all_done: decline_followup_asked=yes сразу', patchAllDone.decline_followup_asked, 'yes');
}
{
  const patchAskReason = getCardPatchForStep('ask_decline_reason', baseCard({ wants_to_book: 'no' }), sig());
  eq('патч ask_decline_reason: decline_reason_asked=yes сразу', patchAskReason.decline_reason_asked, 'yes');
}

console.log('\n▶ getNextStep — price_shown (цену Extractor мог посчитать молча в этом же сообщении,');
console.log('  но клиенту её ещё никто не называл — баг из реальной переписки, 09.08.2026)');
eq('цена вычислена, но не показана → quote_price (не пропускаем шаг)',
  step({ price_shown: null, wants_to_book: null }), 'quote_price');
eq('цена вычислена И показана → едет дальше по воронке как раньше',
  step({ price_shown: 'yes', phone: null }), 'ask_phone');
{
  const patch = getCardPatchForStep('quote_price', baseCard(), sig());
  eq('патч quote_price: price_shown=yes', patch.price_shown, 'yes');
}

console.log('\n▶ getNextStep — ask_name (обязательно и для тату, и для консультации, сразу после телефона)');
eq('тату: телефон есть, имя не названо → ask_name',
  step({ phone: '05011', client_name: null }), 'ask_name');
eq('тату: телефон и имя есть → show_consultation_slots',
  step({ phone: '05011', client_name: 'Маша' }), 'show_consultation_slots');
eq('консультация: телефон есть, имя не названо → ask_name (раньше канала связи)',
  step({ consultation_needed: 'yes', category: 'large', phone: '05011', client_name: null }),
  'ask_name');
withChatMode(() => {
eq('консультация: имя есть, канал не указан → ask_contact_channel (не ask_name)',
  step({ consultation_needed: 'yes', category: 'large', phone: '05011', client_name: 'Оля', contact_channel: null }),
  'ask_contact_channel');

console.log('\n▶ getNextStep — ask_contact_channel (только консультация, обязательно, сразу после телефона)');
eq('консультация: телефон есть, канал не указан → ask_contact_channel',
  step({ consultation_needed: 'yes', category: 'large', phone: '05011', contact_channel: null }),
  'ask_contact_channel');
eq('консультация: телефон и канал есть → show_consultation_slots (не тормозит на ask_social/канале)',
  step({ consultation_needed: 'yes', category: 'large', phone: '05011', contact_channel: 'whatsapp' }),
  'show_consultation_slots');
eq('чат-режим (консультация в переписке): канал не указан → ask_contact_channel',
  step({ phone: '05011', contact_channel: null }), 'ask_contact_channel');
});

console.log('\n▶ getNextStep — соцсеть НЕ задерживает слоты (спрашиваем после записи)');
eq('тату: соцсеть ещё не спрашивали → всё равно show_consultation_slots',
  step({ phone: '05011', social_asked: null }), 'show_consultation_slots');
eq('консультация: соцсеть ещё не спрашивали → всё равно show_consultation_slots',
  step({ consultation_needed: 'yes', category: 'large', phone: '05011', contact_channel: 'telegram', social_asked: null }),
  'show_consultation_slots');
{
  const p1 = getCardPatchForStep('confirm_consultation_booked', baseCard(), sig());
  eq('патч confirm_consultation_booked: social_asked=yes (спросили в подтверждении)', p1.social_asked, 'yes');
  const p2 = getCardPatchForStep('confirm_consultation_booked', baseCard(), sig());
  eq('патч confirm_consultation_booked: social_asked=yes', p2.social_asked, 'yes');
}
{
  // Очная консультация (Платон): канал не спрашиваем, связь остаётся в телеграме.
  process.env.MASTER_PROFILE = 'platon';
  eq('Платон (очно): канал не указан → сразу show_consultation_slots',
    step({ consultation_needed: 'yes', category: 'large', phone: '05011', client_name: 'Оля', contact_channel: null }),
    'show_consultation_slots');
  delete process.env.MASTER_PROFILE;
}

console.log('\n▶ getNextStep — ask_old_tattoo_photo (перекрытие/шрам, фото обязательно)');
eq('cover, фото не было, не спрашивали → ask_old_tattoo_photo',
  step({ existing_tattoo: 'cover', skin_notes: 'старая, чёрная', photos_count: 0, old_photo_asked: null, old_photo_followup_asked: null }),
  'ask_old_tattoo_photo');
eq('cover, уже спросили раз, фото так и нет → ask_old_tattoo_photo_followup (мягкий повтор)',
  step({ existing_tattoo: 'cover', skin_notes: 'старая, чёрная', photos_count: 0, old_photo_asked: 'yes', old_photo_followup_asked: null }),
  'ask_old_tattoo_photo_followup');
eq('cover, спросили дважды, фото так и нет → не блокируем дальше, едет как обычно',
  step({ existing_tattoo: 'cover', skin_notes: 'старая, чёрная', photos_count: 0, old_photo_asked: 'yes', old_photo_followup_asked: 'yes', reference_asked: 'yes' }),
  'ask_phone');
eq('scar_work ведёт себя так же, как cover',
  step({ existing_tattoo: 'scar_work', skin_notes: 'плоский шрам', photos_count: 0, old_photo_asked: null, old_photo_followup_asked: null }),
  'ask_old_tattoo_photo');
eq('modification НЕ требует обязательного фото (это не cover/scar_work)',
  step({ existing_tattoo: 'modification', skin_notes: 'добавить деталь', photos_count: 0, old_photo_asked: null, old_photo_followup_asked: null, reference_asked: 'yes' }),
  'ask_phone');
eq('cover, но фото уже присылал (photos_count>0) → не спрашиваем',
  step({ existing_tattoo: 'cover', skin_notes: 'старая, чёрная', photos_count: 1, old_photo_asked: null, old_photo_followup_asked: null, reference_asked: 'yes' }),
  'ask_phone');
{
  const patch1 = getCardPatchForStep('ask_old_tattoo_photo', baseCard(), sig());
  eq('патч ask_old_tattoo_photo: old_photo_asked=yes', patch1.old_photo_asked, 'yes');
  const patch2 = getCardPatchForStep('ask_old_tattoo_photo_followup', baseCard(), sig());
  eq('патч ask_old_tattoo_photo_followup: old_photo_followup_asked=yes', patch2.old_photo_followup_asked, 'yes');
}

console.log('\n▶ getNextStep — ask_reference_photo (референс, если ни разу не присылал фото, один раз, до цены)');
eq('фото ни разу не было, референс ещё не спрашивали → ask_reference_photo (даже если цена уже известна)',
  step({ photos_count: 0, reference_asked: null }), 'ask_reference_photo');
eq('фото ни разу не было, референс уже спрашивали → едет дальше как обычно (не зацикливается)',
  step({ photos_count: 0, reference_asked: 'yes' }), 'ask_phone');
eq('фото уже присылал (photos_count>0), референс не спрашивали → не спрашиваем, едет дальше',
  step({ photos_count: 1, reference_asked: null }), 'ask_phone');
{
  const patch = getCardPatchForStep('ask_reference_photo', baseCard(), sig());
  eq('патч ask_reference_photo: reference_asked=yes сразу (fire-and-forget, не ждём ответа)', patch.reference_asked, 'yes');
}

console.log('\n▶ getNextStep — offer_value_before_price (ценность перед ценой, один раз за проект)');
eq('диагностика завершена, value_shown ещё null, цены ещё нет → offer_value_before_price (не quote_price)',
  step({ value_shown: null, price_shown: null, price_quoted: null, price_explained: null, wants_to_book: null }),
  'offer_value_before_price');
eq('value_shown уже yes, цены ещё нет → обычный quote_price',
  step({ value_shown: 'yes', price_shown: null, price_quoted: null, price_explained: null, wants_to_book: null }),
  'quote_price');
eq('value_shown ещё null, но цена уже показана раньше → всё равно сначала offer_value_before_price',
  step({ value_shown: null }),
  'offer_value_before_price');
{
  const patch = getCardPatchForStep('offer_value_before_price', baseCard(), sig());
  eq('патч offer_value_before_price: value_shown=yes', patch.value_shown, 'yes');
  eq('цена уже посчитана → названа в этом же сообщении, price_shown=yes', patch.price_shown, 'yes');
  const noPrice = getCardPatchForStep('offer_value_before_price', baseCard({ price_quoted: null, price_explained: null }), sig());
  eq('цены ещё нет → price_shown не трогаем', noPrice.price_shown, undefined);
}

console.log('\n▶ getNextStep — waiting_slots (лист ожидания не должен повторять спич на каждую реплику)');
eq('в листе ожидания, слотов всё ещё нет, просто "ок спасибо" → waiting_slots_followup_chat (не повтор)',
  step({ lead_status: 'waiting_slots', phone: '05011', slot_options: [] }), 'waiting_slots_followup_chat');
eq('в листе ожидания, явно снова спрашивает варианты → no_more_slots_waiting (осознанный повтор ок)',
  step({ lead_status: 'waiting_slots', phone: '05011', slot_options: [] }, { client_asks_for_more_slots: true }),
  'no_more_slots_waiting');
eq('в листе ожидания, появились свежие слоты (тату) → show_consultation_slots',
  step({ lead_status: 'waiting_slots', phone: '05011', slot_options: ['ev1'] }), 'show_consultation_slots');
eq('в листе ожидания, появились свежие слоты (консультация) → show_consultation_slots',
  step({ lead_status: 'waiting_slots', consultation_needed: 'yes', category: 'large', phone: '05011', slot_options: ['ev1'] }),
  'show_consultation_slots');
eq('waiting_slots_pinged ведёт себя так же, как waiting_slots',
  step({ lead_status: 'waiting_slots_pinged', phone: '05011', slot_options: [] }), 'waiting_slots_followup_chat');

console.log('\n▶ getNextStep — slots shown');
eq('валидный выбор + телефон → confirm_consultation_booked',
  step({ lead_status: 'slots_shown', phone: '05011' }, { client_picked_slot_id: 'ev1' }),
  'confirm_consultation_booked');
eq('выбор устаревшего слота → slot_taken_pick_again',
  step({ lead_status: 'slots_shown', phone: '05011' }, { client_picked_slot_id: 'ghost' }),
  'slot_taken_pick_again');
eq('непонятный ответ на слоты → unclear_slot_choice',
  step({ lead_status: 'slots_shown', phone: '05011' }), 'unclear_slot_choice');
eq('второй раз подряд не выбрал номер → slot_preference_clarify (не просим номер по кругу)',
  step({ lead_status: 'slots_shown', phone: '05011' }, { last_inka_step: 'unclear_slot_choice' }), 'slot_preference_clarify');
eq('просит другие слоты → slot_preference_clarify (уточняем день/время, не сразу в лист ожидания)',
  step({ lead_status: 'slots_shown', phone: '05011' }, { client_wants_other_slots: true }),
  'slot_preference_clarify');
{
  const patch = getCardPatchForStep('slot_preference_clarify', baseCard({ lead_status: 'slots_shown', phone: '05011' }), sig());
  eq('патч slot_preference_clarify: lead_status=slots_shown_clarifying', patch.lead_status, 'slots_shown_clarifying');
}

console.log('\n▶ getNextStep — слоты раньше телефона (клиент сам спросил про время)');
eq('нет телефона, клиент спросил "когда можно прийти", слоты есть → show_consultation_slots',
  step({ phone: null, client_name: null }, { client_asks_for_slots: true }), 'show_consultation_slots');
eq('нет телефона, спросил про время, но слотов нет → ask_phone (лист ожидания без номера не создаём)',
  step({ phone: null, slot_options: [] }, { client_asks_for_slots: true }), 'ask_phone');
eq('нет телефона, про время не спрашивал → ask_phone (порядок по умолчанию прежний)',
  step({ phone: null }), 'ask_phone');
eq('консультация, нет телефона, спросил про время → show_consultation_slots',
  step({ consultation_needed: 'yes', category: 'large', phone: null }, { client_asks_for_slots: true }),
  'show_consultation_slots');
eq('слоты показаны без телефона, клиент выбрал окно → slot_held_ask_contacts (не бронь)',
  step({ lead_status: 'slots_shown', phone: null }, { client_picked_slot_id: 'ev2' }), 'slot_held_ask_contacts');
eq('телефон есть, имени нет, выбрал окно → slot_held_ask_contacts',
  step({ lead_status: 'slots_shown', phone: '05011', client_name: null }, { client_picked_slot_id: 'ev2' }), 'slot_held_ask_contacts');
{
  const c = baseCard({ lead_status: 'slots_shown', phone: null });
  const patch = getCardPatchForStep('slot_held_ask_contacts', c, sig({ client_picked_slot_id: 'ev2' }));
  eq('патч slot_held_ask_contacts: окно удержано (chosen_slot_id=ev2)', patch.chosen_slot_id, 'ev2');
  eq('патч slot_held_ask_contacts: lead_status не меняется (остаётся slots_shown)', patch.lead_status, undefined);
}
eq('окно удержано, клиент прислал номер (имя есть) → бронь по удержанному окну без нового выбора',
  step({ lead_status: 'slots_shown', phone: '05011', chosen_slot_id: 'ev2' }), 'confirm_consultation_booked');
eq('окно удержано, номера всё ещё нет → slot_held_ask_contacts (не unclear_slot_choice, список не повторяем)',
  step({ lead_status: 'slots_shown', phone: null, chosen_slot_id: 'ev2' }), 'slot_held_ask_contacts');
eq('окно удержано, но клиент передумал и просит другие → slot_preference_clarify',
  step({ lead_status: 'slots_shown', phone: null, chosen_slot_id: 'ev2' }, { client_wants_other_slots: true }), 'slot_preference_clarify');
eq('окно удержано, клиент выбрал другое и дал номер → бронь нового выбора',
  getEffectivePickedSlotId(baseCard({ lead_status: 'slots_shown', phone: '05011', chosen_slot_id: 'ev2' }), sig({ client_picked_slot_id: 'ev1' })), 'ev1');
eq('удержанное окно пропало из показанного списка → не считается выбором',
  getEffectivePickedSlotId(baseCard({ lead_status: 'slots_shown', chosen_slot_id: 'ghost' }), sig()), null);
eq('chosen_slot_id после брони не считается удержанием (статус уже не slots_shown)',
  getEffectivePickedSlotId(baseCard({ lead_status: 'tattoo_booked_waiting_payment', chosen_slot_id: 'ev1' }), sig()), null);
eq('консультация в переписке: окно удержано, канала нет → slot_held_ask_contacts или бронь по профилю мастера',
  ['slot_held_ask_contacts', 'confirm_consultation_booked'].includes(
    step({ lead_status: 'slots_shown', consultation_needed: 'yes', category: 'large', contact_channel: null, chosen_slot_id: 'ev1' })), true);
{
  const patch = getCardPatchForStep('show_consultation_slots', baseCard({ chosen_slot_id: 'ev2' }), sig());
  eq('новый список слотов снимает старое удержание', patch.chosen_slot_id, null);
}

console.log('\n▶ getNextStep — консультация до конца сбора данных (решение Анны 15.11)');
{
  const early = { idea: null, size: null, placement: null, consultation_needed: null,
    price_quoted: null, price_shown: null, value_shown: null, wants_to_book: null, phone: null, client_name: null } as Partial<ClientCard>;
  eq('нет идеи, клиент сам просит консультацию → ask_phone (не ask_idea)',
    step(early, { client_wants_consultation: true }), 'ask_phone');
  eq('то же, но спросил и про время, слоты есть → окна консультации сразу',
    step(early, { client_wants_consultation: true, client_asks_for_slots: true }), 'show_consultation_slots');
  eq('без просьбы о консультации — сбор данных как раньше',
    step(early), 'ask_idea');
  eq('спросил про время, но маршрут не консультация (мелкая тату не определена) → сбор данных',
    step(early, { client_asks_for_slots: true }), 'ask_idea');
  eq('маршрут консультации уже известен (крупно), спросил про время → окна',
    step({ ...early, consultation_needed: 'yes' }, { client_asks_for_slots: true }), 'show_consultation_slots');
  eq('следующее сообщение (номер есть, имени нет) остаётся на маршруте → ask_name',
    step({ ...early, consultation_needed: 'yes', wants_to_book: 'yes', phone: '05011' }), 'ask_name');
  eq('после цены — обычный путь, isEarlyConsultation=false',
    isEarlyConsultation(baseCard({ consultation_needed: 'yes', price_shown: 'yes' }), sig({ client_wants_consultation: true })), false);
  const patch = getCardPatchForStep('ask_phone', baseCard(early), sig({ client_wants_consultation: true }));
  eq('патч: маршрут консультации закреплён', patch.consultation_needed, 'yes');
  eq('патч: желание записаться закреплено', patch.wants_to_book, 'yes');
}

console.log('\n▶ getNextStep — после ранней консультации: что и куда, затем ценность+цена (решение Анны 15.11)');
{
  const booked = { lead_status: 'consultation_booked', consultation_needed: 'yes',
    idea: null, placement: null, size: null, price_shown: null, value_shown: null, price_quoted: null } as Partial<ClientCard>;
  eq('консультация назначена, идеи нет → ask_idea', step(booked), 'ask_idea');
  eq('идея есть, места нет → ask_placement', step({ ...booked, idea: 'ворон' }), 'ask_placement');
  eq('что и куда есть, размера нет → ask_size', step({ ...booked, idea: 'ворон', placement: 'предплечье' }), 'ask_size');
  eq('всё есть → ценность + цена + предоплата', step({ ...booked, idea: 'ворон', placement: 'предплечье', size: '15 см', price_quoted: '3200' }), 'offer_value_before_price');
  eq('ценность уже была → обычный разговор после записи',
    step({ ...booked, idea: 'ворон', placement: 'предплечье', size: '15 см', value_shown: 'yes', price_shown: 'yes' }), 'booked_followup_chat');
  eq('вопрос клиента важнее брифа', step(booked, { client_has_open_question: true }), 'booked_followup_chat');
  eq('тот же вопрос только что задавали и клиент не ответил → не повторяем', step(booked, { last_inka_step: 'ask_idea' }), 'booked_followup_chat');
  eq('запись на тату (не консультация) брифом не трогаем',
    step({ ...booked, lead_status: 'tattoo_booked_waiting_payment' }), 'booked_followup_chat');
  eq('перенос записи важнее брифа', step(booked, { client_wants_to_reschedule: true }), 'reschedule_requested_ping_master');
}

console.log('\n▶ getNextStep — slot_preference_clarify (ответ клиента про день/время идёт дальше, не зависает)');
eq('любой ответ на уточнение (не номер слота) → slot_change_requested_waiting',
  step({ lead_status: 'slots_shown_clarifying', phone: '05011' }), 'slot_change_requested_waiting');
eq('клиент передумал и назвал номер слота → confirm_consultation_booked, не waiting',
  step({ lead_status: 'slots_shown_clarifying', phone: '05011' }, { client_picked_slot_id: 'ev1' }),
  'confirm_consultation_booked');
eq('клиент назвал номер уже занятого слота → slot_taken_pick_again',
  step({ lead_status: 'slots_shown_clarifying', phone: '05011' }, { client_picked_slot_id: 'ghost' }),
  'slot_taken_pick_again');
{
  const patch = getCardPatchForStep(
    'slot_change_requested_waiting',
    baseCard({ lead_status: 'slots_shown_clarifying', phone: '05011' }),
    sig()
  );
  eq('патч slot_change_requested_waiting: lead_status=waiting_slots (как и раньше)', patch.lead_status, 'waiting_slots');
}

console.log('\n▶ getNextStep — booked & payment & edge order');
eq('фото без подписи ДО брони → handle_photo_no_caption',
  step({ lead_status: 'diagnosing', idea: null, has_photo_this_message: true, photo_has_caption: false }),
  'handle_photo_no_caption');
eq('фото без подписи, но Extractor уже считал idea+placement с картинки → не переспрашиваем, едем дальше по воронке',
  step({
    lead_status: 'diagnosing',
    idea: 'full sleeve, абстракция, чёрный с акцентами',
    placement: 'голень',
    size: null,
    has_photo_this_message: true,
    photo_has_caption: false,
  }),
  'ask_size');
eq('вопрос после брони → booked_followup_chat',
  step({ lead_status: 'consultation_booked' }), 'booked_followup_chat');
eq('перенос после брони → reschedule_requested_ping_master',
  step({ lead_status: 'consultation_booked' }, { client_wants_to_reschedule: true }),
  'reschedule_requested_ping_master');
eq('неправильная раскладка → wrong_keyboard_layout',
  step({ idea: null }, { is_wrong_layout: true }), 'wrong_keyboard_layout');
eq('раскладка не перебивает блокировку',
  step({ lead_status: 'blocked' }, { is_wrong_layout: true }), 'silence_blocked');
eq('заблокирован → silence_blocked', step({ lead_status: 'blocked' }), 'silence_blocked');
// стоп-лимит отказов по стилю/размеру/зоне (счётчик в spam_count)
eq('1-й отказ по услуге → handle_service_not_offered',
  step({ spam_count: 0 }, { service_fit: 'not_offered' }), 'handle_service_not_offered');
eq('2-й отказ по услуге → всё ещё отказ',
  step({ spam_count: 1, service_fit: 'not_offered' }, { service_fit: 'not_offered' }), 'handle_service_not_offered');
eq('3-я попытка после двух отказов → блок',
  step({ spam_count: 2, service_fit: 'not_offered' }, { service_fit: 'not_offered' }), 'handle_out_of_scope_block');
eq('вежливое «спасибо» после отказа без свежего сигнала не блокируется',
  step({ spam_count: 2, service_fit: 'not_offered' }), 'service_gate_followup_chat');
eq('отказ по услуге увеличивает spam_count (до 2)',
  getCardPatchForStep('handle_service_not_offered', baseCard({ spam_count: 0 }), sig({ service_fit: 'not_offered' })).spam_count, 1);
eq('счётчик отказов не превышает 2',
  getCardPatchForStep('handle_service_not_offered', baseCard({ spam_count: 2 }), sig({ service_fit: 'not_offered' })).spam_count, 2);
eq('админ → admin_mode', step({}, { is_admin_sender: true }), 'admin_mode');
eq('админ в режиме /client → обычная воронка (не admin_mode)',
  step({ force_client_mode: 'yes', phone: '05011' }, { is_admin_sender: true }), 'show_consultation_slots');

// ================= PATCHES =================
console.log('\n▶ getCardPatchForStep');
const p1 = getCardPatchForStep('confirm_consultation_booked', baseCard(), sig());
ok('confirm консультации: lead_status', p1.lead_status === 'consultation_booked');
ok('confirm консультации: slot_options обнулён', p1.slot_options === null);
const p3 = getCardPatchForStep('show_consultation_slots', baseCard(), sig());
ok('показ слотов: lead_status slots_shown', p3.lead_status === 'slots_shown');
console.log('\n▶ legacy: старая бронь тату (ждёт предоплату) ведётся как запись');
eq('старая бронь тату, текст → booked_followup_chat',
  step({ lead_status: 'tattoo_booked_waiting_payment', slot_options: null }), 'booked_followup_chat');
eq('старая бронь тату, фото (скрин оплаты) → пересылаем мастеру',
  step({ lead_status: 'tattoo_booked_waiting_payment', slot_options: null, has_photo_this_message: true }), 'booked_photo_forwarded');
eq('запись на консультацию, фото → пересылаем мастеру',
  step({ lead_status: 'consultation_booked', slot_options: null, has_photo_this_message: true, price_shown: 'yes', value_shown: 'yes' }), 'booked_photo_forwarded');

// ================= FORMATTERS =================
console.log('\n▶ formatSchedule');
const evs: ScheduleEvent[] = [
  { id: '1', summary: '[ТАТУ] окно', start: '2026-07-03T15:00:00+03:00', end: '2026-07-03T18:00:00+03:00', isBusy: false, type: 'tattoo', allDay: false },
  { id: '2', summary: '[ТАТУ] — ОЖИДАЕТ ПРЕДОПЛАТЫ', start: '2026-07-03T19:00:00+03:00', end: '2026-07-03T21:00:00+03:00', isBusy: true, type: 'tattoo', allDay: false },
];
const sched = formatSchedule(evs);
ok('расписание: есть день', sched.includes('пятница'));
ok('расписание: 🟢 свободный', sched.includes('🟢 15:00'));
ok('расписание: 🔴 занятый', sched.includes('🔴 19:00'));
ok('расписание: пусто', formatSchedule([]).includes('пусто'));

console.log('\n▶ formatInvoice');
const inv = formatInvoice({ name: 'Маша', username: 'masha', phone: '0501112233', social_link: '@masha.tattoo', idea: 'роза', price_quoted: '800₪', deposit_status: 'waiting_confirmation', lead_status: 'tattoo_booked_waiting_payment' });
ok('счёт: имя+username', inv.includes('Маша') && inv.includes('@masha'));
ok('счёт: телефон', inv.includes('0501112233'));
ok('счёт: соцсеть', inv.includes('@masha.tattoo'));
ok('счёт: цена', inv.includes('800₪'));
ok('счёт: депозит расшифрован', inv.includes('нужно подтвердить'));
ok('счёт: статус расшифрован', inv.includes('ждёт предоплату'));
ok('счёт без соцсети: строка "соцсеть" отсутствует',
  !formatInvoice({ name: 'Олег', phone: '050', price_quoted: '500₪', lead_status: 'estimated' }).includes('соцсеть'));

console.log('\n▶ isScheduleRequest (естественные фразы про расписание)');
ok('«что по записям» → true', isScheduleRequest('что по записям'));
ok('«какие записи сегодня» → true', isScheduleRequest('какие записи сегодня'));
ok('«покажи календарь» → true', isScheduleRequest('покажи календарь'));
ok('«покажи расписание» → true', isScheduleRequest('покажи расписание'));
ok('«что там с Машей» → false (не расписание)', !isScheduleRequest('что там с Машей'));
ok('«как дела» → false', !isScheduleRequest('как дела'));
// Регрессия на живой баг: длинный текст на перевод, где слово "запись"
// случайно встретилось внутри — не должен улетать в /расписание.
ok(
  'длинный текст с "запись" внутри (просьба перевести) → false',
  !isScheduleRequest(
    'переведи для меня текст на иврит: привет 🙂 в этот раз я могу принять тебя на два часа позже. но давай дальше уже постараемся держаться согласованного времени, потому что когда запись несколько раз переносится, мне сложно нормально собрать день.'
  )
);

console.log('\n▶ isSlotCommandLine (пачка команд календаря одним сообщением)');
// Реальный баг: Аня прислала 6 строк "/добавить чат ..."/"/добавить окно
// ..." одним сообщением — addSlotParser ищет тег/дату/время по ВСЕМУ
// тексту разом, поэтому создавался только один (и не факт что верный)
// слот, остальные строки терялись молча. Фикс: если КАЖДАЯ непустая
// строка сообщения по отдельности похожа на команду календаря — runAdmin
// обрабатывает их по одной. Эти тесты — только на распознавание строк
// (обработка каждой линии дальше идёт через уже отдельно протестированный
// addSlotParser, здесь незачем дублировать сетевые вызовы календаря).
ok('"/добавить чат 14 сентября 12:00-14:00" → true', isSlotCommandLine('/добавить чат 14 сентября 12:00-14:00'));
ok('"добавить окно 14 сентября 14:00-17:00" (без слэша) → true', isSlotCommandLine('добавить окно 14 сентября 14:00-17:00'));
ok('"/закрой приём 20.07 10:00-12:00" → true', isSlotCommandLine('/закрой приём 20.07 10:00-12:00'));
ok('"/удали тату 20.07" → true', isSlotCommandLine('/удали тату 20.07'));
ok('"привет, как дела?" → false (не команда)', !isSlotCommandLine('привет, как дела?'));
ok('"" → false (пустая строка)', !isSlotCommandLine(''));

console.log('\n▶ formatDialogHistory (история диалога для /история)');
const histEntries: DialogEntry[] = [
  { from: 'client', text: 'хочу тату', ts: '2026-08-09T20:00:00.000Z' },
  { from: 'inka', text: 'супер, расскажи подробнее', ts: '2026-08-09T20:00:01.000Z' },
];
eq('клиент + инка через пустую строку',
  formatDialogHistory(histEntries),
  '👤 хочу тату\n\n🤖 супер, расскажи подробнее');
eq('пустая история → пустая строка', formatDialogHistory([]), '');

console.log('\n▶ parseAddSlotCommand (Шаг 3 — /добавить, детерминированный разбор)');
// "сейчас" зафиксировано на понедельник 13.07.2026, 13:00 Israel time
// (10:00 UTC, лето — UTC+3), чтобы тесты были воспроизводимы.
const NOW = new Date('2026-07-13T10:00:00Z');

function expectOk(name: string, text: string, want: { tag: string; date: string; startTime: string; endTime: string }) {
  const r = parseAddSlotCommand(text, NOW);
  ok(`${name}: ok`, r.ok === true, JSON.stringify(r));
  if (r.ok) {
    ok(`${name}: tag=${want.tag}`, r.tag === want.tag, r.tag);
    ok(`${name}: date=${want.date}`, r.date === want.date, r.date);
    ok(`${name}: time=${want.startTime}-${want.endTime}`, r.startTime === want.startTime && r.endTime === want.endTime, `${r.startTime}-${r.endTime}`);
  }
}
function expectFail(name: string, text: string) {
  const r = parseAddSlotCommand(text, NOW);
  ok(`${name}: fail`, r.ok === false, JSON.stringify(r));
}

// Старые слова (walkin/online) остаются синонимами при ВВОДЕ, но теперь
// мапятся на новые голосо-удобные канонические теги [ОКНО]/[ЧАТ].
expectOk('walkin пятница (старое слово → новый тег)', 'walkin пятница 12:00-14:00', { tag: '[ОКНО]', date: '2026-07-17', startTime: '12:00', endTime: '14:00' });
expectOk('вокин через дефис', 'вок-ин пятница 12-14', { tag: '[ОКНО]', date: '2026-07-17', startTime: '12:00', endTime: '14:00' });
expectOk('олкин (гарантированная опечатка диктовки)', 'олкин пятница 12:00-14:00', { tag: '[ОКНО]', date: '2026-07-17', startTime: '12:00', endTime: '14:00' });
expectOk('окно — новое канонич. слово', 'окно пятница 12:00-14:00', { tag: '[ОКНО]', date: '2026-07-17', startTime: '12:00', endTime: '14:00' });
expectOk('online завтра (старое слово → новый тег)', 'online завтра 10:00-10:30', { tag: '[КОНС]', date: '2026-07-14', startTime: '10:00', endTime: '10:30' });
expectOk('видео завтра (старое слово тега [ВИДЕО] → [КОНС] у Ани)', 'видео завтра 10:00-10:30', { tag: '[КОНС]', date: '2026-07-14', startTime: '10:00', endTime: '10:30' });
expectOk('чат — новое канонич. слово', 'чат завтра 10:00-10:30', { tag: '[КОНС]', date: '2026-07-14', startTime: '10:00', endTime: '10:30' });
expectOk('онлайн приоритетнее приём', 'консультация онлайн завтра 09:00-09:30', { tag: '[КОНС]', date: '2026-07-14', startTime: '09:00', endTime: '09:30' });
expectOk('walkin явная дата', 'walkin 20.07 15:00-18:00', { tag: '[ОКНО]', date: '2026-07-20', startTime: '15:00', endTime: '18:00' });
expectOk('walkin дата словом', 'walkin 20 июля 15:00-18:00', { tag: '[ОКНО]', date: '2026-07-20', startTime: '15:00', endTime: '18:00' });
expectOk('сегодня = день недели (понедельник)', 'walkin понедельник 12:00-13:00', { tag: '[ОКНО]', date: '2026-07-13', startTime: '12:00', endTime: '13:00' });
expectOk('сегодня явно', 'online сегодня 18:00-18:30', { tag: '[КОНС]', date: '2026-07-13', startTime: '18:00', endTime: '18:30' });
expectOk('послезавтра', 'walkin послезавтра 11-12', { tag: '[ОКНО]', date: '2026-07-15', startTime: '11:00', endTime: '12:00' });
expectOk('воскресенье (после пятницы)', 'онлайн воскресенье 09:00-09:20', { tag: '[КОНС]', date: '2026-07-19', startTime: '09:00', endTime: '09:20' });
expectOk('«с 12 до 14»', 'walkin пятница с 12 до 14', { tag: '[ОКНО]', date: '2026-07-17', startTime: '12:00', endTime: '14:00' });
expectOk('явная дата в прошлом года без года → следующий год', 'walkin 01.01 10:00-11:00', { tag: '[ОКНО]', date: '2027-01-01', startTime: '10:00', endTime: '11:00' });

// Регрессия на класс бага "\b не матчится с кириллицей" (см. коммит) —
// короткие 2-буквенные аббревиатуры дней недели остались непроверенными
// в первой версии тестов и не поймали баг сразу.
expectOk('короткая аббревиатура «вт» (вторник)', 'walkin вт 09:00-10:00', { tag: '[ОКНО]', date: '2026-07-14', startTime: '09:00', endTime: '10:00' });
expectOk('короткая аббревиатура «сб» (суббота)', 'online сб 11:00-11:30', { tag: '[КОНС]', date: '2026-07-18', startTime: '11:00', endTime: '11:30' });
// "послезавтра" содержит подстроку "завтра" — не должно её перебивать.
expectOk('послезавтра не путается с завтра', 'walkin послезавтра 08:00-09:00', { tag: '[ОКНО]', date: '2026-07-15', startTime: '08:00', endTime: '09:00' });

expectFail('нет тега вообще', 'пятница 12:00-14:00');
expectFail('нет времени', 'walkin пятница');
expectFail('нет даты', 'walkin 12:00-14:00');
expectFail('конец раньше начала', 'walkin пятница 14:00-12:00');
// [ТАТУ]/[ПРИЁМ] — Дневник-сессии, /добавить их больше не создаёт.
expectFail('тату отклонён (это Дневник-сессия, не открытый слот)', 'тату 20.07 15:00-18:00');
expectFail('конс отклонён (это Дневник-сессия, не открытый слот)', 'конс завтра 10:00-10:30');
expectFail('пустая строка', '');

console.log('\n▶ parseCloseCommand (/закрой) — время обязательно для обоих типов, конса максимум 2ч');
{
  const r = parseCloseCommand('конс 20.07 10:00-12:00', NOW);
  ok('конс 2ч (на грани): ok', r.ok === true, JSON.stringify(r));
  if (r.ok) {
    eq('конс: family', r.family, 'consultation');
    eq('конс: date', r.date, '2026-07-20');
    ok('конс: timeRange задан', r.timeRange.startTime === '10:00' && r.timeRange.endTime === '12:00');
    ok('конс: без имени → null', r.name === null);
  }
}
{
  const r = parseCloseCommand('конс 20.07 10:00-11:00 Мария', NOW);
  ok('конс с именем: ok', r.ok === true, JSON.stringify(r));
  if (r.ok) eq('конс: имя вычищено верно', r.name, 'Мария');
}
{
  const r = parseCloseCommand('тату 20.07 09:00-14:00 Мария', NOW);
  ok('тату 5ч: ok', r.ok === true, JSON.stringify(r));
  if (r.ok) {
    eq('тату: family', r.family, 'tattoo');
    ok('тату: timeRange задан', r.timeRange.startTime === '09:00' && r.timeRange.endTime === '14:00');
    eq('тату: имя вычищено верно', r.name, 'Мария');
  }
}
{
  const r = parseCloseCommand('walkin 20.07 12:00-13:00', NOW);
  ok('walkin относится к tattoo-семье', r.ok === true && r.family === 'tattoo', JSON.stringify(r));
}
{
  const r = parseCloseCommand('online 20.07 09:00-10:00', NOW);
  ok('online относится к consultation-семье', r.ok === true && r.family === 'consultation', JSON.stringify(r));
}
ok('конс без времени: fail (время обязательно)', parseCloseCommand('конс 20.07', NOW).ok === false);
ok('тату без времени: fail (время обязательно)', parseCloseCommand('тату 20.07', NOW).ok === false);
ok('конс дольше 2ч: fail (максимум консультации)', parseCloseCommand('конс 20.07 10:00-13:00', NOW).ok === false);
ok('нет тега вообще: fail', parseCloseCommand('20.07 12:00-14:00', NOW).ok === false);
ok('нет даты: fail', parseCloseCommand('тату 12:00-14:00', NOW).ok === false);

console.log('\n▶ parseDeleteCommand (/удалить)');
{
  const r = parseDeleteCommand('конс 20.07 Олег', NOW);
  ok('конс с именем: ok', r.ok === true, JSON.stringify(r));
  if (r.ok) {
    eq('family', r.family, 'consultation');
    eq('date', r.date, '2026-07-20');
    eq('имя вычищено верно', r.name, 'Олег');
  }
}
{
  const r = parseDeleteCommand('тату 20.07', NOW);
  ok('тату без имени: ok, имя null', r.ok === true && r.name === null, JSON.stringify(r));
}
ok('нет тега вообще: fail', parseDeleteCommand('20.07', NOW).ok === false);
ok('нет даты: fail', parseDeleteCommand('тату', NOW).ok === false);

console.log('\n▶ getDepositAmount — из профиля мастера');
delete process.env.MASTER_PROFILE; delete process.env.PRICING_PROFILE;
ok('профиль по умолчанию (Аня) → 200', getDepositAmount() === '200');
process.env.MASTER_PROFILE = 'platon';
ok('профиль platon → 400', getDepositAmount() === '400');
delete process.env.MASTER_PROFILE;

console.log('\n▶ 4 тега слотов — подбор / распознавание / маркеры');
// tagsForRequest: боту клиенту можно предложить ТОЛЬКО ОКНО/ЧАТ —
// [ТАТУ]/[ПРИЁМ] это Дневник-сессии мастера, никогда не оффер клиенту.
ok('тату → только [ОКНО]', JSON.stringify(tagsForRequest('tattoo')) === JSON.stringify(['[ОКНО]']));
ok('консультация → только [КОНС] (Аня очно)', JSON.stringify(tagsForRequest('consultation')) === JSON.stringify(['[КОНС]']));
// tagOf: распознавание тега по названию события
eq('tagOf [ОКНО]', tagOf('[ОКНО] окно с 12'), '[ОКНО]');
eq('tagOf [ЧАТ]', tagOf(' [ЧАТ] вечер'), '[ЧАТ]');
eq('tagOf личное событие → null', tagOf('зубной'), null as any);
eq('tagOf [ПРИЁМ ОНЛАЙН... ≠ [ПРИЁМ]', tagOf('[ПРИЁМ ОНЛАЙН] старое'), null as any);
// подписи формата для клиента
eq('label чат', tagDisplayLabel('[ЧАТ]'), ' (по переписке)');
eq('label приём', tagDisplayLabel('[ПРИЁМ]'), ' (в студии)');
eq('label окно — пусто (не показываем клиенту служебный тег)', tagDisplayLabel('[ОКНО]'), '');
eq('label тату — пусто', tagDisplayLabel('[ТАТУ]'), '');
// formatSlotForDisplay: [ОКНО] не дописывает никакой пометки клиенту
const walkinSlot: AvailableSlot = { id: 'e1', summary: '[ОКНО] окно', start: '2026-07-17T12:00:00+03:00', end: '2026-07-17T14:00:00+03:00', tag: '[ОКНО]' };
ok('дисплей слота [ОКНО] не содержит (walk-in)', !formatSlotForDisplay(walkinSlot).includes('walk-in'));
// Язык слотов — по языку клиента (иврит не получает русский список)
const consSlot: AvailableSlot = { id: 'e2', summary: '[КОНС] конс', start: '2026-11-30T10:00:00+02:00', end: '2026-11-30T11:00:00+02:00', tag: '[КОНС]' };
eq('локаль: иврит по тексту', detectSlotLocale('סגור', 'ru'), 'he');
eq('локаль: кириллица по тексту', detectSlotLocale('привет', 'he'), 'ru');
eq('локаль: цифра → language_code he', detectSlotLocale('1', 'he'), 'he');
eq('локаль: по умолчанию ru', detectSlotLocale('1', null), 'ru');
ok('слот на иврите без кириллицы', !/[а-яё]/i.test(formatSlotForDisplay(consSlot, 'he')));
ok('слот на иврите с пометкой «בסטודיו»', formatSlotForDisplay(consSlot, 'he').includes('בסטודיו'));
eq('слот по умолчанию русский (как раньше)', formatSlotForDisplay(consSlot).endsWith('(в студии)'), true);
// Подбор окон под пожелание (реальный случай: чт/пт около 13-14, 3-4 декабря)
const mk = (id: string, start: string): AvailableSlot => ({ id, summary: '[КОНС] к', start, end: start, tag: '[КОНС]' });
const pool = [
  mk('mon10', '2026-11-30T10:00:00+02:00'),
  mk('thu13', '2026-12-03T13:00:00+02:00'),
  mk('thu18', '2026-12-03T18:00:00+02:00'),
  mk('fri14', '2026-12-04T14:00:00+02:00'),
];
eq('пожелание чт/пт 13-15', filterSlotsByPreference(pool, { weekdays: [4, 5], hour_from: 13, hour_to: 15 }).map((x) => x.id).join(','), 'thu13,fri14');
eq('пожелание по датам 3-4 декабря', filterSlotsByPreference(pool, { dates: ['2026-12-03', '2026-12-04'] }).map((x) => x.id).join(','), 'thu13,thu18,fri14');
eq('только часы', filterSlotsByPreference(pool, { hour_from: 9, hour_to: 11 }).map((x) => x.id).join(','), 'mon10');
eq('пустое пожелание → ничего', filterSlotsByPreference(pool, {}).length, 0);
eq('null → ничего', filterSlotsByPreference(pool, null).length, 0);
// busyMarkerForTag: маркер занятости по тегу (сами тексты маркеров — вне
// объёма переименования тегов, остаются как есть).
eq('бронь [ТАТУ] → ОЖИДАЕТ ПРЕДОПЛАТЫ', busyMarkerForTag('[ТАТУ]', 'tattoo'), 'ОЖИДАЕТ ПРЕДОПЛАТЫ');
eq('бронь [ОКНО] → ОЖИДАЕТ ПРЕДОПЛАТЫ', busyMarkerForTag('[ОКНО]', 'tattoo'), 'ОЖИДАЕТ ПРЕДОПЛАТЫ');
eq('бронь [ЧАТ] → КОНС ЧАТ', busyMarkerForTag('[ЧАТ]', 'consultation'), 'КОНС ЧАТ');
eq('бронь очного [ПРИЁМ] → КОНС ЗАПИСЬ', busyMarkerForTag('[ПРИЁМ]', 'consultation'), 'КОНС ЗАПИСЬ');

console.log('\n▶ diary sync — event id / summary / description / end time');
// diaryEventId: детерминированный, валидный для Google ([a-v0-9], 5+)
const id1 = diaryEventId('client-42-session-7');
const id2 = diaryEventId('client-42-session-7');
const id3 = diaryEventId('client-42-session-8');
ok('id детерминированный (тот же вход → тот же id)', id1 === id2);
ok('id разный для разных записей', id1 !== id3);
ok('id валиден для Google ([a-v0-9], 5+)', /^[a-v0-9]{5,}$/.test(id1));
// summary: тег в начале + ЗАНЯТО (чтобы не попасть в свободные слоты)
const sumT = buildDiaryEventSummary('tattoo', 'Мария', 'большая · старый клиент');
ok('summary тату начинается с [ТАТУ]', sumT.startsWith('[ТАТУ]'));
ok('summary содержит ЗАНЯТО', sumT.includes('ЗАНЯТО'));
ok('summary содержит имя и ярлык', sumT.includes('Мария') && sumT.includes('большая'));
const sumC = buildDiaryEventSummary('consultation', null, null);
ok('summary конс начинается с [ПРИЁМ]', sumC.startsWith('[ПРИЁМ]'));
ok('summary без имени/ярлыка не падает', sumC.includes('ЗАНЯТО'));
// description
const desc = buildDiaryEventDescription('Олег', 'новый клиент');
ok('описание помечено Дневником', desc.includes('Дневник'));
ok('описание содержит клиента и ярлык', desc.includes('Олег') && desc.includes('новый клиент'));
// computeEndNaive: wall-clock арифметика
eq('конец: 14:30 + 120 мин = 16:30', computeEndNaive('2026-07-08', '14:30', 120), '2026-07-08T16:30:00');
eq('конец: 23:30 + 60 мин = 00:30 след. дня', computeEndNaive('2026-07-08', '23:30', 60), '2026-07-09T00:30:00');

console.log('\n▶ isBotBooking — обратный поток в Дневник: бронь от бота vs своя из Дневника');
// Реальная бронь бота — любой тег, не только ЧАТ/ОКНО.
ok('тату-бронь бота (через /добавить + клиент) — бот', isBotBooking('[ТАТУ] ОЖИДАЕТ ПРЕДОПЛАТЫ — Мария, +972501234567'));
ok('приём-бронь бота очная — бот', isBotBooking('[ПРИЁМ] КОНС ЗАПИСЬ — Олег'));
ok('чат-приём бота — бот', isBotBooking('[ЧАТ] КОНС ЧАТ — Оля'));
ok('окно-бронь бота — бот', isBotBooking('[ОКНО] ОЖИДАЕТ ПРЕДОПЛАТЫ — Игорь'));
// Свои события из Дневника (маркер ЗАНЯТО) — не бронь бота, не дублируем обратно.
ok('тату из Дневника — не бронь бота', !isBotBooking(buildDiaryEventSummary('tattoo', 'Мария', 'большая')));
ok('конс из Дневника — не бронь бота', !isBotBooking(buildDiaryEventSummary('consultation', null, null)));
// Открытый пустой слот (ещё не бронь) и личные/чужие события — тоже нет.
ok('открытый пустой слот — не бронь', !isBotBooking('[ПРИЁМ]'));
ok('личное событие без тега — не бронь', !isBotBooking('Стоматолог 15:00'));
ok('пустая строка — не бронь', !isBotBooking(''));

console.log('\n▶ computeDayBlockInfo — политика мастера: длинное тату блокирует день, конса — только 2ч буфер после');
function fakeEvent(summary: string, startIso: string, endIso: string) {
  return { summary, start: { dateTime: startIso }, end: { dateTime: endIso } };
}
// Тату ≥4ч из Дневника — блокирует весь день.
{
  const items = [fakeEvent(buildDiaryEventSummary('tattoo', 'Мария', 'большая'), '2026-07-20T09:00:00+03:00', '2026-07-20T13:00:00+03:00')];
  ok('тату 4ч из Дневника блокирует свой день', computeDayBlockInfo(items).blockedDays.has('2026-07-20'));
}
// Тату <4ч — не блокирует день.
{
  const items = [fakeEvent(buildDiaryEventSummary('tattoo', 'Мария', 'маленькая'), '2026-07-21T09:00:00+03:00', '2026-07-21T12:30:00+03:00')];
  ok('тату 3.5ч из Дневника НЕ блокирует день', !computeDayBlockInfo(items).blockedDays.has('2026-07-21'));
}
// Конс из Дневника НЕ блокирует день целиком, вообще любой длительности.
{
  const items = [fakeEvent(buildDiaryEventSummary('consultation', 'Олег', null), '2026-07-22T10:00:00+03:00', '2026-07-22T12:00:00+03:00')];
  ok('конс 2ч из Дневника НЕ блокирует весь день', !computeDayBlockInfo(items).blockedDays.has('2026-07-22'));
}
// Конс создаёт 2ч буфер СРАЗУ ПОСЛЕ своего окончания.
{
  const items = [fakeEvent(buildDiaryEventSummary('consultation', 'Олег', null), '2026-07-22T10:00:00+03:00', '2026-07-22T12:00:00+03:00')];
  const { bufferIntervals } = computeDayBlockInfo(items);
  const startOfBuffer = new Date('2026-07-22T12:00:00+03:00').getTime();
  const insideBuffer = new Date('2026-07-22T13:30:00+03:00').getTime(); // конс закончилась в 12:00, буфер до 14:00
  const afterBuffer = new Date('2026-07-22T14:30:00+03:00').getTime();
  ok('слот сразу после консы (в буфере) заблокирован', bufferIntervals.some((iv) => insideBuffer >= iv.startMs && insideBuffer < iv.endMs));
  ok('слот ровно на конце консы (начало буфера) заблокирован', bufferIntervals.some((iv) => startOfBuffer >= iv.startMs && startOfBuffer < iv.endMs));
  ok('слот через 2.5ч после консы (вне буфера) НЕ заблокирован', !bufferIntervals.some((iv) => afterBuffer >= iv.startMs && afterBuffer < iv.endMs));
}
// Долгая БРОНЬ БОТА (не Дневник) — не влияет ни на день, ни на буфер.
{
  const items = [fakeEvent('[ТАТУ] ОЖИДАЕТ ПРЕДОПЛАТЫ — Игорь', '2026-07-24T09:00:00+03:00', '2026-07-24T15:00:00+03:00')];
  const info = computeDayBlockInfo(items);
  ok('долгая бронь бота (не Дневник) НЕ блокирует день', !info.blockedDays.has('2026-07-24'));
  ok('долгая бронь бота (не Дневник) не создаёт буфер', info.bufferIntervals.length === 0);
}
// Пустой открытый слот — ничего не блокирует.
{
  const items = [fakeEvent('[ТАТУ]', '2026-07-25T09:00:00+03:00', '2026-07-25T18:00:00+03:00')];
  const info = computeDayBlockInfo(items);
  ok('открытый пустой слот НЕ блокирует день', !info.blockedDays.has('2026-07-25'));
  ok('открытый пустой слот не создаёт буфер', info.bufferIntervals.length === 0);
}
// Два разных дня — блокируется только тот, где реально длинное тату.
{
  const items = [
    fakeEvent(buildDiaryEventSummary('tattoo', 'Мария', 'большая'), '2026-07-26T09:00:00+03:00', '2026-07-26T14:00:00+03:00'),
    fakeEvent(buildDiaryEventSummary('consultation', 'Олег', null), '2026-07-27T10:00:00+03:00', '2026-07-27T11:00:00+03:00'),
  ];
  const info = computeDayBlockInfo(items);
  ok('день с длинным тату заблокирован целиком', info.blockedDays.has('2026-07-26'));
  ok('день с консой не заблокирован целиком', !info.blockedDays.has('2026-07-27'));
  ok('у дня с консой есть только буфер, не весь день', info.bufferIntervals.length === 1);
}

console.log('\n▶ familyOfTag / tagsInFamily — группировка тегов для /закрой и /удалить');
eq('ТАТУ → tattoo', familyOfTag('[ТАТУ]'), 'tattoo');
eq('ОКНО → tattoo', familyOfTag('[ОКНО]'), 'tattoo');
eq('ПРИЁМ → consultation', familyOfTag('[ПРИЁМ]'), 'consultation');
eq('ЧАТ → consultation', familyOfTag('[ЧАТ]'), 'consultation');
ok('tagsInFamily(tattoo) содержит оба', tagsInFamily('tattoo').includes('[ТАТУ]') && tagsInFamily('tattoo').includes('[ОКНО]'));
ok('tagsInFamily(consultation) содержит оба', tagsInFamily('consultation').includes('[ПРИЁМ]') && tagsInFamily('consultation').includes('[ЧАТ]'));

console.log('\n▶ computeDayBlockInfo — блокировки мастера через /закрой (MASTER_CLOSED_MARKER)');
// /закрой конс — только указанное окно, только консультация (не весь день).
{
  const items = [fakeEvent(`[ПРИЁМ] ${MASTER_CLOSED_MARKER}`, '2026-07-28T10:00:00+03:00', '2026-07-28T12:00:00+03:00')];
  const info = computeDayBlockInfo(items);
  ok('закрытая конса НЕ блокирует день целиком', !info.blockedDays.has('2026-07-28'));
  const insideMs = new Date('2026-07-28T11:00:00+03:00').getTime();
  const outsideMs = new Date('2026-07-28T15:00:00+03:00').getTime();
  ok('окно закрытой консы перекрывает интервал внутри', info.blockedConsultationIntervals.some((iv) => insideMs >= iv.startMs && insideMs < iv.endMs));
  ok('время вне окна закрытой консы не задето', !info.blockedConsultationIntervals.some((iv) => outsideMs >= iv.startMs && outsideMs < iv.endMs));
}
// /закрой тату ≥4ч — весь день целиком, как длинная сессия из Дневника.
{
  const items = [fakeEvent(`[ТАТУ] ${MASTER_CLOSED_MARKER} — Мария`, '2026-07-29T09:00:00+03:00', '2026-07-29T14:00:00+03:00')];
  const info = computeDayBlockInfo(items);
  ok('закрытое тату ≥4ч блокирует весь день', info.blockedDays.has('2026-07-29'));
}
// /закрой тату <4ч — только это окно, только тату-семья.
{
  const items = [fakeEvent(`[ТАТУ] ${MASTER_CLOSED_MARKER}`, '2026-07-30T12:00:00+03:00', '2026-07-30T14:00:00+03:00')];
  const info = computeDayBlockInfo(items);
  ok('закрытое тату <4ч НЕ блокирует весь день', !info.blockedDays.has('2026-07-30'));
  const insideMs = new Date('2026-07-30T13:00:00+03:00').getTime();
  const outsideMs = new Date('2026-07-30T16:00:00+03:00').getTime();
  ok('окно закрытия перекрывает интервал внутри', info.blockedTattooIntervals.some((iv) => insideMs >= iv.startMs && insideMs < iv.endMs));
  ok('время вне окна закрытия не задето', !info.blockedTattooIntervals.some((iv) => outsideMs >= iv.startMs && outsideMs < iv.endMs));
}
// Закрытие бота — это тоже "бронь бота" для обратного потока в Дневник (не ЗАНЯТО).
ok('закрытие /закрой — isBotBooking true (без данных клиента, но от бота)', isBotBooking(`[ТАТУ] ${MASTER_CLOSED_MARKER}`));

console.log('\n▶ shouldSendWarmLeadReminder — тёплый лид молчит ≥N часов после цены');
ok('20ч ровно (граница) → true', shouldSendWarmLeadReminder(20, 20));
ok('19.9ч → false (ещё рано)', !shouldSendWarmLeadReminder(19.9, 20));
ok('50ч → true', shouldSendWarmLeadReminder(50, 20));

console.log('\n▶ pickWaitingListSlotType — только консультация');
eq('consultation_needed=yes → consultation', pickWaitingListSlotType('yes'), 'consultation');
eq('маршрут не выбран → null', pickWaitingListSlotType(null), null);
eq('мусорные значения → null, не падает', pickWaitingListSlotType('maybe'), null);

console.log('\n▶ pickVisionTelegramPhoto — средний размер для вижна, не самый большой');
eq(
  'без width (старый клиент) → как раньше, последний элемент',
  pickVisionTelegramPhoto([{ file_id: 'small' }, { file_id: 'medium' }, { file_id: 'big' }])?.file_id,
  'big'
);
eq(
  'с width → берёт первый размер >= целевой ширины, не самый большой',
  pickVisionTelegramPhoto([
    { file_id: 's', width: 90 },
    { file_id: 'm', width: 800 },
    { file_id: 'l', width: 1280 },
    { file_id: 'xl', width: 2560 },
  ])?.file_id,
  'l'
);
eq(
  'все размеры меньше целевой ширины → берёт самый большой из доступных',
  pickVisionTelegramPhoto([
    { file_id: 's', width: 90 },
    { file_id: 'm', width: 320 },
  ])?.file_id,
  'm'
);
eq('один размер → его и берёт', pickVisionTelegramPhoto([{ file_id: 'only' }])?.file_id, 'only');
eq('пустой массив → null', pickVisionTelegramPhoto([]), null);
eq('undefined → null (нет фото)', pickVisionTelegramPhoto(undefined), null);

console.log('\n▶ isProjectRecordClosed — какие строки клиента считаются активными (несколько проектов на telegram_id)');
ok('заблокированный лид закрыт', isProjectRecordClosed({ lead_status: 'blocked' }));
ok('явный отказ от записи закрыт', isProjectRecordClosed({ lead_status: 'estimated', wants_to_book: 'no' }));
ok(
  'ещё не решивший клиент (wants_to_book=null) активен',
  !isProjectRecordClosed({ lead_status: 'estimated', wants_to_book: null })
);
ok(
  'забронированный тату-проект активен',
  !isProjectRecordClosed({ lead_status: 'tattoo_booked_waiting_payment', wants_to_book: 'yes' })
);
ok('пустые поля (новая запись) не считаются закрытыми', !isProjectRecordClosed({}));

console.log('\n▶ resolveActiveProjects — выбор primary/secondary записи клиента');
eq(
  'единственная (заблокированная!) запись всё равно становится primary — иначе некому сработать guard-у blocked',
  resolveActiveProjects([{ id: 'r1', fields: { lead_status: 'blocked' } }]).primary?.id,
  'r1'
);
ok(
  'у заблокированной единственной записи нет secondary',
  resolveActiveProjects([{ id: 'r1', fields: { lead_status: 'blocked' } }]).secondary === null
);
eq(
  'единственная отказавшая запись тоже становится primary (не пропадает из вида)',
  resolveActiveProjects([{ id: 'r1', fields: { lead_status: 'estimated', wants_to_book: 'no' } }]).primary
    ?.id,
  'r1'
);
eq(
  'две активные записи — первая (свежая) primary, вторая secondary',
  resolveActiveProjects([
    { id: 'new', fields: { lead_status: 'tattoo_booked_waiting_payment' } },
    { id: 'old', fields: { lead_status: 'diagnosing' } },
  ]).secondary?.id,
  'old'
);
eq(
  'закрытая вторая запись не считается secondary',
  resolveActiveProjects([
    { id: 'new', fields: { lead_status: 'tattoo_booked_waiting_payment' } },
    { id: 'old', fields: { lead_status: 'estimated', wants_to_book: 'no' } },
  ]).secondary,
  null
);
eq('пустой список → и primary, и secondary null', resolveActiveProjects([]).primary, null);


console.log('\n▶ Команды мастера /ссылка и /клиенты');
eq('период: пусто → все', parseClientsPeriod(''), null);
eq('период: все', parseClientsPeriod('все'), null);
eq('период: 7д', parseClientsPeriod('7д'), 7);
eq('период: 14 дней', parseClientsPeriod('14 дней'), 14);
eq('период: неделя', parseClientsPeriod('неделя'), 7);
eq('период: месяц', parseClientsPeriod('месяц'), 30);
eq('период: мусор → undefined', parseClientsPeriod('когда-нибудь'), undefined);
const linkLine = formatClientLinkLine({ name: 'Мария <b>', username: 'masha', telegram_id: 123456789.0 });
ok('ссылка: tg://user?id целым без «,0»', linkLine.includes('tg://user?id=123456789"'));
ok('ссылка: t.me/username', linkLine.includes('https://t.me/masha'));
ok('имя экранировано', linkLine.includes('Мария &lt;b&gt;'));
ok('нет telegram_id → пометка', formatClientLinkLine({ name: 'X' }).includes('нет telegram_id'));
const list = formatClientsList(
  [
    { fields: { name: 'А', telegram_id: 1000001 } },
    { fields: { name: 'А (2-й проект)', telegram_id: 1000001 } },
    { fields: { name: 'Б', telegram_id: 1000002 } },
  ],
  7
);
ok('список: дубль telegram_id схлопнут', list.includes('(2):') && !list.includes('2-й проект'));
ok('список: пустой', formatClientsList([], null).includes('никого'));
ok(
  'список: длинный режется до лимита',
  formatClientsList(Array.from({ length: 60 }, (_, i) => ({ fields: { name: `К${i}`, username: 'u'.repeat(20), telegram_id: 2000000 + i } })), null).length < 4096
);


// ================= Зацикливание «что хочешь набить?» (диалог he_coverup, 30.11) =================
console.log('\n▶ «хочу запись» и «не знаю» не зацикливают бота');
{
  for (const t of ['כן רוצה תור', 'רוצה תור', 'хочу запись', 'хочу записаться', 'I want an appointment', 'אשמח לקבוע פגישה']) {
    ok(`просьба о записи: «${t}»`, wantsToBookText(t));
  }
  for (const t of ['איך לקבוע תור?', 'как записаться?', 'מאיפה אתה', 'hello', '']) {
    ok(`не просьба о записи: «${t}»`, !wantsToBookText(t));
  }
  for (const t of ['לא יודעת', 'לא יודע', 'עדיין לא יודעת', 'אין לי מושג', 'не знаю', 'пока не знаю', "I don't know", 'not sure']) {
    ok(`«не знаю»: «${t}»`, isIdeaUnsureText(t));
  }
  for (const t of ['לא יודעת אם לעשות פרח או ירח', 'не знаю, может цветок на плечо', 'פרח']) {
    ok(`не «не знаю»: «${t}»`, !isIdeaUnsureText(t));
  }
  const fresh = { idea: null, size: null, placement: null, consultation_needed: null,
    price_quoted: null, price_shown: null, value_shown: null, wants_to_book: null, phone: null, client_name: null } as Partial<ClientCard>;
  // 1) «מאיפה אתה» — не out_of_scope, остаёмся на ask_idea
  eq('вопрос «откуда ты» (не out_of_scope) → ask_idea', step(fresh, { last_inka_step: 'ask_idea' }), 'ask_idea');
  // 2) «כן רוצה תור» до идеи → бронь консультации, а не ask_idea
  eq('«хочу запись» без идеи → ask_phone (консультация)',
    step(fresh, { client_wants_consultation: true, last_inka_step: 'ask_idea' }), 'ask_phone');
  // «хочу запись»: даты сразу, телефон/имя после выбора окна
  eq('«хочу запись» + окна есть → show_consultation_slots (даты первыми)',
    step({ ...fresh, slot_options: ['ev1', 'ev2'] }, { client_wants_consultation: true, client_asks_for_slots: true, last_inka_step: 'ask_idea' }),
    'show_consultation_slots');
  // 3) «לא יודעת» → помощь сузить, не тот же вопрос
  eq('«не знаю» после ask_idea → ask_idea_help',
    step(fresh, { client_idea_unsure: true, last_inka_step: 'ask_idea' }), 'ask_idea_help');
  // 4) не знает и после помощи → идём дальше, не третий раз про идею
  eq('«не знаю» и после ask_idea_help → ask_placement (не по кругу)',
    step(fresh, { client_idea_unsure: true, last_inka_step: 'ask_idea_help' }), 'ask_placement');
  // 5) названная идея после помощи → обычный ход
  eq('идея названа → не ask_idea_help',
    step({ ...fresh, idea: 'цветок' }, { last_inka_step: 'ask_idea_help' }), 'ask_placement');
  // 6) клиент уже записан → ask_idea_help не вмешивается в пост-бронь
  eq('консультация назначена, «не знаю» → не ask_idea_help',
    step({ ...fresh, lead_status: 'consultation_booked', phone: '05011', client_name: 'Дана' },
      { client_idea_unsure: true, last_inka_step: 'ask_idea' }), 'booked_followup_chat');
}

// ================= ИТОГ =================
console.log(`\n${'='.repeat(40)}`);
console.log(`ИТОГО: ${passed} passed, ${failed} failed`);
console.log('='.repeat(40));
process.exit(failed > 0 ? 1 : 0);
