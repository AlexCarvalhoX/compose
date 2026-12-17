/**
 * A citação é FATO, não interpretação — e estava sendo destruída na fusão.
 *
 * O vencedor da coalescência (quiet window ou fragmento de texto) carrega o
 * texto de todos, mas o `raw_payload` preservado é só o dele. Quando quem
 * citou a imagem não é o vencedor (20/08/2026, trace 9bf3c8a7: "Mochila 180"
 * respondendo à foto), o `contextInfo` some antes do pipeline,
 * `quoted_message_id` chega nulo e o envelope cai no fallback por recência —
 * apontando para o áudio errado.
 *
 * Não há decisão nova aqui: o merge apenas CONSERVA a citação de qualquer job
 * do grupo, no mesmo lugar onde o extrator de `process-whatsapp` já procura.
 */
export function getJobQuoteContext(job: any): any | null {
  const m = job?.raw_payload?.data?.message
  const ctx = m?.extendedTextMessage?.contextInfo
    || m?.imageMessage?.contextInfo
    || m?.documentMessage?.contextInfo
    || m?.documentWithCaptionMessage?.message?.documentMessage?.contextInfo
    || m?.audioMessage?.contextInfo
    || m?.contextInfo
    || job?.raw_payload?.data?.contextInfo
    || null
  return ctx && ctx.stanzaId ? ctx : null
}

export function preserveQuoteContext(winner: any, group: any[]): void {
  if (!winner) return
  if (getJobQuoteContext(winner)) return
  const donor = group.find((j) => j && j !== winner && j.id !== winner.id && getJobQuoteContext(j))
  if (!donor) return
  const ctx = getJobQuoteContext(donor)
  if (!winner.raw_payload) winner.raw_payload = {}
  if (!winner.raw_payload.data) winner.raw_payload.data = {}
  if (!winner.raw_payload.data.message) winner.raw_payload.data.message = {}
  winner.raw_payload.data.message.contextInfo = ctx
  console.log('[coalesce_quote_preserved]', JSON.stringify({
    winner_id: winner.id,
    donor_id: donor.id,
    quoted_stanza_id: ctx?.stanzaId ?? null,
  }))
}
