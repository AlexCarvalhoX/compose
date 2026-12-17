// deno-lint-ignore-file no-explicit-any
/**
 * Lê `whatsapp_reminder_preferences.expense_status_default` /
 * `income_status_default` pra decidir se um lançamento vindo do WhatsApp
 * entra como 'pago' ou 'pendente' quando o intent não pede explicitamente.
 *
 * Padrão de fábrica: 'pago' (decisão de produto 29/07/2026 — o lançamento
 * pelo WhatsApp representa um gasto/recebimento que já aconteceu). Falha
 * silenciosa retorna 'pago' para não contradizer a copy mostrada ao usuário.
 */
export type WaStatusDefault = 'pago' | 'pendente'

export async function getWaStatusDefault(
  supabase: any,
  organization_id: string,
  direction: 'expense' | 'income',
): Promise<WaStatusDefault> {
  try {
    const column = direction === 'expense' ? 'expense_status_default' : 'income_status_default'
    const { data, error } = await supabase
      .from('whatsapp_reminder_preferences')
      .select(column)
      .eq('organization_id', organization_id)
      .maybeSingle()
    if (error) {
      console.warn('[wa_status_default_read_failed]', JSON.stringify({ organization_id, direction, error: String(error?.message ?? error) }))
      return 'pago'
    }
    // DB armazena em inglês ('paid'|'pending') — traduz na borda pra manter
    // paridade com o resto do pipeline (reception.ts compara contra 'pago').
    const value = data?.[column]
    // Sem preferência salva → padrão de fábrica 'pago'.
    if (value === null || value === undefined || value === '') return 'pago'
    const resolved: WaStatusDefault = value === 'pending' || value === 'pendente' ? 'pendente' : 'pago'

    // 30/07/2026 — 58 orgs ficaram em 'pending' porque o default antigo da coluna
    // era 'pending' e o flip pra 'paid' não fez backfill. O usuário recebia o
    // rodapé "seus lançamentos estão entrando como pendentes" sem nunca ter
    // escolhido isso. O backfill corrigiu o passado; este log expõe qualquer
    // novo desvio silencioso.
    //
    // 03/09/2026 — 'pendente' também é legítimo por POLÍTICA no espaço empresa
    // (semeado na criação e no backfill, origem 'system'): é o padrão que liga
    // os avisos de vencimento. Por isso o log separa escolha da pessoa
    // (`explicit_choice`, origem web/app/WhatsApp) de política do sistema
    // (`system_seeded`) — desvio silencioso é quando não existe nenhum dos dois.
    if (resolved === 'pendente') {
      let explicit_choice: boolean | null = null
      let system_seeded: boolean | null = null
      try {
        const { data: history } = await supabase
          .from('user_preference_history')
          .select('changed_via')
          .eq('organization_id', organization_id)
          .eq('preference_key', direction === 'expense' ? 'wa_expense_status_default' : 'wa_income_status_default')
          .eq('new_value', 'pending')
          .limit(20)
        if (Array.isArray(history)) {
          explicit_choice = history.some((h: any) => h?.changed_via && h.changed_via !== 'system')
          system_seeded = history.some((h: any) => h?.changed_via === 'system')
        }
      } catch { /* observabilidade nunca quebra o fluxo */ }
      console.info('[wa_status_default_pending]', JSON.stringify({ organization_id, direction, explicit_choice, system_seeded }))
    }

    return resolved

  } catch (err) {
    console.warn('[wa_status_default_read_exception]', JSON.stringify({ organization_id, direction, err: String((err as any)?.message ?? err) }))
    return 'pago'
  }
}
