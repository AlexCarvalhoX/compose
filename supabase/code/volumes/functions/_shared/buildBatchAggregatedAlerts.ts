/**
 * buildBatchAggregatedAlerts — agregador único de alertas pós-registro pra LOTES.
 *
 * Por que existe (Fix 31):
 *   Antes, cada caminho que registrava lotes (legacy `finalizeBatchAutoRegisterHandoff`,
 *   pipeline-v2 `case 'batch_recorded'`, pipeline-v2 `multimodal_direct → batch_recorded`)
 *   tinha que reimplementar o "agrupar por cartão / agrupar por categoria → chamar
 *   buildPostRegistrationAlerts por grupo → concatenar". Isso gerou DRIFT:
 *   alguns caminhos esqueceram completamente de chamar (pipeline-v2:2601), outros
 *   chamaram com shape errado.
 *
 *   Agora UM helper canônico recebe os items do commit, agrega, e devolve
 *   `{ text, menu_context, telemetry }`. Toda nova rota DEVE usar este helper.
 *   O Invariante 3 (cobertura de alertas em batch) fiscaliza isso no CI.
 *
 * Telemetria estruturada (sempre emitida via console.info):
 *   - quantos cartões agregados, quantos itens por cartão
 *   - quais cartões estouraram limite (úteis pra dashboard de SLO)
 *   - se a função foi chamada mas devolveu vazio (silêncio suspeito)
 */

import { buildPostRegistrationAlerts, type PostRegAlertEntry, type PostRegAlertOutput } from './postRegistrationAlerts.ts'
import { formatAlertBlock } from './messages.ts'


export interface BatchAlertItem {
  /** id da conta_pagar/conta_receber (não da transaction) */
  id?: string | null
  type?: 'expense' | 'income' | string
  amount?: number | null
  /** alguns chamadores legados usam amount_total — aceitamos */
  amount_total?: number | null
  category?: string | null
  category_display?: string | null
  category_display_name?: string | null
  subcategory?: string | null
  subcategory_display?: string | null
  subcategory_display_name?: string | null
  credit_card_id?: string | null
  card_id?: string | null
  card_name?: string | null
  credit_limit?: number | null
  billing_month?: string | null
  description?: string | null
}

export interface BatchAlertContext {
  organizationId: string
  /** Telefone do WhatsApp — habilita a cadência durável de aviso (Move A.1). */
  phone?: string | null
  /** YYYY-MM-DD em BRT — passe `todayBRT()` */
  today: string
  /** opcional: trace_id pra logs estruturados */
  traceId?: string | null
  /** opcional: rótulo do caminho que chamou (pra debugar de onde veio) */
  callSite?: string | null
  /**
   * 'full'    — texto completo por grupo (comportamento histórico).
   * 'summary' — recibo enxuto no WhatsApp: no máximo 3 linhas de estouro +
   *             1 linha de tendência; o detalhe vai em `details` (tela de
   *             conferência). Default para lotes.
   */
  format?: 'full' | 'summary'
}

export interface BatchAlertDetail {
  severity: string
  kind: string | null
  label: string | null
  /** Texto do WhatsApp com markdown removido — pronto pra UI. */
  text: string
}

export interface BatchAlertResult {
  text: string
  /** Alertas completos para a tela de conferência (Magic Link). */
  details: BatchAlertDetail[]
  menu_context: PostRegAlertOutput['menu_context']
  telemetry: {
    items_total: number
    cards_aggregated: number
    categories_aggregated: number
    alerts_emitted: number
    alerts_total_chars: number
    cards_over_limit: string[] // nomes dos cartões que estouraram
  }
}

/** Resolve credit_card_id aceitando legados (`card_id`). */
function resolveCardId(it: BatchAlertItem): string | null {
  return it.credit_card_id ?? it.card_id ?? null
}

/** Resolve display name de categoria aceitando ambas convenções (display vs display_name). */
function resolveCategoryDisplay(it: BatchAlertItem): string | null {
  return it.category_display ?? it.category_display_name ?? null
}

function resolveSubcategoryDisplay(it: BatchAlertItem): string | null {
  return it.subcategory_display ?? it.subcategory_display_name ?? null
}

function resolveAmount(it: BatchAlertItem): number {
  return Number(it.amount ?? it.amount_total ?? 0)
}

/**
 * Agrupa por cartão e por categoria; chama `buildPostRegistrationAlerts` por grupo;
 * concatena `text` e propaga `menu_context` (apenas o primeiro encontrado, pra evitar
 * conflito de menu).
 *
 * SEMPRE emite log `[batch_post_reg_alerts]` com telemetria — mesmo se zero alertas.
 */
export async function buildBatchAggregatedAlerts(
  supabase: any,
  items: BatchAlertItem[],
  ctx: BatchAlertContext,
): Promise<BatchAlertResult> {
  const telemetry = {
    items_total: items?.length ?? 0,
    cards_aggregated: 0,
    categories_aggregated: 0,
    alerts_emitted: 0,
    alerts_total_chars: 0,
    cards_over_limit: [] as string[],
  }

  if (!items || items.length === 0) {
    console.info('[batch_post_reg_alerts]', JSON.stringify({
      trace_id: ctx.traceId ?? null,
      call_site: ctx.callSite ?? null,
      ...telemetry,
      reason: 'no_items',
    }))
    return { text: '', details: [], menu_context: null, telemetry }
  }

  const byCard = new Map<string, { card_name: string | null; total: number; sample: BatchAlertItem }>()
  const byCategory = new Map<string, { category: string; categoryDisplay: string | null; total: number; sample: BatchAlertItem }>()

  for (const it of items) {
    const cardId = resolveCardId(it)
    if (cardId) {
      const cur = byCard.get(cardId) ?? { card_name: it.card_name ?? null, total: 0, sample: it }
      cur.total += resolveAmount(it)
      // Garante que sample tenha credit_limit se algum item dentro do grupo trouxer
      if (cur.sample.credit_limit == null && it.credit_limit != null) cur.sample = it
      byCard.set(cardId, cur)
    }
    if (it?.category && !cardId) {
      const k = String(it.category)
      const cur = byCategory.get(k) ?? {
        category: it.category!,
        categoryDisplay: resolveCategoryDisplay(it),
        total: 0,
        sample: it,
      }
      cur.total += resolveAmount(it)
      byCategory.set(k, cur)
    }
  }

  telemetry.cards_aggregated = byCard.size
  telemetry.categories_aggregated = byCategory.size

  const alertChunks: string[] = []
  const collected: PostRegAlertEntry[] = []
  let firstMenuContext: PostRegAlertOutput['menu_context'] = null

  // 1. Cartões: 1 chamada por cartão (cada uma checa limite real via SQL).
  for (const [cardId, agg] of byCard) {
    try {
      const out = await buildPostRegistrationAlerts(supabase, ctx.organizationId, {
        amount: agg.total,
        category: agg.sample.category ?? null,
        subcategory: agg.sample.subcategory ?? null,
        categoryDisplay: resolveCategoryDisplay(agg.sample),
        subcategoryDisplay: resolveSubcategoryDisplay(agg.sample),
        credit_card_id: cardId,
        credit_card_name: agg.card_name,
        // Inerte para o cálculo: o limite comprometido vem da view
        // `v_credit_card_commitment` dentro de buildPostRegistrationAlerts.
        // Recibo único e recibo de lote leem o MESMO número.
        credit_limit: agg.sample.credit_limit ?? null,

        billing_month: agg.sample.billing_month ?? null,
        description: agg.sample.description ?? null,
        today: ctx.today,
        excludeId: null,
        phone: ctx.phone ?? null,
      })
      for (const a of out.alerts ?? []) collected.push({ ...a, kind: a.kind ?? 'card', label: a.label ?? agg.card_name ?? null })
      if (out.text) {
        alertChunks.push(out.text)
        // Detecta estouro pra telemetria
        if (out.text.includes('Limite estourado') || out.text.includes('no teto')) {
          if (agg.card_name) telemetry.cards_over_limit.push(agg.card_name)
        }
      }
      if (!firstMenuContext && out.menu_context) firstMenuContext = out.menu_context
    } catch (e) {
      console.warn('[batch_post_reg_alerts] card alert failed', JSON.stringify({
        trace_id: ctx.traceId ?? null,
        card_id: cardId,
        card_name: agg.card_name,
        error: (e as Error).message,
      }))
    }
  }

  // 2. Categorias (sem cartão): orçamento + ritmo + comparação.
  for (const [, agg] of byCategory) {
    try {
      const out = await buildPostRegistrationAlerts(supabase, ctx.organizationId, {
        amount: agg.total,
        category: agg.category,
        subcategory: null,
        categoryDisplay: agg.categoryDisplay,
        subcategoryDisplay: null,
        credit_card_id: null,
        credit_card_name: null,
        credit_limit: null,
        billing_month: null,
        description: agg.sample.description ?? null,
        today: ctx.today,
        excludeId: null,
        phone: ctx.phone ?? null,
      })
      for (const a of out.alerts ?? []) {
        collected.push({ ...a, label: a.label ?? agg.categoryDisplay ?? agg.category })
      }
      if (out.text) alertChunks.push(out.text)
      if (!firstMenuContext && out.menu_context) firstMenuContext = out.menu_context
    } catch (e) {
      console.warn('[batch_post_reg_alerts] category alert failed', JSON.stringify({
        trace_id: ctx.traceId ?? null,
        category: agg.category,
        error: (e as Error).message,
      }))
    }
  }

  const details: BatchAlertDetail[] = collected.map((a) => ({
    severity: a.severity,
    kind: a.kind ?? null,
    label: a.label ?? null,
    text: stripMarkdown(a.text),
  }))

  const format = ctx.format ?? 'summary'
  const text = format === 'summary'
    ? buildSummaryText(collected)
    : alertChunks.join('')

  telemetry.alerts_emitted = collected.length
  telemetry.alerts_total_chars = text.length

  console.info('[batch_post_reg_alerts]', JSON.stringify({
    trace_id: ctx.traceId ?? null,
    call_site: ctx.callSite ?? null,
    format,
    ...telemetry,
    any_card_over_limit: telemetry.cards_over_limit.length > 0,
  }))

  // No modo resumo, o menu contextual de orçamento não é propagado: o convite
  // conversacional ("liste as compras de X") só faz sentido em lançamento único.
  return { text, details, menu_context: format === 'summary' ? null : firstMenuContext, telemetry }
}

/** Remove markdown do WhatsApp (*negrito*, _itálico_) pra exibição em UI. */
export function stripMarkdown(text: string): string {
  return text.replace(/\*(.+?)\*/g, '$1').replace(/_(.+?)_/g, '$1').trim()
}

const MAX_SUMMARY_LINES = 3

/**
 * Recibo enxuto de lote (Move I.14): a MESMA linha do caminho de item único,
 * pelo MESMO formatador. Nada de dialeto de lote ("nesse lote", bullets `•`,
 * formatador de moeda local) e nada de convite conversacional — o bloco mostra
 * fato; quem fala é a Axia no `reply`.
 */
export function buildSummaryText(alerts: PostRegAlertEntry[]): string {
  if (!alerts.length) return ''

  const dedupByLabel = <T extends PostRegAlertEntry>(list: T[]) => {
    const seen = new Set<string>()
    return list.filter((a) => {
      const key = `${a.kind ?? 'x'}:${(a.label ?? a.text).toLowerCase()}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  const overs = dedupByLabel(alerts.filter((a) => a.kind === 'budget_over'))
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
  const cards = dedupByLabel(alerts.filter((a) => a.kind === 'card' && a.severity === '⛔'))
  const trends = dedupByLabel(alerts.filter((a) => a.kind === 'trend'))
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))

  return formatAlertBlock([...cards, ...overs, ...trends], MAX_SUMMARY_LINES)
}
