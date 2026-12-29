/**
 * Post-registration alerts — shared between legacy agent (index.ts) and Pipeline V2.
 *
 * Após registrar uma despesa, audita o estado financeiro e devolve até 3 alertas
 * curtos (limite cartão, orçamento, atípica, duplicidade soft, saldo do mês).
 * Se nada disparar, retorna { text: '', menu: null }. Sempre tenta com try/catch
 * individual por checagem — uma falha não bloqueia as demais nem o fluxo.
 *
 * RETORNO V6:
 *   - `text`  : bloco de texto a anexar ao recibo (string vazia se nada disparar)
 *   - `menu`  : LastMenuOption[] funcional (a ser persistido via recordLastMenu)
 *               OU null quando nenhum alerta gera menu numerado (atípica, dup,
 *               saldo). Quando o orçamento estoura, retornamos as 4 ações
 *               clássicas (listar, comparar, sugerir, alerta diário).
 */

import type { LastMenuOption } from './whatsappInterceptor.ts'
import { formatBRL, formatAlertBlock, formatAlertLine, type AlertFact } from './messages.ts'
import { normalizeCategoriaSlug } from './categorySlug.ts'
import { cleanMarkdownForPush, sendFinancialPush, type FinancialPushCategory } from './financialPushAlert.ts'
import { claimNotice } from './whatsapp/noticeMemory.ts'
import { mark } from './observability/mark.ts'
import { spendDateOrFilter } from './spendDate.ts'
import { todayBRT } from './dateUtils.ts'

function addDaysIso(iso: string, delta: number): string {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}


/**
 * Helper compartilhado: encontra o orçamento ativo (do mês corrente) que cobre
 * `categorySlug`, considerando TANTO match exato quanto orçamento COMBINADO
 * (coluna `combined_categories` jsonb).
 *
 * Sem isso, lançamentos de Transporte não enxergam o budget "Veículo +
 * Transporte" e o pipeline dispara CTA "Quer um orçamento?" achando que não
 * existe — bug do print de 27/06/2026.
 */
interface ActiveBudget {
  id: string
  monthly_limit: number
  category: string
  subcategoria: string | null
  combined_categories: Array<{ category: string; subcategoria?: string | null }> | null
  isCombined: boolean
  /** Slugs de TODAS as categorias cobertas (single = [category]; combined = todas do array). */
  allCategorySlugs: string[]
  /** Label de exibição: nome da categoria simples OU "Veículo + Transporte" no combined. */
  displayLabel: string
}

async function findActiveBudgetForCategory(
  supabase: any,
  orgId: string,
  monthYear: string,
  categorySlug: string,
): Promise<ActiveBudget | null> {
  const wantedSlug = normalizeCategoriaSlug(categorySlug)
  if (!wantedSlug) return null

  // (1) Match exato — caminho rápido e dominante.
  const { data: exact } = await supabase
    .from('budgets')
    .select('id, monthly_limit, category, subcategoria, combined_categories')
    .eq('organization_id', orgId)
    .eq('month_year', monthYear)
    .ilike('category', wantedSlug)
    .maybeSingle()
  if (exact && exact.monthly_limit && exact.monthly_limit > 0) {
    return {
      id: String(exact.id),
      monthly_limit: Number(exact.monthly_limit),
      category: exact.category,
      subcategoria: exact.subcategoria ?? null,
      combined_categories: null,
      isCombined: false,
      allCategorySlugs: [normalizeCategoriaSlug(exact.category) || exact.category],
      displayLabel: exact.category,
    }
  }

  // (2) Combinado — pega todos os budgets do mês com combined_categories e
  //     filtra em JS por slug (não dá pra fazer match server-side confiável
  //     porque o jsonb armazena display names com til/capitalização).
  const { data: combos } = await supabase
    .from('budgets')
    .select('id, monthly_limit, category, subcategoria, combined_categories')
    .eq('organization_id', orgId)
    .eq('month_year', monthYear)
    .not('combined_categories', 'is', null)
  for (const b of (combos || [])) {
    if (!b.monthly_limit || b.monthly_limit <= 0) continue
    const items = Array.isArray(b.combined_categories) ? b.combined_categories : []
    const slugs = items
      .map((it: any) => normalizeCategoriaSlug(it?.category))
      .filter((s: string | null): s is string => !!s)
    if (!slugs.includes(wantedSlug)) continue
    const labels = items
      .map((it: any) => String(it?.category || '').trim())
      .filter((s: string) => s.length > 0)
    return {
      id: String(b.id),
      monthly_limit: Number(b.monthly_limit),
      category: b.category,
      subcategoria: b.subcategoria ?? null,
      combined_categories: items,
      isCombined: true,
      allCategorySlugs: Array.from(new Set(slugs)),
      displayLabel: labels.join(' + ') || b.category,
    }
  }

  return null
}

export interface PostRegAlertCtx {
  amount: number
  category: string | null
  subcategory?: string | null
  /** Display name resolvido (com til/capitalização). Quando ausente, usa fallback do slug. */
  categoryDisplay?: string | null
  subcategoryDisplay?: string | null
  credit_card_id: string | null
  credit_card_name?: string | null
  credit_limit?: number | null
  billing_month?: string | null
  description: string | null
  today: string // YYYY-MM-DD BRT
  excludeId?: string | null // recém-inserido (não conta como duplicata de si mesmo)
  /** user_id do usuário que acabou de registrar. Se omitido, push resolve via owner da org. */
  user_id?: string | null
  /**
   * Telefone do WhatsApp. Presente = o canal de texto respeita cadência
   * durável (Move A.1). Ausente = comportamento de sempre (push/app).
   */
  phone?: string | null
}

/**
 * Entrada estruturada de alerta. `kind`/`label`/`value` existem para que
 * consumidores de LOTE possam condensar (resumo no WhatsApp, detalhe na tela)
 * sem precisar reparsear o texto formatado.
 */
export interface PostRegAlertEntry extends AlertFact {
  priority: number
  severity: '⛔' | '⚠️' | '📊' | '♻️' | '💸' | '📈' | '🔁' | '⚡'
  /** Linha renderizada por `formatAlertLine` — nunca escrita à mão numa branch. */
  text: string
  /** Valor numérico relevante (estouro em R$, % acima, etc.) usado pra ordenar lote. */
  value?: number
}


export interface PostRegAlertOutput {
  text: string
  /** Alertas estruturados já filtrados/priorizados (mesmos que compõem `text`). */
  alerts: PostRegAlertEntry[]
  menu: LastMenuOption[] | null
  /** slug+display da categoria que gerou o menu (pra resolvers contextualizarem) */
  menu_context?: { category: string; categoryDisplay: string; pct: number } | null
  /**
   * Fix 32 — Quando dup-alert dispara, exporta o ID do lançamento "anterior"
   * (o suspeito de ser duplicata) pra que o pipeline persista como pending
   * target. Assim "cancela esse lançamento" resolve sem ambiguidade.
   *
   * Null quando dup-alert não disparou.
   */
  dup_hint?: {
    id: string
    table: 'contas_pagar' | 'contas_receber'
    valor: number
    descricao: string | null
  } | null
}

/**
 * Ritmo conta COMPRA, não parcela.
 *
 * Cada série (`recurrence_group_id`) é uma compra só; sem série, a própria linha
 * é a compra. O gasto da compra parcelada é o TOTAL (valor da parcela ×
 * `total_parcelas`), contado uma única vez.
 */
export function groupPurchases(
  rows: Array<{ id?: string; valor?: any; recurrence_group_id?: string | null; total_parcelas?: any; credit_card_id?: string | null }>,
): { count: number; sum: number } {
  const seen = new Map<string, number>()
  for (const r of rows || []) {
    const valor = Number(r.valor || 0)
    const parcelas = Number(r.total_parcelas || 0)
    // Mesma regra de groupSpendRows: só série no cartão vira uma compra pelo total.
    const isSeries = !!r.credit_card_id && !!r.recurrence_group_id && parcelas > 1
    const key = ((r.credit_card_id && r.recurrence_group_id) || r.id || Math.random().toString(36)) as string
    if (seen.has(key)) continue
    seen.set(key, isSeries ? valor * parcelas : valor)
  }
  let sum = 0
  for (const v of seen.values()) sum += v
  return { count: seen.size, sum }
}


export async function buildPostRegistrationAlerts(
  supabase: any,
  orgId: string,
  ctx: PostRegAlertCtx,
): Promise<PostRegAlertOutput> {
  const alerts: PostRegAlertEntry[] = []
  /**
   * Move I.14 — a branch declara o FATO; a linha sai do formatador único.
   * Nenhuma branch monta string de aviso.
   */
  const pushAlert = (fact: Omit<PostRegAlertEntry, 'text'>) => {
    alerts.push({ ...fact, text: formatAlertLine(fact as AlertFact) })
  }

  type BudgetCtx = { category: string; categoryDisplay: string; pct: number }
  let budgetMenuCtx: BudgetCtx | null = null
  const monthYear = (ctx.today || '').slice(0, 7) // YYYY-MM
  const monthStart = monthYear + '-01'
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()

  // Display name resolvido (com til/capitalização). Fallback: capitaliza slug.
  // Evita "Alimentacao" sem til ou "outros" minúsculo.
  const catDisplay = ctx.categoryDisplay
    || (ctx.category ? ctx.category.charAt(0).toUpperCase() + ctx.category.slice(1) : '')

  // ── 1. Cartão: limite comprometido (FONTE ÚNICA) ────────────────────────
  // O número sai da view `v_credit_card_commitment` — a MESMA que /meus-cartoes,
  // /contas-a-pagar e o dashboard leem. Regra da view: fatura do mês ativo (pelo
  // `closing_day`) + parcelas futuras reais (`total_parcelas > 1`). Assinaturas
  // recorrentes futuras NÃO entram (o banco só reserva quando a fatura fecha).
  // PROIBIDO somar `contas_pagar` por `billing_month` aqui: era o que fazia a
  // Axia dizer 89% enquanto o app mostrava 40% no mesmo cartão (21/08/2026).
  const cardCheck = (async () => {
    if (!ctx.credit_card_id) return
    try {
      let cardName = ctx.credit_card_name ?? null
      if (!cardName) {
        const { data: card } = await supabase
          .from('credit_cards')
          .select('name')
          .eq('id', ctx.credit_card_id)
          .maybeSingle()
        cardName = card?.name ?? null
      }
      if (!cardName) return

      const { data: commitment } = await supabase
        .from('v_credit_card_commitment')
        .select('credit_limit, comprometido')
        .eq('card_id', ctx.credit_card_id)
        .maybeSingle()
      // Sem linha na view (cartão recém-criado / sem limite) → silêncio.
      // Número errado é pior que aviso nenhum.
      if (!commitment) return
      const limit = Number((commitment as any).credit_limit || 0)
      const used = Number((commitment as any).comprometido || 0)
      if (!limit || limit <= 0) return

      // Comparação por VALOR ABSOLUTO (não por % arredondado).
      // Bug histórico: Math.round((4999.80/5000)*100) = 100 → entrava no branch
      // de "comprometimento alto" exibindo "100%" mesmo restando R$ 0,20 do limite,
      // ou (no branch de orçamento equivalente) gerava "estourou em -R$ 0,47".
      const usedRatio = used / limit
      const over = used - limit                                                // > 0 = estouro real
      const pctDisplay = (usedRatio * 100).toFixed(usedRatio >= 0.995 && usedRatio < 1 ? 1 : 0)

      const cardFact = {
        kind: 'card' as const,
        label: cardName,
        spent: used,
        limit,
        pct: pctDisplay,
        note: 'fatura atual + parcelas futuras',
      }


      if (over >= 0.01 && usedRatio >= 2) {
        // Estouro grave (≥ 200%)
        pushAlert({ priority: 20, severity: '⛔', value: over, ...cardFact })
      } else if (over >= 0.01) {
        // Estouro real (qualquer valor positivo ≥ 1 centavo)
        pushAlert({ priority: 22, severity: '⛔', value: over, ...cardFact })
      } else if (usedRatio >= 0.95) {
        // No teto sem estourar — NÃO usar "100%" (que arredondaria de 99,8%)
        pushAlert({ priority: 25, severity: '⚠️', value: limit - used, ...cardFact })
      } else if (usedRatio >= 0.85) {
        pushAlert({ priority: 50, severity: '⚠️', value: limit - used, ...cardFact })
      } else {
        // Marcos informativos (30/50/70) — disparam APENAS quando o lançamento
        // atual cruza o marco. prevRatio = (used - amount) / limit. Sem estado
        // persistido, sem schema novo. Maior marco cruzado vence.
        const ctxAmt = Number(ctx.amount || 0)
        const prevRatio = limit > 0 ? Math.max(0, (used - ctxAmt) / limit) : 0
        const milestones: Array<{ pct: number; priority: number; severity: '⚠️' | '📊' }> = [
          { pct: 0.70, priority: 76, severity: '⚠️' },
          { pct: 0.50, priority: 78, severity: '📊' },
          { pct: 0.30, priority: 80, severity: '📊' },
        ]
        for (const m of milestones) {
          if (prevRatio < m.pct && usedRatio >= m.pct) {
            pushAlert({ priority: m.priority, severity: m.severity, value: used, ...cardFact })
            console.info('[card_milestone]', JSON.stringify({
              card_id: ctx.credit_card_id,
              prev_pct: Math.round(prevRatio * 100),
              new_pct: Math.round(usedRatio * 100),
              milestone: Math.round(m.pct * 100),
            }))
            break // só o marco mais alto cruzado
          }
        }
      }

    } catch (e) {
      console.warn('🔔 alert:card failed:', (e as any)?.message || e)
    }
  })()

  // ── 2. Orçamento da categoria do mês CORRENTE ───────────────────────────
  // CORREÇÃO: orçamento é só do mês corrente — NÃO soma parcelas futuras.
  // Bug anterior usava gte(monthStart) sem teto, somando parcelas de meses
  // seguintes e gerando alertas de 1056% / R$ 244 mil. Agora janela [start, next).
  const budgetCheck = (async () => {
    if (!ctx.category || ctx.category === 'outros') return
    try {
      const budget = await findActiveBudgetForCategory(supabase, orgId, monthYear, ctx.category)
      if (!budget) return

      // Janela exata do mês corrente: [monthStart, nextMonthStart).
      const [yStr, mStr] = monthYear.split('-')
      const yNum = Number(yStr)
      const mNum = Number(mStr)
      const nextY = mNum === 12 ? yNum + 1 : yNum
      const nextM = mNum === 12 ? 1 : mNum + 1
      const nextMonthStart = `${nextY}-${String(nextM).padStart(2, '0')}-01`

      // Quando combinado, soma TODAS as categorias cobertas pelo orçamento —
      // é o mesmo cálculo do card "Veículo + Transporte" em /orcamentos.
      const spentQuery = supabase
        .from('contas_pagar')
        .select('valor')
        .eq('organization_id', orgId)
        .neq('status', 'cancelado')
        .gte('data_vencimento', monthStart)
        .lt('data_vencimento', nextMonthStart)
      const { data: spentItems } = budget.isCombined
        ? await spentQuery.in('categoria', budget.allCategorySlugs)
        : await spentQuery.ilike('categoria', ctx.category)
      const spent = (spentItems || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
      const limit = budget.monthly_limit
      const catLabel = budget.isCombined ? budget.displayLabel : catDisplay

      // Comparação por VALOR ABSOLUTO (não por % arredondado).
      const usedRatio = spent / limit
      const over = spent - limit
      const pctDisplay = (usedRatio * 100).toFixed(usedRatio >= 0.995 && usedRatio < 1 ? 1 : 0)

      if (usedRatio > 9.99) {
        console.info('[budget_alert_capped]', JSON.stringify({
          org_id: orgId, category: ctx.category, combined: budget.isCombined,
          spent, limit, ratio: Number(usedRatio.toFixed(2)),
        }))
      }

      const ctxAmount = Number((ctx as any).amount || 0)
      if (ctxAmount > 0 && limit > 0 && (ctxAmount / limit) < 0.01 && usedRatio < 0.80) return

      const budgetFact = { label: catLabel, spent, limit, pct: pctDisplay }

      if (over >= 0.01) {
        pushAlert({ priority: 30, severity: '⛔', kind: 'budget_over', value: over, ...budgetFact })
        budgetMenuCtx = { category: ctx.category, categoryDisplay: catLabel, pct: Math.min(999, Math.round(usedRatio * 100)) }
      } else if (usedRatio >= 0.95) {
        pushAlert({ priority: 35, severity: '⚠️', kind: 'budget_near', value: limit - spent, ...budgetFact })
        budgetMenuCtx = { category: ctx.category, categoryDisplay: catLabel, pct: 99 }
      } else if (usedRatio >= 0.80) {
        pushAlert({ priority: 60, severity: '⚠️', kind: 'budget_pace', value: Math.round(usedRatio * 100), ...budgetFact })
        budgetMenuCtx = { category: ctx.category, categoryDisplay: catLabel, pct: Math.round(usedRatio * 100) }
      }

    } catch (e) {
      console.warn('🔔 alert:budget failed:', (e as any)?.message || e)
    }
  })()

  // ── 3. Comparação mensal por categoria (este mês × mês passado) ─────────
  // Se a categoria deu salto ≥30% em relação ao mesmo período do mês passado
  // (mesma janela de dias decorridos), alerta proativo.
  const monthCompareCheck = (async () => {
    if (!ctx.category || ctx.category === 'outros') return
    try {
      const today = new Date(ctx.today + 'T12:00:00Z')
      const dayOfMonth = today.getUTCDate()
      const prevMonthEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0))
      const prevMonthStart = new Date(Date.UTC(prevMonthEnd.getUTCFullYear(), prevMonthEnd.getUTCMonth(), 1))
      const prevWindowEnd = new Date(Date.UTC(
        prevMonthEnd.getUTCFullYear(),
        prevMonthEnd.getUTCMonth(),
        Math.min(dayOfMonth, prevMonthEnd.getUTCDate()),
      ))
      const prevStartIso = prevMonthStart.toISOString().slice(0, 10)
      const prevEndIso = prevWindowEnd.toISOString().slice(0, 10)

      const [{ data: thisMonth }, { data: lastMonth }] = await Promise.all([
        supabase
          .from('contas_pagar')
          .select('valor')
          .eq('organization_id', orgId)
          .neq('status', 'cancelado')
          .ilike('categoria', ctx.category)
          .gte('data_vencimento', monthStart)
          .lte('data_vencimento', ctx.today),
        supabase
          .from('contas_pagar')
          .select('valor')
          .eq('organization_id', orgId)
          .neq('status', 'cancelado')
          .ilike('categoria', ctx.category)
          .gte('data_vencimento', prevStartIso)
          .lte('data_vencimento', prevEndIso),
      ])
      const sumThis = (thisMonth || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
      const sumPrev = (lastMonth || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
      if (sumPrev <= 0 || sumThis <= 0) return
      const deltaPct = Math.round(((sumThis - sumPrev) / sumPrev) * 100)
      if (deltaPct < 30) return
      // Guardrail: variações absurdas (>500%) indicam dados de teste/anomalia.
      // Não polui o usuário com "11257% acima"; segura o alerta.
      if (deltaPct > 500) return
      const catLabel = catDisplay
      pushAlert({
        priority: 70,
        severity: '📈',
        kind: 'trend',
        label: catLabel,
        spent: sumThis,
        prev: sumPrev,
        pct: `+${deltaPct}`,
        value: deltaPct,
      })

    } catch (e) {
      console.warn('🔔 alert:monthCompare failed:', (e as any)?.message || e)
    }
  })()

  // ── 4. Ritmo da categoria na semana (3º+ lançamento em 7 dias) ──────────
  // Tom: observação descritiva, nunca julgamento. Se a categoria não tem
  // orçamento cadastrado, sugere criar (sem pressionar). Variações pra não
  // soar repetitivo na sequência.
  const weekRhythmCheck = (async () => {
    if (!ctx.category || ctx.category === 'outros') return
    try {
      // FIX (Invariante 3 reforçado): contar pelo `created_at` (quando o lançamento
      // ENTROU no sistema), não por `data_vencimento` — senão parcelas futuras de
      // cartão de crédito inflam a contagem ("11ª de Serviços essa semana" quando
      // foram só 2 lançamentos reais com 9 parcelas espalhadas).
      // Também EXCLUI `classification_source = 'import'` — importação de fatura
      // não conta como ritmo orgânico do usuário.
      // Uma COMPRA é um lançamento; parcela não é. As 4 linhas de um 4× nascem
      // no mesmo instante e faziam a contagem virar "4 lançamentos em 7 dias"
      // com o total da própria compra (21/08/2026). Agrupa por série.
      // I.58: a janela é a DATA DO GASTO (compra no cartão / vencimento fora
      // dele), a mesma da consulta "quais são esses gastos?" — o número do
      // aviso e o da consulta são o mesmo fato. Hoje e os 6 dias anteriores (BRT).
      const todayBrt = todayBRT()
      const weekStart = addDaysIso(todayBrt, -6)
      const weekEndExclusive = addDaysIso(todayBrt, 1)
      const [{ data }, existingBudget] = await Promise.all([
        supabase
          .from('contas_pagar')
          .select('id, valor, created_at, recurrence_group_id, total_parcelas, classification_source, credit_card_id, data_compra, data_vencimento')
          .eq('organization_id', orgId)
          .neq('status', 'cancelado')
          .neq('classification_source', 'import')
          .ilike('categoria', ctx.category)
          .or(spendDateOrFilter(weekStart, weekEndExclusive)),
        findActiveBudgetForCategory(supabase, orgId, monthYear, ctx.category),
      ])
      const { count, sum: sumWeek } = groupPurchases(data || [])
      if (count < 3) return
      // Guardrail: contagens absurdas (>50 lançamentos em 7d) = dados de teste/import.
      // Esse tipo de número polui o recibo ("391ª vez essa semana") e nunca é útil.
      if (count > 50) return

      const catLabel = catDisplay

      // Move I.14 — com ou sem orçamento, a linha é a MESMA: fato seco.
      // O CTA de orçamento (URL) saiu daqui: o bloco de aviso não fala, não
      // convida e não manda ninguém pra lugar nenhum.
      pushAlert({
        priority: 75,
        severity: '📊',
        kind: 'rhythm',
        label: catLabel,
        count,
        spent: sumWeek,
        value: count,
      })

    } catch (e) {
      console.warn('🔔 alert:weekRhythm failed:', (e as any)?.message || e)
    }
  })()

  // ── 5. Peso da categoria sem orçamento vs receita do mês (marcos 25/50%) ──
  // Dispara 1× por cruzamento de marco (prev < marco ≤ atual). Receita = soma
  // de contas_receber do mês corrente (status recebido|pendente). Fallback:
  // média dos últimos 3 meses recebidos. Sem receita → silêncio.
  let noBudgetWeightTriggeredCat: string | null = null
  const noBudgetWeightCheck = (async () => {
    if (!ctx.category || ctx.category === 'outros') return
    try {
      const ctxAmt = Number(ctx.amount || 0)
      if (ctxAmt <= 0) return

      // (1) Já existe orçamento ativo? Se sim, alerta de orçamento já cobre.
      const existingBudget = await findActiveBudgetForCategory(supabase, orgId, monthYear, ctx.category)
      if (existingBudget) return

      // (2) Janela do mês corrente
      const [yStr, mStr] = monthYear.split('-')
      const yNum = Number(yStr)
      const mNum = Number(mStr)
      const nextY = mNum === 12 ? yNum + 1 : yNum
      const nextM = mNum === 12 ? 1 : mNum + 1
      const nextMonthStart = `${nextY}-${String(nextM).padStart(2, '0')}-01`

      // (3) Receita do mês corrente
      const { data: incomeRows } = await supabase
        .from('contas_receber')
        .select('valor')
        .eq('organization_id', orgId)
        .in('status', ['recebido', 'pendente'])
        .gte('data_vencimento', monthStart)
        .lt('data_vencimento', nextMonthStart)
      let income = (incomeRows || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)

      // Fallback: média dos últimos 3 meses recebidos
      if (income <= 0) {
        const threeMonthsAgo = new Date(Date.UTC(yNum, mNum - 4, 1)).toISOString().slice(0, 10)
        const { data: prevRows } = await supabase
          .from('contas_receber')
          .select('valor, data_vencimento')
          .eq('organization_id', orgId)
          .eq('status', 'recebido')
          .gte('data_vencimento', threeMonthsAgo)
          .lt('data_vencimento', monthStart)
        const sumPrev = (prevRows || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
        income = sumPrev / 3
      }
      if (income <= 0) return

      // (4) Gasto acumulado do mês na categoria
      const { data: spentItems } = await supabase
        .from('contas_pagar')
        .select('valor')
        .eq('organization_id', orgId)
        .neq('status', 'cancelado')
        .ilike('categoria', ctx.category)
        .gte('data_vencimento', monthStart)
        .lt('data_vencimento', nextMonthStart)
      const spent = (spentItems || []).reduce((s: number, r: any) => s + Number(r.valor || 0), 0)
      if (spent < 100) return // pré-condição: ≥ R$ 100

      // (5) Marcos: maior cruzado vence
      const prevSpent = Math.max(0, spent - ctxAmt)
      const prevRatio = prevSpent / income
      const newRatio = spent / income
      // Move A.5 — 10% da receita não é aviso, é ruído (recibo de 04/09/2026
      // mostrou "11%" como se fosse alerta). O peso fala só em 25% e 50%.
      const milestones = [{ pct: 0.50 }, { pct: 0.25 }]
      const catLabel = catDisplay
      for (const m of milestones) {
        if (prevRatio < m.pct && newRatio >= m.pct) {
          pushAlert({
            priority: 72,
            severity: '💸',
            kind: 'weight',
            label: catLabel,
            spent,
            limit: income,
            pct: Math.round(newRatio * 100),
            value: Math.round(newRatio * 100),
          })

          noBudgetWeightTriggeredCat = ctx.category
          console.info('[no_budget_weight]', JSON.stringify({
            category: ctx.category,
            prev_pct: Math.round(prevRatio * 100),
            new_pct: Math.round(newRatio * 100),
            milestone: Math.round(m.pct * 100),
            income, spent,
          }))
          break
        }
      }
    } catch (e) {
      console.warn('🔔 alert:noBudgetWeight failed:', (e as any)?.message || e)
    }
  })()


  // ── 6. Duplicidade soft (mesmo valor+cartão+desc nos últimos 10min) ─────
  //
  // Fix 36 — DUP_CHECK_STRICT_FILTER:
  //   1. IGNORA `status = 'cancelado'` — quando o usuário deleta um lançamento
  //      pela tela /transacoes, ele vira soft-delete (cancelado) e NÃO deve
  //      mais participar de checagem de duplicidade. Senão geramos alerta
  //      ♻️ contra fantasma que o usuário não consegue mais ver.
  //   2. IGNORA itens criados nos últimos 30s — esses são quase certamente
  //      OUTROS itens do MESMO batch que acabou de entrar (timing 100-500ms
  //      entre inserts da mesma mensagem multi-item). Duplicidade real exige
  //      mensagem distinta, não item irmão do mesmo lote.
  let dupHint: PostRegAlertOutput['dup_hint'] = null
  const dupCheck = (async () => {
    if (!ctx.amount || !ctx.credit_card_id) return
    try {
      const lower = ctx.amount * 0.99
      const upper = ctx.amount * 1.01
      // Fix 36 — Regra (2): "anterior" precisa ter ≥30s de diferença do
      // recém-inserido. Cobre o caso de batch (Inter+Nubank+Digio) onde o
      // 3º item bate contra o 1º registrado segundos antes.
      const thirtySecAgo = new Date(Date.now() - 30 * 1000).toISOString()
      const q = supabase
        .from('contas_pagar')
        .select('id, valor, descricao, created_at, status')
        .eq('organization_id', orgId)
        .eq('credit_card_id', ctx.credit_card_id)
        .neq('status', 'cancelado')                 // Fix 36 — Regra (1)
        .gte('created_at', tenMinAgo)
        .lte('created_at', thirtySecAgo)            // Fix 36 — Regra (2)
        .gte('valor', lower)
        .lte('valor', upper)
        .order('created_at', { ascending: false })
        .limit(5)
      const { data } = await q
      const others = (data || []).filter((r: any) => r.id !== ctx.excludeId)
      if (others.length === 0) {
        // Telemetria: mostra que o filtro funcionou (alerta seria falso positivo).
        console.info('[dup_check_filtered]', JSON.stringify({
          card_id: ctx.credit_card_id,
          amount: ctx.amount,
          reason: 'no_candidates_after_strict_filter',
        }))
        return
      }
      const prev = others[0]
      const agoMin = Math.max(1, Math.round((Date.now() - new Date(prev.created_at).getTime()) / 60000))
      const valFmt = formatBRL(Number(prev.valor))
      // Fix 32 — exporta o ID do "anterior" pra que pipeline persista pending target.
      // Frase "cancela esse lançamento" passa a ter alvo único e rastreável.
      dupHint = {
        id: String(prev.id),
        table: 'contas_pagar',
        valor: Number(prev.valor),
        descricao: prev.descricao ?? null,
      }
      pushAlert({
        priority: 10,
        severity: '♻️',
        kind: 'dup',
        label: prev.descricao ?? null,
        spent: Number(prev.valor),
        count: agoMin,
        value: Number(prev.valor),
      })

    } catch (e) {
      console.warn('🔔 alert:dup failed:', (e as any)?.message || e)
    }
  })()

  // ── 7. (removido) Saldo do mês negativo — usuário não quer esse alerta ──

  await Promise.all([cardCheck, budgetCheck, monthCompareCheck, weekRhythmCheck, noBudgetWeightCheck, dupCheck])

  if (alerts.length === 0) return { text: '', alerts: [], menu: null, menu_context: null, dup_hint: dupHint }
  alerts.sort((a, b) => a.priority - b.priority)
  // Dedup: se já temos alerta de estouro/limite de orçamento OU o alerta de
  // peso vs receita disparou pra essa categoria, NÃO empilhamos a observação
  // neutra de ritmo da semana — vira ruído. (Move I.14: filtro por `kind`,
  // não por substring do texto — o texto agora é gerado, não escrito.)
  const hasBudgetAlert = !!budgetMenuCtx
  const hasNoBudgetWeight = !!noBudgetWeightTriggeredCat
  const deduped = (hasBudgetAlert || hasNoBudgetWeight)
    ? alerts.filter(a => a.kind !== 'rhythm')
    : alerts
  // Move A.1 — fim do eco: um mesmo alvo (categoria/cartão) fala UMA vez por
  // turno. Era isso que produzia "⛔ Alimentação" e "📈 Alimentação" juntos.
  const spokenTargets = new Set<string>()
  const filtered = deduped.filter((a) => {
    const target = normalizeCategoriaSlug(String(a.label ?? '')) || String(a.label ?? '').toLowerCase()
    if (!target) return true
    if (spokenTargets.has(target)) {
      mark(null, 'alert.echo_suppressed', { kind: String(a.kind ?? ''), target })
      return false
    }
    spokenTargets.add(target)
    return true
  })
  // Limite duro: no máx. 2 alertas (1 forte + 1 contextual). 3 vira muralha.
  const top = filtered.slice(0, 2)
  if (top.length === 0) return { text: '', alerts: [], menu: null, menu_context: null, dup_hint: dupHint }

  // ── Push notifications (best-effort) ───────────────────────────────────
  // Só dispara push para alertas fortes (estouro de orçamento / limite de cartão)
  // para evitar spam. Observações contextuais permanecem apenas no WhatsApp.
  for (const alert of top) {
    let pushCategory: FinancialPushCategory
    let route: string
    let dedupBase: string

    // Roteamento por `kind` (fato), nunca por substring da frase.
    if (alert.kind === 'card' && (alert.severity === '⛔' || alert.severity === '⚠️')) {
      pushCategory = 'credit_card'
      route = '/meus-cartoes'
      dedupBase = `card:${orgId}:${ctx.credit_card_id || 'none'}:${ctx.today}`
    } else if (alert.kind === 'budget_over' || alert.kind === 'budget_near' || alert.kind === 'budget_pace') {
      pushCategory = 'budget'
      route = '/orcamentos'
      dedupBase = `budget:${orgId}:${ctx.category || 'all'}:${ctx.today}`
    } else {
      continue
    }

    sendFinancialPush({
      supabase,
      orgId,
      userId: ctx.user_id,
      title: pushCategory === 'credit_card'
        ? (alert.severity === '⛔' ? 'Seu cartão passou do limite' : 'Cartão chegando no limite')
        : (alert.severity === '⛔' ? 'Orçamento passou do combinado' : 'Orçamento chegando no limite'),
      body: cleanMarkdownForPush(alert.text),
      category: pushCategory,
      dedup_key: dedupBase,
      route,
    })
  }

  // Move A.1 — cadência durável do canal de texto. Aviso forte já dito nas
  // últimas 24h para o mesmo alvo e mesma faixa de percentual não repete.
  // Fato novo (severidade sobe ou percentual avança 10 pontos) reabre.
  const spoken: PostRegAlertEntry[] = []
  for (const alert of top) {
    // Move A.5 — ritmo também passa pela cadência: era o único aviso sem
    // `claimNotice` e repetia no mesmo dia (03/09/2026: 06:22 e 10:18).
    const strong = alert.kind === 'card' || alert.kind === 'budget_over'
      || alert.kind === 'budget_near' || alert.kind === 'budget_pace'
      || alert.kind === 'rhythm' || alert.kind === 'trend'
    if (!strong || !ctx.phone) {
      spoken.push(alert)
      continue
    }
    const pctNum = Number(alert.pct ?? 0)
    const band = Number.isFinite(pctNum) ? Math.floor(pctNum / 10) : 0
    const target = normalizeCategoriaSlug(String(alert.label ?? '')) || 'geral'
    const allowed = await claimNotice(supabase, {
      organization_id: orgId,
      phone: String(ctx.phone),
      key: `alert:${alert.kind}:${alert.severity}:${target}:${band}`,
      ttlSeconds: 24 * 60 * 60,
    })
    if (allowed) spoken.push(alert)
    else mark(null, 'alert.suppressed_by_cadence', { kind: String(alert.kind ?? ''), target, band })
  }
  if (spoken.length === 0) {
    return { text: '', alerts: [], menu: null, menu_context: null, dup_hint: dupHint }
  }

  // Bloco único, formatador único (Move I.14).
  const text = formatAlertBlock(spoken)


  // NLP-first: o alerta informa, ponto. Nada de rodapé sugerindo frases
  // prontas ("liste as compras de moradia...") — era ruído determinístico
  // colado num recibo que o usuário não pediu. O contexto do orçamento
  // continua registrado pra próxima passada da IA.
  const menuContext: PostRegAlertOutput['menu_context'] = budgetMenuCtx ? (budgetMenuCtx as BudgetCtx) : null


  return { text, alerts: spoken, menu: null, menu_context: menuContext, dup_hint: dupHint }
}
