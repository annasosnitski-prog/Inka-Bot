// ============================================================
// INKA-BOT — чистая логика временных окон для cron-напоминаний
// (warm-lead-reminders.ts, waiting-list-check.ts). Вынесена отдельно от
// самих роутов, чтобы границы окон можно было покрыть юнит-тестами
// (test/selftest.ts) — сами роуты завязаны на сеть
// (Airtable/Telegram/Google Calendar) и напрямую не тестируются, как
// и остальной код в pages/api/*.ts в этом проекте.
// ============================================================

// Тёплый лид, увидевший цену и не ответивший да/нет на "хочешь
// записаться?", молчит не меньше windowHours.
export function shouldSendWarmLeadReminder(hoursSilent: number, windowHours: number): boolean {
  return hoursSilent >= windowHours;
}

export type WaitingListSlotType = 'consultation' | null;

// Какой тип слота нужен клиенту в листе ожидания. Бот записывает только на
// консультацию (единая схема для всех мастеров, 2026-11-29), поэтому
// единственный вариант — консультация, если маршрут уже выбран.
export function pickWaitingListSlotType(consultationNeeded: unknown): WaitingListSlotType {
  return consultationNeeded === 'yes' ? 'consultation' : null;
}
