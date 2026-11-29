// ============================================================
// INKA-BOT — Calendar
//
// ЧЕТЫРЕ тега, ДВА разных источника — это разделение важно понимать
// перед тем, как трогать этот файл:
//   [ТАТУ] / [ПРИЁМ] — ставит МАСТЕР ВРУЧНУЮ или через синк Дневника
//     (см. buildDiaryEventSummary). Это её реальные, уже согласованные
//     сессии с конкретным клиентом — маркер "ЗАНЯТО" сразу, бот НИКОГДА
//     не предлагает эти слоты по чату, они только для его собственной
//     ориентации в расписании (getSchedule, /расписание, day-block).
//   [ОКНО] / [ЧАТ] — единственные теги, которые бот вообще может
//     ПРЕДЛОЖИТЬ клиенту в чате (см. tagsForRequest). Мастер создаёт их
//     пустыми заранее (через /добавить) как открытый пул для новых
//     клиентов; после брони событие остаётся тем же тегом с маркером
//     занятости — это конкретная бронь, не Дневник-сессия. Названия
//     тегов подобраны удобными для голосового ввода (см. SlotTag ниже);
//     старые WALKIN/ONLINE/КОНС/ВИДЕО остаются синонимами в командах бота
//     (lib/addSlotParser.ts), но не в самих тегах календаря. [ЧАТ] — вторая
//     версия тега [ВИДЕО] (2026-08-10): тег назывался "видео" и вводил
//     клиентов в заблуждение, будто это видеозвонок/съёмка — на деле это
//     консультация в переписке. "ВИДЕО" осталась только как распознаваемое
//     слово при вводе команды, реальный тег в календаре теперь [ЧАТ].
//     СУЩЕСТВУЮЩИЕ события с тегом [ВИДЕО] в календаре бот больше не
//     узнает — их нужно переименовать вручную (заменить "[ВИДЕО]" на
//     "[ЧАТ]" в названии события), иначе такой слот выпадает из подбора.
// Иными словами: ТАТУ/ПРИЁМ = "я лично веду этого клиента", ОКНО/ЧАТ
// = "бот сам приводит нового клиента". Бот НЕ генерирует и не вычисляет
// время сам — только ищет уже созданные события без маркера занятости
// (getAvailableSlots) и при выборе клиентом переименовывает их же,
// добавляя маркер (bookSlot).
//
// Аутентификация: JWT service account, прямой REST-вызов (без пакета
// googleapis — легче и предсказуемее в серверless-среде Vercel).
// ============================================================

import { createHash } from 'crypto';
import { getMasterProfile } from './masters';

// Свой календарь для каждого деплоя — см. MASTER_TELEGRAM_ID в pages/api/*.ts
// и MASTER_NAME в lib/admin.ts про аналогичные параметры. По умолчанию —
// текущий деплой (Аня).
// Запасной календарь — Анин (старый деплой). Для любого другого профиля
// без GOOGLE_CALENDAR_ID запасного нет: иначе клиенты другого мастера
// бронировались бы в Анином календаре (та же логика, что у
// lib/masterTelegramId.ts).
const LEGACY_ANYA_CALENDAR_ID =
  '5e40406c76b8c676638fea6ef53cd3207a2ec754c6d0c5113d04a1a52d5c820d@group.calendar.google.com';

export function resolveCalendarId(raw: string | undefined, profileId: string): string {
  const v = (raw ?? '').trim();
  if (v) return v;
  if (profileId === 'anya') return LEGACY_ANYA_CALENDAR_ID;
  console.error(`GOOGLE_CALENDAR_ID не задан для профиля "${profileId}" — календарь недоступен`);
  return 'missing-calendar-id';
}

const CALENDAR_ID = resolveCalendarId(process.env.GOOGLE_CALENDAR_ID, getMasterProfile().id);

const SLOT_TAG = {
  consultation: '[ПРИЁМ]',
  tattoo: '[ТАТУ]',
} as const;

export type SlotType = keyof typeof SLOT_TAG; // 'consultation' | 'tattoo'

// ЧЕТЫРЕ вида тегов в календаре мастера — см. разбор источников в шапке
// файла. [ТАТУ]/[ПРИЁМ] сюда входят как тип для Дневник-событий (день-блок,
// /расписание, /закрой по семье), но НЕ как то, что бот предлагает клиенту.
// Названия тегов подобраны так, чтобы быть удобными для голосового ввода
// (по просьбе Ани — старые WALKIN/ONLINE плохо распознаются диктовкой на
// русском); старые слова остаются синонимами при вводе команд, см.
// lib/addSlotParser.ts. Старых событий с прежними тегами в календаре нет,
// обратная совместимость по чтению не нужна.
// [КАМПЕЙН] — пятый тег, отдельный пул для рекрутинг/рекламных кампаний
// (см. lib/campaigns.ts, lib/campaignFlow.ts). Как ОКНО/ЧАТ — мастер
// создаёт его пустым через /добавить, бот сам предлагает и бронирует.
// В отличие от ОКНО/ЧАТ у него нет "сестринского" Дневник-тега — кампания
// не синхронизируется с Дневником, это полностью отдельный пул, который
// не пересекается с обычными клиентскими слотами ни по тегу, ни по смыслу.
export type SlotTag = '[ТАТУ]' | '[ПРИЁМ]' | '[ЧАТ]' | '[КОНС]' | '[ОКНО]' | '[КАМПЕЙН]';
const ALL_TAGS: SlotTag[] = ['[ТАТУ]', '[ПРИЁМ]', '[ЧАТ]', '[КОНС]', '[ОКНО]', '[КАМПЕЙН]'];

// Тег открытого слота консультации у текущего мастера: [ЧАТ] — по переписке,
// [КОНС] — очная консультация (profile.consultationMode).
export function consultationSlotTag(): '[ЧАТ]' | '[КОНС]' {
  return getMasterProfile().consultationMode === 'in_person' ? '[КОНС]' : '[ЧАТ]';
}

// Тип запроса на бронирование клиентом — шире SlotType (который привязан
// к Дневник-тегам ТАТУ/ПРИЁМ): кампания не ведёт Дневник-сессии, поэтому
// у неё нет своего SlotType, но она всё равно должна уметь запросить
// свободные слоты и забронировать один — через тот же getAvailableSlots/
// bookSlot, просто с другим тегом.
export type BookingType = SlotType | 'campaign';

// Какой тег бот вообще может предложить клиенту. Единственный — ОКНО
// для тату, ЧАТ для консультации, КАМПЕЙН для кампейн-лидов;
// [ТАТУ]/[ПРИЁМ] сюда не попадают никогда (это Дневник-сессии, см.
// шапку файла). Раньше был доп. параметр smallTattoo, разделявший
// маленькое/большое тату на два разных тега — Аня решила, что это одно
// и то же по смыслу (любая прямая тату-бронь через бота — это ОКНО,
// независимо от размера); какие заявки вообще доходят до прямой брони,
// уже отфильтровано выше по цепочке, в Extractor-е (direct_tattoo_allowed).
export function tagsForRequest(type: BookingType): SlotTag[] {
  if (type === 'tattoo') return ['[ОКНО]'];
  if (type === 'campaign') return ['[КАМПЕЙН]'];
  return [consultationSlotTag()];
}

// Тег события по началу названия (или null — личное событие без тега).
export function tagOf(summary: string): SlotTag | null {
  const s = (summary ?? '').trim();
  return ALL_TAGS.find((t) => s.startsWith(t)) ?? null;
}

// Пометка формата для показа клиенту рядом с датой/временем. [ТАТУ] —
// без пометки (обычная запись, как раньше).
export function tagDisplayLabel(tag: SlotTag | null): string {
  switch (tag) {
    case '[ЧАТ]':
      return ' (по переписке)';
    case '[КОНС]':
      return ' (в студии)';
    case '[ПРИЁМ]':
      return ' (в студии)';
    case '[ОКНО]':
      return '';
    case '[КАМПЕЙН]':
      return '';
    default:
      return '';
  }
}

// Маркер занятости при брони — зависит от ТЕГА слота, а не только от
// маршрута: чат-конса помечается как раньше ("КОНС ЧАТ"), очная —
// новым маркером "КОНС ЗАПИСЬ", тату и walk-in ждут предоплату,
// кампейн — отдельным маркером (нет предоплаты, нет "чат/очно").
export function busyMarkerForTag(tag: SlotTag | null, type: BookingType): string {
  if (type === 'tattoo') return 'ОЖИДАЕТ ПРЕДОПЛАТЫ';
  if (type === 'campaign') return 'КАМПЕЙН ЗАПИСЬ';
  return tag === '[ПРИЁМ]' || tag === '[КОНС]' ? 'КОНС ЗАПИСЬ' : 'КОНС ЧАТ';
}

// Маркер для блокировок, которые мастер ставит САМА через бот-команду
// /закрой (см. lib/admin.ts) — быстро закрыть день/окно, не открывая
// Дневник прямо сейчас. У такой записи нет реального клиента за ней —
// это просто "сюда пока не бронировать", в отличие от "ЗАНЯТО" (реальная
// запись из Дневника с клиентом) и маркеров брони бота (реальный клиент).
export const MASTER_CLOSED_MARKER = 'ЗАКРЫТО МАСТЕРОМ';

// Маркеры занятости — если они уже есть в названии события, слот
// считается занятым и не попадает в свободные.
const BUSY_MARKERS = ['ОЖИДАЕТ ПРЕДОПЛАТЫ', 'КОНС ЧАТ', 'КОНС ЗАПИСЬ', 'КАМПЕЙН ЗАПИСЬ', 'ЗАНЯТО', MASTER_CLOSED_MARKER];

// Маркер "ЗАНЯТО" — особый: им помечаются ТОЛЬКО события из Дневника
// (buildDiaryEventSummary), а не брони, которые оформил сам бот. Разница
// важна для обратного потока в Дневник (bot-bookings): бронь, которую
// сделал бот — независимо от тега [ТАТУ]/[ПРИЁМ]/[ЧАТ]/[ОКНО] — это
// то, чего у мастера ещё нет в Дневнике и стоит показать. А её же
// собственные события из Дневника показывать ей обратно не нужно.
// Блокировки /закрой (MASTER_CLOSED_MARKER) — это тоже действие бота
// (не Дневника), поэтому isBotBooking для них тоже true — Дневник должен
// их увидеть, просто с пометкой "без данных клиента" (см. bot-bookings.ts).
export function isBotBooking(summary: string): boolean {
  const s = summary ?? '';
  if (!tagOf(s)) return false;
  if (!BUSY_MARKERS.some((m) => s.includes(m))) return false;
  return !s.includes('ЗАНЯТО');
}

// Семья тега — для /закрой и /удалить: закрывая "тату" мастер имеет в
// виду и обычную запись, и открытое окно; закрывая "консультацию" — и
// очную, и чат; закрывая "кампейн" — только сам [КАМПЕЙН] (своего
// Дневник-тега у него нет). Совпадает с тем, как tagsForRequest
// группирует теги под один клиентский запрос.
export type SlotFamily = 'tattoo' | 'consultation' | 'campaign';
export function familyOfTag(tag: SlotTag): SlotFamily {
  if (tag === '[ТАТУ]' || tag === '[ОКНО]') return 'tattoo';
  if (tag === '[КАМПЕЙН]') return 'campaign';
  return 'consultation';
}
export function tagsInFamily(family: SlotFamily): SlotTag[] {
  if (family === 'tattoo') return ['[ТАТУ]', '[ОКНО]'];
  if (family === 'campaign') return ['[КАМПЕЙН]'];
  return ['[ПРИЁМ]', '[ЧАТ]', '[КОНС]'];
}

export interface AvailableSlot {
  id: string; // Google Calendar event id — это и есть slot id для ClientCard.slot_options
  summary: string; // полное название события, как есть в календаре
  start: string; // ISO datetime
  end: string; // ISO datetime
  tag: SlotTag; // какой из четырёх тегов у этого слота
}

// Превращает ISO datetime слота в человекочитаемую русскую строку для
// показа клиенту (например "вторник, 2 июля, 15:00"). Таймзона Israel,
// т.к. мастер и большинство клиентов в Хайфе/Израиле. Используется
// ТОЛЬКО для отображения — bookSlot() и матчинг "первый/второй" в
// Extractor-е продолжают работать с чистым event.id, не с этой строкой.
export type SlotLocale = 'ru' | 'he' | 'en';

// Язык показа слотов — по языку клиента: иврит/кириллица по тексту
// последнего сообщения, иначе по language_code Telegram, иначе русский
// (как раньше). Реальный баг (клиент на иврите): список окон приходил
// русскими строками, и бот отвечал на русском целиком.
export function detectSlotLocale(clientText: string | null | undefined, telegramLanguageCode?: string | null): SlotLocale {
  const t = clientText ?? '';
  if (/[\u0590-\u05FF]/.test(t)) return 'he';
  if (/[а-яё]/i.test(t)) return 'ru';
  const code = (telegramLanguageCode ?? '').toLowerCase();
  if (code.startsWith('he') || code === 'iw') return 'he';
  if (code.startsWith('en')) return 'en';
  return 'ru';
}

const TAG_LABELS: Record<SlotLocale, { chat: string; studio: string }> = {
  ru: { chat: ' (по переписке)', studio: ' (в студии)' },
  he: { chat: ' (בצ\'אט)', studio: ' (בסטודיו)' },
  en: { chat: ' (by chat)', studio: ' (in the studio)' },
};

function tagLabelFor(tag: SlotTag | null, locale: SlotLocale): string {
  if (locale === 'ru') return tagDisplayLabel(tag);
  const base = tagDisplayLabel(tag);
  if (base === ' (по переписке)') return TAG_LABELS[locale].chat;
  if (base === ' (в студии)') return TAG_LABELS[locale].studio;
  return base;
}

export function formatSlotForDisplay(slot: AvailableSlot, locale: SlotLocale = 'ru'): string {
  const date = new Date(slot.start);
  const intl = locale === 'he' ? 'he-IL' : locale === 'en' ? 'en-GB' : 'ru-RU';
  const dayName = date.toLocaleDateString(intl, {
    weekday: 'long',
    timeZone: 'Asia/Jerusalem',
  });
  const dayMonth = date.toLocaleDateString(intl, {
    day: 'numeric',
    month: 'long',
    timeZone: 'Asia/Jerusalem',
  });
  const time = date.toLocaleTimeString(intl, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Jerusalem',
  });
  // Пометка формата ("(по переписке)"/"(в студии)"/"(walk-in)") — чтобы
  // клиент понимал, что выбирает, когда в одном списке разные виды слотов.
  return `${dayName}, ${dayMonth}, ${time}${tagLabelFor(slot.tag ?? null, locale)}`;
}

// ----------------------------------------------------------
// АУТЕНТИФИКАЦИЯ — JWT service account, получаем access_token
// ----------------------------------------------------------

let cachedToken: { token: string; expiresAt: number } | null = null;

// Нормализует приватный ключ из env var — ПУЛЕНЕПРОБИВАЕМАЯ версия.
// Вместо попытки "почистить" разные варианты повреждения — извлекает
// чистый base64-контент из любого формата (с \n, без \n, с кавычками,
// с пробелами, с Windows-переводами строк) и пересобирает валидный
// PEM с нуля. Работает при ЛЮБОМ способе хранения ключа в Vercel.
function normalizePrivateKey(raw: string): string {
  let key = raw.trim();

  // Убрать обёрточные кавычки, если есть.
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1);
  }

  // Убрать все варианты переводов строк и escape-последовательностей,
  // чтобы получить одну сплошную строку.
  key = key.replace(/\\r\\n/g, ' ').replace(/\\n/g, ' ').replace(/\r\n/g, ' ').replace(/\n/g, ' ');

  // Извлечь чистый base64-контент между BEGIN и END маркерами.
  const match = key.match(
    /-----BEGIN (?:RSA )?PRIVATE KEY-----\s*(.+?)\s*-----END (?:RSA )?PRIVATE KEY-----/
  );

  if (!match || !match[1]) {
    // Если не нашли маркеры — вернуть как есть, пусть ошибка будет
    // информативной (вместо молчаливого повреждения).
    console.error('normalizePrivateKey: could not find PEM markers in key');
    return raw;
  }

  // Убрать все пробелы из base64 — получаем чистый контент.
  const base64Content = match[1].replace(/\s+/g, '');

  // Пересобрать валидный PEM: разбить base64 на строки по 64 символа
  // (стандарт PEM) и обернуть маркерами.
  const lines: string[] = [];
  for (let i = 0; i < base64Content.length; i += 64) {
    lines.push(base64Content.substring(i, i + 64));
  }

  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
}

// Извлекает email и private key сервисного аккаунта из env vars.
// ПРИОРИТЕТ: GOOGLE_SERVICE_ACCOUNT_JSON (весь JSON-файл целиком —
// самый надёжный путь, т.к. JSON.parse корректно обрабатывает \n
// внутри строки и ничего не теряется при копировании в Vercel).
// FALLBACK: отдельные GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY
// (может ломаться из-за искажения переносов строк Vercel-ом).
function getServiceAccountCredentials(): { email: string; privateKey: string } {
  const jsonRaw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

  if (jsonRaw) {
    try {
      const parsed = JSON.parse(jsonRaw);
      const email = parsed.client_email;
      const privateKey = parsed.private_key;
      if (!email || !privateKey) {
        throw new Error('JSON parsed but client_email or private_key missing');
      }
      console.log('Service account loaded from GOOGLE_SERVICE_ACCOUNT_JSON:', {
        email,
        keyLength: privateKey.length,
        keyStart: privateKey.substring(0, 27),
      });
      return { email, privateKey };
    } catch (err) {
      console.error('Failed to parse GOOGLE_SERVICE_ACCOUNT_JSON:', err);
      // Не падаем — попробуем fallback ниже.
    }
  }

  // Fallback: отдельные env vars.
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const rawKey = process.env.GOOGLE_PRIVATE_KEY;

  if (!email || !rawKey) {
    throw new Error(
      'Google credentials not found. Set GOOGLE_SERVICE_ACCOUNT_JSON (recommended) ' +
      'or GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY.'
    );
  }

  const privateKey = normalizePrivateKey(rawKey);

  console.log('GOOGLE_PRIVATE_KEY diagnostics (fallback):', {
    rawLength: rawKey.length,
    normalizedLength: privateKey.length,
    startsWithHeader: privateKey.startsWith('-----BEGIN PRIVATE KEY-----'),
    endsWithFooter: privateKey.trim().endsWith('-----END PRIVATE KEY-----'),
    lineCount: privateKey.split('\n').length,
  });

  return { email, privateKey };
}

async function getAccessToken(): Promise<string> {
  // Кэшируем токен на время жизни serverless-инстанса — Google токены
  // живут 1 час, нет смысла запрашивать новый на каждый вызов.
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token;
  }

  const { email, privateKey } = getServiceAccountCredentials();

  const jwt = await buildSignedJwt(email, privateKey);

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Google OAuth token request failed: ${response.status} ${errText}`);
  }

  const data = await response.json();
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
  return cachedToken.token;
}

// Строит и подписывает JWT для service account (RS256), используя
// встроенный Node.js crypto — без внешних библиотек.
async function buildSignedJwt(email: string, privateKey: string): Promise<string> {
  const crypto = await import('crypto');

  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const claimSet = {
    iss: email,
    scope: 'https://www.googleapis.com/auth/calendar',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  const base64url = (input: string) =>
    Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const encodedHeader = base64url(JSON.stringify(header));
  const encodedClaimSet = base64url(JSON.stringify(claimSet));
  const signingInput = `${encodedHeader}.${encodedClaimSet}`;

  const signature = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .sign(privateKey, 'base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  return `${signingInput}.${signature}`;
}

// ----------------------------------------------------------
// ПОИСК СВОБОДНЫХ СЛОТОВ
// ----------------------------------------------------------

// Политика мастера — правила отдыха/блокировки поверх уже существующих
// открытых слотов. Источники: свои записи из Дневника ("ЗАНЯТО") и её
// собственные блокировки через бот-команду /закрой (MASTER_CLOSED_MARKER,
// см. lib/admin.ts) — оба считаются одинаково для длительности-зависимых
// правил, дальше расходятся:
//   1. Длинная тату-сессия (≥4ч, из Дневника ИЛИ через /закрой) "съедает"
//      весь день целиком, для ЛЮБОГО типа — после такой работы мастеру
//      нужен полный отдых.
//   2. Консультация из Дневника НЕ блокирует весь день — только
//      2-часовой буфer сразу после её окончания.
//   3. /закрой консультация — "весь день" для консультации не бывает
//      (максимум встречи — 2ч, см. MAX_CONSULTATION_HOURS), поэтому
//      блокирует ТОЛЬКО указанное окно, только консультации (ПРИЁМ+ЧАТ).
//   4. /закрой тату короче 4ч — блокирует ТОЛЬКО это окно времени, ТОЛЬКО
//      для тату-семьи (ТАТУ+ОКНО).
export const TATTOO_DAY_BLOCK_HOURS = 4;
const CONSULTATION_BUFFER_HOURS = 2;
// Реальный потолок длительности консультации — используется и парсером
// /закрой (не дать закрыть "консультацию" на 5 часов — это не консультация),
// и порогом ОКНО (см. lib/telegram.ts): маленькая работа = короче этого.
export const MAX_CONSULTATION_HOURS = 2;
// Минимальный запас перед ОКНО/ЧАТ-бронью — бот не предлагает клиенту
// слот этих тегов, если до его начала осталось меньше суток (не хочет
// просыпаться утром с неожиданной консультацией/walk-in на сегодня).
export const LEAD_TIME_HOURS = 24;

export function jerusalemDayKey(iso: string): string {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
}

export interface DayBlockInfo {
  blockedDays: Set<string>; // дни, целиком заблокированные (любой тип) длинной тату-сессией
  bufferIntervals: Array<{ startMs: number; endMs: number }>; // 2ч после консультаций из Дневника
  blockedConsultationIntervals: Array<{ startMs: number; endMs: number }>; // /закрой конс — только это окно, только ПРИЁМ+ЧАТ
  blockedTattooIntervals: Array<{ startMs: number; endMs: number }>; // /закрой тату <4ч — только это окно, только ТАТУ+ОКНО
}

function overlapsInterval(startMs: number, endMs: number, intervals: Array<{ startMs: number; endMs: number }>): boolean {
  return intervals.some((iv) => startMs < iv.endMs && endMs > iv.startMs);
}

// Разбирает события с маркером "ЗАНЯТО" (свои записи из Дневника) и
// MASTER_CLOSED_MARKER (блокировки через /закрой) на правила выше.
export function computeDayBlockInfo(items: any[]): DayBlockInfo {
  const blockedDays = new Set<string>();
  const bufferIntervals: Array<{ startMs: number; endMs: number }> = [];
  const blockedConsultationIntervals: Array<{ startMs: number; endMs: number }> = [];
  const blockedTattooIntervals: Array<{ startMs: number; endMs: number }> = [];

  for (const event of items) {
    const summary: string = event.summary ?? '';
    const isDiary = summary.includes('ЗАНЯТО');
    const isMasterClose = summary.includes(MASTER_CLOSED_MARKER);
    if (!isDiary && !isMasterClose) continue;

    const eventTag = tagOf(summary);
    if (!eventTag) continue;
    const family = familyOfTag(eventTag);

    const startIso: string | undefined = event.start?.dateTime;
    const endIso: string | undefined = event.end?.dateTime;
    if (!startIso || !endIso) continue;
    const startMs = new Date(startIso).getTime();
    const endMs = new Date(endIso).getTime();
    const hours = (endMs - startMs) / 3_600_000;

    if (family === 'tattoo') {
      if (hours >= TATTOO_DAY_BLOCK_HOURS) {
        blockedDays.add(jerusalemDayKey(startIso));
      } else if (isMasterClose) {
        blockedTattooIntervals.push({ startMs, endMs });
      }
    } else if (family === 'consultation') {
      if (isDiary) {
        bufferIntervals.push({ startMs: endMs, endMs: endMs + CONSULTATION_BUFFER_HOURS * 3_600_000 });
      } else if (isMasterClose) {
        blockedConsultationIntervals.push({ startMs, endMs });
      }
    }
  }

  return { blockedDays, bufferIntervals, blockedConsultationIntervals, blockedTattooIntervals };
}

export async function getAvailableSlots(
  type: BookingType,
  maxResults = 3,
  excludeIds?: string[] | null
): Promise<AvailableSlot[]> {
  const token = await getAccessToken();
  const wantedTags = tagsForRequest(type);

  // НЕ используем q= — полнотекстовый поиск Google Calendar API
  // ненадёжно работает с квадратными скобками [ТАТУ]/[ПРИЁМ] (это
  // спецсимволы для их поискового движка). Берём ВСЕ будущие события
  // и фильтруем по точному совпадению тега кодом — надёжнее.
  const params = new URLSearchParams({
    timeMin: new Date().toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '100', // с запасом, точная фильтрация — ниже кодом
  });

  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events?${params.toString()}`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Calendar events.list failed: ${response.status} ${errText}`);
  }

  const data = await response.json();
  const items: any[] = data.items ?? [];

  // Диагностика: логируем структуру ответа календаря (тег/время/занятость),
  // чтобы видеть в Vercel Logs причину несовпадений при отладке. НЕ логируем
  // полный summary — у забронированных слотов туда дописаны имя и телефон
  // клиента (см. bookSlot), а это письменный лог, не место для персональных
  // данных.
  console.log(
    'Calendar events.list raw tags:',
    items.map((e) => ({
      tag: tagOf(e.summary ?? ''),
      start: e.start?.dateTime ?? e.start?.date,
      busy: BUSY_MARKERS.some((m) => (e.summary ?? '').includes(m)),
    }))
  );

  const { blockedDays, bufferIntervals, blockedConsultationIntervals, blockedTattooIntervals } = computeDayBlockInfo(items);
  const leadTimeMs = Date.now() + LEAD_TIME_HOURS * 3_600_000;

  const freeSlots: AvailableSlot[] = items
    .filter((event) => {
      const summary: string = event.summary ?? '';
      const eventTag = tagOf(summary);
      const isBusy = BUSY_MARKERS.some((marker) => summary.includes(marker));
      if (eventTag === null || !wantedTags.includes(eventTag) || isBusy) return false;

      const startIso: string | undefined = event.start?.dateTime;
      const endIso: string | undefined = event.end?.dateTime;
      if (startIso) {
        const startMs = new Date(startIso).getTime();
        const endMs = endIso ? new Date(endIso).getTime() : startMs;
        if (blockedDays.has(jerusalemDayKey(startIso))) return false;
        if (overlapsInterval(startMs, endMs, bufferIntervals)) return false;

        const family = familyOfTag(eventTag);
        if (family === 'consultation' && overlapsInterval(startMs, endMs, blockedConsultationIntervals)) return false;
        if (family === 'tattoo' && overlapsInterval(startMs, endMs, blockedTattooIntervals)) return false;

        // Лаг 24ч — для всех клиент-бронируемых тегов (см. LEAD_TIME_HOURS).
        if (
          (eventTag === '[ОКНО]' || eventTag === '[ЧАТ]' || eventTag === '[КОНС]' || eventTag === '[КАМПЕЙН]') &&
          startMs < leadTimeMs
        ) {
          return false;
        }
      }
      return true;
    })
    .map((event) => ({
      id: event.id,
      summary: event.summary,
      start: event.start?.dateTime ?? event.start?.date,
      end: event.end?.dateTime ?? event.end?.date,
      tag: tagOf(event.summary ?? '') as SlotTag,
    }))
    // excludeIds — слоты, которые этому конкретному клиенту уже показывали
    // и он от них отказался (см. waiting-list-check.ts / telegram.ts). Это
    // открытый пул, общий для всех клиентов — отказ одного не убирает слот
    // из календаря для других, поэтому фильтрация именно здесь, на уровне
    // конкретного запроса, а не в самом календаре.
    .filter((slot) => !excludeIds || !excludeIds.includes(slot.id))
    .slice(0, maxResults);

  return freeSlots;
}

// ----------------------------------------------------------
// БРОНИРОВАНИЕ — переименовать событие, помечая его занятым
// ----------------------------------------------------------

export interface BookSlotResult {
  success: boolean;
  newSummary?: string;
  error?: string;
}

export async function bookSlot(
  eventId: string,
  type: BookingType,
  clientLabel: string, // имя клиента или username
  clientPhone?: string | null // телефон, если уже известен — чтобы Аня могла опознать/связаться по одной записи в календаре
): Promise<BookSlotResult> {
  const token = await getAccessToken();

  // 1. Получить текущее событие — нужно текущее summary, чтобы
  // дописать маркер занятости, а не потерять остальной текст
  // (например время/детали, которые мастер могла вписать в title).
  const getUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events/${encodeURIComponent(eventId)}`;

  const getResponse = await fetch(getUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!getResponse.ok) {
    const errText = await getResponse.text();
    return { success: false, error: `Calendar events.get failed: ${getResponse.status} ${errText}` };
  }

  const event = await getResponse.json();
  const currentSummary: string = event.summary ?? '';

  // Защита: если событие УЖЕ занято (кто-то успел забронировать между
  // показом слотов и выбором) — не перезаписываем, сообщаем об этом.
  const alreadyBusy = BUSY_MARKERS.some((marker) => currentSummary.includes(marker));
  if (alreadyBusy) {
    return { success: false, error: 'SLOT_ALREADY_BOOKED' };
  }

  // Раньше тату-бронь помечалась просто "ОЖИДАЕТ ПРЕДОПЛАТЫ" без имени —
  // Аня не могла понять из календаря (или из /расписание, которое читает
  // те же summary), чья это запись. Теперь имя (и телефон, если уже
  // известен) дописываются для ВСЕХ типов брони — карточка в календаре
  // сама по себе достаточна, чтобы опознать и связаться с клиентом, не
  // открывая Airtable/Telegram отдельно.
  // Маркер выбирается по ТЕГУ самого события: [ЧАТ] → "КОНС ЧАТ",
  // очная [ПРИЁМ] → "КОНС ЗАПИСЬ", [ТАТУ]/[ОКНО] → "ОЖИДАЕТ ПРЕДОПЛАТЫ".
  const contact = clientPhone ? `${clientLabel}, ${clientPhone}` : clientLabel;
  const marker = `${busyMarkerForTag(tagOf(currentSummary), type)} — ${contact}`;
  const newSummary = `${currentSummary} — ${marker}`;

  const patchUrl = getUrl;
  const patchResponse = await fetch(patchUrl, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ summary: newSummary }),
  });

  if (!patchResponse.ok) {
    const errText = await patchResponse.text();
    return { success: false, error: `Calendar events.patch failed: ${patchResponse.status} ${errText}` };
  }

  // Кампейн: Аня предлагает клиенту несколько времён одного дня (13:00,
  // 14:00, 15:00 — отдельные [КАМПЕЙН]-слоты), но как только одно выбрано,
  // остальные времена этого дня должны пропасть из подбора — "весь день
  // закрыт". bookSlot переименовывает только сам выбранный слот, поэтому
  // досылаем закрытие остальных свободных [КАМПЕЙН]-слотов того же
  // календарного дня (Asia/Jerusalem) прямо здесь. Не фатально для самой
  // брони, если не получится — она уже подтверждена клиенту.
  if (type === 'campaign') {
    const startIso: string | undefined = event.start?.dateTime ?? event.start?.date;
    if (startIso) {
      await closeOtherSameDaySlots(type, jerusalemDayKey(startIso), eventId).catch((err) =>
        console.error('bookSlot: closeOtherSameDaySlots failed:', err)
      );
    }
  }

  return { success: true, newSummary };
}

// См. комментарий в bookSlot() выше — закрывает оставшиеся свободные
// слоты того же дня и того же типа после того, как клиент выбрал один из
// предложенных. Берёт текущий свободный пул через getAvailableSlots (она
// уже исключает занятые и заблокированные слоты), поэтому просто
// переименовывает всё, что осталось свободным в этот день.
async function closeOtherSameDaySlots(type: BookingType, dayKey: string, excludeEventId: string): Promise<void> {
  const token = await getAccessToken();
  const remaining = await getAvailableSlots(type, 50);
  const sameDay = remaining.filter((slot) => slot.id !== excludeEventId && jerusalemDayKey(slot.start) === dayKey);

  for (const slot of sameDay) {
    const patchUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
      CALENDAR_ID
    )}/events/${encodeURIComponent(slot.id)}`;
    const newSummary = `${slot.summary} ${MASTER_CLOSED_MARKER}`;
    const res = await fetch(patchUrl, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: newSummary }),
    });
    if (!res.ok) {
      console.error('closeOtherSameDaySlots: events.patch failed:', res.status, await res.text());
    }
  }
}

// ----------------------------------------------------------
// РАСПИСАНИЕ — ВСЕ события в окне (для admin-режима).
// В отличие от getAvailableSlots (только свободные [ТАТУ]/[ПРИЁМ]),
// здесь отдаём всё, что стоит в календаре у Ани — занятые слоты,
// свободные слоты и любые её личные события — чтобы она видела
// реальную картину дня/недели.
// ----------------------------------------------------------

export interface ScheduleEvent {
  id: string;
  summary: string;
  start: string; // ISO datetime или YYYY-MM-DD для событий на весь день
  end: string;
  isBusy: boolean; // слот уже занят (маркер занятости в названии)
  type: BookingType | null; // 'tattoo' | 'consultation' | 'campaign' | null (личное событие)
  allDay: boolean;
}

export async function getSchedule(days = 7): Promise<ScheduleEvent[]> {
  const token = await getAccessToken();

  const params = new URLSearchParams({
    timeMin: new Date().toISOString(),
    timeMax: new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '100',
  });

  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events?${params.toString()}`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Calendar schedule list failed: ${response.status} ${errText}`);
  }

  const data = await response.json();
  const items: any[] = data.items ?? [];

  return items.map((event) => {
    const summary: string = event.summary ?? '(без названия)';
    const isBusy = BUSY_MARKERS.some((marker) => summary.includes(marker));
    // Все 5 тегов: [ТАТУ]/[ОКНО] — тату-слоты, [ПРИЁМ]/[ЧАТ] — консы,
    // [КАМПЕЙН] — кампейн-лиды. Сам тег виден в raw summary, отдельно
    // его не дублируем.
    const eventTag = tagOf(summary);
    const type: BookingType | null =
      eventTag === '[ТАТУ]' || eventTag === '[ОКНО]'
        ? 'tattoo'
        : eventTag === '[ПРИЁМ]' || eventTag === '[ЧАТ]' || eventTag === '[КОНС]'
        ? 'consultation'
        : eventTag === '[КАМПЕЙН]'
        ? 'campaign'
        : null;
    const allDay = !event.start?.dateTime;
    return {
      id: event.id,
      summary,
      start: event.start?.dateTime ?? event.start?.date,
      end: event.end?.dateTime ?? event.end?.date,
      isBusy,
      type,
      allDay,
    };
  });
}

// Человекочитаемое расписание, сгруппированное по дням, для отправки
// Ане в Telegram. 🟢 — свободный слot, 🔴 — занятый, • — личное событие.
export function formatSchedule(events: ScheduleEvent[]): string {
  if (events.length === 0) {
    return 'на ближайшие дни в календаре пусто.';
  }

  const byDay = new Map<string, string[]>();
  const dayOrder: string[] = [];

  for (const e of events) {
    const d = new Date(e.start);
    const dayKey = d.toLocaleDateString('ru-RU', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      timeZone: 'Asia/Jerusalem',
    });
    if (!byDay.has(dayKey)) {
      byDay.set(dayKey, []);
      dayOrder.push(dayKey);
    }
    const time = e.allDay
      ? 'весь день'
      : d.toLocaleTimeString('ru-RU', {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Asia/Jerusalem',
        });
    const mark = e.isBusy ? '🔴' : e.type ? '🟢' : '•';
    byDay.get(dayKey)!.push(`  ${mark} ${time} — ${e.summary}`);
  }

  const blocks = dayOrder.map((day) => `📅 ${day}\n${byDay.get(day)!.join('\n')}`);
  return blocks.join('\n\n');
}

// ----------------------------------------------------------
// СИНХРОНИЗАЦИЯ С ДНЕВНИКОМ МАСТЕРА (мост Дневник → календарь → бот).
// Дневник — отдельное приложение мастера; когда она ставит там запись,
// та кладётся В ТОТ ЖЕ календарь, что читает бот (getSchedule), поэтому
// на "что на неделе" запись из Дневника видна автоматически.
//
// Здесь — создание/обновление/удаление события С НУЛЯ (events.insert /
// patch / delete), в отличие от bookSlot(), который только переименовывает
// уже созданный мастером слот.
//
// ВАЖНО: события из Дневника помечаются маркером "ЗАНЯТО" — тогда
// getAvailableSlots (которая исключает BUSY_MARKERS) НЕ предложит их
// клиенту как свободный слот. Это защита от двойной записи: реальная
// встреча из Дневника не должна попасть в пул свободных для клиентов.
// ----------------------------------------------------------

// Детерминированный id события Google по стабильному id записи Дневника.
// Требования Google: [a-v0-9], длина 5..1024. hex-хэш (0-9a-f) — валидное
// подмножество, префикс 'd' (в a-v) неймспейсит diary-события. Один и тот
// же diaryId всегда даёт тот же eventId → повторная синхронизация
// ОБНОВЛЯЕТ то же событие, а не плодит дубли.
export function diaryEventId(diaryId: string): string {
  return 'd' + createHash('sha1').update(diaryId).digest('hex');
}

// Короткая строка названия события Дневника. Начинается с тега
// [ТАТУ]/[ПРИЁМ] (чтобы getSchedule определил тип) и содержит "ЗАНЯТО"
// (чтобы getAvailableSlots исключила из свободных).
export function buildDiaryEventSummary(
  type: SlotType,
  clientName: string | null,
  descriptor: string | null
): string {
  const head = `${SLOT_TAG[type]} ЗАНЯТО`;
  const tail = [clientName, descriptor].filter(Boolean).join(' · ');
  return tail ? `${head} — ${tail}` : head;
}

// Более полное описание (поле notes события) — видно, когда мастер
// открывает запись в календаре.
export function buildDiaryEventDescription(
  clientName: string | null,
  descriptor: string | null
): string {
  const lines = ['📓 из Дневника мастера'];
  if (clientName) lines.push(`клиент: ${clientName}`);
  if (descriptor) lines.push(descriptor);
  return lines.join('\n');
}

// Конец встречи как локальное wall-clock время (наивная строка без
// смещения — Google интерпретирует её по timeZone). Считаем через UTC
// как чистую арифметику часов/минут; редкий переход на летнее время
// внутри одной встречи не обрабатываем — для длительности брони это не
// критично.
export function computeEndNaive(date: string, time: string, durationMin: number): string {
  const start = new Date(`${date}T${time}:00Z`);
  const end = new Date(start.getTime() + durationMin * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${end.getUTCFullYear()}-${p(end.getUTCMonth() + 1)}-${p(end.getUTCDate())}` +
    `T${p(end.getUTCHours())}:${p(end.getUTCMinutes())}:00`
  );
}

export interface DiaryEventInput {
  startNaive: string; // "YYYY-MM-DDTHH:MM:SS" — локальное время (Asia/Jerusalem)
  endNaive: string;
  summary: string;
  description: string;
}

export interface DiarySyncResult {
  ok: boolean;
  created?: boolean; // true = создано новое событие, false = обновлено существующее
  error?: string;
  // Абсолютное время события, как его разрешил Google (RFC3339 со смещением) —
  // нужно для проверки пересечений без самодельной таймзонной арифметики.
  resolvedStart?: string;
  resolvedEnd?: string;
}

// Создать ИЛИ обновить событие Дневника по детерминированному eventId.
// Сначала insert; если событие с таким id уже есть (409) — patch. Так
// повторная синхронизация одной записи не создаёт дубль, а обновляет.
export async function upsertDiaryEvent(
  eventId: string,
  input: DiaryEventInput
): Promise<DiarySyncResult> {
  const token = await getAccessToken();
  const eventBody = {
    summary: input.summary,
    description: input.description,
    start: { dateTime: input.startNaive, timeZone: 'Asia/Jerusalem' },
    end: { dateTime: input.endNaive, timeZone: 'Asia/Jerusalem' },
  };

  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events`;

  // Ответ Google на insert/patch содержит событие с уже разрешённым
  // абсолютным временем (start/end.dateTime с офсетом) — берём его для
  // последующей проверки пересечений.
  const resolvedTimes = async (res: Response) => {
    const ev = await res.json().catch(() => null);
    return {
      resolvedStart: ev?.start?.dateTime as string | undefined,
      resolvedEnd: ev?.end?.dateTime as string | undefined,
    };
  };

  const insertResponse = await fetch(base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: eventId, ...eventBody }),
  });

  if (insertResponse.ok) {
    return { ok: true, created: true, ...(await resolvedTimes(insertResponse)) };
  }

  if (insertResponse.status === 409) {
    // Событие уже существует — обновляем его.
    const patchResponse = await fetch(`${base}/${encodeURIComponent(eventId)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(eventBody),
    });
    if (patchResponse.ok) {
      return { ok: true, created: false, ...(await resolvedTimes(patchResponse)) };
    }
    return {
      ok: false,
      error: `diary events.patch failed: ${patchResponse.status} ${await patchResponse.text()}`,
    };
  }

  return {
    ok: false,
    error: `diary events.insert failed: ${insertResponse.status} ${await insertResponse.text()}`,
  };
}

// Удалить событие Дневника. Отсутствие события (404/410) считаем успехом —
// удаление идемпотентно.
export async function deleteDiaryEvent(eventId: string): Promise<DiarySyncResult> {
  const token = await getAccessToken();
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events/${encodeURIComponent(eventId)}`;

  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.ok || res.status === 404 || res.status === 410) {
    return { ok: true };
  }
  return { ok: false, error: `diary events.delete failed: ${res.status} ${await res.text()}` };
}

// ----------------------------------------------------------
// ПРОВЕРКА ПЕРЕСЕЧЕНИЙ — «а не стоит ли на это время что-то ещё?»
// Дневник не читает календарь перед сохранением, поэтому мастер могла
// поставить сессию поверх брони бота, не заметив. После синхронизации
// «дверца» ищет пересекающиеся события и возвращает их Дневнику —
// тот показывает предупреждение. Запись НЕ блокируется: решение за
// мастером (возможно, параллельная запись поставлена сознательно).
// ----------------------------------------------------------

export interface ConflictInfo {
  summary: string;
  start: string;
  end: string;
}

// Семантика timeMin/timeMax у Google (нижняя граница по КОНЦУ события,
// верхняя — по НАЧАЛУ) — это ровно определение пересечения интервалов,
// поэтому фильтр «наши границы как timeMin/timeMax» отдаёт в точности
// пересекающиеся события; остаётся исключить само синхронизируемое.
export async function findDiaryConflicts(
  selfEventId: string,
  startAbs: string,
  endAbs: string
): Promise<ConflictInfo[]> {
  const token = await getAccessToken();
  const params = new URLSearchParams({
    timeMin: startAbs,
    timeMax: endAbs,
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '10',
  });
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events?${params.toString()}`;

  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    throw new Error(`conflict check failed: ${res.status} ${await res.text()}`);
  }
  const data = await res.json();
  const items: any[] = data.items ?? [];
  return items
    .filter((e) => e.id !== selfEventId && e.status !== 'cancelled')
    .map((e) => ({
      summary: e.summary ?? '(без названия)',
      start: e.start?.dateTime ?? e.start?.date,
      end: e.end?.dateTime ?? e.end?.date,
    }));
}

// ----------------------------------------------------------
// СОЗДАНИЕ ОТКРЫТОГО СЛОТА (ШАГ 3 — admin-команда /добавить).
// В отличие от upsertDiaryEvent (которая создаёт УЖЕ ЗАНЯТУЮ запись с
// маркером "ЗАНЯТО"), эта функция создаёт ПУСТОЙ слот — просто [ТЕГ] без
// маркера занятости. Такой слот сразу подхватывается getAvailableSlots
// и может быть предложен клиенту, как если бы мастер создала его вручную.
// ----------------------------------------------------------

export interface CreateSlotResult {
  ok: boolean;
  eventId?: string;
  resolvedStart?: string;
  resolvedEnd?: string;
  error?: string;
}

export async function createOpenSlot(
  tag: SlotTag,
  startNaive: string,
  endNaive: string
): Promise<CreateSlotResult> {
  const token = await getAccessToken();
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(
    CALENDAR_ID
  )}/events`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      summary: tag,
      start: { dateTime: startNaive, timeZone: 'Asia/Jerusalem' },
      end: { dateTime: endNaive, timeZone: 'Asia/Jerusalem' },
    }),
  });

  if (!res.ok) {
    return { ok: false, error: `createOpenSlot events.insert failed: ${res.status} ${await res.text()}` };
  }

  const ev = await res.json();
  return {
    ok: true,
    eventId: ev.id,
    resolvedStart: ev.start?.dateTime,
    resolvedEnd: ev.end?.dateTime,
  };
}

// ----------------------------------------------------------
// БЛОКИРОВКА /закрой И ПОИСК/УДАЛЕНИЕ /удалить — admin-команды, чтобы
// быстро закрыть день/окно или снять существующую запись из бота, не
// открывая Дневник прямо сейчас (потом мастер сама пересоздаст нужную
// карточку клиента в Дневнике руками, если понадобится).
// ----------------------------------------------------------

// Время всегда обязательно — "закрыть весь день" для консультации не
// бывает (максимум встречи — MAX_CONSULTATION_HOURS), а для тату "весь
// день" получается не явным флагом, а следствием: ≥TATTOO_DAY_BLOCK_HOURS
// в диапазоне дальше подхватит тот же порог в computeDayBlockInfo и
// заблокирует весь день целиком (для любого типа), короче — только это
// окно (только тату-семья).
export async function createMasterCloseBlock(
  family: SlotFamily,
  timeRange: { startNaive: string; endNaive: string },
  name: string | null
): Promise<CreateSlotResult> {
  const token = await getAccessToken();
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(CALENDAR_ID)}/events`;

  const tag: SlotTag = family === 'tattoo' ? '[ТАТУ]' : family === 'campaign' ? '[КАМПЕЙН]' : '[ПРИЁМ]';
  const summary = name ? `${tag} ${MASTER_CLOSED_MARKER} — ${name}` : `${tag} ${MASTER_CLOSED_MARKER}`;

  const body: Record<string, unknown> = {
    summary,
    start: { dateTime: timeRange.startNaive, timeZone: 'Asia/Jerusalem' },
    end: { dateTime: timeRange.endNaive, timeZone: 'Asia/Jerusalem' },
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    return { ok: false, error: `createMasterCloseBlock events.insert failed: ${res.status} ${await res.text()}` };
  }

  const ev = await res.json();
  return {
    ok: true,
    eventId: ev.id,
    resolvedStart: ev.start?.dateTime ?? ev.start?.date,
    resolvedEnd: ev.end?.dateTime ?? ev.end?.date,
  };
}

export interface CloseTargetEvent {
  id: string;
  summary: string;
  start: string;
  end: string;
  tag: SlotTag;
}

// Ищет существующие события нужной семьи тегов на конкретную дату — и
// для /закрой (не дублировать блок, если уже есть — хотя дубли и не
// страшны сами по себе), и для /удалить (найти, что снимать).
export async function findEventsOnDate(date: string, family: SlotFamily): Promise<CloseTargetEvent[]> {
  const today = jerusalemDayKey(new Date().toISOString());
  const daysAhead = Math.max(
    2,
    Math.round((new Date(`${date}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) / 86_400_000) + 2
  );
  const events = await getSchedule(daysAhead);
  const wanted = tagsInFamily(family);
  return events
    .filter((e) => (e.allDay ? e.start === date : jerusalemDayKey(e.start) === date))
    .map((e) => ({ ...e, parsedTag: tagOf(e.summary) }))
    .filter((e): e is typeof e & { parsedTag: SlotTag } => e.parsedTag !== null && wanted.includes(e.parsedTag))
    .map((e) => ({ id: e.id, summary: e.summary, start: e.start, end: e.end, tag: e.parsedTag }));
}

// ----------------------------------------------------------
// ПОДБОР ОКОН ПОД ПОЖЕЛАНИЕ КЛИЕНТА ("чт/пт около 13-14", "3-4 декабря").
// Чистая функция (без сети): фильтрует уже полученные свободные окна.
// Дни: совпадение по дате ИЛИ по дню недели (если заданы оба). Часы: начало
// окна в диапазоне [hour_from, hour_to]. Пустое пожелание → [].
// ----------------------------------------------------------
export interface SlotPreferenceFilter {
  weekdays?: number[] | null;
  dates?: string[] | null;
  hour_from?: number | null;
  hour_to?: number | null;
}

function jerusalemParts(iso: string): { date: string; weekday: number; hour: number } {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const wd = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Asia/Jerusalem' });
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
  const hour = Number(d.toLocaleTimeString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Jerusalem' }).slice(0, 2));
  return { date, weekday, hour };
}

export function hasSlotPreference(p: SlotPreferenceFilter | null | undefined): boolean {
  if (!p) return false;
  return (
    (Array.isArray(p.weekdays) && p.weekdays.length > 0) ||
    (Array.isArray(p.dates) && p.dates.length > 0) ||
    typeof p.hour_from === 'number' ||
    typeof p.hour_to === 'number'
  );
}

export function filterSlotsByPreference(slots: AvailableSlot[], p: SlotPreferenceFilter | null | undefined): AvailableSlot[] {
  if (!hasSlotPreference(p)) return [];
  const weekdays = (p!.weekdays ?? []).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  const dates = (p!.dates ?? []).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
  const from = typeof p!.hour_from === 'number' ? p!.hour_from : 0;
  const to = typeof p!.hour_to === 'number' ? p!.hour_to : 23;
  const hasDay = weekdays.length > 0 || dates.length > 0;
  return slots.filter((slot) => {
    if (!slot.start || !slot.start.includes('T')) return false;
    const { date, weekday, hour } = jerusalemParts(slot.start);
    if (hasDay && !dates.includes(date) && !weekdays.includes(weekday)) return false;
    return hour >= from && hour <= to;
  });
}
