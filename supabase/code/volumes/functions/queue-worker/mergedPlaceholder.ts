// deno-lint-ignore-file no-explicit-any
/**
 * I.22 — mensagem fundida numa rajada NÃO é mensagem perdida.
 *
 * O webhook reserva `__processing__` em whatsapp_conversations. Quando a fila
 * funde o job noutra mensagem, o placeholder precisa virar fato: "fundida na
 * mensagem X". Sem isso o cron de limpeza carimba "[mensagem perdida]".
 * Falha aqui nunca derruba a fila (o cron segue como rede para crash real).
 */
export async function closeMergedPlaceholders(
  supabase: any,
  mergedJobIds: string[],
  winnerJobId: string | null | undefined,
): Promise<void> {
  if (!supabase || mergedJobIds.length === 0) return
  try {
    const ids = [...mergedJobIds, ...(winnerJobId ? [winnerJobId] : [])]
    const { data } = await supabase
      .from('message_queue')
      .select('id, message_id')
      .in('id', ids)
    const rows = (data ?? []) as Array<{ id: string; message_id: string | null }>
    const winnerMsg = rows.find((r) => r.id === winnerJobId)?.message_id ?? null
    const mergedMsgIds = rows
      .filter((r) => r.id !== winnerJobId && r.message_id)
      .map((r) => r.message_id as string)
    if (mergedMsgIds.length === 0) return
    await supabase
      .from('whatsapp_conversations')
      .update({ content: `(fundida na mensagem ${winnerMsg ?? 'seguinte'})` })
      .in('message_id', mergedMsgIds)
      .eq('content', '__processing__')
  } catch (err) {
    console.warn('[merged_placeholder_close_failed]', String((err as any)?.message ?? err))
  }
}
