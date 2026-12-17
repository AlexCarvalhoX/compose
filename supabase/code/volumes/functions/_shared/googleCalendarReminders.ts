/**
 * Lembrete do Google Agenda: o que o usuário escolheu é o que o Google dispara.
 *
 * Fonte única do `reminders` enviado à API do Google Calendar. Antes disso,
 * `gcal_sync_preferences.reminder_minutes` era gravado pela tela e IGNORADO pelo
 * servidor (overrides fixos 900/480), então "Sem lembrete" e "48 horas antes"
 * produziam exatamente o mesmo alarme.
 *
 * Regras:
 * - `0` → sem alarme nenhum (useDefault: false, sem overrides).
 * - Evento com hora → alarme exatamente `minutes` antes do início.
 * - Evento de dia inteiro → o Google conta a partir da meia-noite do dia.
 *   Ancoramos o alarme às 09h BRT do dia escolhido: `minutes - 540`.
 *   Antecedência menor que um dia (ex.: 1h) cairia dentro do próprio dia do
 *   vencimento, o que o Google não representa em evento de dia inteiro — nesse
 *   caso o alarme sai às 09h do dia do vencimento (offset 0 é meia-noite, então
 *   usamos o piso de 0 apenas quando não há alternativa).
 */

export const GOOGLE_MAX_REMINDER_MINUTES = 40320; // 4 semanas, teto da API

export interface GoogleReminders {
  useDefault: boolean;
  overrides: Array<{ method: "popup" | "email"; minutes: number }>;
}

export function buildReminders(reminderMinutes: number | null | undefined, allDay: boolean): GoogleReminders {
  const minutes = Number.isFinite(reminderMinutes as number) ? Number(reminderMinutes) : 1440;

  if (minutes <= 0) {
    return { useDefault: false, overrides: [] };
  }

  const raw = allDay ? minutes - 540 : minutes;
  const clamped = Math.max(0, Math.min(GOOGLE_MAX_REMINDER_MINUTES, raw));

  return {
    useDefault: false,
    overrides: [{ method: "popup", minutes: clamped }],
  };
}
