/**
 * Mensagens centralizadas da Axia (Edge Functions / WhatsApp / Chat / Insights).
 *
 * Tom: parceira financeira próxima e inteligente.
 * - Calorosa, próxima ("a gente", "tô aqui", "juntos", "🧡").
 * - Empática em erros ("Tive um tropeço 😅 Tenta de novo?").
 * - Emojis com calor permitidos: 🧡 ✨ 🎯 📝 💪 ⏰ 💡 📊 💰 💸 📅 ⚠️ ✓ 😅 🤔
 * - Toda mensagem de bloqueio reconhece o vínculo + tem ação clara.
 * - 3 variações por categoria de erro (anti-bordão).
 */

import { CREDIT_ADDON_PACKS, CREDIT_ADDON_VALIDITY_DAYS } from './pricing.ts'

const UPGRADE_URL = 'https://app-axia.com.br/upgrade'
const APP_BASE_URL = 'https://app-axia.com.br'

// ─── Helpers de formatação ────────────────────────────────────────────────────

export function formatBRL(n: number): string {
  return 'R$ ' + Number(n || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

export function pickRandom<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]
}

const MONTH_NAMES = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
]

export function formatBillingMonth(billingMonth: string | null): string {
  if (!billingMonth) return ''
  const [y, m] = billingMonth.split('-').map(Number)
  if (!y || !m) return ''
  return `${MONTH_NAMES[m - 1]}/${String(y).slice(-2)}`
}

export function formatShortDate(dateStr: string | null): string {
  if (!dateStr) return ''
  const [y, m, d] = dateStr.split('T')[0].split('-').map(Number)
  if (!y || !m || !d) return ''
  return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`
}

/** Versão completa DD/MM/YYYY — usada quando a data está longe de hoje. */
export function formatFullDate(dateStr: string | null): string {
  if (!dateStr) return ''
  const [y, m, d] = dateStr.split('T')[0].split('-').map(Number)
  if (!y || !m || !d) return ''
  return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`
}

/** Diferença em dias entre dateStr e hoje (BRT). Negativo = passado. */
export function dateDiffDays(dateStr: string | null): number {
  if (!dateStr) return 0
  const nowMs = Date.now() - 3 * 60 * 60 * 1000 // BRT
  const today = new Date(nowMs)
  today.setUTCHours(0, 0, 0, 0)
  const [y, m, d] = dateStr.split('T')[0].split('-').map(Number)
  const date = new Date(Date.UTC(y, (m || 1) - 1, d || 1))
  return Math.round((date.getTime() - today.getTime()) / 86_400_000)
}

export function formatRelativeDate(dateStr: string | null): string {
  if (!dateStr) return ''
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const [y, m, d] = dateStr.split('T')[0].split('-').map(Number)
  const date = new Date(y, (m || 1) - 1, d || 1)
  const diff = Math.round((date.getTime() - today.getTime()) / 86_400_000)
  if (diff === 0) return 'hoje'
  if (diff === 1) return 'amanhã'
  if (diff === -1) return 'ontem'
  if (diff > 1 && diff < 7) return `em ${diff} dias`
  if (diff < -1 && diff > -7) return `há ${Math.abs(diff)} dias`
  return formatShortDate(dateStr)
}

// ─── Confirmações de registro ─────────────────────────────────────────────────

export interface RegistrationPayload {
  type: 'expense' | 'income' | 'investment' | 'goal_contribution'
  amount: number
  category?: string | null
  subcategory?: string | null
  description?: string | null
  /** PR 2 — observação/justificativa renderizada como 📝 abaixo da data. ≤140 chars. */
  observation?: string | null
  purchaseDate?: string | null
  dueDate?: string | null
  cardName?: string | null
  /** Últimos 4 dígitos do cartão — Invariante 11 (auditoria do recibo). */
  cardLastFour?: string | null
  billingMonth?: string | null
  installment?: {
    current: number
    total: number
    amountPerInstallment?: number | null
    amountTotal?: number | null
  } | null
  isPaid?: boolean
  isRecurring?: boolean
}

export interface FinancialMessageItem {
  description: string
  amount: number
  type?: 'expense' | 'income' | 'investment' | 'goal_contribution' | null
  category?: string | null
  subcategory?: string | null
  has_card?: boolean | null
  card_name?: string | null
  billing_month?: string | null
  purchase_date?: string | null
  due_date?: string | null
  installment?: {
    current: number
    total: number
    amountPerInstallment?: number | null
    amountTotal?: number | null
  } | null
}

function getFinancialItemTypeLabel(type: FinancialMessageItem['type']): string {
  if (type === 'income') return 'Receita'
  if (type === 'investment') return 'Investimento'
  if (type === 'goal_contribution') return 'Aporte'
  return 'Despesa'
}

function getFinancialItemDateLabel(item: FinancialMessageItem): string {
  if ((item.type ?? 'expense') === 'expense' && (item.has_card || item.card_name) && item.purchase_date) return 'Compra'
  const type = item.type
  if (type === 'income') return 'Receb'
  if (type === 'investment') return 'Data'
  if (type === 'goal_contribution') return 'Data'
  return 'Venc'
}

/**
 * Emoji âncora por tipo de item — usado no modo compact.
 */
function getFinancialItemTypeEmoji(type: FinancialMessageItem['type']): string {
  if (type === 'income') return '💰'
  if (type === 'investment') return '📈'
  if (type === 'goal_contribution') return '🎯'
  return '💸'
}

/**
 * Modo compact: 2 linhas densas em vez de 6+. Usado em recibos pós-registro
 * para reduzir fadiga visual. Layout:
 *   💸 *R$ 66,50* · fruteira
 *   Alimentação › Supermercado · venc 24/04 · pendente
 */
function formatFinancialItemBlockCompact(
  item: FinancialMessageItem,
  opts?: { categoryDisplay?: string | null; subcategoryDisplay?: string | null; isPaid?: boolean },
): string {
  const emoji = getFinancialItemTypeEmoji(item.type)
  const desc = item.description?.trim() || ''
  const line1 = desc
    ? `${emoji} *${formatBRL(item.amount)}* · ${desc}`
    : `${emoji} *${formatBRL(item.amount)}*`

  const segments: string[] = []
  // Classificação (display name preferido sobre slug)
  const cat = opts?.categoryDisplay || item.category || null
  const sub = opts?.subcategoryDisplay || item.subcategory || null
  if (cat) segments.push(formatClassificationLabel(cat, sub))

  // Cartão / fatura
  if (item.has_card || item.card_name) {
    const cardValue = item.card_name || 'Cartão'
    const inv = item.billing_month ? ` · fatura ${formatBillingMonth(item.billing_month)}` : ''
    segments.push(`${cardValue}${inv}`)
  } else if (item.billing_month) {
    segments.push(`fatura ${formatBillingMonth(item.billing_month)}`)
  }

  // Data primária
  const primaryDate = ((item.type ?? 'expense') === 'expense' && (item.has_card || item.card_name) && item.purchase_date)
    ? item.purchase_date
    : item.due_date
  if (primaryDate) {
    const lbl = getFinancialItemDateLabel(item).toLowerCase()
    segments.push(`${lbl} ${formatShortDate(primaryDate)}`)
  }

  // Status (só pendente/pago, recebido — descartar redundância)
  if (typeof opts?.isPaid === 'boolean') {
    const statusTxt = opts.isPaid
      ? (item.type === 'income' ? 'recebido' : 'pago')
      : 'pendente'
    segments.push(statusTxt)
  }

  // Parcela (se houver)
  if (item.installment && item.installment.total > 1) {
    segments.push(`${item.installment.current}/${item.installment.total}`)
  }

  return segments.length > 0 ? `${line1}\n${segments.join(' · ')}` : line1
}

/**
 * @deprecated (Fix 23) — Esta função agora é um adapter fino que delega 100%
 * pro `renderRegistrationReceipt` canônico. O layout legado (linhas separadas
 * com labels "📝 Descrição:", "📂 Categoria:", "💳 Cartão:", "✅ Status:")
 * foi REMOVIDO porque era uma SEGUNDA FONTE de recibo coexistindo com o
 * canônico — exatamente o anti-padrão que Fix 22 prometeu eliminar.
 *
 * Bug histórico: imagem com 1 transação caía em formatBatchConfirmation →
 * formatFinancialItemBlock e renderizava o layout antigo, ignorando o canônico.
 *
 * Toda mudança de layout deve ir em `renderRegistrationReceipt`. Este adapter
 * só existe pra retrocompat com callers internos (batch confirmation, pending
 * batch review). Caller novo deve importar `renderRegistrationReceipt`
 * diretamente.
 *
 * Blindado por `receipt_uniformity_test.ts`.
 */
function formatFinancialItemBlock(item: FinancialMessageItem, opts?: { index?: number | null }): string {
  // Adapta FinancialMessageItem → RegistrationPayload pro canônico.
  const payload: RegistrationPayload = {
    type: (item.type ?? 'expense') as RegistrationPayload['type'],
    amount: Number(item.amount || 0),
    category: item.category ?? null,
    subcategory: item.subcategory ?? null,
    description: item.description ?? null,
    purchaseDate: item.purchase_date ?? null,
    dueDate: item.due_date ?? null,
    cardName: item.card_name ?? null,
    billingMonth: item.billing_month ?? null,
    installment: item.installment ?? null,
    isPaid: false, // batch confirmation não trafega isPaid; default = pendente
    isRecurring: false,
  }

  return _renderCanonicalReceipt(payload, {
    bulletIndex: typeof opts?.index === 'number' ? opts.index : null,
  })
}

// Import lazy do helper canônico — evita ciclo de inicialização
// (registrationReceipt.ts importa de messages.ts).
import { renderRegistrationReceipt as _renderCanonicalReceipt } from './whatsapp/registrationReceipt.ts'

/**
 * @deprecated (Fix 22) — Use `renderRegistrationReceipt` de
 * `_shared/whatsapp/registrationReceipt.ts` diretamente.
 *
 * Esta função foi convertida em adapter fino que delega 100% para o helper
 * canônico. O modo `compact` virou comportamento padrão e o modo "legado"
 * (com header `💸 Despesa registrada` redundante) foi REMOVIDO porque
 * causava regressão visual a cada rodada (Fix 22 corrige).
 *
 * Mantida só pra retrocompat com testes legados (wave3_test, regression_test)
 * e qualquer caller histórico que ainda referencie por nome.
 *
 * @see docs/whatsapp-ux-standard.md §"Recibo de registro (canonical)"
 */
export function formatRegistrationConfirmation(
  p: RegistrationPayload,
  opts?: {
    /** @deprecated Sem efeito — o layout canônico já é compact por design. */
    compact?: boolean
    categoryDisplay?: string | null
    subcategoryDisplay?: string | null
  },
): string {
  return _renderCanonicalReceipt(p, {
    categoryDisplay: opts?.categoryDisplay ?? null,
    subcategoryDisplay: opts?.subcategoryDisplay ?? null,
  })
}

/**
 * Helper unificado: monta o recibo COMPLETO com o menu numérico já anexado.
 * Esta é a fonte única de verdade para confirmações de registro com hint.
 */
export function buildRegistrationReply(p: RegistrationPayload): string {
  return formatRegistrationConfirmation(p) + conversationalActionsHint('register', { hasCard: !!p.cardName })
}


/**
 * Confirmação de lote — padrão Nubank: header forte, total destacado,
 * itens com bullets numerados visuais (1️⃣2️⃣…) e categoria em itálico.
 *
 * Exemplo:
 *   ✅ *2 lançamentos registrados*
 *
 *   💰 *Total:* R$ 53,42
 *   💳 *Cartão:* Inter
 *
 *   *1️⃣ Spotify*
 *      R$ 40,90 · _Lazer_
 *
 *   *2️⃣ Facebk Lvylqkrzb2*
 *      R$ 12,52 · _Serviços_
 */
const NUM_EMOJI = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟']

export function formatBatchConfirmation(items: FinancialMessageItem[], opts?: { cardName?: string | null; billingMonth?: string | null }): string {
  // Fix 23: single-item NÃO é batch. Renderiza recibo único canônico — o
  // mesmo layout do caminho de texto. Sem isso, imagem com 1 transação caía
  // no header "✅ 1 lançamentos registrados" + bullet 1️⃣, quebrando a
  // promessa de "uma única fonte de recibo".
  if (items.length === 1) {
    const it = items[0]
    return formatFinancialItemBlock(it, { index: null })
  }

  const totalExpenses = items
    .filter((item) => (item.type ?? 'expense') !== 'income')
    .reduce((sum, item) => sum + Number(item.amount || 0), 0)
  const totalIncome = items
    .filter((item) => item.type === 'income')
    .reduce((sum, item) => sum + Number(item.amount || 0), 0)

  const lines: string[] = []
  lines.push(`✅ *${items.length} lançamentos registrados*`)
  lines.push('')
  if (totalExpenses > 0) lines.push(`💸 *Total despesas:* ${formatBRL(totalExpenses)}`)
  if (totalIncome > 0) lines.push(`💰 *Total receitas:* ${formatBRL(totalIncome)}`)
  if (totalExpenses > 0 && totalIncome > 0) {
    const net = totalIncome - totalExpenses
    const signal = net >= 0 ? '' : '-'
    lines.push(`📊 *Saldo líquido:* ${signal}${formatBRL(Math.abs(net))}`)
  }
  if (!items.some((item) => item.has_card || item.card_name || item.billing_month)) {
    if (opts?.cardName) lines.push(`💳 *Cartão:* ${opts.cardName}`)
    if (opts?.billingMonth) lines.push(`📅 *Fatura:* ${formatBillingMonth(opts.billingMonth)}`)
  }
  lines.push('')

  const visible = items.slice(0, 8)
  visible.forEach((it, i) => {
    lines.push(formatFinancialItemBlock(it, { index: i }))

    if (i < visible.length - 1) lines.push('')
  })
  if (items.length > 8) {
    lines.push('')
    lines.push(`_…e mais ${items.length - 8} ${items.length - 8 === 1 ? 'item' : 'itens'}._`)
  }
  return lines.join('\n')
}

export function formatPendingBatchReviewMessage(items: FinancialMessageItem[], opts?: { expiresAtText?: string | null }): string {
  const totalExpenses = items
    .filter((item) => (item.type ?? 'expense') !== 'income')
    .reduce((sum, item) => sum + Number(item.amount || 0), 0)
  const totalIncome = items
    .filter((item) => item.type === 'income')
    .reduce((sum, item) => sum + Number(item.amount || 0), 0)
  const noun = items.length === 1 ? 'lançamento' : 'lançamentos'
  const lines: string[] = [
    '📝 *Vamos conferir junto antes de salvar*',
    `Separei ${items.length} ${noun} aqui — quero ter certeza de que tá tudo do seu jeito antes de gravar. 🧡`,
    '',
  ]
  if (totalExpenses > 0) lines.push(`💸 *Total despesas:* ${formatBRL(totalExpenses)}`)
  if (totalIncome > 0) lines.push(`💰 *Total receitas:* ${formatBRL(totalIncome)}`)
  if (totalExpenses > 0 && totalIncome > 0) {
    const net = totalIncome - totalExpenses
    const signal = net >= 0 ? '' : '-'
    lines.push(`📊 *Saldo líquido:* ${signal}${formatBRL(Math.abs(net))}`)
  }
  if (opts?.expiresAtText) lines.push(`⏳ *Prazo pra revisar:* ${opts.expiresAtText}`)
  lines.push('')

  const visible = items.slice(0, 8)
  visible.forEach((it, i) => {
    lines.push('---')
    lines.push(formatFinancialItemBlock(it, { index: i }))
  })
  if (items.length > 8) {
    lines.push('---')
    lines.push(`_…e mais ${items.length - 8} ${items.length - 8 === 1 ? 'item' : 'itens'}._`)
  }
  return lines.join('\n')
}

export function formatPendingBatchGuidance(kind: 'financial' | 'general' = 'general'): string {
  const guidance = kind === 'financial'
    ? 'Antes de eu registrar sua próxima mensagem, preciso fechar esse lote anterior pra não misturar seus lançamentos.'
    : 'Antes de eu seguir com outro assunto, preciso fechar esse lote anterior pra não misturar seu contexto financeiro.'

  return [
    '🧡 *Tem um lançamento pendente aqui comigo*',
    '',
    guidance,
    '',
    '_Me diga "pode salvar" pra confirmar tudo, ou me conte com suas palavras o que mudar (ex: "cancela o 2" ou "muda o valor do 1")._ ',
    '',
    '_Assim que resolver isso, eu continuo com sua próxima mensagem._',
  ].join('\n')
}

export function formatAutoConfirmedBatchMessage(receipt: string, opts?: {
  postscript?: string | null
  systemAdjustmentHint?: string | null
}): string {
  const cleanReceipt = receipt
    .replace(/\n{2,}━━━━━━━━━━━━━━━[\s\S]*?_Responda com o número\._?/g, '')
    .trim()

  return [
    '✅ *Salvei tudo pra você não perder nada* 🧡',
    '',
    'Esse lote tava parado por aqui há um tempinho — então gravei do jeito que combinamos pra não deixar nada pelo caminho.',
    '',
    cleanReceipt,
    '',
    opts?.systemAdjustmentHint ?? '_Se algo precisar de ajuste, é só me dizer ou abrir direto no app — eu corrijo na hora._',
    ...(opts?.postscript ? ['', opts.postscript] : []),
  ].join('\n')
}

export function formatGoalConfirmation(p: { title: string; amount: number; target?: number | null }): string {
  const lines = [`🎯 *Meta atualizada*`, '', `*${p.title}*`, `💰 Aporte: ${formatBRL(p.amount)}`]
  if (p.target) lines.push(`📊 Meta: ${formatBRL(p.target)}`)
  return lines.join('\n')
}

export function formatBudgetConfirmation(p: { category: string; limit: number; monthYear?: string }): string {
  return [
    `📊 *Orçamento criado*`,
    '',
    `*${p.category}*`,
    `💰 Limite: ${formatBRL(p.limit)}/mês`,
  ].join('\n')
}

export function formatCalendarConfirmation(p: { title: string; startAt: string }): string {
  const dt = new Date(p.startAt)
  const dateStr = `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')} às ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`
  return [
    `📅 *Compromisso agendado*`,
    '',
    `*${p.title}*`,
    `🕐 ${dateStr}`,
  ].join('\n')
}

/**
 * Hint de ações rápidas após registro — vai colado no recibo.
 */
export function quickActionsHint(
  kind: 'register' | 'batch' | 'goal' | 'budget' = 'register',
  opts?: { hasCard?: boolean },
): string {
  const showMoveInvoice = !!opts?.hasCard
  if (kind === 'batch') {
    const lines = [
      '',
      '',
      '━━━━━━━━━━━━━━━',
      '_Pra ajustar algum item:_',
      '*[1]* Editar item',
      '*[2]* Cancelar item',
      '*[3]* Mudar categoria',
      '*[4]* Mudar subcategoria',
    ]
    if (showMoveInvoice) lines.push('*[5]* Mover pra outra fatura')
    lines.push('', '_Responda com o número._')
    return lines.join('\n')
  }
  const lines = [
    '',
    '',
    '━━━━━━━━━━━━━━━',
    '_Quer ajustar?_',
    '*[1]* Editar',
    '*[2]* Cancelar',
    '*[3]* Mudar categoria',
    '*[4]* Mudar subcategoria',
  ]
  if (showMoveInvoice) lines.push('*[5]* Mover pra outra fatura')
  lines.push('', '_Responda com o número._')
  return lines.join('\n')
}

export function conversationalActionsHint(
  kind: 'register' | 'batch' = 'register',
  opts?: { hasCard?: boolean; variant?: 'minimal' | 'full' },
): string {
  const variant = opts?.variant ?? 'full'

  // Modo mínimo: 1 linha, sem separador, sem bullets — pra usuários recorrentes
  // que já dominam que podem falar do jeito deles.
  if (variant === 'minimal') {
    return '\n\n_✏️ Quer ajustar? Me diz "põe em lazer", "troca pro Nubank" ou "cancela esse"._'
  }

  // Modo full (educativo): bullets de exemplo + separador. Usado em onboarding.
  const lines = [
    '',
    '',
    '━━━━━━━━━━━━━━━',
    kind === 'batch' ? '_Se quiser ajustar algum item, me diga com suas palavras._' : '_Se quiser ajustar, é só me dizer do seu jeito._',
    '• "muda a categoria para alimentação"',
    '• "troca a subcategoria para supermercado"',
    '• "cancela esse lançamento"',
  ]
  if (opts?.hasCard) lines.push('• "joga pra próxima fatura"')
  return lines.join('\n')
}

/**
 * Hierarquia compacta "Categoria › Subcategoria" pra usos onde já tá claro
 * pelo contexto qual lado é qual (ex: confirmação curta de "agora vai ser X").
 * Usa › (e não →) pra não confundir com a seta de ação ("atualizado pra →").
 */
export function formatClassificationLabel(
  categoria: string,
  subcategoria: string | null | undefined,
): string {
  const sub = (subcategoria ?? '').toString().trim()
  return sub ? `${categoria} › ${sub}` : categoria
}

/**
 * Prompt de conflito de regra de classificação no WhatsApp.
 *
 * Usa o MESMO formato hierárquico do resto dos prompts WhatsApp:
 * `Categoria › Subcategoria` via `formatClassificationLabel`. Mesmo separador
 * usado em `formatEntryPreview`, listas de orçamento, sync de calendar e
 * nas respostas `rule_kept` / `rule_updated` que vêm logo após este prompt —
 * eliminando dissonância intra-turno e a ambiguidade dos rótulos verbosos
 * antigos ("• Categoria:" / "• Subcategoria:").
 *
 * Convenção de separadores mantida:
 *   - `›`  = hierarquia (categoria-pai › filho-subcategoria)
 *   - `→`  = ação ("atualizado pra →"), nunca usado aqui
 *
 * Auto-compacta quando só a subcategoria mudou: anuncia a categoria comum
 * no preâmbulo e mostra só a troca de subcategoria, sem repetir o pai.
 */
export function formatRuleConflictPrompt(args: {
  keyword: string
  oldCategoria: string
  oldSubcategoria: string | null
  newCategoria: string
  newSubcategoria: string | null
}): string {
  const { keyword } = args
  const oldCat = args.oldCategoria
  const newCat = args.newCategoria
  const oldSub = (args.oldSubcategoria ?? '').toString().trim() || null
  const newSub = (args.newSubcategoria ?? '').toString().trim() || null

  const catChanged = oldCat !== newCat
  const subChanged = (oldSub ?? '') !== (newSub ?? '')

  const header = [
    '',
    '',
    '━━━━━━━━━━━━━━━',
    '🧠 *Atualizar regra?*',
    '',
  ]

  let body: string[]

  if (!catChanged && subChanged) {
    // Só subcategoria mudou — categoria comum anunciada uma vez no preâmbulo;
    // os destaques mostram só a subcategoria (sem repetir o pai com `›`).
    body = [
      `Em *${oldCat}*, antes "${keyword}" era *${oldSub ?? 'sem subcategoria'}*.`,
      `Agora você marcou como *${newSub ?? 'sem subcategoria'}*.`,
    ]
  } else {
    // Caso geral — usa a hierarquia compacta `Categoria › Subcategoria`,
    // idêntica ao resto dos prompts WhatsApp. `formatClassificationLabel`
    // omite o `›` automaticamente quando não há subcategoria.
    body = [
      `Antes "${keyword}" era *${formatClassificationLabel(oldCat, oldSub)}*.`,
      `Agora você marcou como *${formatClassificationLabel(newCat, newSub)}*.`,
    ]
  }

  const footer = [
    '',
    `Aplicar essa nova classificação aos próximos lançamentos com "${keyword}"?`,
    '',
    '*[S]* Sim, sempre usar a nova',
    '*[N]* Não, só nesse lançamento',
    '',
    '_Responda S ou N._',
  ]

  return [...header, ...body, ...footer].join('\n')
}

/**
 * Submenu de edição vertical (formato cartão) — substitui a string compacta antiga.
 *
 * Layout:
 *   ✏️ *O que você quer editar?*
 *
 *   *[1]* 📝 Nome
 *   *[2]* 💰 Valor
 *   ...
 *   *[0]* Voltar
 *
 * Atalhos compactos `1.1`..`1.9` continuam aceitos via remap interno no interceptor.
 */
export function formatEditMenu(opts?: { hasCardInvoiceActions?: boolean }): string {
  const hasCardInvoiceActions = !!opts?.hasCardInvoiceActions
  const lines = [
    '✏️ *O que você quer editar?*',
    '',
    '*[1]* 📝 Nome',
    '*[2]* 💰 Valor',
    `*[3]* 📅 ${hasCardInvoiceActions ? 'Data da compra' : 'Data'}`,
    '*[4]* 📦 Parcelar',
    '*[5]* 🏷️ Categoria',
    '*[6]* 🏷️ Subcategoria',
  ]

  if (hasCardInvoiceActions) {
    lines.push('*[7]* ⏭️ Jogar pra próxima fatura')
    lines.push('*[8]* 💳 Escolher outra fatura')
    lines.push('*[9]* 💬 Falar livre (IA interpreta)')
  } else {
    lines.push('*[7]* 🔄 Inverter (vira receita/despesa)')
    lines.push('*[8]* ✅ Marcar como pago/pendente')
    lines.push('*[9]* 💬 Falar livre (IA interpreta)')
  }

  lines.push('', '*[0]* Voltar')
  return lines.join('\n')
}

/**
 * Patch de edição livre interpretado pela IA. Só campos presentes mudam.
 */
export interface EditPatch {
  descricao?: string | null
  valor?: number | null
  data_vencimento?: string | null
  categoria?: string | null
  subcategoria?: string | null
  total_parcelas?: number | null
  tipo_flip?: boolean | null
  status?: 'pago' | 'pendente' | 'recebido' | null
}

/**
 * Renderer do diff visual antes de aplicar uma edição livre.
 * Mostra antes → depois pra cada campo que mudou.
 */
export function formatEditDiff(
  before: {
    descricao?: string | null
    valor?: number | null
    data_vencimento?: string | null
    categoria?: string | null
    subcategoria?: string | null
    tipo?: 'expense' | 'income' | null
    status?: string | null
  },
  patch: EditPatch,
): string {
  const lines: string[] = ['📝 *Vou ajustar:*', '']
  let changes = 0

  if (patch.descricao && patch.descricao !== before.descricao) {
    lines.push(`• Nome: ${before.descricao || '—'} → *${patch.descricao}*`)
    changes++
  }
  if (patch.valor != null && Number(patch.valor) !== Number(before.valor)) {
    lines.push(`• Valor: ${formatBRL(Number(before.valor || 0))} → *${formatBRL(Number(patch.valor))}*`)
    changes++
  }
  if (patch.data_vencimento && patch.data_vencimento !== before.data_vencimento) {
    const beforeFmt = before.data_vencimento ? formatFullDate(before.data_vencimento) : '—'
    lines.push(`• Data: ${beforeFmt} → *${formatFullDate(patch.data_vencimento)}*`)
    changes++
  }
  if (patch.categoria && patch.categoria !== before.categoria) {
    lines.push(`• Categoria: ${before.categoria || '—'} → *${patch.categoria}*`)
    changes++
  }
  if (patch.subcategoria && patch.subcategoria !== before.subcategoria) {
    lines.push(`• Subcategoria: ${before.subcategoria || '—'} → *${patch.subcategoria}*`)
    changes++
  }
  if (patch.total_parcelas && patch.total_parcelas > 1) {
    const per = patch.valor != null ? Number(patch.valor) / patch.total_parcelas : Number(before.valor || 0) / patch.total_parcelas
    lines.push(`• Parcelar: à vista → *${patch.total_parcelas}x de ${formatBRL(per)}*`)
    changes++
  }
  if (patch.tipo_flip) {
    const beforeT = before.tipo === 'income' ? 'receita' : 'despesa'
    const afterT = before.tipo === 'income' ? 'despesa' : 'receita'
    lines.push(`• Tipo: ${beforeT} → *${afterT}*`)
    changes++
  }
  if (patch.status && patch.status !== before.status) {
    lines.push(`• Status: ${before.status || 'pendente'} → *${patch.status}*`)
    changes++
  }

  if (changes === 0) {
    return [
      '🤔 *Não captei nenhuma mudança*',
      '',
      'Tenta de novo ou usa os números do menu de edição.',
    ].join('\n')
  }

  lines.push('')
  lines.push('*[S]* Confirma  *[N]* Deixa pra lá')
  return lines.join('\n')
}

/**
 * Preview visual de um lançamento — usado em confirmações antes de agir.
 */
export function formatEntryPreview(entry: {
  description: string
  amount: number
  category?: string | null
  subcategory?: string | null
  date?: string | null
  type?: 'expense' | 'income' | null
}): string {
  const tipo = entry.type === 'income' ? '💰 Receita' : '💳 Despesa'
  const cat = entry.category ? ` — ${entry.category}` : ''
  const sub = entry.subcategory ? ` › ${entry.subcategory}` : ''
  const when = entry.date ? ` · ${formatRelativeDate(entry.date)}` : ''
  return `${tipo}\n*${entry.description}*\n${formatBRL(entry.amount)}${cat}${sub}${when}`
}

/**
 * Lista de últimos lançamentos pra o usuário escolher (A-E).
 */
export function formatLastEntriesList(entries: Array<{
  description: string
  amount: number
  date?: string | null
}>): string {
  const letters = ['A', 'B', 'C', 'D', 'E']
  const lines = ['Qual desses?', '']
  entries.slice(0, 5).forEach((e, i) => {
    const when = e.date ? ` (${formatRelativeDate(e.date)})` : ''
    lines.push(`*[${letters[i]}]* ${formatBRL(e.amount)} — ${e.description}${when}`)
  })
  lines.push('*[X]* Não está na lista')
  return lines.join('\n')
}

// ─── Parser de comandos numéricos ─────────────────────────────────────────────

export interface NumericCommand {
  root: number
  sub?: number
  raw: string
}

/**
 * Aceita "1", "1.1", "1,1", "1 1", "11", " 1 . 1 ", "1.1.", etc.
 * Retorna null se não bater no formato.
 */
const EMOJI_DIGIT_MAP: Record<string, string> = {
  '0️⃣': '0', '1️⃣': '1', '2️⃣': '2', '3️⃣': '3', '4️⃣': '4',
  '5️⃣': '5', '6️⃣': '6', '7️⃣': '7', '8️⃣': '8', '9️⃣': '9',
  '🔟': '10',
}

export function parseNumericCommand(text: string): NumericCommand | null {
  let t = (text || '').trim()
  if (!t) return null
  // Normaliza emojis numerais → ASCII (U+0031 U+FE0F U+20E3 → "1")
  for (const [emoji, digit] of Object.entries(EMOJI_DIGIT_MAP)) {
    t = t.replaceAll(emoji, digit)
  }

  // Caso compacto: "11", "12", "13", "14", "15" (raiz=1, sub=1..5)
  const compact = t.match(/^([1-4])([1-5])$/)
  if (compact) {
    return { root: Number(compact[1]), sub: Number(compact[2]), raw: t }
  }

  // Caso com separador: "1.1", "1,1", "1 1", "1-1", "1.5"
  const sep = t.match(/^\s*([0-9])\s*[.,\s\-]\s*([1-9])\s*\.?\s*$/)
  if (sep) {
    return { root: Number(sep[1]), sub: Number(sep[2]), raw: t }
  }

  // Raiz só: "1", "2", "0", " 3 ", "5", "9"
  const root = t.match(/^\s*([0-9])\s*\.?\s*$/)
  if (root) {
    return { root: Number(root[1]), raw: t }
  }

  return null
}

/**
 * Detecta resposta S/N em qualquer formato comum.
 */
export function parseYesNo(text: string): 'yes' | 'no' | null {
  const t = (text || '').trim().toLowerCase().replace(/[!.,;?]+$/g, '')
  if (!t) return null
  const yes = ['s', 'sim', 'isso', 'isso mesmo', 'confirmo', 'confirma', 'pode', 'pode ser', 'ok', 'beleza', 'blz', 'yes', 'y', '✅', '👍']
  const no = ['n', 'nao', 'não', 'errado', 'cancela', 'deixa', 'deixa pra la', 'deixa pra lá', 'no', 'negativo', '❌', '🚫', '👎']
  if (yes.includes(t)) return 'yes'
  if (no.includes(t)) return 'no'
  return null
}

/**
 * Detecta seleção A-E ou X.
 */
export function parseLetterChoice(text: string): string | null {
  const t = (text || '').trim().toUpperCase().replace(/[!.,;?\[\]]+/g, '')
  if (/^[A-EX]$/.test(t)) return t
  return null
}

// ─── Mensagens de bloqueio por plano ──────────────────────────────────────────

/**
 * PR-3c Fix D — Reescrita: a versão antiga dizia "no seu plano atual eu registro
 * um de cada vez" mesmo quando o mesmo usuário acabava de ver 6 lançamentos
 * gravados em lote por imagem. Isso era falso e gerava ruído.
 *
 * Esta função SÓ é chamada quando o gate de plano vetou multi-launch (imagem
 * ou áudio em plano sem `multi_transaction`). Texto digitado NUNCA cai aqui
 * — multi-launch em texto sempre passa (ver index.ts §7c).
 *
 * Copy nova: reconhece o que foi gravado + lista o que sobrou + oferece o
 * upgrade como caminho, sem mentir.
 */
export function blockedBatchMessage(opts: {
  registered: { description: string; amount: number }
  skipped: Array<{ description: string; amount: number }>
  cardName?: string | null
}): string {
  const reg = `*${opts.registered.description}* — ${formatBRL(opts.registered.amount)}`
  const cardInfo = opts.cardName ? ` no cartão *${opts.cardName}*` : ''
  const skippedCount = opts.skipped.length
  const skippedNoun = skippedCount === 1 ? 'lançamento' : 'lançamentos'
  const skippedList = opts.skipped.slice(0, 5).map(s =>
    `• ${s.description} — ${formatBRL(s.amount)}`
  ).join('\n')
  const moreText = skippedCount > 5 ? `\n• …e mais ${skippedCount - 5}` : ''
  return [
    `✅ Salvei ${reg}${cardInfo}. 🧡`,
    ``,
    `Vi mais *${skippedCount} ${skippedNoun}* nessa mídia — me reenvia em texto separado e eu lanço cada um na hora:`,
    skippedList + moreText,
    ``,
    `_Pra liberar registro em lote direto de foto/áudio, dá uma olhada nos planos:_`,
    `👉 *${UPGRADE_URL}*`,
  ].join('\n')
}

export function planLimitExhaustedMessage(opts: {
  resource: 'whatsapp' | 'chat' | 'insights' | 'media'
  planLabel?: string
}): { text: string; structured: { error: 'plan_limit'; resource: string; cta_url: string } } {
  const resourceLabels: Record<string, string> = {
    whatsapp: 'créditos de WhatsApp',
    chat: 'conversas comigo',
    insights: 'insights inteligentes',
    media: 'leituras de fotos e áudios',
  }
  const r = resourceLabels[opts.resource] || 'interações'
  const packLines = CREDIT_ADDON_PACKS.map((p) => {
    const suffix = p.featured ? ' _(melhor custo)_' : ''
    return `• *+${p.units.toLocaleString('pt-BR')} unidades* — ${formatBRL(p.priceBrl)}${suffix}`
  })
  const text = [
    `Você atingiu o limite dos seus *${r}* deste mês — tudo o que você já organizou continua salvo e seu painel segue normal.`,
    ``,
    `Se quiser liberar mais agora, você pode escolher um pacote extra (válido por ${CREDIT_ADDON_VALIDITY_DAYS} dias via PIX ou cartão) ou ajustar seu plano:`,
    ``,
    ...packLines,
    `• *Trocar de plano* — mais limite todo mês`,
    ``,
    `Veja as opções aqui:\n${UPGRADE_URL}`,
  ].join('\n')
  return { text, structured: { error: 'plan_limit', resource: opts.resource, cta_url: UPGRADE_URL } }
}

// ─── Mensagens de janela e fallback ───────────────────────────────────────────

export function editWindowExpiredMessage(entryId?: string): string {
  const link = entryId ? `${APP_BASE_URL}/transacoes?id=${entryId}` : `${APP_BASE_URL}/transacoes`
  return [
    `⏱️ Esse lançamento foi feito faz mais de 2 horas.`,
    `Pra ajustar com segurança, abre no app:`,
    link,
  ].join('\n')
}

export function categorySuggestionMessage(opts: {
  asked: string
  suggestion?: string | null
}): string {
  if (opts.suggestion) {
    return [
      `Não achei *${opts.asked}*. Você quis dizer *${opts.suggestion}*?`,
      ``,
      `*[S]* Sim, é essa  *[N]* Quero criar nova`,
      ``,
      `Categorias novas você cria no app, em Configurações.`,
    ].join('\n')
  }
  return [
    `Ainda não tem a categoria *${opts.asked}* no seu cadastro.`,
    ``,
    `Pra criar, abre o app em Configurações → Categorias.`,
    `Enquanto isso, registro em *Outros* — depois você reorganiza.`,
  ].join('\n')
}

export function formatImageContextResolutionMessage(opts: {
  kind: 'ambiguous_previous_or_new' | 'post_creation_followup' | 'generic_visual_context'
  entryDescription?: string | null
  entryAmount?: number | null
  categoryName?: string | null
}): string {
  const entryLabel = opts.entryDescription
    ? opts.entryAmount != null
      ? `o lançamento de *${formatBRL(opts.entryAmount)}* de *${opts.entryDescription}*`
      : `o lançamento de *${opts.entryDescription}*`
    : 'o último lançamento'

  if (opts.kind === 'post_creation_followup') {
    const categoryLine = opts.categoryName
      ? `Posso seguir com *${opts.categoryName}* ou você pode escolher outro caminho.`
      : 'Posso ajustar o último lançamento agora ou seguir por outro caminho.'
    return [
      '🧡 *Peguei a atualização daqui*',
      '',
      'Suas categorias já parecem atualizadas.',
      categoryLine,
      '',
      '━━━━━━━━━━━━━━━',
      '*[1]* Mudar a categoria do último lançamento',
      '*[2]* Deixar isso de lado e lançar um novo',
      '*[3]* Me dizer qual categoria usar',
      '',
      '_Responda com o número._',
    ].join('\n')
  }

  if (opts.kind === 'generic_visual_context') {
    return [
      '🧡 *Peguei sua imagem por aqui*',
      '',
      'Quero seguir do jeito certo pra não mexer em nada sem você pedir.',
      '',
      '━━━━━━━━━━━━━━━',
      '*[1]* Ajustar o último lançamento',
      '*[2]* Deixar ele quieto e lançar um novo',
      '*[3]* Me explicar em uma frase',
      '',
      '_Responda com o número._',
    ].join('\n')
  }

  return [
    '🧡 *Peguei o contexto daqui*',
    '',
    `A imagem pode ter relação com ${entryLabel} ou pode ser um novo lançamento.`,
    '',
    '━━━━━━━━━━━━━━━',
    '*[1]* Ajustar o último lançamento',
    '*[2]* Deixar esse de lado e lançar um novo',
    '*[3]* Me explicar em uma frase',
    '',
    '_Responda com o número._',
  ].join('\n')
}

// ─── Erros técnicos (3 variações cada, anti-bordão) ───────────────────────────

const errorVariants: Record<string, string[]> = {
  ai_gateway: [
    'Tive um tropeço aqui 😅 Tenta de novo em alguns segundos?',
    'Algo deu errado do meu lado. Reenvia, por favor — já volto ao normal.',
    'Instabilidade rapidinha por aqui. Manda de novo que eu pego. 🧡',
  ],
  db_error: [
    'Não consegui salvar agora 😅 Tenta de novo em alguns segundos?',
    'Tive um problema ao gravar. Reenvia que normalmente resolve.',
    'A gravação falhou aqui. Tenta de novo em instantes, por favor.',
  ],
  ticker_invalid: [
    'Esse ticker não tá na bolsa 🤔 Confere a sigla e me manda?',
    'Não achei esse ativo. Pode confirmar o código pra mim (ex: PETR4, ITSA4)?',
    'Esse ticker parece inválido. Dá uma olhada na sigla e tenta de novo.',
  ],
  not_found_edit: [
    'Não achei seu último lançamento aqui pra editar 🤔 Se foi há muito tempo, abre o app que ajusta direitinho.',
    'Não consegui localizar o lançamento que você quer ajustar. Quer registrar como novo? Ou abre o app pra editar antigos.',
    'Sem registro recente disponível pra edição. Pelo app você ajusta qualquer um — leva poucos segundos.',
  ],
  edit_window_expired: [
    `⏱️ A edição rapidinha por aqui vale por 15 minutos após o registro. Pra ajustar agora, abre o app: ${APP_BASE_URL}/transacoes`,
    `⏱️ Esse foi registrado faz um tempinho. A edição direta por mensagem só funciona logo após gravar — pelo app você consegue.`,
    `⏱️ Passou da janela de edição rápida (15min). Abre o app pra ajustar — leva poucos segundos. 🧡`,
  ],

  rate_limit_technical: [
    'Tô processando bastante coisa agora 😅 Aguarda alguns segundos antes da próxima?',
    'Várias mensagens chegaram juntas. Me dá um instante e a gente segue.',
    'Tô finalizando suas últimas mensagens. Aguarda um pouquinho antes da próxima, por favor.',
  ],
  empty_response: [
    'Essa me pegou 🤔 Pode reformular pra eu entender melhor?',
    'Não captei totalmente. Tenta de outro jeito — a gente chega lá.',
    'Preciso de um pouquinho mais de contexto. Reescreve, por favor?',
  ],
  invalid_command: [
    'Esse comando não tá na lista 🤔 Tenta um dos números acima.',
    'Não reconheci essa opção. Os comandos válidos tão no menu.',
    'Não entendi a opção. Me manda só o número da escolha que eu sigo.',
  ],
}

export function getRandomError(type: keyof typeof errorVariants): string {
  return pickRandom(errorVariants[type] || errorVariants.ai_gateway)
}

// ─── Mensagens estáticas reutilizadas ─────────────────────────────────────────

export const messages = {
  upgradeUrl: UPGRADE_URL,
  appBaseUrl: APP_BASE_URL,

  insightsCooldown(minutesLeft: number): string {
    if (minutesLeft < 1) return 'Seus insights estão prontos. Pode atualizar.'
    const min = Math.max(1, Math.ceil(minutesLeft))
    return `Insights gerados há pouco. Próxima atualização em ${min} ${min === 1 ? 'minuto' : 'minutos'}.`
  },

  insightsInsufficientData: 'Vamos começar juntos 🧡',
  insightsInsufficientDataDescription:
    'Ainda não tenho movimentações suficientes pra te dar análises confiáveis. Registra algumas receitas e despesas comigo, que eu volto com insights personalizados pra você. ✨',
  insightsInsufficientSuggestion:
    'Manda suas próximas receitas e despesas — pelo app ou WhatsApp. Em poucos lançamentos já consigo te mostrar padrões legais. 💪',
}

// ─── Aviso é fato, não fala (Move I.14) ──────────────────────────────────────
//
// Aviso pós-registro é aritmética do que ACABOU de ser gravado: orçamento,
// cartão, tendência, ritmo, peso e duplicidade. Ele mostra NÚMERO — a voz da
// Axia continua vindo do `reply` do modelo (plano mestre §2 e Critérios de
// aceite: "sem copy substituída pelo código").
//
// Por isso aqui não existe julgamento ("metade comprometida"), CTA, URL nem
// comando ditado. Uma gramática só: `emoji *rótulo* — dado _· metadados_`
// (PROMPT_STYLE.md §2).

export type AlertFactKind =
  | 'budget_over'
  | 'budget_near'
  | 'budget_pace'
  | 'card'
  | 'trend'
  | 'rhythm'
  | 'dup'
  | 'weight'

export interface AlertFact {
  priority: number
  severity: '⛔' | '⚠️' | '📊' | '♻️' | '💸' | '📈' | '🔁' | '⚡'
  kind?: AlertFactKind
  /** Rótulo humano: categoria, orçamento combinado ou nome do cartão. */
  label?: string | null
  /** Gasto/uso acumulado (ou o valor em si, no caso de duplicidade). */
  spent?: number
  /** Teto: limite do cartão, do orçamento ou receita do mês. */
  limit?: number
  /** Comparativo: mesmo período do mês passado. */
  prev?: number
  /** Contagem: lançamentos na janela (ritmo) ou minutos (duplicidade). */
  count?: number
  /** Percentual já calculado pela checagem (sem arredondar de novo aqui). */
  pct?: number | string
  /** Metadado factual curto — ex.: `parcelas futuras incluídas`. */
  note?: string | null
  /** Texto renderizado (gerado por `formatAlertLine`; nunca escrito à mão). */
  text?: string
}

/** Ordem de gravidade do bloco: ♻️ ⛔ ⚠️ 📈 📊 💡 */
const ALERT_SEVERITY_ORDER: Record<string, number> = {
  '♻️': 0,
  '⛔': 1,
  '⚠️': 2,
  '📈': 3,
  '📊': 4,
  '💡': 5,
  '💸': 5,
  '🔁': 7,
  '⚡': 8,
}

function alertMeta(parts: Array<string | null | undefined>): string {
  const clean = parts.map((p) => (p ?? '').toString().trim()).filter((p) => p.length > 0)
  return clean.length ? ` _· ${clean.join(' · ')}_` : ''
}

/**
 * Uma linha de aviso. Só fato: rótulo, número, metadado.
 * Nunca verbo imperativo, nunca URL, nunca pergunta.
 */
export function formatAlertLine(a: AlertFact): string {
  const label = (a.label ?? '').toString().trim()
  const pct = a.pct == null ? null : `${a.pct}%`

  switch (a.kind) {
    case 'trend': {
      const sev = a.severity === '📊' ? '📈' : a.severity
      return `${sev} *${label}* — ${formatBRL(a.spent ?? 0)} vs ${formatBRL(a.prev ?? 0)} no mês passado${alertMeta([pct])}`
    }
    case 'rhythm': {
      const n = Number(a.count ?? 0)
      return `📊 *${label}* — ${n} ${n === 1 ? 'lançamento' : 'lançamentos'} em 7 dias${alertMeta([formatBRL(a.spent ?? 0)])}`
    }
    case 'weight':
      return `💡 *${label}* — ${formatBRL(a.spent ?? 0)} de ${formatBRL(a.limit ?? 0)} de receita${alertMeta([pct])}`
    case 'dup': {
      const min = Math.max(1, Number(a.count ?? 1))
      return `♻️ *${formatBRL(a.spent ?? 0)}* — mesmo valor nesse cartão há ${min} min`
    }
    default:
      // card | budget_over | budget_near | budget_pace
      return `${a.severity} *${label}* — ${formatBRL(a.spent ?? 0)} de ${formatBRL(a.limit ?? 0)}${alertMeta([pct, a.note])}`
  }
}

/** Máximo de linhas exibidas no bloco; o resto vira contador. */
export const ALERT_BLOCK_MAX_LINES = 3

/**
 * Bloco de avisos: régua de seção, até 3 linhas de fato e contador do resto.
 * Devolve string vazia quando não há aviso. Prefixo `\n\n` para colar no recibo.
 */
export function formatAlertBlock(entries: AlertFact[], maxLines = ALERT_BLOCK_MAX_LINES): string {
  const list = (entries || []).filter(Boolean)
  if (!list.length) return ''
  const sorted = [...list].sort((a, b) => {
    const sev = (ALERT_SEVERITY_ORDER[a.severity] ?? 9) - (ALERT_SEVERITY_ORDER[b.severity] ?? 9)
    if (sev !== 0) return sev
    return (a.priority ?? 99) - (b.priority ?? 99)
  })
  const shown = sorted.slice(0, maxLines)
  const rest = sorted.length - shown.length
  const lines = shown.map((a) => (a.text?.trim() ? a.text.trim() : formatAlertLine(a)))
  const tail = rest > 0 ? `\n\n_Mais ${rest} no app._` : ''
  return `\n\n━━━━━━━━━━━━━━━\n${lines.join('\n')}${tail}`
}
