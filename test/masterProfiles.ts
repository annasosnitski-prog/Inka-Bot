// Профили мастеров: выбор по env, изоляция (бот одного мастера не говорит
// чужими ценами/ссылками/родом), сборка промптов без оставшихся {{...}},
// разделение price_factors на "для клиента" и "внутреннее".
import { getMasterProfile, referralBlock } from '../lib/masters';
import { anya } from '../lib/masters/anya';
import { platon } from '../lib/masters/platon';
import { buildExtractorPrompt, normalizeExtractorOutput, applyColorRealismRule, type ExtractorOutput } from '../lib/extractor';
import { buildResponderPrompt, clientPriceReasons, projectTotalEstimate } from '../lib/responder';
import { buildAdminPrompt } from '../lib/admin';
import { getCampaign } from '../lib/campaigns';
import { resolveMasterTelegramId } from '../lib/masterTelegramId';
import { tagDisplayLabel, tagsForRequest, busyMarkerForTag, resolveCalendarId } from '../lib/calendar';
import { parseAddSlotCommand } from '../lib/addSlotParser';
import { inkaRepliesSinceStep, consecutiveInkaSteps, lastInkaStep, type DialogEntry } from '../lib/dialogLog';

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

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

console.log('\n▶ выбор профиля');
withEnv({ MASTER_PROFILE: undefined, PRICING_PROFILE: undefined }, () => {
  ok('без env → Аня', getMasterProfile().id === 'anya');
});
withEnv({ MASTER_PROFILE: 'platon', PRICING_PROFILE: undefined }, () => {
  ok('MASTER_PROFILE=platon → Платон', getMasterProfile().id === 'platon');
});
withEnv({ MASTER_PROFILE: undefined, PRICING_PROFILE: 'platon' }, () => {
  ok('старое PRICING_PROFILE=platon тоже работает', getMasterProfile().id === 'platon');
});
withEnv({ MASTER_PROFILE: 'nobody', PRICING_PROFILE: undefined }, () => {
  let threw = false;
  try {
    getMasterProfile();
  } catch {
    threw = true;
  }
  ok('неизвестный профиль → ошибка, а не тихий откат на Аню', threw);
});

console.log('\n▶ переадресация лидов');
{
  const URL = 'https://t.me/example_referral_bot';
  const withLink = referralBlock(platon, { REFERRAL_BOT_URL: URL });
  ok('Платон + env: ссылка из env и темы в блоке', withLink.includes(URL) && withLink.includes('ТЕМЫ ПЕРЕАДРЕСАЦИИ'));
  const noLink = referralBlock(platon, {});
  ok('Платон без env: ссылки и тем нет, отказ', !noLink.includes('t.me') && !noLink.includes('ТЕМЫ ПЕРЕАДРЕСАЦИИ'));
  ok('Аня: переадресации нет даже при env', !referralBlock(anya, { REFERRAL_BOT_URL: URL }).includes(URL));
  withEnv({ REFERRAL_BOT_URL: URL }, () => {
    ok('промпт Платона содержит ссылку', buildResponderPrompt(platon).includes(URL));
    ok('промпт Ани без ссылки', !buildResponderPrompt(anya).includes(URL));
  });
}

console.log('\n▶ сборка промптов');
const ANYA_MARKERS = ['ink_anya', 'inkanya', 'INKANYA', 'Аня', 'Ани ', 'Ане ', 'Аней'];
const PLATON_MARKERS = ['Платон'];
const GENDER_LEAKS = ['мастер — женщина', 'мастер должна', 'мастер написала', 'мастер могла', 'мастер сама'];

for (const [label, build] of [
  ['extractor', buildExtractorPrompt],
  ['responder', buildResponderPrompt],
  ['admin', buildAdminPrompt],
] as const) {
  const forPlaton = build(platon);
  const forAnya = build(anya);
  const leftover = (t: string) => t.match(/\{\{[A-Z_]+\}\}/g) ?? [];
  ok(`${label}: у Платона не осталось {{...}}`, leftover(forPlaton).length === 0, leftover(forPlaton).join(','));
  ok(`${label}: у Ани не осталось {{...}}`, leftover(forAnya).length === 0, leftover(forAnya).join(','));
  const anyaInPlaton = ANYA_MARKERS.filter((m) => forPlaton.includes(m));
  ok(`${label}: в промпте Платона нет Ани и её ссылок`, anyaInPlaton.length === 0, anyaInPlaton.join(','));
  const platonInAnya = PLATON_MARKERS.filter((m) => forAnya.includes(m));
  ok(`${label}: в промпте Ани нет Платона`, platonInAnya.length === 0, platonInAnya.join(','));
  // Смысловая утечка (не буквальное имя): правило Платона "основа — чёрный,
  // цвет только дополнение" не должно попадать в промпт мастера, у которого
  // такого ограничения нет (баг прогона 2026-11-11: Инка говорила за Аню
  // "основа держится на чёрной композиции").
  const BLACK_BASE_RULES = ['основа — чёрный цвет', 'только дополнение внутри чёрной', 'не наравне с ней'];
  const blackBaseInAnya = BLACK_BASE_RULES.filter((m) => forAnya.includes(m));
  ok(`${label}: в промпте Ани нет правила Платона про чёрную основу`, blackBaseInAnya.length === 0, blackBaseInAnya.join(','));
  const genderInPlaton = GENDER_LEAKS.filter((m) => forPlaton.includes(m));
  ok(`${label}: у Платона нет женского рода мастера`, genderInPlaton.length === 0, genderInPlaton.join(','));
}

{
  const r = buildResponderPrompt(platon);
  ok('responder Платона: депозит 400', r.includes('400₪') && !r.includes('200₪'));
  ok('responder Платона: его Instagram, без ссылок Ани', r.includes('instagram.com/platon_tattoo__') && !r.includes('ink_anya') && !r.includes('inkanya'));
  ok('responder: вопрос «что ещё обдумать» обязателен при «подумаю»', r.includes('ОБЯЗАТЕЛЬНО') && r.includes('что ещё нужно обдумать'));
  ok('responder Платона: порог раскрытия итога 6000₪', r.includes('порог — 6000₪') && !r.includes('2500₪'));
  ok('responder Платона: реализм не в списке отказов', /Реализм и портрет сами по себе не запрещены/.test(r));
  const a = buildResponderPrompt(anya);
  ok('responder Ани: её портфолио на месте', a.includes('https://www.instagram.com/ink_anya'));
  ok('responder Ани: депозит 200', a.includes('200₪'));
  ok('responder Ани: порог раскрытия итога 2500₪, без 6000₪', a.includes('порог — 2500₪') && !a.includes('6000₪'));
  ok('политика итога одна, в ядре: у обоих одинаковый текст правила',
    a.replace(/2500/g, 'N') .includes('ИТОГОВАЯ СУММА ПРОЕКТА (общее правило') &&
    r.includes('ИТОГОВАЯ СУММА ПРОЕКТА (общее правило') &&
    (a.match(/ИТОГОВАЯ СУММА ПРОЕКТА/g) ?? []).length === 1 &&
    (r.match(/ИТОГОВАЯ СУММА ПРОЕКТА/g) ?? []).length === 1);
  ok('порог прямо назван не потолком цены', a.includes('НЕ потолок') && r.includes('НЕ потолок'));
  const tail = (t: string) => t.slice(t.indexOf('ИТОГОВАЯ СУММА ПРОЕКТА'), t.indexOf('СОСТОЯНИЯ КЛИЕНТА ПОСЛЕ ЦЕНЫ'));
  ok('текст правила итога у мастеров отличается только числом',
    tail(a).replace(/2500/g, 'N') === tail(r).replace(/6000/g, 'N'));
  ok('фиксированной триады больше нет', !/ПРОДАВЕЦ|Продавец|БАЗОВАЯ ТРИАДА/.test(a));
  const seven = ['ТРИКСТЕР', 'ЖЕНЩИНА / ТЕПЛО', 'ИССЛЕДОВАТЕЛЬ', 'МУДРЕЦ', 'ДУРАК', 'LOVER', 'ТВОРЕЦ'];
  ok('все 7 архетипов на месте', seven.every((x) => a.includes(x)), seven.filter((x) => !a.includes(x)).join(','));
  ok('старых ситуативных архетипов нет', !/ЗАБОТЛИВЫЙ|БУНТАРЬ|ПРАВИТЕЛЬ/.test(a));
  ok('есть контроль теней и манера разговора', a.includes('КОНТРОЛЬ ТЕНЕЙ') && a.includes('МАНЕРА ЭТОГО РАЗГОВОРА'));
  ok('ценность Платона — только у Платона', r.includes('Негативное пространство: незакрашенная') && !a.includes('Негативное пространство: незакрашенная'));
  ok('ценность Ани — только у Ани', a.includes('Посадка по телу') && !r.includes('Посадка по телу'));
  ok('у Ани нет особых правил — подставлена заглушка', a.includes('Особых правил нет'));
  ok('правило референса Платона только у Платона', r.includes('делает свою версию, а не копию') && !a.includes('делает свою версию, а не копию'));
  ok('responder: блок КОММЕРСАНТ есть у обоих', a.includes('КОММЕРСАНТ') && r.includes('КОММЕРСАНТ'));
  ok('responder: есть шаг price_followup_chat', a.includes('price_followup_chat'));
  const e = buildExtractorPrompt(platon);
  ok('extractor Платона: его шкала цен', e.includes('3700₪') && !e.includes('400–700₪'));
  ok('extractor Ани: её матрица', buildExtractorPrompt(anya).includes('400–700₪'));
}

console.log('\n▶ один мастер: бот не отправляет к другим');
for (const [label, build] of [
  ['extractor', buildExtractorPrompt],
  ['responder', buildResponderPrompt],
  ['admin', buildAdminPrompt],
] as const) {
  for (const [who, p, other] of [['Платон', platon, 'Аня'], ['Аня', anya, 'Платон']] as const) {
    const text = build(p);
    ok(`${label} ${who}: нет совета искать другого мастера`, !/(искать|найти|обратись|обратитесь)[^.\n]{0,30}друг(ого|ому|им)\s+мастер/i.test(text));
    ok(`${label} ${who}: нет имени «${other}»`, !text.includes(other));
  }
}
{
  const a = buildResponderPrompt(anya);
  const r = buildResponderPrompt(platon);
  ok('responder: правило «только этот мастер» у обоих', a.includes('ТОЛЬКО с этим одним мастером') && r.includes('ТОЛЬКО с этим одним мастером'));
  ok('responder: master_contact_requested у Платона говорит «он напишет», у Ани «она»',
    r.includes('Платону, он напишет') && a.includes('Ане, она напишет'));
  ok('responder: all_done без запрета на выяснение, есть undecided_followup_chat',
    a.includes('undecided_followup_chat') && !a.includes('барьер не выясняем') && !a.includes('Барьер не выясняем'));
  // Аня теперь очно; чат-режим ядра проверяем временным переключением.
  const prevMode = anya.consultationMode;
  anya.consultationMode = 'chat';
  const aChat = buildResponderPrompt(anya);
  anya.consultationMode = prevMode;
  ok('responder: master_contact_requested задаёт вопрос про канал/номер, когда связи нет (чат-режим)',
    aChat.includes('КАК МАСТЕР СВЯЖЕТСЯ') && aChat.includes('сюда в телеграм или в вотсап'));
  ok('responder: нет выдумывания скидок и способов связи', a.includes('скидок и особых') && a.includes('Способов связи'));
}

console.log('\n▶ кампании принадлежат профилю');
withEnv({ MASTER_PROFILE: undefined, PRICING_PROFILE: undefined }, () => {
  ok('у Ани color_texture активна', getCampaign('color_texture')?.id === 'color_texture');
});
withEnv({ MASTER_PROFILE: 'platon', PRICING_PROFILE: undefined }, () => {
  ok('у Платона чужая кампания не активируется', getCampaign('color_texture') === null);
});

console.log('\n▶ price_factors: клиенту только левая часть');
ok('левая часть отдаётся', clientPriceReasons('плотная заливка; рёбра || project, 6-12 сеансов') === 'плотная заливка; рёбра');
ok('старый формат без "||" — не показываем', clientPriceReasons('project ≈4800 суммарно') === null);
ok('null → null', clientPriceReasons(null) === null);

console.log('\n▶ project_total_estimate: только итог, без сеансов');
ok('диапазон итога', projectTotalEstimate('плотная заливка || project, рукав, 4–10 сеансов, итог ≈ 12000–30000₪') === '12000–30000₪');
ok('итог "от"', projectTotalEstimate('спина || project, от 10 сеансов, итог от 33000₪') === 'от 33000₪');
ok('нет данных → null', projectTotalEstimate('роза || medium, итог: нет данных') === null);
ok('старый формат → null', projectTotalEstimate('project ≈4800 суммарно') === null);
ok('слово "итог" в левой части не считается', projectTotalEstimate('итог ≈ 5000₪ || medium') === null);

console.log('\n▶ любой запрос на тату → консультация у всех мастеров (код, не модель)');
const raw = {
  idea: 'роза', size: '10 см', category: 'medium', consultation_needed: 'no',
} as unknown as ExtractorOutput;
for (const id of ['platon', undefined]) {
  withEnv({ MASTER_PROFILE: id, PRICING_PROFILE: undefined }, () => {
    const n = normalizeExtractorOutput(raw);
    ok(`${id ?? 'anya'}: средняя работа → консультация`, n.consultation_needed === 'yes');
    ok(`${id ?? 'anya'}: прямой записи на тату в выходе экстрактора нет`, !('direct_tattoo_allowed' in n) || (n as unknown as Record<string, unknown>).direct_tattoo_allowed === undefined);
  });
}

console.log('\n▶ inkaRepliesSinceStep');
const h = (steps: (string | undefined)[]): DialogEntry[] =>
  steps.flatMap((st) => [
    { from: 'client' as const, text: 'c', ts: '' },
    { from: 'inka' as const, text: 'i', ts: '', ...(st ? { step: st } : {}) },
  ]);
ok('шага нет → null', inkaRepliesSinceStep(h(['quote_price']), 'ask_wants_to_book') === null);
ok('повтор шага: 2 подряд', consecutiveInkaSteps(h(['ask_phone', 'unclear_slot_choice', 'unclear_slot_choice']), 'unclear_slot_choice') === 2);
ok('повтор шага: прерван другим шагом', consecutiveInkaSteps(h(['unclear_slot_choice', 'ask_phone']), 'unclear_slot_choice') === 0);
ok('последний ответ — этот шаг → 0', inkaRepliesSinceStep(h(['quote_price', 'ask_wants_to_book']), 'ask_wants_to_book') === 0);
ok(
  'два ответа после → 2',
  inkaRepliesSinceStep(h(['ask_wants_to_book', 'price_followup_chat', 'price_followup_chat']), 'ask_wants_to_book') === 2
);
ok('старые реплики без шага → null', inkaRepliesSinceStep(h([undefined, undefined]), 'ask_wants_to_book') === null);

ok('lastInkaStep: последний ответ Инки', lastInkaStep(h(['ask_wants_to_book', 'price_followup_chat'])) === 'price_followup_chat');
ok('lastInkaStep: старая история → undefined', lastInkaStep(h([undefined])) === undefined);

// Telegram-id мастера: чужой запасной id только для Ани
ok('id из env', resolveMasterTelegramId('123456', 'platon') === 123456);
ok('Платон без id → null (не id Ани)', resolveMasterTelegramId(undefined, 'platon') === null);
ok('календарь из env', resolveCalendarId('cal@x', 'platon') === 'cal@x');
ok('Платон без календаря → не Анин календарь', !resolveCalendarId(undefined, 'platon').includes('group.calendar.google.com'));
ok('Аня без календаря → старый Анин', resolveCalendarId('', 'anya').includes('group.calendar.google.com'));
ok('Платон с мусором → null', resolveMasterTelegramId('abc', 'platon') === null);
ok('Аня без id → запасной старого деплоя', resolveMasterTelegramId('', 'anya') === 457343487);

// Ответ про цену: нет общего правила "меньше заливки = больше проработки"
const core = buildResponderPrompt();
ok('нет общего вывода про заливку и проработку', !/меньше заливки\s*—\s*больше проработки/.test(core) && !/заливки мало, а значит больше/.test(core.replace(/Плохо:[^\n]*\n[^\n]*\n/g, '')));
ok('аргумент цены только из price_reasons', /ТОЛЬКО тем, что названо в\s+price_reasons/.test(core));

// Консультация: предоплата по профилю
withEnv({ MASTER_PROFILE: 'platon' }, () => {
  const t = buildResponderPrompt();
  ok('Платон: предупреждение о предоплате 400₪ после консультации', /предоплату 400₪ ПОСЛЕ этой встречи/.test(t));
  ok('{{CONSULTATION_DEPOSIT_NOTE}} подставлен', !t.includes('{{'));
});
withEnv({ MASTER_PROFILE: 'anya' }, () => {
  const t = buildResponderPrompt();
  ok('Аня: предоплата 200₪ только после очной встречи', t.includes('ПОСЛЕ этой встречи') && t.includes('200₪'));
});

withEnv({ MASTER_PROFILE: 'platon' }, () => {
  ok('Платон: слот консультации [КОНС] → «(в студии)»', tagDisplayLabel('[КОНС]') === ' (в студии)');
  ok('Платон: бот предлагает только [КОНС]', JSON.stringify(tagsForRequest('consultation')) === JSON.stringify(['[КОНС]']));
  ok('Платон: «/добавить чат» и «конса» → [КОНС]', ['чат', 'конса'].every((w) => { const r = parseAddSlotCommand(`${w} завтра 10:00-10:30`, new Date('2026-07-13T09:00:00Z')); return r.ok && r.tag === '[КОНС]'; }));
});
withEnv({ MASTER_PROFILE: 'anya' }, () => {
  ok('Аня: слот консультации [КОНС] → «(в студии)»', tagDisplayLabel('[КОНС]') === ' (в студии)');
  ok('Аня: бот предлагает только [КОНС]', JSON.stringify(tagsForRequest('consultation')) === JSON.stringify(['[КОНС]']));
  ok('Аня: «чат» и «конса» → [КОНС]', ['чат', 'конса'].every((w) => { const r = parseAddSlotCommand(`${w} завтра 10:00-10:30`, new Date('2026-07-13T09:00:00Z')); return r.ok && r.tag === '[КОНС]'; }));
});
ok('бронь [КОНС] → КОНС ЗАПИСЬ', busyMarkerForTag('[КОНС]', 'consultation') === 'КОНС ЗАПИСЬ');

ok('Extractor: возврат после паузы = новый запрос', buildExtractorPrompt().includes('ВОЗВРАТ ПОСЛЕ ПАУЗЫ') && buildExtractorPrompt().includes('hours_since_last_message'));
{
  const ps = platon.serviceScope();
  ok('Платон: три статуса и размер/стиль независимо', ps.includes('ТРИ СТАТУСА') && ps.includes('UNCONFIRMED') && ps.includes('два независимых условия'));
  ok('Платон: цвет A/B/C и цветной реализм исключён', ps.includes('Б. Цвет и чёрный как равноправные') && ps.includes('ЦВЕТНОЙ РЕАЛИЗМ') && ps.includes('EXCLUDED'));
  ok('Платон: типографика допустима, каллиграфия нет', ps.includes('крупная типографика') || ps.includes('Крупные буквы как графическая форма'));
  ok('Платон: перекрытия делает', ps.includes('перекрытия существующих'));
  ok('Платон: scope не попал к Ане', !anya.serviceScope().includes('ТРИ СТАТУСА') && !anya.serviceScope().includes('ЦВЕТНОЙ РЕАЛИЗМ'));
  const pp = platon.pricingRules();
  ok('Платон прайс: рёбра/живот +500, потолок 4000', pp.includes('+ 500₪') && pp.includes('4000₪'));
  ok('Платон прайс: без наценки за перекрытие', pp.includes('никакой наценки за перекрытие'));
}

{
  const base = { service_fit: 'needs_clarification', service_fit_reason: null, reference_color: 'dominant', reference_is_realistic: true } as unknown as ExtractorOutput;
  ok('цветной реализм у Платона → not_offered', applyColorRealismRule(base, { excludesColorRealism: true }).service_fit === 'not_offered');
  ok('цветной реализм у Ани → без изменений', applyColorRealismRule(base, { excludesColorRealism: false }).service_fit === 'needs_clarification');
  ok('клиент согласен на ч/б (allowed) → не перебиваем', applyColorRealismRule({ ...base, service_fit: 'allowed' } as ExtractorOutput, { excludesColorRealism: true }).service_fit === 'allowed');
  ok('фото старой цветной тату под перекрытие → не стоп', applyColorRealismRule({ ...base, existing_tattoo: 'cover' } as ExtractorOutput, { excludesColorRealism: true }).service_fit === 'needs_clarification');
  ok('цветной акцент → без изменений', applyColorRealismRule({ ...base, reference_color: 'accent' } as ExtractorOutput, { excludesColorRealism: true }).service_fit === 'needs_clarification');
  ok('цветная абстракция (не реализм) → без изменений', applyColorRealismRule({ ...base, reference_is_realistic: false } as ExtractorOutput, { excludesColorRealism: true }).service_fit === 'needs_clarification');
  ok('Платон: excludesColorRealism, Аня нет', platon.excludesColorRealism === true && anya.excludesColorRealism === false);
}

{
  const rp = buildResponderPrompt(platon);
  const ra = buildResponderPrompt(anya);
  ok('падеж: «передала Платону», у Ани «Ане»', rp.includes('передала Платону') && !rp.includes('передала Платон,') && ra.includes('передала Ане'));
  ok('шаг service_gate_followup_chat есть в промпте', rp.includes('service_gate_followup_chat') && ra.includes('service_gate_followup_chat'));
  ok('Платон: предоплата 400₪ после очной встречи', rp.includes('ПОСЛЕ этой встречи') && rp.includes('400₪') && ra.includes('200₪'));
}

{
  const rp = buildResponderPrompt(platon);
  const ra = buildResponderPrompt(anya);
  ok('канал связи: у Ани и Платона (очно) не спрашиваем', ra.includes('Канал связи НЕ спрашивай') && rp.includes('Канал связи НЕ спрашивай'));
  const prevMode = anya.consultationMode;
  anya.consultationMode = 'chat';
  const raChat = buildResponderPrompt(anya);
  anya.consultationMode = prevMode;
  ok('канал связи: в чат-режиме спрашиваем', raChat.includes('сюда в телеграм или в вотсап?". Для тату'));
  ok('соцсеть спрашиваем после записи у обоих', rp.includes('и если пользуешься — скинь инстаграм') && ra.includes('и если пользуешься — скинь инстаграм'));
  ok('плейсхолдеры подставлены', !/\{\{(CONTACT_CHANNEL_ASK|SOCIAL_AFTER_BOOKING)\}\}/.test(rp + ra));
}

import { buildUnfinishedDialogsDigest, buildNewBookingsDigest, isDigestHour } from '../lib/dailyDigest';
{
  const now = new Date('2026-11-01T08:00:00Z'); // 10:00 в Иерусалиме (UTC+2)
  ok('сводка: 10:00 по Иерусалиму = 08:00 UTC зимой', isDigestHour(now, 'Asia/Jerusalem'));
  ok('сводка: 07:00 UTC зимой — ещё не время', !isDigestHour(new Date('2026-11-01T07:00:00Z'), 'Asia/Jerusalem'));
  ok('сводка: 07:00 UTC летом = 10:00', isDigestHour(new Date('2026-07-01T07:00:00Z'), 'Asia/Jerusalem'));
  const h = (n: number) => new Date(now.getTime() - n * 3_600_000).toISOString();
  const d = buildUnfinishedDialogsDigest([
    { fields: { name: 'Лена', username: 'lena', lead_status: 'estimated', price_quoted: 3200, updated_at: h(5) } },
    { fields: { name: 'Дана', lead_status: 'consultation_booked', updated_at: h(2) } },
    { fields: { name: 'Старый', lead_status: 'new', updated_at: h(60) } },
  ], now);
  ok('сводка: только начатые без брони за сутки', !!d && d.includes('Лена') && d.includes('3200') && !d.includes('Дана') && !d.includes('Старый') && d.includes('(1)'));
  ok('сводка: пусто → null', buildUnfinishedDialogsDigest([], now) === null);

  const bookings = buildNewBookingsDigest([
    {
      fields: {
        name: 'Ира',
        username: 'ira',
        lead_status: 'tattoo_booked_waiting_payment',
        booked_slot_display: '12 ноября, 14:00',
        phone: '+972500000000',
        booked_at: h(3),
      },
    },
    {
      fields: {
        name: 'Света',
        lead_status: 'consultation_booked',
        booked_slot_display: '13 ноября, 11:00',
        booked_at: h(20),
      },
    },
    { fields: { name: 'Вчерашняя', lead_status: 'consultation_booked', booked_at: h(30) } },
    { fields: { name: 'Без брони', lead_status: 'estimated', booked_at: h(1) } },
  ], now);
  ok(
    'сводка новых записей: тату и консультация за сутки, старые и небронь — нет',
    !!bookings &&
      bookings.includes('Ира') &&
      bookings.includes('тату') &&
      bookings.includes('12 ноября, 14:00') &&
      bookings.includes('Света') &&
      bookings.includes('консультация') &&
      !bookings.includes('Вчерашняя') &&
      !bookings.includes('Без брони') &&
      bookings.includes('(2)')
  );
  ok('сводка новых записей: пусто → null', buildNewBookingsDigest([], now) === null);
  ok(
    'сводка новых записей: без booked_at не попадает',
    buildNewBookingsDigest([{ fields: { name: 'Нет даты', lead_status: 'consultation_booked' } }], now) === null
  );
}

console.log(`\nMASTER PROFILES: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

