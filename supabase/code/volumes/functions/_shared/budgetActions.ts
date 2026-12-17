/**
 * Handlers compartilhados para o menu pós-alerta de orçamento.
 *
 * Quando o usuário registra uma despesa que estoura ou se aproxima do limite de
 * uma categoria com orçamento, o bot oferece 4 opções:
 *
 *   1️⃣ Listar compras do mês    → listBudgetExpenses
 *   2️⃣ Comparar com mês passado → compareBudgetMonths
 *   3️⃣ Sugerir limite realista  → suggestBudgetLimit
 *   4️⃣ Alerta diário até fim do mês → setupDailyBudgetFollowup
 *
 * Esses handlers eram inline no legacy (`process-whatsapp/index.ts` linhas
 * 6048-6114) e estão sendo extraídos para serem reutilizados pelo Pipeline V2
 * (`pipeline-v2.ts > resolveMenuChoice`).
 *
 * Convenção de retorno: `{ ok: boolean; reply: string }`. Toda mensagem segue
 * formato Nubank (negrito com *, emoji âncora, próximos passos claros).
 */

import { todayBRT, currentMonthBRT } from './dateUtils.ts'
import { renderSuggestionFooter } from './whatsapp/suggestedPhrases.ts'

export interface BudgetActionCtx {
  category: string         // slug normalizado (ex: 'alimentacao')
  categoryDisplay: string  // label apresentável (ex: 'Alimentação')
}

export interface BudgetActionResult {
  ok: boolean
  reply: string
}

// ───────────────────────────────────────────────────────────────────────────
// Helpers de soma de gastos por categoria (mês corrente / passado / N meses)
// ───────────────────────────────────────────────────────────────────────────

function monthBounds(monthYear: string): { start: string; end: string } {
  const [y, m] = monthYear.split('-').map(Number)
  const start = `${y}-${String(m).padStart(2, '0')}-01`
  const lastDay = new Date(y, m, 0).getDate()
  const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
  return { start, end }
}

function shiftMonth(monthYear: string, deltaMonths: number): string {
  const [y, m] = monthYear.split('-').map(Number)
  const d = new Date(y, m - 1 + deltaMonths, 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

async function fetchCategoryExpenses(
  supabase: any,
  orgId: string,
  category: string,
  monthYear: string,
): Promise<Array<{ id: string; valor: number; descricao: string; data_vencimento: string }>> {
  const { start, end } = monthBounds(monthYear)
  const { data } = await supabase
    .from('contas_pagar')
    .select('id, valor, descricao, data_vencimento')
    .eq('organization_id', orgId)
    .neq('status', 'cancelado')
    .ilike('categoria', category)
    .gte('data_vencimento', start)
    .lte('data_vencimento', end)
    .order('data_vencimento', { ascending: false })
    .limit(500)
  return (data || []).map((r: any) => ({
    id: r.id,
    valor: Number(r.valor || 0),
    descricao: r.descricao || 'sem descrição',
    data_vencimento: r.data_vencimento,
  }))
}

function formatBRL(n: number): string {
  return 'R$ ' + Number(n || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })
}

function formatBRLshort(n: number): string {
  return 'R$ ' + Math.round(n).toLocaleString('pt-BR')
}

// ───────────────────────────────────────────────────────────────────────────
// 1️⃣ Listar compras do mês na categoria
// ───────────────────────────────────────────────────────────────────────────
export async function listBudgetExpenses(
  supabase: any,
  orgId: string,
  ctx: BudgetActionCtx,
): Promise<BudgetActionResult> {
  try {
    const month = currentMonthBRT()
    const items = await fetchCategoryExpenses(supabase, orgId, ctx.category, month)
    if (items.length === 0) {
      return {
        ok: true,
        reply: `📋 *${ctx.categoryDisplay} este mês*\n\nNão encontrei lançamentos.\n\n_Manda uma despesa nova quando quiser registrar._`,
      }
    }
    const top = items.slice(0, 15)
    const total = items.reduce((s, i) => s + i.valor, 0)
    const lines = top.map((t, i) => {
      const dd = t.data_vencimento ? ` _(${t.data_vencimento.slice(8, 10)}/${t.data_vencimento.slice(5, 7)})_` : ''
      return `${i + 1}. ${formatBRLshort(t.valor)} — ${t.descricao}${dd}`
    })
    const more = items.length > 15 ? `\n\n_(+${items.length - 15} lançamentos não exibidos)_` : ''
    return {
      ok: true,
      reply: `📋 *${ctx.categoryDisplay} este mês*\n${items.length} lançamento${items.length === 1 ? '' : 's'} · *${formatBRL(total)}*\n\n${lines.join('\n')}${more}`,
    }
  } catch (e) {
    console.error('[budgetActions.list] failed:', (e as Error).message)
    return { ok: false, reply: 'Tive um problema ao listar suas compras. Tenta de novo em alguns segundos? 🙏' }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 2️⃣ Comparar com mês passado
// ───────────────────────────────────────────────────────────────────────────
export async function compareBudgetMonths(
  supabase: any,
  orgId: string,
  ctx: BudgetActionCtx,
): Promise<BudgetActionResult> {
  try {
    const thisMonth = currentMonthBRT()
    const lastMonth = shiftMonth(thisMonth, -1)
    const [curr, prev] = await Promise.all([
      fetchCategoryExpenses(supabase, orgId, ctx.category, thisMonth),
      fetchCategoryExpenses(supabase, orgId, ctx.category, lastMonth),
    ])
    const totalCurr = curr.reduce((s, i) => s + i.valor, 0)
    const totalPrev = prev.reduce((s, i) => s + i.valor, 0)
    if (totalCurr === 0 && totalPrev === 0) {
      return {
        ok: true,
        reply: `📊 *${ctx.categoryDisplay}*\n\nSem dados suficientes pra comparar.\n\n_Registra mais lançamentos pra eu conseguir te ajudar._`,
      }
    }
    const variacaoPct = totalPrev > 0
      ? ((totalCurr - totalPrev) / totalPrev) * 100
      : (totalCurr > 0 ? 100 : 0)
    const arrow = variacaoPct > 5 ? '🔺' : variacaoPct < -5 ? '🔻' : '➖'
    const dica = variacaoPct > 20
      ? '\n\n⚠️ _Alta significativa — vale revisar onde foi o aumento._'
      : variacaoPct < -10
        ? '\n\n✅ _Você está gastando menos. Continue assim!_'
        : '\n\n_Variação dentro do esperado._'
    return {
      ok: true,
      reply: `📊 *${ctx.categoryDisplay} — comparativo*\n\n• Este mês: *${formatBRL(totalCurr)}*\n• Mês passado: ${formatBRL(totalPrev)}\n• Variação: ${arrow} *${Math.abs(variacaoPct).toFixed(1)}%*${dica}`,
    }
  } catch (e) {
    console.error('[budgetActions.compare] failed:', (e as Error).message)
    return { ok: false, reply: 'Tive um problema ao comparar os meses. Tenta de novo em alguns segundos? 🙏' }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 3️⃣ Sugerir limite realista (média 3-4 meses + 10% folga)
// ───────────────────────────────────────────────────────────────────────────
export async function suggestBudgetLimit(
  supabase: any,
  orgId: string,
  ctx: BudgetActionCtx,
): Promise<BudgetActionResult> {
  try {
    const thisMonth = currentMonthBRT()
    const months = [0, -1, -2, -3].map((d) => shiftMonth(thisMonth, d))
    const totals: { month: string; total: number }[] = []
    for (const m of months) {
      const items = await fetchCategoryExpenses(supabase, orgId, ctx.category, m)
      const t = items.reduce((s, i) => s + i.valor, 0)
      if (t > 0) totals.push({ month: m, total: t })
    }
    if (totals.length < 2) {
      return {
        ok: true,
        reply: `💡 *${ctx.categoryDisplay}*\n\nPreciso de pelo menos 2 meses de histórico pra sugerir um limite realista. Continua registrando e volto a sugerir.`,
      }
    }
    const avg = totals.reduce((s, t) => s + t.total, 0) / totals.length
    const max = Math.max(...totals.map((t) => t.total))
    const suggestion = Math.round((avg * 1.1) / 10) * 10
    const linhas = totals.map((t, i) => `• ${i === 0 ? 'Este mês' : `${i} mês${i === 1 ? '' : 'es'} atrás`}: ${formatBRL(t.total)}`).join('\n')
    return {
      ok: true,
      reply: `💡 *Sugestão de limite — ${ctx.categoryDisplay}*\n\nÚltimos ${totals.length} meses:\n${linhas}\n\n📊 Média: *${formatBRL(avg)}* · Máximo: ${formatBRL(max)}\n\n✅ *Sugestão: ${formatBRL(suggestion)}* _(média + 10% de folga)_\n\nPra ajustar, abra:\n👉 *app-axia.com.br/orcamentos*`,
    }
  } catch (e) {
    console.error('[budgetActions.suggest] failed:', (e as Error).message)
    return { ok: false, reply: 'Tive um problema ao calcular a sugestão. Tenta de novo em alguns segundos? 🙏' }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 4️⃣ Configurar alerta diário até fim do mês
// ───────────────────────────────────────────────────────────────────────────
export async function setupDailyBudgetFollowup(
  supabase: any,
  orgId: string,
  userId: string,
  ctx: BudgetActionCtx,
): Promise<BudgetActionResult> {
  try {
    const today = todayBRT()
    const [y, m] = today.split('-').map(Number)
    const lastDay = new Date(y, m, 0).getDate()
    const activeUntil = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`

    const { error } = await supabase.from('budget_followups').upsert({
      organization_id: orgId,
      user_id: userId,
      category: ctx.category,
      frequency: 'daily',
      active_until: activeUntil,
      last_sent_at: null,
    }, { onConflict: 'organization_id,category' })

    if (error) {
      console.error('[budgetActions.setupDaily] upsert error:', error.message)
      return { ok: false, reply: 'Tive um problema técnico ao configurar o alerta. Tenta de novo em alguns minutos? 🙏' }
    }

    return {
      ok: true,
      reply: `✅ *Alerta diário ativado!*\n\nVou te mandar uma mensagem por dia com seu gasto em *${ctx.categoryDisplay}* até *${activeUntil.slice(8, 10)}/${activeUntil.slice(5, 7)}* (fim do mês).\n\n_Pra cancelar antes, é só me dizer "cancela alerta de ${ctx.categoryDisplay}"._`,
    }
  } catch (e) {
    console.error('[budgetActions.setupDaily] failed:', (e as Error).message)
    return { ok: false, reply: 'Tive um problema ao ativar o alerta. Tenta de novo em alguns segundos? 🙏' }
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Bloco de dicas conversacionais (NLP-first) — sem menu numerado/letras
// ───────────────────────────────────────────────────────────────────────────
//
// A IA é a interface. O usuário fala em texto livre ou áudio
// ("lista as compras de moradia", "manda alerta todo dia") e o
// classificador resolve via action="budget_*". Nunca pedir
// "responde com X" — quebra o contrato NLP-first registrado em
// docs/whatsapp-nlp-first-blueprint.md.
export function buildBudgetMenuText(categoryDisplay: string, _pct: number): string {
  const catLower = categoryDisplay.toLowerCase()
  // Fix 43.16 — UX v15+: footer canônico em itálico (1 linha), sem cabeçalho
  // redundante e sem bullets verticais. Usa renderSuggestionFooter (fonte única
  // de hints via CAPABILITY_MAP). A 4ª capability (budget.setup_daily_alert)
  // continua registrada e responde via NLP, apenas sai do footer visível pra
  // evitar densidade. Fallback inline garante que o footer nunca fica vazio.
  const footer = renderSuggestionFooter(
    ['query.expenses_month', 'query.category_breakdown', 'budget.suggest_limit'],
    { categoria: catLower },
  )
  if (footer) return `\n${footer}`
  // Rede de segurança caso CAPABILITY_MAP perca as suggested_phrases.
  return [
    '',
    `_Quer "liste as compras de ${catLower}", "compare com o mês passado" ou "sugira um limite realista pra ${catLower}"? Fala do seu jeito._`,
  ].join('\n')
}
