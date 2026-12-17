/**
 * batchSelfDedup — colapso de duplicatas DENTRO do mesmo lote.
 *
 * Bug de produção (cupom Farmácia São João, 28/07/2026): um cupom fiscal
 * NFC-e repete o mesmo valor em várias linhas ("Valor total", "Valor a Pagar",
 * "VALOR PAGO", "VALOR" do comprovante SiTef no rodapé). O OCR devolveu duas
 * linhas idênticas e o parser gerou DOIS lançamentos de R$ 29,90.
 *
 * `batchDedupCheck.ts` só compara contra o histórico de 24h no banco — como os
 * dois itens eram novos, ambos passavam. Este helper fecha o buraco no próprio
 * draft, ANTES de publicar.
 *
 * Escopo deliberadamente estreito (é ajuste fino, não mudança de comportamento):
 *   - só roda quando a origem é MÍDIA (image/audio), onde repetição é artefato
 *     de OCR/transcrição. Em texto digitado, "uber 20 / uber 20" é intencional.
 *   - exige igualdade EXATA de tipo + valor + parcelas + descrição normalizada.
 *   - fail-open: qualquer exceção devolve a lista original intacta.
 */

import type { BatchDraftItem, BatchDraftSource } from '../../process-whatsapp/contracts/batch-draft.ts'

export const SELF_DEDUP_ASSUMPTION =
  'Valor aparecia repetido no comprovante — registrei uma vez só'

function normalizeDescription(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function itemKey(item: BatchDraftItem): string {
  return [
    item.type,
    Number(item.amount_total).toFixed(2),
    Number(item.installments ?? 1),
    normalizeDescription(item.description),
  ].join('|')
}

export interface SelfDedupResult {
  items: BatchDraftItem[]
  collapsed: number
}

export function collapseBatchSelfDuplicates(
  items: BatchDraftItem[],
  source: BatchDraftSource,
  meta?: { trace_id?: string | null },
): SelfDedupResult {
  try {
    if (!Array.isArray(items) || items.length < 2) return { items, collapsed: 0 }
    if (source !== 'image' && source !== 'audio') return { items, collapsed: 0 }

    const seen = new Map<string, BatchDraftItem>()
    const out: BatchDraftItem[] = []
    let collapsed = 0

    for (const item of items) {
      const key = itemKey(item)
      const existing = seen.get(key)
      if (!existing) {
        seen.set(key, item)
        out.push(item)
        continue
      }
      collapsed++
      const assumptions = existing.assumptions ?? []
      if (!assumptions.includes(SELF_DEDUP_ASSUMPTION)) {
        existing.assumptions = [...assumptions, SELF_DEDUP_ASSUMPTION]
      }
      console.info('[batch_self_dedup_collapsed]', JSON.stringify({
        source,
        amount: item.amount_total,
        description: item.description,
        trace_id: meta?.trace_id ?? null,
      }))
    }

    return { items: out, collapsed }
  } catch (_e) {
    return { items, collapsed: 0 }
  }
}
