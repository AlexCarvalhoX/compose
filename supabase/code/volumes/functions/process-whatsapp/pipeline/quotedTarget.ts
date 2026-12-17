/**
 * quotedTarget — Fase 3b: usar o elo gravado na Fase 3a.
 *
 * Quando o usuário responde CITANDO uma mensagem da Axia, o WhatsApp entrega o
 * `stanzaId` da mensagem citada. Se aquela mensagem foi gravada com
 * `message_id` (Fase 3a) e o metadata guarda os lançamentos que ela gerou,
 * conseguimos dizer com certeza: "o usuário apontou o dedo para o item N".
 *
 * Regra inviolável: o código entrega o FATO, nunca a interpretação. Quem lê a
 * frase ("esse é no cartão Sicoob Mayra") continua sendo o modelo — o envelope
 * só ganha um bloco dizendo qual lançamento foi apontado.
 *
 * Sem correspondência (citação antiga, id não gravado, mensagem encaminhada),
 * devolve null e o turno segue exatamente como hoje, pelo `last_entry`.
 *
 * Comportamento permanente (o kill switch AXIA_QUOTED_TARGET foi removido).
 */

import type { ContextEnvelope } from './contextEnvelope.ts'

export interface QuotedTargetResult {
  index: number
  description: string
  amount: number
  entry_id: string
}

// Higienização de flags: citação soberana é comportamento fixo.
function killed(): boolean {
  return false
}

export async function resolveQuotedTarget(args: {
  supabase: any
  phone: string
  quotedStanzaId?: string | null
  quotedFromMe?: boolean
  envelope: ContextEnvelope
}): Promise<QuotedTargetResult | null> {
  const stanzaId = (args.quotedStanzaId ?? '').trim()
  if (!stanzaId || killed()) return null
  // Não filtramos por `quotedFromMe`: nem toda entrega da Evolution traz essa
  // flag confiável. A busca já exige `role = 'assistant'` com aquele
  // `message_id`, então só casa quando a citação é de uma resposta minha.
  if (!args.supabase || !args.envelope?.recent_entries?.length) return null

  // Citação da PRÓPRIA mensagem do usuário (a imagem/áudio/texto que ele
  // mandou e que virou lançamento). O elo aqui é `source_message_id`, que o
  // lançamento já guarda — nenhum custo extra, nenhuma interpretação.
  const bySourceMessage = args.envelope.recent_entries.find(
    (e) => String((e as { source_message_id?: string | null }).source_message_id ?? '') === stanzaId,
  )
  if (bySourceMessage) {
    return {
      index: bySourceMessage.index,
      description: bySourceMessage.description,
      amount: bySourceMessage.amount,
      entry_id: String(bySourceMessage.id),
    }
  }

  try {
    const clean = String(args.phone || '').replace('@s.whatsapp.net', '')
    const phones = Array.from(new Set([args.phone, clean].filter(Boolean))) as string[]
    const { data, error } = await args.supabase
      .from('whatsapp_conversations')
      .select('id, metadata, created_at')
      .in('phone', phones)
      .eq('role', 'assistant')
      .eq('message_id', stanzaId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error || !data) return null

    let refs: string[] = Array.isArray((data.metadata as any)?.entry_refs)
      ? (data.metadata as any).entry_refs.map((v: unknown) => String(v))
      : []

    // Rede de segurança: recibos gravados sem o elo (caminho de mídia antigo)
    // ainda têm `trace_id` no metadata, e o artefato do turno guarda os ids
    // reais. Consulta local, sem custo de IA.
    if (!refs.length) {
      const traceId = String((data.metadata as any)?.trace_id ?? '').trim()
      if (traceId) {
        try {
          const { data: art } = await args.supabase
            .from('whatsapp_turn_artifacts')
            .select('entry_refs')
            .eq('organization_id', args.envelope.organization_id)
            .eq('trace_id', traceId)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle()
          const recovered: string[] = Array.isArray(art?.entry_refs)
            ? art.entry_refs
              .map((v: unknown) => (v && typeof v === 'object' ? String((v as any).id ?? '') : String(v)))
              .filter((v: string) => v.length >= 8)
            : []
          if (recovered.length) {
            refs = recovered
            console.info('[quoted_target_recovered]', JSON.stringify({
              trace_id: traceId, refs: recovered.length,
            }))
          }
        } catch { /* artefato indisponível não pode derrubar o turno */ }
      }
    }

    if (!refs.length) {
      console.info('[quoted_target_missing_refs]', JSON.stringify({
        stanza_tail: stanzaId.slice(-6),
      }))
      return null
    }
    const refSet = new Set(refs)


    const match = args.envelope.recent_entries.find((e) =>
      refSet.has(String(e.id)) || (e.row_ids ?? []).some((rid) => refSet.has(String(rid)))
    )
    if (!match) return null

    return {
      index: match.index,
      description: match.description,
      amount: match.amount,
      entry_id: String(match.id),
    }
  } catch {
    return null
  }
}
