// Какие модели OpenAI использует бот. Вынесено сюда, чтобы откатить или
// сменить модель без правки кода: переменные окружения в Vercel.
//   INKA_FULL_MODEL      — полная модель (по умолчанию gpt-5.4)
//   INKA_MINI_MODEL      — дешёвая модель для шаблонных шагов (gpt-5.4-mini)
//   INKA_EXTRACTOR_MODEL — модель Extractor-а (по умолчанию полная).
//     Откат на прежнее поведение: INKA_EXTRACTOR_MODEL=gpt-5.4-mini.
// Решение Anna (2026-11-29): Extractor и шаги со слотами — на полной
// модели, после реальной потери клиента на иврите (mini путал дни/номера
// окон, язык, «новый проект»).
function envModel(name: string, fallback: string): string {
  const v = (process.env[name] ?? '').trim();
  return v || fallback;
}

export function fullModel(): string {
  return envModel('INKA_FULL_MODEL', 'gpt-5.4');
}

export function miniModel(): string {
  return envModel('INKA_MINI_MODEL', 'gpt-5.4-mini');
}

export function extractorModel(): string {
  return envModel('INKA_EXTRACTOR_MODEL', fullModel());
}
