/**
 * Grade canônica de horários da Axia (fonte da verdade do backend).
 * Espelho de `src/lib/scheduleSlots.ts` — manter os dois em sincronia.
 */

export const SCHEDULE_SLOTS_BRT = [7, 12, 19] as const;
export type ScheduleSlotBRT = (typeof SCHEDULE_SLOTS_BRT)[number];

export const BRT_UTC_OFFSET = -3;

export function slotToUtcHour(slot: ScheduleSlotBRT): number {
  return (slot - BRT_UTC_OFFSET) % 24;
}

export function isScheduleSlot(hour: number): hour is ScheduleSlotBRT {
  return (SCHEDULE_SLOTS_BRT as readonly number[]).includes(hour);
}

export function normalizeToSlot(hour: number): ScheduleSlotBRT {
  let best: ScheduleSlotBRT = SCHEDULE_SLOTS_BRT[0];
  let bestDist = Infinity;
  for (const slot of SCHEDULE_SLOTS_BRT) {
    const dist = Math.abs(slot - hour);
    if (dist < bestDist) {
      bestDist = dist;
      best = slot;
    }
  }
  return best;
}

/** Hora BRT atual a partir de um Date UTC. */
export function currentSlotHourBRT(now = new Date()): number {
  return (now.getUTCHours() + BRT_UTC_OFFSET + 24) % 24;
}

/**
 * Uma preferência está ativa na hora corrente se qualquer uma das suas faixas
 * (normalizadas para a grade canônica) bate com a hora BRT atual.
 */
export function matchesSlot(hours: Array<number | null | undefined>, brtHour: number): boolean {
  return hours.some((h) => typeof h === 'number' && h >= 0 && normalizeToSlot(h) === brtHour);
}
