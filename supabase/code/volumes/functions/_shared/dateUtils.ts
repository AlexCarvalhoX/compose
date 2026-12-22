/**
 * Centralized date utilities for Edge Functions.
 *
 * Edge Functions run in UTC. For Brazilian users we need BRT (UTC-3).
 */

/** Returns today's date as YYYY-MM-DD in BRT (UTC-3) */
export function todayBRT(): string {
  const now = new Date();
  const brt = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  return brt.toISOString().split('T')[0];
}

/** Converts a Date to YYYY-MM-DD in BRT (UTC-3) */
export function toDateStringBRT(date: Date): string {
  const brt = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return brt.toISOString().split('T')[0];
}

/** Returns current month as YYYY-MM in BRT (UTC-3) */
export function currentMonthBRT(ref: Date = new Date()): string {
  const brt = new Date(ref.getTime() - 3 * 60 * 60 * 1000);
  return brt.toISOString().slice(0, 7);
}

/**
 * Retorna a segunda-feira 00:00 BRT da semana ISO que contém `ref` (default: agora).
 * A comparação com dates BRT segue o mesmo shift `-3h` aplicado em `todayBRT`.
 */
export function mondayOfWeekBRT(ref: Date = new Date()): string {
  const brt = new Date(ref.getTime() - 3 * 60 * 60 * 1000);
  const y = brt.getUTCFullYear();
  const m = brt.getUTCMonth();
  const d = brt.getUTCDate();
  const dow = brt.getUTCDay(); // 0 = domingo, 1 = segunda
  const daysSinceMonday = (dow + 6) % 7; // seg=0, ter=1... dom=6
  const monday = new Date(Date.UTC(y, m, d - daysSinceMonday));
  return monday.toISOString().slice(0, 10);
}

/** Domingo da mesma semana ISO de `ref` — segue `mondayOfWeekBRT` + 6 dias. */
export function sundayOfWeekBRT(ref: Date = new Date()): string {
  const monday = mondayOfWeekBRT(ref);
  const [y, m, d] = monday.split('-').map(Number);
  const sun = new Date(Date.UTC(y, m - 1, d + 6));
  return sun.toISOString().slice(0, 10);
}

// ─── Rich temporal context for AI prompts ────────────────────────────────────

const WEEKDAYS_PT = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const MONTHS_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/** Adds N days to a YYYY-MM-DD date (UTC-safe). */
function addDaysISO(yyyymmdd: string, n: number): string {
  const [y, m, d] = yyyymmdd.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return date.toISOString().slice(0, 10);
}

/** Adds N months to a YYYY-MM-DD date, preserving the day when possible (UTC-safe). */
function addMonthsISO(yyyymmdd: string, n: number): string {
  const [y, m, d] = yyyymmdd.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1 + n, d));
  return date.toISOString().slice(0, 10);
}

/**
 * Builds a rich temporal context block in pt-BR for use inside AI prompts.
 *
 * The AI does NOT need to "calculate" dates — it just compares strings present
 * in this block. This eliminates training-bias hallucinations (e.g. defaulting
 * to 2024) and overshoot errors (e.g. jumping to 2027 when current year is fine).
 *
 * Example output (today=2026-04-20):
 *   Hoje é segunda-feira, 20 de abril de 2026 (2026-04-20).
 *   - Mês corrente: abril/2026
 *   - Próximo mês: maio/2026
 *   - Mesmo mês ano que vem: abril/2027
 *   - Ontem: 2026-04-19  |  Amanhã: 2026-04-21
 *   - Daqui 7 dias: 2026-04-27  |  Daqui 30 dias: 2026-05-20
 */
export function buildTemporalContext(today: string): string {
  const [y, m, d] = today.split('-').map(Number);
  // Use UTC to avoid double timezone shift — `today` is already BRT-anchored.
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = WEEKDAYS_PT[date.getUTCDay()];
  const monthName = MONTHS_PT[m - 1];
  const yyyymm = `${y}-${String(m).padStart(2, '0')}`;
  const prevMonthDate = new Date(Date.UTC(y, m - 2, 1));
  const prevMonthName = MONTHS_PT[prevMonthDate.getUTCMonth()];
  const prevMonthYear = prevMonthDate.getUTCFullYear();
  const prevYyyymm = `${prevMonthYear}-${String(prevMonthDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const turnOfMonthLine = d <= 3
    ? `\n- Virada de mês (dia ${d}): pedido genérico "do mês" sem mês nomeado refere-se a ${prevMonthName}/${prevMonthYear} (${prevYyyymm}).`
    : '';
  const nextMonthDate = new Date(Date.UTC(y, m, 1));
  const nextMonthName = MONTHS_PT[nextMonthDate.getUTCMonth()];
  const nextMonthYear = nextMonthDate.getUTCFullYear();
  const yesterday = addDaysISO(today, -1);
  const tomorrow = addDaysISO(today, 1);
  const in7days = addDaysISO(today, 7);
  const in30days = addDaysISO(today, 30);
  const sameMonthNextYear = `${monthName}/${y + 1}`;

  return `Hoje é ${weekday}, ${d} de ${monthName} de ${y} (${today}).
- Mês corrente: ${monthName}/${y} (${yyyymm})
- Mês anterior (fechado): ${prevMonthName}/${prevMonthYear} (${prevYyyymm})${turnOfMonthLine}
- Próximo mês: ${nextMonthName}/${nextMonthYear}
- Mesmo mês ano que vem: ${sameMonthNextYear}
- Ontem: ${yesterday}  |  Amanhã: ${tomorrow}
- Daqui 7 dias: ${in7days}  |  Daqui 30 dias: ${in30days}`;
}
