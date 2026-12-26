/**
 * turnExecutor — PR 2 da refatoração NLP-first.
 *
 * O `turnResolver` é a ÚNICA porta de IA do turno: ele devolve um `TurnPlan`
 * já ancorado (valor com citação), já reconciliado (parcelas) e já validado
 * contra o catálogo da organização.
 *
 * Este arquivo NÃO interpreta nada. Ele só traduz o plano para o contrato
 * `Intent` que o Execute (reception/edit/interaction) e o Render já sabem
 * gravar e responder. Nenhuma regex, nenhuma heurística, nenhuma decisão.
 *
 * REGRA INVIOLÁVEL: se o plano não mapear para um Intent conhecido, devolvemos
 * `null` — quem chama decide o passthrough. Nunca inventamos intenção.
 */

import type { TurnPlan, TurnItem } from './turnResolver.ts'
import type { NumberedEntry } from './contextEnvelope.ts'
import { normalizeEditFieldContract } from './editFieldContract.ts'

/** Contexto factual do turno — só dado, nenhuma decisão. */
export interface TurnExecutionContext {
  /** Lista numerada exibida ao modelo. Índice → id/tabela reais. */
  recentEntries?: NumberedEntry[]
  /** Identidade do catálogo do turno: id → { category, subcategory }. */
  catalogIds?: Record<string, { category: string; subcategory: string }>
  /** I.58: categoria inteira (c*) — só consulta. */
  categoryIds?: Record<string, { category: string }>
}


export interface TurnExecutionMapping {
  intent: Record<string, unknown>
  /** Por que este mapeamento foi escolhido — vai pro trace. */
  reason: string
  items: number
}

/** Citação obrigatória do valor. Em mídia é o trecho ouvido/lido. */
function quoteOf(item: TurnItem): string {
  return (item.amount_quote || item.source_quote || String(item.amount)).trim()
}

/** Descrição curta de um lançamento para micropergunta de cancelamento. */
function describeEntry(entry: NumberedEntry): string {
  const value = Number(entry.amount || 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  })
  return `${entry.description || 'Lançamento'} — ${value}`
}

/**
 * Contrato único de dinheiro: `amount` é SEMPRE o total do lançamento.
 * Quem divide em parcelas é a camada de persistência (`reception`), que faz
 * total ÷ parcelas. Dividir aqui também gerava parcela da parcela
 * (incidente "seguro da casa 10x 99,38" virando 10x R$ 9,94).
 */
/**
 * I.61 — valor de UMA linha de fatura de cartão: a cobrança deste mês, como
 * impressa. Nunca parcela × total (a série já está nas faturas anteriores).
 */
export function invoiceLineValue(item: TurnItem): number {
  // `amount` é a linha impressa (reconcileInstallments não divide em fatura).
  const amt = Number(item.amount)
  if (Number.isFinite(amt) && amt !== 0) return amt
  return Number(item.installment_amount)
}

export function payableAmount(item: TurnItem): number {
  if (item.invoice_month) return invoiceLineValue(item)
  if (item.installments && item.installments > 1) {
    if (Number.isFinite(Number(item.total_amount)) && Number(item.total_amount) > 0) {
      return Number(item.total_amount)
    }
    if (Number.isFinite(Number(item.installment_amount)) && Number(item.installment_amount) > 0) {
      return Number(item.installment_amount) * item.installments
    }
  }
  return item.amount
}

function toEntryIntent(item: TurnItem): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type: item.direction === 'income' ? 'income' : 'expense',
    amount: payableAmount(item),

    amount_source_text: quoteOf(item),
    // Citação literal do item: é ela que ancora a gravação quando a mensagem
    // é áudio/imagem e não existe texto do usuário para validar o valor.
    source_excerpt: (item.source_quote || item.amount_quote || '').trim() || undefined,
    description: item.description,
    confidence: 0.9,
  }
  if (item.category_slug) base.category = item.category_slug
  if (item.subcategory_slug && item.direction === 'expense') base.subcategory = item.subcategory_slug
  if (item.classification_origin) base.classification_origin = item.classification_origin
  // Subcategoria que o modelo julgou necessária e não existe no catálogo:
  // vai como sugestão, o Execute cria/reaproveita sob as regras de auto-create.
  if (!item.subcategory_slug && item.subcategory_suggestion && item.direction === 'expense') {
    base.subcategory_suggestion = item.subcategory_suggestion
  }
  if (item.card && item.direction === 'expense') base.card = item.card
  if (item.observation) base.observation = item.observation
  if (item.date) base.date = item.date
  if (item.installments && item.installments > 1) {
    base.installments = item.installments
    if (item.installments_quote) base.installments_source_text = item.installments_quote
  }
  // Status: só pedido literal do usuário vira 'pago'. A preferência da
  // organização continua soberana e é aplicada dentro do Execute.
  if (item.asks_paid_explicitly === true || item.status_request === 'paid') {
    base.mark_paid_immediately = true
    if (item.date) base.paid_at = item.date
  }
  return base
}

/**
 * O resolver fala o vocabulário do usuário (`card`, `date`); o executor de
 * edição fala o vocabulário do domínio (`credit_card_name`, `due_date`).
 * Sem esta tradução, campos pedidos eram silenciosamente descartados no
 * caminho multi-campo ("troca cartão pro Nubank \ vence dia 25").
 */
export function normalizeEditFields(fields: Record<string, string>): Record<string, string> {
  const normalized = normalizeEditFieldContract(fields)
  const out = { ...normalized.fields }
  if (out.card) {
    out.credit_card_name = out.card
    delete out.card
  }
  if (out.date) {
    out.due_date = out.date
    delete out.date
  }
  return out
}

/**
 * Traduz o plano do resolver para o Intent canônico do Execute.
 * Retorna `null` quando a ação ainda não tem tradução (quem chama faz passthrough).
 */
export function mapTurnPlanToIntent(

  plan: TurnPlan | null,
  ctx: TurnExecutionContext = {},
): TurnExecutionMapping | null {
  if (!plan) return null

  switch (plan.action) {
    case 'registrar': {
      const items = plan.operations ?? []
      if (items.length === 0) return null
      if (items.length === 1) {
        return {
          intent: toEntryIntent(items[0]),
          reason: 'turn_plan_single_entry',
          items: 1,
        }
      }
      return {
        intent: {
          type: 'batch',
          items: items.map((item) => {
            const mapped = toEntryIntent(item) as Record<string, unknown>
            return { ...mapped, type: item.direction === 'income' ? 'income' : 'expense' }
          }),
          confidence: 0.9,
        },
        reason: 'turn_plan_batch',
        items: items.length,
      }
    }

    case 'editar': {
      const updates = normalizeEditFields(plan.fields ?? {})
      const keys = Object.keys(updates)
      if (keys.length === 0) return null
      return {
        intent: {
          type: 'edit_last_entry',
          field_id: keys[0],
          new_value: updates[keys[0]],
          updates,
          confidence: Math.max(0.7, plan.confidence ?? 0.8),
        },
        reason: 'turn_plan_edit',
        items: 0,
      }
    }


    case 'perguntar': {
      const question = (plan.question ?? '').trim()
      if (!question) return null
      return {
        intent: {
          type: 'clarification',
          reason: 'turn_resolver_needs_field',
          question_asked: question,
          confidence: plan.confidence ?? 0.6,
        },
        reason: 'turn_plan_clarification',
        items: 0,
      }
    }

    // Cancelar — os índices vêm da MESMA lista numerada que o modelo viu.
    // Traduzimos índice → id/tabela reais; o Execute só hidrata e confirma.
    // Sem alvo explícito: com UM candidato, cancela; com vários, pergunta
    // citando título e valor. Nunca escolhe sozinho, nunca pede valor.
    case 'cancelar': {
      const entries = ctx.recentEntries ?? []
      if (entries.length === 0) return null
      const targets = (plan.targets ?? [])
        .map((n) => entries.find((e) => e.index === n))
        .filter((e): e is NumberedEntry => !!e)

      if (targets.length === 0) {
        // Índice pedido que não existe na lista NUNCA vira cancelamento de
        // outro lançamento — só ausência de índice abre a resolução por
        // contexto.
        if ((plan.targets ?? []).length > 0) return null
        const candidates = entries.slice(0, 3)
        if (candidates.length === 1) {
          return {
            intent: {
              type: 'action',
              action: 'cancel_last',
              payload: {
                recent_batch_targets: [{ id: candidates[0].id, table: candidates[0].table }],
              },
              confidence: Math.max(0.7, plan.confidence ?? 0.8),
            },
            reason: 'turn_plan_cancel_single_candidate',
            items: 1,
          }
        }
        const question = [
          'Tenho mais de um lançamento recente aqui. Qual deles quer cancelar?',
          '',
          ...candidates.map((c, i) => `${['1️⃣', '2️⃣', '3️⃣'][i] ?? `${i + 1}.`} ${describeEntry(c)}`),
        ].join('\n')
        return {
          intent: {
            type: 'clarification',
            reason: 'turn_resolver_cancel_ambiguous',
            question_asked: question,
            confidence: plan.confidence ?? 0.7,
          },
          reason: 'turn_plan_cancel_ambiguous',
          items: 0,
        }
      }

      return {
        intent: {
          type: 'action',
          action: 'cancel_last',
          payload: { recent_batch_targets: targets.map((e) => ({ id: e.id, table: e.table })) },
          confidence: Math.max(0.7, plan.confidence ?? 0.8),
        },
        reason: 'turn_plan_cancel_by_targets',
        items: targets.length,
      }
    }

    // Consultar — só tópico canônico vira query. Pergunta livre não vira nada
    // aqui (o resolver deveria ter mandado `conversar`).
    case 'consultar': {
      if (!plan.query_topic) return null
      // Foco: a IA devolve o ID do catálogo; o código só TRADUZ id em fato
      // (categoria/subcategoria reais que nós mesmos enviamos). Nunca casa
      // palavra com categoria — isso continua sendo decisão da IA.
      // I.58: c* = categoria inteira (sem subcategoria); s* = par do catálogo.
      const lookup = (id: string): { category: string; subcategory: string } | undefined => {
        const s = ctx.catalogIds?.[id]
        if (s) return s
        const c = ctx.categoryIds?.[id]
        return c ? { category: c.category, subcategory: '' } : undefined
      }
      const focus = plan.query_focus_catalog_id ? lookup(plan.query_focus_catalog_id) : undefined
      // I.11c: vários assuntos na mesma fala — cada id vira um recorte real.
      const focuses = (plan.query_focus_catalog_ids ?? [])
        .map((id) => ({ id, entry: lookup(id) }))
        .filter((f) => !!f.entry)
        .map((f) => ({ catalog_id: f.id, category: f.entry!.category, subcategory: f.entry!.subcategory || null }))
      // I.71: se a IA já escolheu foco no catálogo, o executor abre o recorte
      // (`category_breakdown`) em vez de ignorar o filtro em `expenses_month`/`month_summary`.
      const hasFocus = Boolean(focus) || focuses.length > 0
      const resolvedTopic = (plan.query_topic === 'expenses_month' || plan.query_topic === 'month_summary') && hasFocus
        ? 'category_breakdown'
        : plan.query_topic
      return {
        intent: {
          type: 'query',
          topic: resolvedTopic,
          // Recorte e nível de detalhe vêm da própria frase (NLP), nunca de
          // lista de palavras no código: "resumo de hoje com detalhes".
          filters: {
            ...(plan.query_period ? { period: plan.query_period } : {}),
            ...(plan.query_month ? { month: plan.query_month } : {}),
            ...(plan.query_from ? { from: plan.query_from } : {}),
            ...(plan.query_to ? { to: plan.query_to } : {}),
            ...(plan.query_detailed ? { detailed: true } : {}),
            ...(plan.declared_monthly_income ? { declared_monthly_income: plan.declared_monthly_income } : {}),
            ...(focus
              ? {
                focus_category: focus.category,
                focus_subcategory: focus.subcategory || null,
                focus_catalog_id: plan.query_focus_catalog_id,
              }
              : {}),
            ...(focuses.length > 1 ? { focuses } : {}),
          },
          confidence: Math.max(0.7, plan.confidence ?? 0.8),
        },
        reason: 'turn_plan_query',
        items: 0,
      }
    }


    // Desfazer não passa por aqui: o orquestrador restaura o estado "antes"
    // guardado na memória do turno. Traduzir para Intent seria inventar edição.
    case 'desfazer':
      return null

    // Conversar não toca em dado financeiro: quem chama responde direto com
    // `plan.reply`. Só cai aqui se não houver reply — aí é passthrough.
    case 'conversar':
    default:
      return null
  }
}


/**
 * Um plano só pode virar gravação se estiver completo.
 * Truncamento de saída vira revisão humana, nunca gravação parcial silenciosa.
 */
export function planIsSafeToExecute(
  plan: TurnPlan | null,
  opts: { truncated?: boolean } = {},
): { safe: boolean; reason?: string } {
  if (!plan) return { safe: false, reason: 'no_plan' }
  if (opts.truncated) return { safe: false, reason: 'output_truncated' }
  if (plan.action === 'registrar') {
    if ((plan.operations?.length ?? 0) === 0) return { safe: false, reason: 'no_items' }
    // Cobertura é CONFERÊNCIA, nunca descarte: itens ancorados e válidos são
    // gravados mesmo quando o inventário do áudio não fecha. O que falta vira
    // aviso no recibo (`coverage_note`) — jogar dinheiro fora era pior.

    if (plan.content_kind === 'purchase_document') {
      if (!plan.purchase || plan.operations.length !== 1) return { safe: false, reason: 'invalid_purchase_document' }
      if (Math.abs(plan.purchase.amount - plan.operations[0].amount) > 0.009) {
        return { safe: false, reason: 'purchase_total_mismatch' }
      }
    }
    // Subcategoria ausente não bloqueia dinheiro: o resolver já garante uma
    // categoria L1 válida (recuperada ou `outros`) e o usuário corrige depois.
    if (plan.operations.some((item) => !item.category_slug)) {
      return { safe: false, reason: 'category_pair_missing' }
    }
    // `needs_review` num item ANCORADO (valor citado + descrição) é ressalva,
    // não beco sem saída: grava e avisa. Só bloqueia quando o próprio dinheiro
    // está solto — aí não existe lançamento honesto a fazer.
    const unanchoredReview = plan.operations.some((item) =>
      item.needs_review === true
      && !(Number(item.amount) > 0 && String(item.amount_quote ?? '').trim() && String(item.description ?? '').trim())
    )
    if (unanchoredReview) {
      return { safe: false, reason: 'item_needs_review' }
    }
  }

  return { safe: true }
}

