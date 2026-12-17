// deno-lint-ignore-file no-explicit-any
/**
 * A escolha de status do espaço tem DONO.
 *
 * Antes disto, `whatsapp_reminder_preferences.expense_status_default` era
 * semeado pelo sistema na criação do espaço e ninguém sabia se aquilo era uma
 * decisão da empresa ou um padrão de fábrica. Por isso o recibo do WhatsApp
 * vivia explicando o padrão: a frase cobria um buraco de decisão.
 *
 * Agora o fato é explícito: `status_decided_via` diferente de 'system' (com
 * data) significa que alguém escolheu conscientemente — pela tela, pelo app ou
 * pelo WhatsApp. Enquanto não houver escolha, o espaço está no padrão
 * automático e a Axia PODE perguntar (uma vez).
 */

export interface WaStatusDecision {
  /** Alguém escolheu de verdade? */
  decided: boolean
  decided_via: string | null
  decided_at: string | null
  decided_by: string | null
  expense: 'paid' | 'pending'
  income: 'paid' | 'pending'
}

const UNDECIDED: WaStatusDecision = {
  decided: false,
  decided_via: null,
  decided_at: null,
  decided_by: null,
  expense: 'paid',
  income: 'paid',
}

export async function readStatusDecision(
  supabase: any,
  organization_id: string | null | undefined,
): Promise<WaStatusDecision> {
  const orgId = String(organization_id ?? '')
  if (!orgId) return { ...UNDECIDED }
  try {
    const { data, error } = await supabase
      .from('whatsapp_reminder_preferences')
      .select('expense_status_default, income_status_default, status_decided_at, status_decided_by, status_decided_via')
      .eq('organization_id', orgId)
      .maybeSingle()
    if (error || !data) return { ...UNDECIDED }
    const via = (data.status_decided_via ?? null) as string | null
    const at = (data.status_decided_at ?? null) as string | null
    return {
      decided: !!at && !!via && via !== 'system',
      decided_via: via,
      decided_at: at,
      decided_by: (data.status_decided_by ?? null) as string | null,
      expense: data.expense_status_default === 'pending' ? 'pending' : 'paid',
      income: data.income_status_default === 'pending' ? 'pending' : 'paid',
    }
  } catch (err) {
    console.warn('[wa_status_decision_read_failed]', String((err as any)?.message ?? err))
    return { ...UNDECIDED }
  }
}
