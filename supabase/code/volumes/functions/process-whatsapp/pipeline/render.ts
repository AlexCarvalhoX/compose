import { PLAN_DISPLAY_NAMES } from '../../_shared/planCatalog.ts'
import { OFFER } from '../../_shared/offerCopy.ts'
import { renderPortraitFallback, type FinancialPortrait } from '../../_shared/financialPortrait.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
/**
 * Estágio Render — finalizador único de mensagens pro usuário.
 *
 * @see docs/whatsapp-ux-standard.md (documento canônico de UX do WhatsApp)
 *      e supabase/functions/_shared/PROMPT_STYLE.md (sub-doc de formatação).
 *      Toda mudança em handlers de render exige atualização do canônico
 *      + bump de Changelog se afeta o contrato.
 *
 * REGRA DE OURO: a IA NUNCA escreve o texto que vai pro usuário.
 * Esse arquivo é o ÚNICO ponto onde texto final é montado.
 *
 * TOM: parceira financeira próxima e inteligente.
 * - Calorosa de verdade na abertura ("Olá!", "Que bom te ver").
 * - Verbo na 1ª pessoa ("eu te ajudo", "vou organizar", "tô aqui").
 * - Fala em "a gente", "juntos" — relação, não transação.
 * - Pergunta no final pra abrir conversa.
 * - Mostra o que a Axia faz (registrar, metas, sonhos), não só comandos.
 * - Emojis semânticos com calor permitidos: 🧡 ✨ 🎯 📝 💪 ⏰ 💡 📊 💰 💸 📅 ⚠️ ✓ 👀
 * - Proibidos: 👋 😊 🙌 em abertura. "Bora", "blz", "rapidinho", "à disposição",
 *   "concierge", "Equipe Axia", "Cordialmente".
 */

import type { ExpenseIntent, IncomeIntent } from '../contracts/intent.ts'
import type { AccessGateResult } from '../contracts/types.ts'
import { resolveCapability } from '../prompts/axia-capabilities.ts'
import {
  AXIA_VALUE_LINE,
  AXIA_CAPABILITY_LINES,
  AXIA_PROACTIVE_LINE,
  AXIA_WELCOME_CTA,
  buildAxiaIntro,
} from '../../_shared/whatsapp/axiaIntro.ts'
import { humanizeTaxonomyLabel, polishObservation, clipObservation } from '../../_shared/whatsapp/textPolish.ts'

import {
  formatRegistrationConfirmation,
  conversationalActionsHint,
  quickActionsHint,
  formatBatchConfirmation,
  type RegistrationPayload,
} from '../../_shared/messages.ts'
import { buildContextualEditHint } from '../../_shared/whatsapp/contextualHints.ts'
import {
  createWhatsappReviewSession,
  formatWhatsappSettleReviewMessage,
  type ReviewBatchDraft,
} from '../../_shared/whatsappReview.ts'
import { renderRegistrationReceipt } from '../../_shared/whatsapp/registrationReceipt.ts'
import {
  CREDIT_ADDON_MIN_PRICE_BRL,
  CREDIT_ADDON_PACKS,
  CREDIT_ADDON_VALIDITY_DAYS,
  formatBRL as formatPricingBRL,
  formatMinPriceCopy,
  formatPlanPriceCopy,
} from '../../_shared/pricing.ts'
import {
  hintBrandOnlyNoCard,
  hintCategoryFallbackOutros,
  hintGenericSubcategory,
  hintInferredCategory,
  hintOpenAdjust,
  hintOpenAdjustIncome,
  hintSubcategoryMostUsedFallback,
} from '../../_shared/whatsapp/receiptHints.ts'

// ─── URLs centralizadas ───────────────────────────────────────────────────────
// Fonte ÚNICA de verdade pra todo link Axia. Mudou domínio? Muda só aqui.

export const URLS = {
  home: 'app-axia.com.br',
  signup: 'app-axia.com.br/auth?signup=true',
  settings: 'app-axia.com.br/configuracoes',
  messagePreferences: 'app-axia.com.br/configuracoes?tab=lifecycle',
  deleteAccount: 'app-axia.com.br/excluir-conta',
  upgrade: 'app-axia.com.br/upgrade',
  phoneLogin: 'app-axia.com.br/auth?login=phone',

  reactivate: 'app-axia.com.br/reativar',
  transactions: 'app-axia.com.br/transacoes',
  budgets: 'app-axia.com.br/orcamentos',
  goals: 'app-axia.com.br/meus-sonhos',
  bills: 'app-axia.com.br/contas-pagar',
  receivables: 'app-axia.com.br/contas-receber',
  cards: 'app-axia.com.br/meus-cartoes',
  investments: 'app-axia.com.br/investimentos',
} as const

// ─── Helpers ──────────────────────────────────────────────────────────────────

// I.25: moeda do turno = moeda do perfil (`profiles.default_currency`, só na
// trilha intl). BR segue BRL — sem perfil intl, nada muda.
const renderCurrencyStore = new AsyncLocalStorage<string>()

/** Executa `fn` com a moeda do perfil valendo para todo recibo do turno. */
export function withRenderCurrency<T>(currency: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  const code = /^[A-Z]{3}$/.test(String(currency ?? '').toUpperCase()) ? String(currency).toUpperCase() : 'BRL'
  return renderCurrencyStore.run(code, fn)
}

export function currentRenderCurrency(): string {
  return renderCurrencyStore.getStore() ?? 'BRL'
}

function brl(amount: number): string {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: currentRenderCurrency(),
    minimumFractionDigits: 2,
  }).format(amount)
}

function firstName(full?: string | null): string {
  if (!full) return ''
  return full.trim().split(/\s+/)[0]
}

function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]
}

// ─── Saudação por horário (BRT) ──────────────────────────────────────────────
// Devolve "Bom dia" / "Boa tarde" / "Boa noite" / "Boa madrugada" baseado na hora.
// Aceita Date opcional (default = agora). Hora calculada em BRT (UTC-3) pra
// não saudar "boa tarde" pra um usuário brasileiro às 23h local.

export function greetingByHour(now: Date = new Date()): string {
  // BRT = UTC - 3
  const brtMs = now.getTime() - 3 * 60 * 60 * 1000
  const hour = new Date(brtMs).getUTCHours()
  if (hour >= 5 && hour <= 11) return 'Bom dia'
  if (hour >= 12 && hour <= 17) return 'Boa tarde'
  if (hour >= 18 && hour <= 23) return 'Boa noite'
  return 'Boa madrugada'
}

// ─── Saudações & smalltalk (parceira próxima) ────────────────────────────────

export function renderGreeting(name?: string | null, now: Date = new Date()): string {
  const n = firstName(name)
  const g = greetingByHour(now)
  const tail = g === 'Boa madrugada' ? ' 🌙' : ' 🧡'
  const head = n ? `${g}, ${n}! Que bom te ver por aqui.${tail}` : `${g}! Que bom te ver por aqui.${tail}`
  return [
    head,
    '',
    'Sou a *Axia*, sua parceira financeira aqui no WhatsApp — e vou muito além de anotar gasto: cuido dos seus orçamentos, das suas metas e te aviso quando algo aperta. ✨',
    '',
    '📝 *Registrar*: _"35,80 na padaria"_, _"150 no mercado pelo Nubank"_ ou _"recebi 2.500 de salário"_',
    '🎯 *Acompanhar*: _"como tá meu orçamento de lazer?"_ ou _"quanto falta pra minha viagem?"_',
    '📊 *Consultar*: _"quanto gastei este mês?"_ ou _"meu saldo"_',
    '',
    'Pode falar comigo como fala com um amigo. O que a gente registra ou planeja hoje?',
  ].join('\n')
}

/**
 * Apresentação da Axia — reexportada da FONTE ÚNICA em
 * `_shared/whatsapp/axiaIntro.ts`, que também alimenta a demo de descoberta
 * do free-chat. As duas superfícies não podem divergir.
 */
export {
  AXIA_VALUE_LINE,
  AXIA_CAPABILITY_LINES,
  AXIA_PROACTIVE_LINE,
  AXIA_WELCOME_CTA,
  buildAxiaIntro,
}

/**
 * Primeira interação real (já com cadastro) — acolhimento curto e direto.
 */
export function renderFirstContact(name?: string | null, now: Date = new Date()): string {
  const n = firstName(name)
  const g = greetingByHour(now)
  const tail = g === 'Boa madrugada' ? ' 🌙' : ' 🧡'
  const head = n ? `${g}, ${n}!${tail} Sua conta já tá ativa.` : `${g}!${tail} Sua conta já tá ativa.`
  return buildAxiaIntro(head)
}


/**
 * Usuário recorrente. Variações curtas e calorosas (anti-bordão).
 */
export function renderReturning(args: {
  name?: string | null
  isTrial?: boolean
  trialEndsLabel?: string
  now?: Date
}): string {
  const n = firstName(args.name)
  const g = greetingByHour(args.now ?? new Date())
  const head = n ? `${g}, ${n}!` : `${g}!`
  const trialLine = args.isTrial && args.trialEndsLabel
    ? `\n\n_⏰ Seu período de avaliação vai até ${args.trialEndsLabel}._`
    : ''

  const variants = [
    `${head} 🧡 Tô aqui pra te ajudar — pode mandar o lançamento (texto, áudio ou foto) ou me perguntar sobre seus gastos. O que a gente vê hoje?${trialLine}`,
    `${head} ✨ Pronto pra continuar de onde a gente parou? Manda o que precisar — registrar, consultar ou planejar.${trialLine}`,
    `${head} 💪 Bom te ver de novo. Que tal a gente registrar algo novo ou olhar como tá seu mês?${trialLine}`,
  ]
  return pick(variants)
}

/**
 * Tipo de intenção do lead sem cadastro — define a variação de copy.
 *  - 'greeting'  : "oi", "olá", primeiro contato genérico
 *  - 'financial' : tentou registrar gasto/receita ("50 mercado", "ganhei 2000")
 *  - 'pricing'   : perguntou sobre planos/valores ("quanto custa", "planos")
 *  - 'returning' : já mandou mensagem antes (lead recorrente)
 *  - 'other'     : qualquer outra coisa (consulta financeira, áudio, foto, etc.)
 */
export type LeadIntent = 'greeting' | 'financial' | 'pricing' | 'returning' | 'discovery' | 'objection' | 'other'

/**
 * Boas-vindas pra phone SEM cadastro. Venda consultiva: acolhe, mostra valor,
 * apresenta benefícios, prova social, oferta clara e CTA forte.
 *
 * Varia o copy conforme a intenção detectada do lead. Sempre termina com link
 * pro cadastro (app-axia.com.br) e preserva o tom Axia (parceira, próxima).
 */
export function renderFirstContactNoAuth(
  name?: string | null,
  intent: LeadIntent = 'greeting',
): string {
  const n = firstName(name)
  const hi = n ? `Oi, ${n}!` : 'Oi!'

  // Frase de valor por intent — curta, comercial, adaptada ao que a pessoa demonstrou
  let valueLine: string
  switch (intent) {
    case 'financial':
      valueLine = 'Quer registrar uma movimentação? É exatamente o que eu faço — só preciso da sua conta ativa pra salvar no lugar certo.'
      break
    case 'pricing':
      valueLine = `Planos a partir de *${formatMinPriceCopy()}* via PIX, sem fidelidade. Antes disso, 7 dias por minha conta pra você testar.`
      break
    case 'discovery':
      valueLine = 'Eu organizo gastos, cartões, fatura e metas direto no WhatsApp — você manda por texto, áudio ou foto de cupom.'
      break
    case 'objection':
      valueLine = 'Sem cartão no cadastro, sem fidelidade, cancela em 1 clique. Dá pra testar tranquilo.'
      break
    case 'returning':
      valueLine = 'Que bom te ver de novo. Esse número ainda não tá ligado a nenhuma conta aqui — te mostro os dois caminhos rapidinho:'
      break
    default:
      valueLine = 'Sou a *Axia*, sua organizadora financeira no WhatsApp. Você manda do seu jeito (texto, áudio ou foto) e eu categorizo tudo.'
  }

  // Esqueleto único: acolhe + valor + 2 caminhos sempre visíveis (lead novo / cliente em outro número)
  return [
    `${hi} 🧡`,
    '',
    valueLine,
    '',
    '🆕 *Primeira vez por aqui?*',
    OFFER.waInvite,
    `👉 *${URLS.signup}*`,
    '',
    '👤 *Já é cliente Axia em outro número?*',
    `👉 *${URLS.settings}* — cadastra esse WhatsApp na sua conta (logado). _Por segurança, só você faz essa vinculação no app._`,
  ].join('\n')
}

/**
 * Toque 2 da régua de lead: a pessoa insistiu na mesma sessão e ainda não criou
 * conta. Não repete o bloco comercial inteiro — reconhece a insistência, tira a
 * pressão e deixa o link à mão.
 */
export function renderLeadNudge(name?: string | null): string {
  const n = firstName(name)
  const hi = n ? `${n}, ` : ''

  return [
    `${hi}vi que você ainda não criou sua conta por aqui — e tudo bem. 🧡`,
    '',
    'Vou te dar um tempinho pra isso. Enquanto o cadastro não existe, eu não consigo salvar nada do que você me manda.',
    '',
    OFFER.waInvite,
    `👉 *${URLS.signup}*`,
    '',
    'Assim que terminar, é só me mandar o primeiro gasto que eu já organizo. ✨',
  ].join('\n')
}

/**
 * Toque 3 (último) da régua de lead: despedida educada antes do silêncio.
 * NUNCA calar sem passar por aqui — o lead precisa saber que a porta continua
 * aberta e exatamente o que fazer pra reabrir a conversa.
 */
export function renderLeadFarewell(name?: string | null): string {
  const n = firstName(name)
  const hi = n ? `${n}, ` : ''

  return [
    `${hi}vou respeitar seu espaço por aqui. 🧡`,
    '',
    'Sem cadastro eu não consigo guardar nada, então prefiro não ficar repetindo a mesma mensagem.',
    '',
    'Quando quiser testar, a porta tá aberta:',
    '',
    OFFER.waInviteCancel,
    `👉 *${URLS.signup}*`,
    '',
    'Assim que criar sua conta, é só me chamar aqui que eu volto a responder. Te espero! ✨',
  ].join('\n')
}

/**
 * Lead perguntou EXPLICITAMENTE como vincular o WhatsApp à conta.
 * Responder a oferta de trial aqui é ignorar a pergunta — este render existe
 * pra que a Axia responda o que foi perguntado.
 */
export function renderLeadHowToLink(name?: string | null): string {
  const n = firstName(name)
  const hi = n ? `${n}, ` : ''

  return [
    `${hi}vincular é rápido. 🧡`,
    '',
    '1️⃣ Entre na sua conta em *' + URLS.settings + '*',
    '2️⃣ Em *Perfil*, coloque este número de WhatsApp e salve',
    '',
    '_Por segurança, essa vinculação só acontece dentro do app — eu não consigo fazer por aqui._',
    '',
    'Assim que salvar, me manda o primeiro gasto que eu já registro. ✨',
  ].join('\n')
}

/**
 * Lead afirma que JÁ tem cadastro, mas o número não bate com nenhuma conta.
 * Em vez de repetir a oferta (o que soa como "não te escutei"), reconhece,
 * explica a causa provável e oferece o login pelo WhatsApp.
 */
export function renderLeadAlreadyRegistered(name?: string | null): string {
  const n = firstName(name)
  const hi = n ? `${n}, ` : ''

  return [
    `${hi}acredito em você — o que acontece é que *este número* ainda não está no seu perfil. 🧡`,
    '',
    'É por isso que eu não te reconheço aqui.',
    '',
    '📱 *Não lembra qual e-mail usou?*',
    `👉 *${URLS.phoneLogin}* — entre pelo número e eu te mando um código aqui mesmo.`,
    '',
    '⚙️ *Já está logado no app?*',
    `👉 *${URLS.settings}* — cadastre este WhatsApp no seu perfil.`,
  ].join('\n')
}





/**
 * Demo rica pra usuário JÁ AUTENTICADO com plano ativo que pergunta
 * "o que você faz?", "me mostra exemplos", "como funciona" etc.
 *
 * Diferente de renderFirstContactNoAuth('discovery'):
 *  - NÃO oferece signup nem trial (usuário já tem plano).
 *  - NÃO joga link pro site (ele já está cadastrado).
 *  - Mostra exemplos práticos REAIS do que mandar agora mesmo aqui no chat.
 */
export function renderDiscoveryDemo(name?: string | null, planLabel?: string | null): string {
  const n = firstName(name)
  const hi = n ? `Oi, ${n}! 🧡` : 'Oi! 🧡'
  const planLine = planLabel ? `Seu plano *${planLabel}* tá ativo.` : 'Sua conta tá ativa.'

  return buildAxiaIntro(`${hi} ${planLine}`)
}


export function renderHelp(): string {
  return [
    'Olha tudo o que a gente pode fazer juntos. 🧡',
    '',
    '📝 *Registrar* — texto, áudio ou foto',
    '_"35 no ifood"_, _"1.200 no mercado em 3x no Nubank"_, _"recebi 5000 de salário"_',
    '',
    '📊 *Consultar* — quando quiser',
    '_"quanto gastei este mês"_, _"meu saldo"_, _"próximas faturas"_, _"como tá meu orçamento de lazer"_',
    '',
    '🎯 *Planejar* — metas e sonhos',
    '_"quanto falta pra minha meta"_, _"separa 200 na reserva"_',
    '',
    '✏️ *Corrigir* — é só me dizer',
    '_"o último foi 45, não 35"_, _"muda a categoria pra lazer"_',
    '',
    AXIA_PROACTIVE_LINE,
    '',
    '✅ *Pagou ou recebeu?* Me diz _"paguei a luz"_ que eu dou baixa. Não pagou ainda? _"não paguei"_ que volta pra a pagar.',
    '',
    'Mudar data de vencimento eu deixo com você no app. 🧡',
    '',
    'O que a gente vai fazer agora?',
  ].join('\n')
}

export function renderThanks(name?: string | null): string {
  const n = firstName(name)
  const variants = n
    ? [
        `Imagina, ${n}! 🧡 Sempre que precisar, é só me chamar.`,
        `Tô aqui pra isso, ${n}. ✨ Conta comigo.`,
        `Que bom poder ajudar, ${n}! 🧡 Quando quiser, me chama.`,
      ]
    : [
        'Imagina! 🧡 Sempre que precisar, é só me chamar.',
        'Tô aqui pra isso. ✨ Conta comigo.',
        'Que bom poder ajudar! 🧡 Quando quiser, me chama.',
      ]
  return pick(variants)
}

export function renderGoodbye(name?: string | null): string {
  const n = firstName(name)
  return n ? `Até logo, ${n}! Quando quiser continuar, é só me chamar. 🧡` : 'Até logo! Quando quiser continuar, é só me chamar. 🧡'
}

export function renderCancel(): string {
  const variants = [
    'Tudo bem, cancelei. ✨ Quando quiser retomar, é só me chamar.',
    'Cancelado. 🧡 Quando precisar, tô por aqui.',
    'Beleza, deixei de lado. 🧡 Me chama quando quiser continuar.',
  ]
  return pick(variants)
}

// ─── Confirmação de registros (template UNIFICADO com _shared/messages.ts) ───
// Toda confirmação agora passa por formatRegistrationConfirmation + hint conversacional
// pra garantir paridade visual entre Pipeline V2 e agent legacy.

export function renderExpenseConfirmation(args: {
  intent: ExpenseIntent
  resolved_category?: string
  resolved_subcategory?: string
}): string {
  const { intent } = args
  const payload: RegistrationPayload = {
    type: 'expense',
    amount: intent.amount,
    category: args.resolved_category ?? intent.category ?? null,
    subcategory: args.resolved_subcategory ?? intent.subcategory ?? null,
    description: intent.description,
    cardName: intent.card ?? null,
    installment: intent.installments && intent.installments > 1
      ? { current: 1, total: intent.installments, amountTotal: intent.amount, amountPerInstallment: intent.amount / intent.installments }
      : null,
    isPaid: false,
  }
  return renderRegistrationReceipt(payload) + conversationalActionsHint('register', { hasCard: !!intent.card })
}

export function renderIncomeConfirmation(args: {
  intent: IncomeIntent
  resolved_category?: string
}): string {
  const { intent } = args
  const payload: RegistrationPayload = {
    type: 'income',
    amount: intent.amount,
    category: args.resolved_category ?? intent.category ?? null,
    description: intent.description,
    isPaid: false,
  }
  return renderRegistrationReceipt(payload) + conversationalActionsHint('register')
}

// ─── Templates de resultado de Execute (recibo final) ────────────────────────

/**
 * Contexto opcional pra escolher a variante de confirmação. Calculado em
 * executeExpense (queries leves do mês corrente). Sem context = modo `default`.
 */
export interface ExpenseRecordedContext {
  /** N-ésimo lançamento da MESMA categoria no mês corrente (1, 2, 3...). */
  nthOfCategoryThisMonth?: number
  /** Média da categoria nos últimos 90 dias. Usado pra detectar `below_average`. */
  avgLast90?: number
  /** Quantos lançamentos o usuário fez nos últimos 10 minutos (incluindo este). */
  countLast10min?: number
  /** Total cumulativo de despesas do usuário (vindo de metadata.expense_count). */
  expenseCountTotal?: number
  /** Caller já pré-detectou que haverá alertas pós-registro? Se sim, o render
   *  omite o hint conversacional pra não duplicar a pergunta de descoberta. */
  hasAlerts?: boolean
}

export function renderExpenseRecorded(args: {
  amount: number
  description: string
  category?: string | null
  subcategory?: string | null
  /** Display name resolvido (com til/capitalização) — vindo de execute. */
  category_display?: string | null
  subcategory_display?: string | null
  card?: string | null
  /** Últimos 4 dígitos do cartão — Invariante 11. */
  card_last_four?: string | null
  billing_month?: string | null
  purchase_date?: string | null
  due_date?: string | null
  installment?: { current: number; total: number } | null
  is_paid?: boolean
  needs_review?: boolean
  /** Contexto opcional pra variar tom da confirmação (anti-fadiga). */
  context?: ExpenseRecordedContext
  /** Fix 43.6 — categoria veio de fallback semântico (synonym/AI), não de regra/Gemini direto. */
  category_inferred?: boolean
  classification_source?: 'rule' | 'ai' | 'ai_classifier' | 'synonym_map' | 'fallback'
  /** Confiança da classificação (0-1). Quando ai_classifier ≥0.85, suprime hint "estimei pelo nome". */
  category_confidence?: number
  /** Fix 43.9 — TODAS as tentativas falharam e gravamos em "Outros". Avisar com honestidade. */
  category_fallback_outros?: boolean
  /** Fix 56.20 — sub veio da Camada 4.5 (sub mais usada do user nessa cat). */
  subcategory_was_most_used_fallback?: boolean
  /** Fix 56.20 — sub veio da Camada 5 ("Geral", último recurso). Não inventa, mostra "sem subcategoria". */
  subcategory_was_generic_fallback?: boolean
  /** Fix 56.14 — transparência do match de cartão. */
  card_match_reason?: 'by_last4' | 'by_name_token' | 'by_issuer_unique' | 'by_issuer_ambiguous' | 'brand_only' | 'miss' | null
  card_match_inferred_issuer?: string | null
  card_match_mentioned_last4?: string | null
  card_match_ambiguous_candidates?: Array<{ id: string; name: string; last_four_digits: string | null }>
  /** Bandeira detectada quando só ela apareceu no texto (cupom fiscal). */
  card_match_detected_brand?: string | null
  /**
   * Aviso de preferência de status (03/08/2026): o pedido de "pago" foi
   * derrubado pela configuração da organização. Já vem pronto de execute
   * (inclui o link de configuração) ou string vazia quando não há conflito.
   */
  status_pref_notice?: string | null

}): string {
  const ctx = args.context
  const catDisplay = args.category_display
    || (args.category ? args.category.charAt(0).toUpperCase() + args.category.slice(1) : null)
  // Fix 56.20 — quando a sub é o fallback técnico "Geral" da Camada 5,
  // não fingimos que existe — apresentamos como "_sem subcategoria definida_".
  const isGenericGeralFallback = !!args.subcategory_was_generic_fallback
    || (typeof args.subcategory === 'string' && args.subcategory.trim().toLowerCase() === 'geral')
  const subDisplayRaw = args.subcategory_display
    || (args.subcategory ? args.subcategory.charAt(0).toUpperCase() + args.subcategory.slice(1) : null)
  const subDisplay = isGenericGeralFallback ? '_sem subcategoria definida_' : subDisplayRaw

  // ─── Modo silencioso REMOVIDO ──
  // Antes: rajada ≥3 em 10min → recibo pobre `✓ R$ X em *Cat*` que rasgava
  // Invariante 11 (sem cartão/fatura/data/avisos). Inaceitável: recibo deve
  // sempre ter o mesmo padrão rico, independente da cadência.
  // Mantemos a flag `countLast10min` no contexto pra possíveis usos futuros
  // (telemetria, throttling), mas SEM efeito visual.
  if (ctx?.countLast10min && ctx.countLast10min >= 3) {
    console.log(JSON.stringify({ tag: '[receipt_burst_no_silent_mode]', count: ctx.countLast10min }))
  }

  // Recibo padrão: hierarquia visual forte, com display names resolvidos.
  // Esse é o formato que o usuário quer ver — bloco respirado com cada
  // dado em uma linha clara.
  const payload: RegistrationPayload = {
    type: 'expense',
    amount: args.amount,
    category: catDisplay,
    subcategory: subDisplay,
    description: args.description,
    cardName: args.card ?? null,
    cardLastFour: args.card_last_four ?? null,
    billingMonth: args.billing_month ?? null,
    purchaseDate: args.card ? args.purchase_date ?? null : null,
    dueDate: args.due_date ?? null,
    installment: args.installment ?? null,
    isPaid: !!args.is_paid,
  }

  let text = renderRegistrationReceipt(payload, {
    categoryDisplay: catDisplay,
    subcategoryDisplay: subDisplay,
  })

  // Fix 43.9 — Aviso HONESTO quando caímos em "Outros" sem confiança.
  // Tem prioridade sobre o aviso de "estimei pelo nome" (eles seriam redundantes).
  //
  // PR-2 Fix #7 — Quando a L2 é específica (≠ "Sem categoria") o usuário já
  // tem pista forte (ex.: "Outros › Transporte"). Hint vira 1 linha curta em
  // vez do bloco amarelo longo, que estava aparecendo em todo recibo e
  // poluindo a conversa.
  if (args.category_fallback_outros && !args.needs_review) {
    text += `\n\n${hintCategoryFallbackOutros(subDisplay)}`
  } else if (
    args.category_inferred
    && !args.needs_review
    // Fix: suprime hint quando IA classificou com alta confiança (≥0.85).
    // Mantém o aviso para synonym/most_used_fallback (lá faz sentido sinalizar).
    && (args.classification_source !== 'ai_classifier' || (args.category_confidence ?? 1) < 0.85)
  ) {
    text += `\n\n${hintInferredCategory(args.classification_source)}`
  } else if (args.needs_review) {
    text += '\n\n_⚠️ Categoria estimada — me diz se quer ajustar._'
  }


  // Fix 56.20 — Aviso transparente sobre fallback de SUBcategoria.
  if (!args.needs_review && !args.category_fallback_outros) {
    if (args.subcategory_was_most_used_fallback) {
      text += `\n\n${hintSubcategoryMostUsedFallback()}`
    } else if (isGenericGeralFallback) {
      text += `\n\n${hintGenericSubcategory(catDisplay)}`
    }
  }


  // Avisa quando o vínculo veio por inferência de emissor (single-card) ou
  // quando o usuário mencionou um last4 que não bateu com o cadastrado.
  if (args.card && args.card_match_reason === 'by_issuer_unique') {
    const issuer = args.card_match_inferred_issuer
      ? args.card_match_inferred_issuer.charAt(0).toUpperCase() + args.card_match_inferred_issuer.slice(1)
      : 'esse emissor'
    const last4Note = args.card_match_mentioned_last4
      ? ` (você mencionou *final ${args.card_match_mentioned_last4}*, mas como só tem 1 cartão *${issuer}* cadastrado, vinculei nele mesmo)`
      : ` (vinculei pelo único cartão *${issuer}* cadastrado)`
    text += `\n\n_💡 Cartão identificado por inferência${last4Note}. Se for outro, me diz "troca pro Nubank" e eu ajusto._`
  } else if (args.card_match_reason === 'by_issuer_ambiguous' && args.card_match_ambiguous_candidates && args.card_match_ambiguous_candidates.length >= 2) {
    const opts = args.card_match_ambiguous_candidates
      .map((c) => `*${c.name}*${c.last_four_digits ? ` (final ${c.last_four_digits})` : ''}`)
      .join(' ou ')
    text += `\n\n_⚠️ Achei mais de um cartão *${args.card_match_inferred_issuer ?? 'desse emissor'}* cadastrado: ${opts}. Qual foi? Me diz "troca pro Nubank"._`
  } else if (!args.card && args.card_match_reason === 'brand_only') {
    text += `\n\n${hintBrandOnlyNoCard(args.card_match_detected_brand ?? null, args.card_match_ambiguous_candidates ?? [])}`
  } else if (!args.card && args.card_match_mentioned_last4) {
    text += `\n\n_⚠️ Você mencionou *final ${args.card_match_mentioned_last4}*, mas não achei esse cartão cadastrado. Lancei como despesa comum — quer cadastrar o cartão?_`
  }

  // Hint conversacional NLP-first — omitido quando já mostramos um aviso pra não poluir.
  if (!ctx?.hasAlerts && !args.category_inferred && !args.category_fallback_outros && !args.card_match_reason) {
    text += `\n\n${hintOpenAdjust()}`
  }
  if (args.status_pref_notice) text += `\n${args.status_pref_notice}`
  return text

}

export function renderIncomeRecorded(args: {
  amount: number
  description: string
  category?: string | null
  subcategory?: string | null
  category_display?: string | null
  subcategory_display?: string | null
  due_date?: string | null
  is_paid?: boolean
  needs_review?: boolean
  /** Ver `renderExpenseRecorded.status_pref_notice`. */
  status_pref_notice?: string | null

}): string {
  const catDisplay = args.category_display
    || (args.category ? args.category.charAt(0).toUpperCase() + args.category.slice(1) : null)
  const subDisplay = args.subcategory_display
    || (args.subcategory ? args.subcategory.charAt(0).toUpperCase() + args.subcategory.slice(1) : null)
  const payload: RegistrationPayload = {
    type: 'income',
    amount: args.amount,
    category: catDisplay,
    subcategory: subDisplay,
    description: args.description,
    dueDate: args.due_date ?? null,
    isPaid: !!args.is_paid,
  }
  let text = renderRegistrationReceipt(payload, {
    categoryDisplay: catDisplay,
    subcategoryDisplay: subDisplay,
  })
  if (args.needs_review) {
    text += '\n\n_⚠️ Categoria estimada — me diz se quer ajustar._'
  }
  // Fix UX (Elcio 22/06/2026): o aviso "⚠️ Sem subcategoria" disparava em 100%
  // dos recibos de receita sem L2 — virava ruído quando a Axia escolheu uma
  // categoria L1 forte (ex.: "Salário"). Agora:
  //  • Categoria fraca (vazia / Outros / Geral) → aviso explícito pro app.
  //  • Categoria forte sem L2 → rodapé leve convidando a detalhar pelo chat.
  //  • Categoria forte com L2 → hint NLP-first padrão.
  const catLc = (catDisplay || '').toLowerCase().trim()
  const isWeakCat = !catLc || /^outros?$|^outras?$|^geral$/.test(catLc)
  if (!subDisplay && isWeakCat) {
    text += '\n\n⚠️ *Sem subcategoria.* Pra organizar melhor seus relatórios:'
    text += '\n👉 *app-axia.com.br/transacoes*'
  } else if (!subDisplay) {
    text += `\n\n${hintGenericSubcategory(catDisplay)}`
  } else {
    text += `\n\n${hintOpenAdjustIncome()}`
  }
  if (args.status_pref_notice) text += `\n${args.status_pref_notice}`

  return text
}

/**
 * Fix CLT (Audit 2552) — fecha o contrato Render↔Classifier.
 *
 * Quando o recibo (income ou expense) convidou o usuário a detalhar
 * a subcategoria, retorna um payload pronto pra ser persistido em
 * `whatsapp_conversations.metadata.pending_clarification`. Isso faz com
 * que a PRÓXIMA mensagem do usuário ("CLT", "freela", "manutenção"...)
 * chegue ao Gemini com a âncora correta no `<PENDING_CLARIFICATION>`,
 * evitando que o classifier caia em smalltalk/fallback.
 *
 * Não inventa estado: só dispara se a MESMA condição que faz o render
 * imprimir a microergunta também for verdadeira aqui. Single source of
 * truth — qualquer mudança na pergunta deve refletir na regra abaixo.
 *
 * Returns null quando não há pergunta pra rastrear.
 */
export interface PendingSubcategoryClarification {
  question_asked: string
  awaiting_field: 'last_entry_subcategory'
  field_hint?: string
  pending_transaction?: Record<string, unknown>
  context_label?: string
  asked_at: string
  attempt: number
}

export function buildPendingSubcategoryClarification(
  entity: 'income' | 'expense',
  args: {
    id?: string | null
    amount?: number | null
    description?: string | null
    category?: string | null
    category_display?: string | null
    subcategory?: string | null
    subcategory_display?: string | null
    needs_review?: boolean
    category_fallback_outros?: boolean
    subcategory_was_generic_fallback?: boolean
  },
): PendingSubcategoryClarification | null {
  // Sem id → não dá pra editar depois com segurança; aborta.
  if (!args.id) return null

  const catDisplay = args.category_display
    || (args.category ? args.category.charAt(0).toUpperCase() + args.category.slice(1) : null)
  const subDisplay = args.subcategory_display
    || (args.subcategory ? args.subcategory.charAt(0).toUpperCase() + args.subcategory.slice(1) : null)

  const catLc = (catDisplay || '').toLowerCase().trim()
  const isWeakCat = !catLc || /^outros?$|^outras?$|^geral$/.test(catLc)
  const isGenericGeralFallback = !!args.subcategory_was_generic_fallback
    || (typeof args.subcategory === 'string' && args.subcategory.trim().toLowerCase() === 'geral')

  // Condições que DEVEM bater com o render (income L591-595 / expense L516-522):
  //   • income: !subDisplay && !isWeakCat  → "Categorizei como X. Se quiser detalhar..."
  //   • expense: !needs_review && !category_fallback_outros && (isGenericGeralFallback OU sem sub)
  //     → "Não consegui inferir a subcategoria pelo título..."
  let shouldTrack = false
  let questionAsked = ''
  if (entity === 'income') {
    if (!subDisplay && !isWeakCat) {
      shouldTrack = true
      questionAsked = `Qual subcategoria de *${catDisplay}* combina? (ex.: CLT, freela)`
    }
  } else {
    if (!args.needs_review && !args.category_fallback_outros && (isGenericGeralFallback || !subDisplay) && !isWeakCat) {
      shouldTrack = true
      questionAsked = `Qual subcategoria de *${catDisplay}* combina melhor?`
    }
  }
  if (!shouldTrack) return null

  const table = entity === 'income' ? 'contas_receber' : 'contas_pagar'
  return {
    question_asked: questionAsked,
    awaiting_field: 'last_entry_subcategory',
    field_hint: `subcategoria de ${catDisplay ?? 'categoria atual'}`,
    context_label: entity === 'income' ? 'detalhamento de receita recém-registrada' : 'detalhamento de despesa recém-registrada',
    pending_transaction: {
      id: args.id,
      table,
      type: entity,
      amount: args.amount ?? null,
      description: args.description ?? null,
      category: args.category ?? null,
      category_display: catDisplay,
    },
    asked_at: new Date().toISOString(),
    attempt: 1,
  }
}

/**
 * Render dedicado para o flip de tipo (despesa ⇄ receita) via comando natural.
 *
 * Diferente do renderExpense/Income normal, este avisa o usuário que o
 * sistema RECLASSIFICOU o lançamento — confirmando a ação e mostrando a
 * categoria nova (com aviso quando o remap não encontrou equivalente
 * exata no catálogo do tipo novo).
 */
export function renderEntryTypeFlipped(args: {
  newType: 'expense' | 'income'
  amount: number
  description: string
  category?: string | null
  subcategory?: string | null
  category_display?: string | null
  subcategory_display?: string | null
  due_date?: string | null
  is_paid?: boolean
  /** True quando a categoria não tinha equivalente no catálogo do tipo novo. */
  category_remap_unresolved?: boolean
  /** Display da categoria que era no tipo antigo (pra mostrar "era ..."). */
  original_category_display?: string | null
  original_subcategory_display?: string | null
}): string {
  const newTypeLabel = args.newType === 'income' ? 'Receita' : 'Despesa'
  const catDisplay = args.category_display
    || (args.category ? args.category.charAt(0).toUpperCase() + args.category.slice(1) : null)
  const subDisplay = args.subcategory_display
    || (args.subcategory ? args.subcategory.charAt(0).toUpperCase() + args.subcategory.slice(1) : null)

  const payload: RegistrationPayload = {
    type: args.newType,
    amount: args.amount,
    category: catDisplay,
    subcategory: subDisplay,
    description: args.description,
    dueDate: args.due_date ?? null,
    isPaid: !!args.is_paid,
  }
  const receipt = renderRegistrationReceipt(payload, {
    categoryDisplay: catDisplay,
    subcategoryDisplay: subDisplay,
  })

  let text = `✅ Reclassifiquei pra *${newTypeLabel}*\n\n${receipt}`

  // Se categoria remapeou pra fallback, ofereça correção natural.
  if (args.category_remap_unresolved) {
    const oldClassif = [args.original_category_display, args.original_subcategory_display]
      .filter(Boolean).join(' › ')
    const oldNote = oldClassif ? ` (era *${oldClassif}*)` : ''
    text += `\n\n_💡 Não tenho a categoria antiga${oldNote} no catálogo de ${newTypeLabel.toLowerCase()}. Coloquei na melhor opção. Se quiser outra, me diz "põe em salário" ou "isso é freela"._`
  } else {
    text += `\n\n${args.newType === 'income' ? hintOpenAdjustIncome() : hintOpenAdjust()}`
  }
  return text
}


export function renderBatchRecorded(args: {
  total_amount: number
  installments: number
  per_installment: number
  description: string
  category?: string | null
  subcategory?: string | null
  card?: string | null
  card_last_four?: string | null
  billing_month?: string | null
  first_due?: string | null
  purchase_date?: string | null
  /** Fix 43.9 — gravamos em "Outros" sem confiança. Avisa com honestidade. */
  category_fallback_outros?: boolean
  category_inferred?: boolean
  classification_source?: 'rule' | 'ai' | 'ai_classifier' | 'synonym_map' | 'fallback'
  /** Confiança (0-1). Quando ai_classifier ≥0.85, suprime "estimei pelo nome". */
  category_confidence?: number
  /** Fix 56.14 — transparência do match de cartão. */
  card_match_reason?: 'by_last4' | 'by_name_token' | 'by_issuer_unique' | 'by_issuer_ambiguous' | 'brand_only' | 'miss' | null
  card_match_inferred_issuer?: string | null
  card_match_mentioned_last4?: string | null
  card_match_ambiguous_candidates?: Array<{ id: string; name: string; last_four_digits: string | null }>
  /** Bandeira detectada quando só ela apareceu no texto (cupom fiscal). */
  card_match_detected_brand?: string | null
}): string {
  // Para parcelas (mesma compra repartida), usa o template rico de parcela 1/N.
  const payload: RegistrationPayload = {
    type: 'expense',
    amount: args.per_installment,
    category: args.category ?? null,
    subcategory: args.subcategory ?? null,
    description: args.description,
    cardName: args.card ?? null,
    cardLastFour: args.card_last_four ?? null,
    billingMonth: args.billing_month ?? null,
    purchaseDate: args.card ? args.purchase_date ?? null : null,
    dueDate: args.first_due ?? null,
    installment: { current: 1, total: args.installments, amountPerInstallment: args.per_installment, amountTotal: args.total_amount },
    isPaid: false,
  }
  // Adiciona linha de total no final (extra)
  let text = renderRegistrationReceipt(payload)
  text += `\n💵 _Total: ${brl(args.total_amount)} em ${args.installments}×_`
  // Fix 43.9 — Aviso honesto quando caímos em "Outros".
  // PR-2 Fix #7 — Hint curto quando L2 é específica (idem parcela única).
  if (args.category_fallback_outros) {
    text += `\n\n${hintCategoryFallbackOutros(args.subcategory ?? null)}`
  } else if (
    args.category_inferred
    && (args.classification_source !== 'ai_classifier' || (args.category_confidence ?? 1) < 0.85)
  ) {
    text += `\n\n${hintInferredCategory(args.classification_source)}`
  }

  // Fix 56.14 — Transparência do match de cartão (parcelado).
  if (args.card && args.card_match_reason === 'by_issuer_unique') {
    const issuer = args.card_match_inferred_issuer
      ? args.card_match_inferred_issuer.charAt(0).toUpperCase() + args.card_match_inferred_issuer.slice(1)
      : 'esse emissor'
    const last4Note = args.card_match_mentioned_last4
      ? ` (você mencionou *final ${args.card_match_mentioned_last4}*, mas como só tem 1 cartão *${issuer}* cadastrado, vinculei nele mesmo)`
      : ` (vinculei pelo único cartão *${issuer}* cadastrado)`
    text += `\n\n_💡 Cartão identificado por inferência${last4Note}._`
  } else if (args.card_match_reason === 'by_issuer_ambiguous' && args.card_match_ambiguous_candidates && args.card_match_ambiguous_candidates.length >= 2) {
    const opts = args.card_match_ambiguous_candidates
      .map((c) => `*${c.name}*${c.last_four_digits ? ` (final ${c.last_four_digits})` : ''}`)
      .join(' ou ')
    text += `\n\n_⚠️ Achei mais de um cartão *${args.card_match_inferred_issuer ?? 'desse emissor'}* cadastrado: ${opts}. Qual foi? Me diz "troca pro Nubank"._`
  } else if (!args.card && args.card_match_reason === 'brand_only') {
    text += `\n\n${hintBrandOnlyNoCard(args.card_match_detected_brand ?? null, args.card_match_ambiguous_candidates ?? [])}`
  } else if (!args.card && args.card_match_mentioned_last4) {
    text += `\n\n_⚠️ Você mencionou *final ${args.card_match_mentioned_last4}*, mas não achei esse cartão cadastrado. Lancei como despesa comum — quer cadastrar o cartão?_`
  } else if (!args.category_fallback_outros && !args.category_inferred) {
    text += `\n\n${hintOpenAdjust()}`
  }
  return text
}

/**
 * Receita parcelada — espelho do renderBatchRecorded mas pra income.
 * Usado quando "recebi 15k em 10x" → 10 linhas em contas_receber.
 * Sem cartão/fatura (não faz sentido pra receita).
 */
export function renderIncomeBatchRecorded(args: {
  total_amount: number
  installments: number
  per_installment: number
  description: string
  category?: string | null
  subcategory?: string | null
  first_due?: string | null
}): string {
  const payload: RegistrationPayload = {
    type: 'income',
    amount: args.per_installment,
    category: args.category ?? null,
    subcategory: args.subcategory ?? null,
    description: args.description,
    dueDate: args.first_due ?? null,
    installment: { current: 1, total: args.installments, amountPerInstallment: args.per_installment, amountTotal: args.total_amount },
    isPaid: false,
  }
  let text = renderRegistrationReceipt(payload)
  text += `\n💵 _Total: ${brl(args.total_amount)} em ${args.installments}×_`
  text += `\n\n${hintOpenAdjustIncome()}`
  return text
}

/**
 * Confidence-first batch: registra um lote de N itens direto e mostra a UX
 * rica aprovada — header forte, bloco completo por item (emoji, valor, parcela
 * Nx de R$ X, fatura, vencimento, parcela atual, categoria, assumption, descrição),
 * separadores entre itens, warning quando categoria caiu em "outros", e convite NLP.
 *
 * Layout (exemplo de 2 itens):
 *
 *   💸 *2 lançamentos registrados*
 *
 *   1️⃣ *Despesa* · *R$ 200.000,00*
 *      📅 Vencimento: 25/05
 *      📂 Categoria: Outros · ⚠️ sem categoria
 *      💳 Cartão: Inter | 🧾 Fatura: maio/26
 *      🔄 Parcela: 1/10
 *         _10× de R$ 20.000,00 · total R$ 200.000,00_
 *      📝 Descrição: Compra no Inter
 *
 *   ━━━━━━━━━━━━━━━
 *
 *   2️⃣ ...
 *
 *   _✏️ Quer ajustar? Me diz "muda o do Inter pra 100" ou "cancela 1 e 3"._
 *
 * Usado quando assessBatchReviewNeed.requiresReview === false E itemCount >= 2.
 */
/**
 * Rótulo de espaço do destino — CÓPIA ÚNICA do sufixo do cabeçalho do recibo.
 * Só existe quando resolve ambiguidade real: destino empresa + usuário com 2+
 * espaços. Pessoal/casal e espaço único: null (recibo idêntico ao de sempre).
 */
export function spaceReceiptLabel(
  orgType: string | null | undefined,
  hasMultipleSpaces: boolean | null | undefined,
): string | null {
  return hasMultipleSpaces && (orgType ?? '').toLowerCase() === 'company' ? 'na empresa' : null
}

export function renderBatchAutoRegistered(args: {
  items: Array<{
    type: 'expense' | 'income'
    amount_total: number
    amount_per_installment?: number | null
    installments: number
    installment_current?: number | null
    card_name?: string | null
    billing_month?: string | null
    description?: string | null
    observation?: string | null
    due_date?: string | null
    purchase_date?: string | null
    /** Status já resolvido na persistência — "pago em" vs "vence em". */
    is_paid?: boolean | null

    category?: string | null
    subcategory?: string | null
    category_display_name?: string | null
    subcategory_display_name?: string | null
    assumptions?: string[] | null
    // Fix 42 Parte G — origem da classificação por item.
    classification_source?: string | null
    category_created_now?: boolean | null
    /** Guard tirou o parcelamento — aviso obrigatório, nunca silencioso. */
    installments_unconfirmed?: boolean | null
    /** Piso de confiança trocou a L2 por genérica — aviso agrupado no rodapé. */
    subcategory_estimated?: boolean | null
    /** Lançamento sem objeto ("gastei 57"): genérica é a resposta certa. */
    no_detail?: boolean | null
    /** O L1 tem alguma L2 específica? Se não, pedir subcategoria é ruído. */
    l1_has_specific_subs?: boolean | null
  }>

  /** Sufixo de espaço ("na empresa") — vem de spaceReceiptLabel no callsite. */
  spaceLabel?: string | null
  /** Move E.1: a org tem cartão cadastrado? Sem cartão, a dica de edição
   *  nunca oferta "cartão" — não promete capacidade fora do contexto. */
  hasCards?: boolean
  /** Move I.70: no pipeline ao vivo, a dica de edição entra pelo orçamento
   *  único do rodapé (`createReceiptFooter` + `claimNotice`). Default `true`
   *  para não quebrar chamadas diretas em testes unitários. */
  includeEditHint?: boolean
}): string {
  const count = args.items.length
  const expenses = args.items.filter((it) => it.type === 'expense').length
  const incomes = args.items.filter((it) => it.type === 'income').length
  const mixed = expenses > 0 && incomes > 0
  const groupingEnabled = true // higienização de flags: agrupamento de lote é fixo

  // Header inteligente por composição do lote.
  // Item único não recebe contagem ("1 receita registrada" é ruído) nem
  // numeração no bloco — o recibo é de UM lançamento.
  let header: string
  const space = args.spaceLabel ? ` ${args.spaceLabel}` : ''
  if (mixed) {
    const expLabel = expenses === 1 ? '1 despesa' : `${expenses} despesas`
    const incLabel = incomes === 1 ? '1 receita' : `${incomes} receitas`
    header = `✅ *${expLabel} + ${incLabel} registradas${space}*`
  } else if (incomes > 0) {
    header = incomes === 1
      ? `💰 *Receita registrada${space}*`
      : `💰 *${incomes} receitas registradas${space}*`
  } else {
    header = expenses === 1
      ? `💸 *Despesa registrada${space}*`
      : `💸 *${expenses} despesas registradas${space}*`
  }

  const SEPARATOR = '━━━━━━━━━━━━━━━'

  // Fix 21: contagem de itens precisando categoria — vira aviso agrupado no rodapé.
  const weakCategoryIndices: number[] = []

  const renderBlock = (item: typeof args.items[number], idx: number): string => {
    const total = Number(item.amount_total || 0)
    const installments = Math.max(1, Number(item.installments || 1))
    const perInst = item.amount_per_installment != null
      ? Number(item.amount_per_installment)
      : (installments > 1 ? total / installments : null)

    const payload: RegistrationPayload = {
      type: item.type,
      amount: total,
      category: item.category ?? null,
      subcategory: item.subcategory ?? null,
      description: item.description ?? null,
      observation: (item as any).observation ?? null,
      purchaseDate: item.purchase_date ?? null,
      dueDate: item.due_date ?? null,
      cardName: item.card_name ?? null,
      billingMonth: item.billing_month ?? null,
      isPaid: typeof item.is_paid === 'boolean' ? item.is_paid : undefined,

      installment: installments > 1
        ? {
            current: Math.max(1, Number(item.installment_current || 1)),
            total: installments,
            amountPerInstallment: perInst,
            amountTotal: total,
          }
        : null,
    }

    const cat = (item.category || '').toLowerCase()
    // "Outros › Sem detalhe informado" é destino legítimo de "gastei 57": não
    // é categoria fraca, é a casa certa de um lançamento sem objeto.
    const isWeak = (!cat || cat === 'outros' || cat === 'outras') && !item.no_detail
    if (isWeak) weakCategoryIndices.push(idx + 1)

    return renderRegistrationReceipt(payload, {
      bulletIndex: count === 1 ? null : idx,
      suppressTypeLine: count === 1,
      categoryDisplay: item.category_display_name ?? null,
      subcategoryDisplay: item.subcategory_display_name ?? null,
      assumptions: item.assumptions ?? null,
      weakCategory: isWeak,
      categoryOrigin: (item.classification_source ?? null) as any,
      categoryCreatedNow: !!item.category_created_now,
      inlineTypeBadge: groupingEnabled,
    })
  }

  // Lote médio/grande (11..20): recibo completo por item estoura o limite prático de
  // uma mensagem de WhatsApp (~4096 chars). Mudamos a DENSIDADE, nunca o conteúdo —
  // todos os itens continuam listados, um por linha, com numeração global preservada.
  const COMPACT_FROM = 11
  const compact = count >= COMPACT_FROM

  const renderCompactLine = (item: typeof args.items[number], idx: number): string => {
    const total = Number(item.amount_total || 0)
    const installments = Math.max(1, Number(item.installments || 1))
    const perInst = item.amount_per_installment != null
      ? Number(item.amount_per_installment)
      : (installments > 1 ? total / installments : null)

    const cat = (item.category || '').toLowerCase()
    const isWeak = (!cat || cat === 'outros' || cat === 'outras') && !item.no_detail
    if (isWeak) weakCategoryIndices.push(idx + 1)

    const icon = item.type === 'income' ? '💰' : '💸'
    const desc = (item.description || 'Lançamento').trim()
    const valueStr = installments > 1 && perInst != null
      ? `${brl(total)} em ${installments}x de ${brl(perInst)}`
      : brl(total)

    // Lote usa o MESMO rótulo humano do recibo unitário: "Categoria › Sub",
    // nunca slug técnico ("uber_taxi", "manutencao_sistema_lovable_").
    const catHuman = item.category_display_name
      ? humanizeTaxonomyLabel(item.category_display_name)
      : (item.category ? humanizeTaxonomyLabel(item.category) : null)
    const subHuman = item.subcategory_display_name
      ? humanizeTaxonomyLabel(item.subcategory_display_name)
      : null
    const catLabel = catHuman && subHuman ? `${catHuman} › ${subHuman}` : (catHuman || subHuman || null)

    const dateRaw = item.due_date || item.purchase_date || null
    const dateLabel = dateRaw && /^\d{4}-\d{2}-\d{2}$/.test(dateRaw)
      ? `${dateRaw.slice(8, 10)}/${dateRaw.slice(5, 7)}`
      : null

    const tail = [
      catLabel ? `📂 ${catLabel}` : null,
      item.card_name ? `💳 ${item.card_name}` : null,
      dateLabel ? `📅 ${dateLabel}` : null,
    ].filter(Boolean).join(' · ')

    // Observação NUNCA some no modo compacto — muda a densidade, não o conteúdo.
    // Encurtada por item inteiro (cupom) ou por palavra (texto corrido).
    const obs = clipObservation(polishObservation((item as any).observation ?? null), 100)

    const head = `${idx + 1}. ${icon} *${desc}* · *${valueStr}*`
    const lines = [head]
    if (tail) lines.push(`    _${tail}_`)
    if (obs) lines.push(`    📝 _${obs}_`)
    return lines.join('\n')
  }

  const body: string[] = []

  if (mixed && groupingEnabled) {
    // Renderiza duas seções: 💸 Despesas (N) → 💰 Receitas (M).
    // Numeração GLOBAL preservada (1..count na ordem original do parser)
    // pra não quebrar comandos "edita o item 9".
    const sections: Array<{ title: string; entries: Array<{ idx: number; item: typeof args.items[number] }> }> = []
    const expEntries = args.items.map((item, idx) => ({ idx, item })).filter((e) => e.item.type === 'expense')
    const incEntries = args.items.map((item, idx) => ({ idx, item })).filter((e) => e.item.type === 'income')
    if (expEntries.length > 0) sections.push({ title: `💸 *Despesas (${expEntries.length})*`, entries: expEntries })
    if (incEntries.length > 0) sections.push({ title: `💰 *Receitas (${incEntries.length})*`, entries: incEntries })

    sections.forEach((section, sIdx) => {
      body.push(section.title, '')
      section.entries.forEach((entry, eIdx) => {
        body.push(compact ? renderCompactLine(entry.item, entry.idx) : renderBlock(entry.item, entry.idx))
        if (!compact && eIdx < section.entries.length - 1) body.push('', SEPARATOR, '')
      })
      if (sIdx < sections.length - 1) body.push('', compact ? '' : SEPARATOR, '')
    })
  } else {
    const blocks = args.items.map((item, idx) => (compact ? renderCompactLine(item, idx) : renderBlock(item, idx)))
    blocks.forEach((b, i) => {
      body.push(b)
      if (!compact && i < blocks.length - 1) body.push('', SEPARATOR, '')
    })
  }

  // Fix 21: warnings de categoria agrupados no rodapé (vs. repetidos por item).
  // Lote de UM item nunca fala "item 1" — não existe item 2 pra desambiguar,
  // e o usuário lê como se o recibo estivesse incompleto.
  const single = args.items.length === 1
  const ref = (n: number) => (single ? 'esse lançamento' : `item ${n}`)
  const editExample = (n: number, suffix: string) =>
    single ? `"${suffix}"` : `"item ${n} ${suffix}"`
  const footerWarnings: string[] = []
  if (weakCategoryIndices.length === 1) {
    const n = weakCategoryIndices[0]
    footerWarnings.push(
      `⚠️ _${single ? 'Ficou' : `Item ${n} ficou`} em "Outros" — me diz a categoria certa que eu aprendo: ${editExample(n, 'é alimentação')}._`,
    )
  } else if (weakCategoryIndices.length >= 2) {
    const list = weakCategoryIndices.join(', ')
    footerWarnings.push(
      `⚠️ _${weakCategoryIndices.length} itens ficaram em "Outros" (${list}) — me diga: "item ${weakCategoryIndices[0]} é alimentação"._`,
    )
  }

  // Parcelamento removido pelo guard NUNCA sai silencioso — o usuário precisa
  // saber que o item entrou como único pra poder corrigir.
  const unconfirmedInstallments = args.items
    .map((it, idx) => ({ idx: idx + 1, it }))
    .filter((e) => !!e.it.installments_unconfirmed)
  if (unconfirmedInstallments.length === 1) {
    const { idx, it } = unconfirmedInstallments[0]
    const desc = (it.description || ref(idx)).trim()
    footerWarnings.push(
      `⚠️ _${desc} — registrei como único, não consegui confirmar o parcelamento. Me diz ${editExample(idx, 'em 3x')} que eu ajusto._`,
    )
  } else if (unconfirmedInstallments.length >= 2) {
    const list = unconfirmedInstallments.map((e) => e.idx).join(', ')
    footerWarnings.push(
      `⚠️ _${unconfirmedInstallments.length} itens (${list}) entraram como únicos — não consegui confirmar o parcelamento. Me diz "item ${unconfirmedInstallments[0].idx} em 3x"._`,
    )
  }

  // O aviso só existe quando a L2 realmente ficou em aberto: sem subcategoria
  // ou numa genérica ("Geral"/"Outros"). Item que saiu com a L2 certa NUNCA
  // recebe "não achei a subcategoria" (trace 06/08/2026 11:03: `Salário ›
  // Receita`, correto, saía com a dica em cima).
  const isOpenSubcategory = (it: { subcategory?: string | null; subcategory_display_name?: string | null }) => {
    const name = String(it.subcategory_display_name ?? it.subcategory ?? '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()
    return !name || name === 'geral' || name === 'outros'
  }
  // Lançamento sem objeto ("gastei 57") já está na casa certa, e L1 sem nenhuma
  // L2 específica não tem o que sugerir: nos dois casos, pedir subcategoria é
  // cobrar do usuário algo que ele não quis dizer.
  const estimatedSubIndices = args.items
    .map((it, idx) => (
      it.subcategory_estimated
      && isOpenSubcategory(it)
      && !it.no_detail
      && it.l1_has_specific_subs !== false
        ? idx + 1
        : 0
    ))
    .filter((n) => n > 0)
  if (estimatedSubIndices.length === 1) {
    const n = estimatedSubIndices[0]
    footerWarnings.push(
      `💡 _Não achei a subcategoria certa pra ${ref(n)}. Me diz qual é que eu ajusto._`,
    )
  } else if (estimatedSubIndices.length >= 2) {
    const list = estimatedSubIndices.join(', ')
    footerWarnings.push(
      `💡 _Não achei a subcategoria certa pra ${estimatedSubIndices.length} itens (${list}). Me diz o número do item e a subcategoria que eu ajusto._`,
    )
  }

  // Move P.1: subcategoria específica estimada pelo modelo (ex: Transporte ›
  // Pedágio) precisa de ressalva própria, distinta da genérica "Geral/Outros".
  const specificEstimatedSubIndices = args.items
    .map((it, idx) => (
      it.subcategory_estimated
      && !isOpenSubcategory(it)
      && !it.no_detail
      && it.l1_has_specific_subs !== false
        ? idx + 1
        : 0
    ))
    .filter((n) => n > 0)
  if (specificEstimatedSubIndices.length === 1) {
    const n = specificEstimatedSubIndices[0]
    footerWarnings.push(
      `💡 _Estimei a subcategoria ${single ? 'desse lançamento' : `do item ${n}`}. Se não for essa, me diz qual é que eu ajusto._`,
    )
  } else if (specificEstimatedSubIndices.length >= 2) {
    const list = specificEstimatedSubIndices.join(', ')
    footerWarnings.push(
      `💡 _Estimei a subcategoria de ${specificEstimatedSubIndices.length} itens (${list}). Se alguma não for, me diz o número do item e a certa que eu ajusto._`,
    )
  }


  // Fix 21: frase de exemplo contextualizada com nomes reais do batch.
  const contextHint = args.includeEditHint === false
    ? ''
    : buildContextualEditHint(
      args.items.map((it) => ({
        type: it.type,
        card_name: it.card_name ?? null,
        description: it.description ?? null,
        amount_total: it.amount_total ?? null,
      })),
      args.hasCards ?? args.items.some((it) => !!it.card_name),
    )

  // Respiro: recibo de UM lançamento fecha com UMA linha só, por prioridade
  // (⚠️ categoria/parcelamento › 💡 subcategoria › ✏️ convite de ajuste).
  // Três dicas empilhadas num recibo de uma linha viram poluição.
  // Lote (I.67, 17/12/2026): mesma prioridade. Avisos que pedem ação (⚠️)
  // ficam todos; dica educativa (💡) entra no máximo UMA e só quando não há
  // ⚠️; o convite de ajuste some quando o rodapé já ensina a ajustar. Um
  // recibo de 3 itens saía com 4 linhas de rodapé.
  const actionLines = footerWarnings.filter((line) => line.startsWith('⚠️'))
  const tipLines = footerWarnings.filter((line) => !line.startsWith('⚠️'))
  const footerLines = single
    ? (footerWarnings.length > 0 ? [footerWarnings[0]] : [])
    : (actionLines.length > 0 ? actionLines : tipLines.slice(0, 1))
  const closing = footerLines.length > 0 ? '' : contextHint

  const hasTrailingBlock = footerLines.length > 0 || Boolean(closing)
  return [
    header,
    '',
    ...body,
    ...(hasTrailingBlock ? [''] : []),
    ...(footerLines.length > 0 ? [...footerLines, ...(closing ? [''] : [])] : []),
    ...(closing ? [closing] : []),
  ].join('\n')
}

export function renderActionDone(args: {
  action: string
  description?: string
  amount?: number
  field?: string
  new_value?: string
  old_value?: string
  reply?: string
  // Step 8.5 — recategorize_recent / undo_recategorize
  items?: Array<{ descricao?: string; valor?: number; old_category?: string | null; old_subcategory?: string | null; counterpart?: string | null }>
  updated_count?: number
  new_category?: string | null
  new_subcategory?: string | null
  learned_keywords?: string[]
  restored_count?: number
  scope?: string
  undo_window_seconds?: number
  // Fix 32 — edit_batch_item_field (direct-apply em batch_draft)
  item_label?: string
  item_index?: number
  before?: string | null
  after?: string | null
  removed?: boolean
  remaining_count?: number
  // Fix 37 — microergunta cirúrgica de subcategoria + telemetria de auto-resolve.
  pending_subcategory?: {
    item_index: number
    category_slug: string
    category_display_name: string
    candidates: Array<{ slug: string; nome: string }>
  } | null
  subcategory_auto_resolved?: {
    slug: string
    display_name: string
    source: 'rule' | 'token_match'
    confidence: number
  } | null
  smart_fallback?: {
    user_input: string
    inferred_category_slug: string
    inferred_category_display: string
    applied_subcategory_slug: string
    applied_subcategory_display: string
  } | null
  // Fix 57 — conversão à vista → parcelado
  total_parcelas?: number
  per_installment?: number
  last_installment?: number
  total_amount?: number
  card_name?: string
  skipped_closed?: number
  created?: number
}): string {
  // NLP-first orçamento: helpers já formatam — só repassa
  if (args.action && args.action.startsWith('budget_') && args.reply) {
    return args.reply
  }
  if (args.action === 'cancel_last') {
    if (args.description && args.amount) {
      return [
        '✓ *Lançamento removido*',
        '',
        `*${brl(args.amount)}* · ${args.description}`,
        '',
        '_Sem problema — quando quiser registrar de novo, é só mandar._',
      ].join('\n')
    }
    return '✓ *Último lançamento removido.* Quando quiser, a gente registra de novo.'
  }
  if (args.action === 'change_category') {
    const fieldLabel = args.field === 'subcategoria' ? 'Subcategoria' : 'Categoria'
    const a = args as any

    // Helpers de display (compat com chamadas legadas sem campos novos)
    const cap = (s: string | null | undefined): string => {
      if (!s) return ''
      const t = String(s).trim()
      if (!t) return ''
      return t.charAt(0).toUpperCase() + t.slice(1)
    }
    const hier = (cat?: string | null, sub?: string | null): string => {
      const c = cap(cat); const s = cap(sub)
      if (c && s) return `${c} › ${s}`
      return c || s || '—'
    }

    const oldDisp = hier(a.old_category_display, a.old_subcategory_display)
    const newDisp = hier(
      a.new_category_display ?? (args.field === 'categoria' ? args.new_value : null),
      a.new_subcategory_display ?? (args.field === 'subcategoria' ? args.new_value : null),
    )
    const userTerm = (a.user_term ? String(a.user_term).trim() : '') || ''
    const contextBits: string[] = []
    if (typeof a.amount === 'number' && a.amount > 0) contextBits.push(brl(a.amount))
    if (args.description) contextBits.push(args.description)
    const contextLine = contextBits.join(' · ')

    const lines = [`✓ *${fieldLabel} atualizada*`, '']
    if (userTerm) {
      lines.push(`Você disse: _"${userTerm}"_${contextLine ? ` — _${contextLine}_` : ''}`)
      lines.push('')
    } else if (contextLine) {
      lines.push(`_${contextLine}_`)
      lines.push('')
    }
    // Antes → Depois sempre que houver "antes" conhecido
    if (oldDisp && oldDisp !== '—') {
      lines.push(`📂 Antes: *${oldDisp}*`)
      lines.push(`📂 Agora: *${newDisp}*`)
    } else {
      lines.push(`📂 Agora: *${newDisp}*`)
    }

    // Hint de transparência — deixa claro o QUE mudou (L1, L2, ou ambos)
    // pra resolver ambiguidade tipo "Categoria, agua" virando Casa › Água.
    const newCatDisp = cap(a.new_category_display)
    const newSubDisp = cap(a.new_subcategory_display)
    const oldCatDisp = cap(a.old_category_display)
    const mode = String(a.resolution_mode ?? '')
    let hint: string | null = null
    if (mode === 'l2_inferred' && userTerm && newCatDisp && newSubDisp) {
      hint = `💡 _Identifiquei *${userTerm}* como subcategoria de *${newCatDisp}*._`
    } else if (mode === 'only_l2_changed' && newCatDisp) {
      hint = `💡 _Mantive a categoria *${newCatDisp}* — só ajustei a subcategoria.${newSubDisp ? ` Agora: *${newSubDisp}*.` : ''}_`
    } else if (mode === 'l1_with_l2' && newCatDisp && newSubDisp) {
      hint = `💡 _Troquei pra *${newCatDisp}* e já organizei na subcategoria *${newSubDisp}*._`
    } else if (mode === 'l1_changed' && newCatDisp && oldCatDisp && newCatDisp !== oldCatDisp) {
      hint = `💡 _Troquei a categoria pra *${newCatDisp}* — limpei a subcategoria antiga._`
    } else if (mode === 'unmatched_kept_raw' && userTerm) {
      hint = `⚠️ _Não achei *${userTerm}* no seu catálogo — gravei como você pediu. Se quiser, crie a categoria/subcategoria certa no app._`
    }
    if (hint) {
      lines.push('')
      lines.push(hint)
    }

    lines.push('')
    lines.push('_Vou aprender essa preferência pra próximos lançamentos parecidos._')
    return lines.join('\n')
  }
  if (args.action === 'edit_last_field') {
    // Fix 57 — Recibo dedicado pra conversão "à vista → parcelado".
    if ((args.field === 'installments' || args.field === 'parcelas' ||
         args.field === 'parcelado' || args.field === 'amount_mode')
        && args.total_parcelas) {
      const n = Number(args.total_parcelas)
      const per = Number(args.per_installment ?? 0)
      const total = Number(args.total_amount ?? 0)
      const desc = args.description ? `${args.description}` : ''
      const card = args.card_name ? `  ·  ${args.card_name}` : ''
      const skipped = Number(args.skipped_closed ?? 0)
      const skippedTail = skipped > 0
        ? `\n\n_${skipped} ${skipped === 1 ? 'parcela pulada' : 'parcelas puladas'} (fatura já paga)._`
        : ''
      return [
        '✓ *Convertido em parcelado*',
        '',
        `${desc}${card}`,
        `*${n}x de ${brl(per)}*  ·  total ${brl(total)}`,
      ].join('\n') + skippedTail
    }
    const fieldLabels: Record<string, string> = {
      description: 'Descrição',
      descricao: 'Descrição',
      category: 'Categoria',
      categoria: 'Categoria',
      subcategory: 'Subcategoria',
      subcategoria: 'Subcategoria',
      amount: 'Valor',
      valor: 'Valor',
      card: 'Cartão',
      cartao: 'Cartão',
      cartão: 'Cartão',
    }
    const label = fieldLabels[(args.field || '').toLowerCase()] || 'Campo'
    const oldStr = args.old_value ? ` _(era ${args.old_value})_` : ''
    const learnTail = (args.field === 'description' || args.field === 'descricao' ||
                       args.field === 'category' || args.field === 'categoria' ||
                       args.field === 'subcategory' || args.field === 'subcategoria')
      ? '\n\n_Vou aprender essa preferência pra próximos lançamentos parecidos._'
      : ''
    return [
      `✓ *${label} atualizada${label === 'Cartão' || label === 'Valor' ? '' : ''}*`,
      '',
      `Agora: *${args.new_value || '—'}*${oldStr}`,
    ].join('\n') + learnTail
  }
  if (args.action === 'edit_batch_item_field') {
    // Fix 32 — Confirmação de edição direct-apply num item do batch_draft.
    // Mantém o tom curto e mostra Antes → Depois pra reforçar transparência.
    const fieldLabels: Record<string, string> = {
      category: 'Categoria',
      subcategory: 'Subcategoria',
      amount_total: 'Valor',
      installments: 'Parcelas',
      description: 'Descrição',
      cancel: 'Item removido',
    }
    const label = fieldLabels[String(args.field || '').toLowerCase()] || 'Campo'
    const itemLabel = args.item_label ? ` *${args.item_label}*` : ''
    const remaining = Number(args.remaining_count ?? 0)
    const remainingTail = remaining > 0
      ? `\n\n_Faltam ${remaining} ${remaining === 1 ? 'item' : 'itens'} no rascunho._`
      : ''
    if (args.removed === true || args.field === 'cancel') {
      return [
        `🗑️ *Removido${itemLabel ? ':' : ''}*${itemLabel}`,
      ].join('\n') + remainingTail
    }
    const before = args.before ? `${args.before} → ` : ''
    const head = [
      `✏️ *${label} atualizada${itemLabel ? ' em' : ''}*${itemLabel}`,
      '',
      `${before}*${args.after ?? '—'}*`,
    ].join('\n')

    // Fix 37 — microergunta cirúrgica de subcategoria.
    // Quando categoria foi aplicada mas a subcategoria não pôde ser auto-resolvida,
    // listamos top-N candidatos do catálogo do org pra resposta livre ("mercado").
    if (args.pending_subcategory && Array.isArray(args.pending_subcategory.candidates) && args.pending_subcategory.candidates.length > 0) {
      const cands = args.pending_subcategory.candidates.slice(0, 5)
      const numbered = cands.map((c, i) => `${i + 1}. ${c.nome}`).join('\n')
      const idx = (args.item_index ?? args.pending_subcategory.item_index) + 1
      return [
        head,
        '',
        `🤔 *Qual subcategoria de ${args.pending_subcategory.category_display_name}?*`,
        '_(cada um organiza diferente — me diz pra eu acertar)_',
        '',
        numbered,
        '',
        `_Responde com o nome (ex: "${cands[0].nome.toLowerCase()}") ou "item ${idx} sub <nome>"._`,
      ].join('\n')
    }

    // Smart fallback — usuário digitou algo que era subcategoria; inferimos o pai.
    if (args.smart_fallback) {
      return head + `\n\n_Entendi "${args.smart_fallback.user_input}" como ${args.smart_fallback.inferred_category_display} › ${args.smart_fallback.applied_subcategory_display}._` + remainingTail
    }

    // Auto-resolve bem-sucedido — badge sutil pra transparência.
    if (args.subcategory_auto_resolved) {
      return head + `\n\n_Subcategoria preenchida automaticamente: ${args.subcategory_auto_resolved.display_name}._` + remainingTail
    }

    return head + remainingTail
  }
  if (args.action === 'change_card') {
    const oldStr = args.old_value ? ` _(antes: ${args.old_value})_` : ''
    return [
      '✓ *Cartão atualizado*',
      '',
      `Agora: *${args.new_value || '—'}*${oldStr}`,
      '',
      '_Recalculei a fatura com o ciclo do novo cartão._',
    ].join('\n')
  }
  if (args.action === 'recategorize_recent') {
    const items = Array.isArray(args.items) ? args.items : []
    const count = Number(args.updated_count ?? items.length ?? 0)
    const target = args.new_subcategory
      ? `*${args.new_category || '—'}* › *${args.new_subcategory}*`
      : `categoria *${args.new_category || '—'}*`
    const header = count === 1
      ? `✓ *Lançamento recategorizado*`
      : `✓ *${count} lançamentos recategorizados*`
    const lines: string[] = [header, '', `Agora em: ${target}`]
    if (items.length > 0 && items.length <= 5) {
      lines.push('')
      for (const it of items.slice(0, 5)) {
        // Fix 43.4 — Render honesto: se descrição é genérica ("Compra", "Pagamento"),
        // preferimos o nome do fornecedor/cliente (counterpart). Se nada disso, mostra
        // a categoria anterior pra dar contexto ("era Outros").
        const valStr = (() => { try { return brl(Number(it.valor || 0)) } catch { return `R$ ${it.valor}` } })()
        const desc = String(it.descricao || '').trim()
        const counterpart = String(it.counterpart || '').trim()
        const GENERIC = new Set(['compra', 'pagamento', 'recebimento', 'transferencia', 'transferência', 'lançamento', 'lancamento'])
        const isGeneric = !desc || GENERIC.has(desc.toLowerCase())
        let label: string
        if (isGeneric && counterpart) label = `*${counterpart}*`
        else if (isGeneric && it.old_category) label = `_era ${it.old_category}_`
        else label = `_${desc || 'lançamento'}_`
        lines.push(`• ${valStr} · ${label}`)
      }
    }
    lines.push('')
    const learned = Array.isArray(args.learned_keywords) ? args.learned_keywords.filter(Boolean) : []
    if (learned.length > 0) {
      const sample = learned.slice(0, 2).join(', ')
      // Fix 43.10 — anota com Categoria › Sub quando ambas resolvidas (Invariante 11)
      const learnedTarget = args.new_subcategory
        ? `*${args.new_category || '—'} › ${args.new_subcategory}*`
        : `*${args.new_category || args.new_subcategory || '—'}*`
      lines.push(`📚 _Anotei: ${sample} agora vai como ${learnedTarget} por padrão._`)
    } else {
      lines.push(`📚 _Vou aprender essa preferência pra próximos lançamentos parecidos._`)
    }
    // Fix 43.4 — Linha de undo clara, SEM "Quer ajustar?" extra que abria
    // brecha pra outro destrutivo. Deixa explícito que é só a recategorização.
    lines.push('')
    lines.push(`_Pra reverter SÓ essa categoria: diga "desfaz isso" nos próximos 60s._`)
    return lines.join('\n')
  }
  if (args.action === 'undo_recategorize') {
    const n = Number(args.restored_count ?? 0)
    if (n === 0) return '↩️ *Nada pra desfazer.* A janela de 60s já passou ou não tem recategorização recente.'
    return n === 1
      ? '↩️ *Desfeito.* O lançamento voltou pra categoria anterior.'
      : `↩️ *Desfeito.* Os ${n} lançamentos voltaram pra categoria anterior.`
  }
  return 'Pronto, tá tudo certo. ✨'
}

// ─── Cancelamento rastreável por ID (NLP-first, com confirmação explícita) ───
// Substitui o antigo "cancela qualquer coisa que parece o último". Toda
// destruição de dado agora exige: 1) mostrar candidato com identidade clara,
// 2) pedir confirmação em linguagem natural, 3) executar UPDATE por id exato.

export interface CancelTargetSummary {
  id: string
  table: 'contas_pagar' | 'contas_receber'
  type: 'expense' | 'income'
  descricao: string
  valor: number
  categoria?: string | null
  subcategoria?: string | null
  data_vencimento?: string | null
  created_at?: string | null
}

function relativeDayLabel(iso?: string | null): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (isNaN(d.getTime())) return ''
    const now = new Date()
    const offsetMs = -3 * 60 * 60 * 1000 // BRT
    const dLocal = new Date(d.getTime() + offsetMs)
    const nLocal = new Date(now.getTime() + offsetMs)
    const dStr = dLocal.toISOString().slice(0, 10)
    const nStr = nLocal.toISOString().slice(0, 10)
    if (dStr === nStr) return 'hoje'
    const yesterday = new Date(nLocal.getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10)
    if (dStr === yesterday) return 'ontem'
    // dd/mm
    return `${dLocal.getUTCDate().toString().padStart(2, '0')}/${(dLocal.getUTCMonth() + 1).toString().padStart(2, '0')}`
  } catch { return '' }
}

function formatTargetLine(t: CancelTargetSummary): string {
  const day = relativeDayLabel(t.created_at) || relativeDayLabel(t.data_vencimento)
  const cat = t.categoria ? ` · ${t.categoria}` : ''
  const dayStr = day ? ` · ${day}` : ''
  const tipo = t.type === 'income' ? '↗' : '↘'
  return `${tipo} *${t.descricao}* · *${brl(t.valor)}*${dayStr}${cat}`
}

/**
 * Pergunta de confirmação para um único candidato. Espera "sim" / "não" / variantes.
 * NLP-first: nada de [S]/[N], nada de números.
 */
export function renderCancelConfirmation(target: CancelTargetSummary): string {
  const verb = target.type === 'income' ? 'esse recebimento' : 'esse lançamento'
  return [
    `Quer mesmo cancelar ${verb}?`,
    '',
    formatTargetLine(target),
    '',
    '_Me responde *sim* pra confirmar ou *não* pra manter._',
  ].join('\n')
}

/**
 * Disambiguação quando há múltiplos candidatos. Mostra até N itens com
 * identidade visual clara e pede escolha em linguagem natural — sem 1️⃣/2️⃣/3️⃣.
 */
export function renderCancelDisambiguation(candidates: CancelTargetSummary[]): string {
  if (candidates.length === 0) {
    return [
      'Não achei nada cancelável das últimas 2h por aqui. 🤔',
      '',
      '_Pra ajustar lançamentos antigos, abre:_',
      '👉 *app-axia.com.br/transacoes*',
    ].join('\n')
  }
  const lines = candidates.map((c) => `• ${formatTargetLine(c)}`)
  const nWord = candidates.length === 2 ? 'dois' : candidates.length === 3 ? 'três' : `${candidates.length}`
  return [
    `Achei ${nWord} lançamentos recentes. Qual você quer cancelar?`,
    '',
    ...lines,
    '',
    '_Me diz pelo nome, valor ou cartão — ex: "o do mercado", "o de R$ 50", "o do nubank"._',
  ].join('\n')
}

/**
 * Fix 36 T7 — Menu de candidatos REAIS pra cancelamento.
 *
 * Substitui o "Não achei nada cancelável" genérico quando há contexto rico
 * disponível: itens do batch_draft ativo OU dup_pending_target válido.
 *
 * Cenário (Fix 36 Bug C):
 *   Usuário registra batch de 4 itens, dup-alert dispara em 1, ele manda
 *   "cancela esse lançamento". Se a desambiguação T6 falhar (ex: dup_pending
 *   expirou), em vez de "Não achei nada cancelável" mostramos:
 *
 *     🤔 Tem candidatos. Qual você quer cancelar?
 *     ↘ Compra R$ 50.000,00 no Digio (a duplicada)
 *     ↘ Compra R$ 300.000,00 no Inter (item 1)
 *     ...
 *     _Me diz pelo cartão, valor, ou número (item 1)._
 */
export function renderCancelCandidatesFromContext(args: {
  batch_items?: Array<{
    description?: string | null
    amount_total?: number | null
    card_name?: string | null
    type?: string | null
  }> | null
  dup_target?: { description?: string | null; valor?: number | null; card_name?: string | null } | null
}): string {
  const lines: string[] = []
  const dup = args.dup_target
  if (dup && (dup.description || dup.valor != null)) {
    const desc = dup.description || 'lançamento'
    const valStr = dup.valor != null ? brl(Number(dup.valor)) : ''
    const card = dup.card_name ? ` no ${dup.card_name}` : ''
    lines.push(`↘ *${desc}* · *${valStr}*${card} _(a possível duplicada)_`)
  }
  const items = Array.isArray(args.batch_items) ? args.batch_items : []
  items.forEach((it, idx) => {
    const n = idx + 1
    const desc = String(it?.description ?? `item ${n}`)
    const valStr = it?.amount_total != null ? brl(Number(it.amount_total)) : ''
    const card = it?.card_name ? ` no ${it.card_name}` : ''
    const arrow = it?.type === 'income' ? '↗' : '↘'
    lines.push(`${arrow} *item ${n}*: ${desc} · *${valStr}*${card}`)
  })

  if (lines.length === 0) {
    return [
      'Não achei nada cancelável das últimas 2h por aqui. 🤔',
      '',
      '_Pra ajustar lançamentos antigos, abre:_',
      '👉 *app-axia.com.br/transacoes*',
    ].join('\n')
  }

  return [
    '🤔 Tem alguns candidatos. Qual você quer cancelar?',
    '',
    ...lines,
    '',
    '_Me diz pelo cartão, valor, ou número — ex: "o do digio", "o de R$ 50", "item 1"._',
  ].join('\n')
}

/**
 * Confirmação final após o UPDATE bem-sucedido (rastreável por ID).
 * Mostra exatamente o item cancelado para o usuário ter prova visual do que mudou.
 */
export function renderCancelDone(target: CancelTargetSummary): string {
  const verb = target.type === 'income' ? 'recebimento cancelado' : 'lançamento cancelado'
  return [
    `✓ *${verb.charAt(0).toUpperCase() + verb.slice(1)}*`,
    '',
    formatTargetLine(target),
    '',
    '_Voltou pra pendente. Se quiser conferir:_ *app-axia.com.br/transacoes*',
  ].join('\n')
}

/**
 * Resposta quando o usuário recusa a confirmação ("não", "deixa", "espera").
 */
export function renderCancelAborted(target: CancelTargetSummary): string {
  return [
    'Beleza, não mexi em nada. 👍',
    '',
    `Mantive: ${formatTargetLine(target)}`,
  ].join('\n')
}

/**
 * Confirmação em lote: usuário pediu "cancela os 3 últimos" / "apaga tudo
 * que mandei agora" / "cancela 7,4,3 e 10". Mostra os N candidatos e pede
 * *sim* / *não* explícito (NLP-first, sem 1️⃣/2️⃣).
 *
 * Quando `indices` está presente (caminho menu_numeric_multi), a copy reflete
 * os índices reais escolhidos pelo usuário — NÃO mente dizendo "últimos N".
 */
export function renderBatchCancelConfirmation(args: {
  targets: CancelTargetSummary[]
  scope: 'last_n' | 'recent_window'
  indices?: number[]
}): string {
  const n = args.targets.length
  const lines = args.targets.slice(0, 8).map((t) => `• ${formatTargetLine(t)}`)
  const hasIndices = Array.isArray(args.indices) && args.indices.length > 0
  let head: string
  if (args.scope === 'recent_window') {
    head = `Achei ${n} lançamentos recentes (últimos 10min). Quer cancelar todos?`
  } else if (hasIndices) {
    const sorted = [...args.indices!].sort((a, b) => a - b)
    const tags = sorted.map((i) => `#${i}`).join(', ')
    head = `Vou cancelar ${n} ${n === 1 ? 'lançamento' : 'lançamentos'} do lote (${tags}). Confirma?`
  } else {
    head = `Vou cancelar os ${n} últimos lançamentos. Confirma?`
  }
  const footer = hasIndices
    ? `_Responde *sim* pra cancelar ${n === 1 ? 'esse 1' : `esses ${n}`} ou *não* pra manter._`
    : `_Me responde *sim* pra cancelar os ${n} ou *não* pra manter._`
  return [
    head,
    '',
    ...lines,
    '',
    footer,
  ].join('\n')
}

/**
 * Confirmação final do cancelamento em lote — mostra exatamente quantos itens
 * foram cancelados de fato (descontando os que já estavam cancelados).
 */
export function renderBatchCancelDone(args: {
  cancelled_count: number
  targets: Array<CancelTargetSummary & { already_cancelled?: boolean }>
}): string {
  const n = args.cancelled_count
  if (n === 0) {
    return [
      'Esses já estavam cancelados. 👍',
      '',
      '_Não precisei mexer em nada._',
    ].join('\n')
  }
  const lines = args.targets
    .filter((t) => !t.already_cancelled)
    .slice(0, 8)
    .map((t) => `• ${formatTargetLine(t)}`)
  const header = n === 1
    ? '✓ *1 lançamento cancelado*'
    : `✓ *${n} lançamentos cancelados*`
  return [
    header,
    '',
    ...lines,
    '',
    '_Arquivei esses lançamentos da visão principal. Pra conferir, abre Transações e use o filtro Arquivadas:_ *app-axia.com.br/transacoes*',
  ].join('\n')
}

/**
 * Resposta quando o usuário recusa a confirmação em lote.
 */
export function renderBatchCancelAborted(count: number): string {
  return [
    'Beleza, não mexi em nada. 👍',
    '',
    `_Mantive os ${count} lançamentos como estavam._`,
  ].join('\n')
}

/**
 * app_redirect — copy curta por motivo, no tom Axia. Reconhece a intenção
 * (sem julgar), explica em uma linha por que é melhor no app, manda o link.
 * NÃO usa "desculpa", NÃO usa "não consigo", NÃO usa "infelizmente".
 */
export type AppRedirectReason =
  | 'balance_adjust'
  | 'delete_account_or_card'
  | 'manage_categories'
  | 'manage_budgets'
  | 'manage_goals_dreams'
  | 'manage_recurrences'
  | 'import_data'
  | 'manage_subscription_plan'
  | 'manage_team_members'
  | 'connect_integrations'
  | 'export_reports'
  // Marcar conta/fatura como paga (ou recebida) — ação de sistema, exige
  // escolher conta de origem, registrar payment_date e atualizar status com
  // segurança. Por WhatsApp redirecionamos com acolhimento; nada é gravado.
  | 'mark_as_paid'
  | 'mark_as_received'
  | 'change_due_or_payment_date'
  // Meio de pagamento (dinheiro, pix, débito, transferência) e conta bancária
  // não são mapeados pelo produto. Acolher e direcionar, nunca gravar.
  | 'payment_method_not_tracked'
  // Fatura de cartão inteira (PDF/imagem com múltiplas movimentações) não vira
  // lançamentos avulsos no WhatsApp — o importador de faturas do app revisa
  // linha a linha antes de salvar.
  | 'import_card_invoice'
  // Sonho e orçamento nascem no wizard do app (data, valor, simulação).
  | 'create_goal'
  | 'create_budget'
  // Saída da Axia / exclusão de conta e pausa de mensagens proativas (Move I.52).
  | 'delete_my_account'
  | 'pause_messages'


// Deep link por reason. Fallback pra raiz quando não há tela canônica única.
const REDIRECT_URLS: Record<AppRedirectReason, string> = {
  balance_adjust: URLS.transactions,
  delete_account_or_card: URLS.home,
  manage_categories: URLS.home,
  manage_budgets: URLS.budgets,
  manage_goals_dreams: URLS.goals,
  manage_recurrences: URLS.home,
  import_data: URLS.transactions,
  manage_subscription_plan: URLS.upgrade,
  manage_team_members: URLS.home,
  connect_integrations: URLS.home,
  export_reports: URLS.home,
  mark_as_paid: URLS.bills,
  mark_as_received: URLS.receivables,
  change_due_or_payment_date: URLS.transactions,
  payment_method_not_tracked: URLS.transactions,
  import_card_invoice: URLS.cards,
  create_goal: URLS.goals,
  create_budget: URLS.budgets,
  delete_my_account: URLS.deleteAccount,
  pause_messages: URLS.messagePreferences,

}

const APP_REDIRECT_COPY: Record<AppRedirectReason, string> = {
  balance_adjust: [
    'Entendi — você quer acertar o saldo, não criar um lançamento.',
    'Esse acerto eu deixo no app, num botão dedicado.',
    '',
    `👉 *${REDIRECT_URLS.balance_adjust}*`,
  ].join('\n'),
  delete_account_or_card: [
    'Apagar conta ou cartão eu não faço por aqui — mexe em lançamentos antigos e prefiro que você confirme na tela. 🧡',
    '',
    `👉 *${REDIRECT_URLS.delete_account_or_card}*`,
  ].join('\n'),
  manage_categories: [
    'Criar e organizar categoria fica mais fácil no app — e eu já uso ela aqui depois, automaticamente. ✨',
    '',
    `👉 *${REDIRECT_URLS.manage_categories}*`,
  ].join('\n'),
  manage_budgets: [
    'Orçamento (geral ou por categoria) você define ali no app — depois os avisos passam a chegar aqui por mim. 🧡',
    '',
    `👉 *${REDIRECT_URLS.manage_budgets}*`,
  ].join('\n'),
  manage_goals_dreams: [
    'Sonho novo a gente cria no app, com o wizard — ele puxa data, valor e a simulação certinha.',
    '',
    `👉 *${REDIRECT_URLS.manage_goals_dreams}*`,
  ].join('\n'),
  manage_recurrences: [
    'Mexer em recorrência tem que escolher se é só essa ou toda a série — isso é no app, com um clique.',
    '',
    `👉 *${REDIRECT_URLS.manage_recurrences}*`,
  ].join('\n'),
  import_data: [
    'Importação de extrato é no app — tem revisão linha a linha antes de salvar.',
    '_(Fatura de cartão eu leio aqui mesmo — pode mandar o PDF.)_',
    '',
    `👉 *${REDIRECT_URLS.import_data}*`,
  ].join('\n'),
  manage_subscription_plan: [
    // Copy neutra (fallback). Quando o caller tem plan_status, prefira
    // `renderSubscriptionPlanRedirect(planStatus, trialExpiresAt)` — variantes
    // dedicadas pra trial ativo, plano pago e sem acesso.
    'Plano e assinatura ficam no app — pagamento, troca, cancelamento, tudo num lugar só.',
    '',
    `👉 *${REDIRECT_URLS.manage_subscription_plan}*`,
  ].join('\n'),
  manage_team_members: [
    'Convite de membro é no app — preciso do email e da permissão certa.',
    '',
    `👉 *${REDIRECT_URLS.manage_team_members}*`,
  ].join('\n'),
  connect_integrations: [
    'Integração (Google Calendar, WhatsApp de outra pessoa) é no app — precisa do login deles.',
    '',
    `👉 *${REDIRECT_URLS.connect_integrations}*`,
  ].join('\n'),
  export_reports: [
    'Relatório completo eu gero no app — PDF bonitinho, pronto pra mandar. ✨',
    '',
    `👉 *${REDIRECT_URLS.export_reports}*`,
  ].join('\n'),
  mark_as_paid: [
    '🤝 Entendi — você quer dar baixa nesse lançamento.',
    '',
    'Essa confirmação é sua, no app: assim a data do pagamento fica exata e eu não corro o risco de mexer na fatura errada.',
    '',
    `👉 *${URLS.transactions}*`,
  ].join('\n'),
  mark_as_received: [
    '🤝 Entendi — você quer marcar esse recebimento como recebido.',
    '',
    'Essa confirmação é sua, no app: assim a data fica exata e o saldo bate certinho.',
    '',
    `👉 *${URLS.receivables}*`,
  ].join('\n'),

  change_due_or_payment_date: [
    '🤝 Entendi — você quer ajustar a data desse lançamento.',
    'Pra proteger a fatura, o saldo e as próximas parcelas, essa confirmação fica na tela do lançamento.',
    '',
    `👉 *${URLS.transactions}*`,
    '',
    '_Abra o lançamento e toque em editar; o sistema mostra o impacto antes de salvar._',
  ].join('\n'),
  payment_method_not_tracked: [
    '🤝 Anotei! A forma de pagamento (dinheiro, cartão, PIX) a gente ainda não guarda por aqui — hoje eu mapeio *para onde foi o seu dinheiro*: gasto, receita ou fatura de cartão.',
    '',
    'O valor já está contabilizado do mesmo jeito. 🧡',
  ].join('\n'),
  import_card_invoice: [
    '📥 Entendi — você mandou a fatura do cartão inteira.',
    '',
    'Fatura com várias movimentações eu não consigo lançar uma a uma por aqui (muita chance de errar a categoria, o valor ou a data).',
    '',
    `No app você importa a fatura e revisa cada linha antes de salvar — é mais seguro. ✨`,
    '',
    `👉 *${URLS.cards}*`,
  ].join('\n'),
  create_goal: [
    '🌟 Adorei — sonho novo é o tipo de conta que dá gosto de fazer.',
    '',
    'A criação é no app: lá eu puxo prazo, valor e já mostro quanto guardar por mês.',
    '',
    `👉 *${URLS.goals}*`,
    '',
    '_Depois de criado, é comigo: eu acompanho e te aviso do ritmo por aqui._',
  ].join('\n'),
  create_budget: [
    '🎯 Boa — orçamento é o que faz o aviso chegar antes do estrago.',
    '',
    'Você define o limite por categoria no app; daí em diante quem vigia sou eu.',
    '',
    `👉 *${URLS.budgets}*`,
  ].join('\n'),
  delete_my_account: [
    'Entendi. A exclusão da conta é feita direto no app, porque é definitiva e apaga seus dados.',
    '',
    `👉 Excluir conta: *https://${URLS.deleteAccount}*`,
  ].join('\n'),
  pause_messages: [
    'Entendi. Você pode pausar as mensagens proativas da Axia no app (os avisos importantes da sua conta continuam sempre).',
    '',
    `👉 Pausar mensagens: *https://${URLS.messagePreferences}*`,
  ].join('\n'),
}

/**
 * Move I.52: combina a voz própria da IA (`aiReply`) com os links factuais de
 * TODAS as capacidades de saída/pausa pedidas (`delete_my_account` e/ou
 * `pause_messages`), sem duplicar URL caso a IA já tenha escrito o link.
 */
export function renderAccountExitReply(args: {
  capabilities: ReadonlyArray<'delete_my_account' | 'pause_messages'>
  aiReply?: string | null
}): string {
  const unique = [...new Set(args.capabilities)]
  const spoken = (args.aiReply ?? '').trim()
  const linkLines: string[] = []
  if (unique.includes('pause_messages') && !spoken.includes(URLS.messagePreferences)) {
    linkLines.push(`👉 Pausar mensagens (avisos importantes da conta continuam): https://${URLS.messagePreferences}`)
  }
  if (unique.includes('delete_my_account') && !spoken.includes(URLS.deleteAccount)) {
    linkLines.push(`👉 Excluir conta (definitivo): https://${URLS.deleteAccount}`)
  }
  if (spoken) {
    return linkLines.length ? `${spoken}\n\n${linkLines.join('\n')}` : spoken
  }
  if (unique.length === 2) {
    return [
      'Entendi. Pelo WhatsApp eu não altero sua conta nem suas preferências — você escolhe direto no app:',
      '',
      ...linkLines,
    ].join('\n')
  }
  const only = unique[0] ?? 'delete_my_account'
  return APP_REDIRECT_COPY[only]
}


export function isAppRedirectReason(v: unknown): v is AppRedirectReason {
  return typeof v === 'string' && v in APP_REDIRECT_COPY
}

/**
 * Cenário A do plano "Resposta gentil para pago/paguei": o usuário só está
 * CONFIRMANDO um pagamento/recebimento e a configuração da org já grava como
 * `pago`. Nada a fazer — reconhece, explica que o meio não é guardado e encerra.
 * Quando a org grava como `pendente`, quem responde é o Magic Link de baixa
 * (cenário B), não esta função.
 */
export function renderStatusAck(args: {
  direction?: 'expense' | 'income' | null
  targetDescription?: string | null
  paymentMethodMentioned?: boolean
}): string {
  const isIncome = args.direction === 'income'
  const target = args.targetDescription?.trim()
    ? ` *${args.targetDescription.trim()}*`
    : ' esse lançamento'
  const head = isIncome
    ? `🤝 Entendi! Já registrei${target} como *recebido*, conforme a sua configuração.`
    : `🤝 Entendi! Já registrei${target} como *pago*, conforme a sua configuração.`

  return [
    head,
    '',
    args.paymentMethodMentioned
      ? 'A forma de pagamento (dinheiro, PIX, cartão) a gente ainda não guarda, mas o valor já está contabilizado. Pode deixar assim. 🧡'
      : 'O valor já está contabilizado — não precisa fazer mais nada por aqui. 🧡',
  ].join('\n')
}


export function renderAppRedirect(
  reason: AppRedirectReason,
  ctx?: { planStatus?: string | null; trialExpiresAt?: string | null },
): string {
  if (reason === 'manage_subscription_plan' && ctx && (ctx.planStatus !== undefined || ctx.trialExpiresAt !== undefined)) {
    return renderSubscriptionPlanRedirect(ctx.planStatus ?? null, ctx.trialExpiresAt ?? null)
  }
  return APP_REDIRECT_COPY[reason]
}

export async function renderTurnAppOnlyRedirect(args: {
  capability: 'change_due_or_payment_date' | 'mark_as_paid' | 'mark_as_received'
  targetDescription?: string | null
  requestedValue?: string | null
  /** Dados do usuário para criação do Magic Link. */
  supabase?: any
  organizationId?: string
  userId?: string
  phone?: string
  /** Lançamento alvo (persisted_id). */
  persistedId?: string | null
  /** Tabela do alvo (contas_pagar | contas_receber). */
  persistedTable?: 'contas_pagar' | 'contas_receber' | null
  /** Quando é o lançamento registrado agora, não persistido. */
  registeredDraftItem?: Record<string, any> | null
  paymentMethodNotTracked?: boolean
}): Promise<string> {
  // Se não tiver cliente Supabase, ainda retorna copy de fallback estática.
  if (!args.supabase || !args.organizationId || !args.userId || !args.phone) {
    const target = args.targetDescription?.trim() ? ` de *${args.targetDescription.trim()}*` : ''
    const requested = args.requestedValue?.trim() ? ` para *${args.requestedValue.trim()}*` : ''
    if (args.capability === 'change_due_or_payment_date') {
      return [
        `🤝 Entendi — você quer ajustar a data${target}${requested}.`,
        'Pra proteger a fatura, o saldo e as próximas parcelas, essa confirmação fica na tela do lançamento.',
        '',
        `👉 *${URLS.transactions}*`,
        '',
        '_Abra o lançamento e toque em editar; o sistema mostra o impacto antes de salvar._',
      ].join('\n')
    }
    return renderAppRedirect(args.capability)
  }

  const item = args.registeredDraftItem || {}
  const persistedId = args.persistedId || item.persisted_id || item.id || null
  const persistedTable = args.persistedTable || item.persisted_table || item.table || null
  const targetKey = persistedId && persistedTable
    ? `${persistedTable}:${persistedId}`
    : `app_only:${args.capability}`

  const draft: ReviewBatchDraft = {
    draft_id: `settle-${Date.now()}`,
    source: 'text',
    status: 'draft',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    assumptions: { installment_value_mode: 'total' },
    items: [
      {
        ...item,
        persisted_id: persistedId,
        persisted_table: persistedTable,
        // Valores preenchidos depois na tela de revisão; aqui só é o alvo.
        status: undefined,
        data_vencimento: undefined,
        data_pagamento: undefined,
      } as any,
    ],
    review_reason: 'settle',
    mode: 'settle',
    summary: {
      count: 1,
      expense_count: 0,
      income_count: 0,
      total_expense_amount: 0,
      total_income_amount: 0,
    },
  } as any

  try {
    const session = await createWhatsappReviewSession({
      supabase: args.supabase,
      organizationId: args.organizationId,
      userId: args.userId,
      phone: args.phone,
      // `source` é coluna com CHECK no banco: valor fora da lista derruba a
      // sessão inteira e o link mágico nunca nasce (12/08/2026, trace
      // 0211ad23 — 'settle' violava whatsapp_review_sessions_source_check).
      source: 'complex_edit',
      draft,
      targetKey,
    })

    return formatWhatsappSettleReviewMessage({
      url: session.url,
      expiresAt: session.expiresAt,
      targetDescription: args.targetDescription,
      capability: args.capability,
      requestedValue: args.requestedValue,
      paymentMethodNotTracked: args.paymentMethodNotTracked,
    })
  } catch (e) {
    console.error('[renderTurnAppOnlyRedirect] failed to create magic link session', {
      error: e instanceof Error ? e.message : String(e),
      capability: args.capability,
      targetKey,
    })
    // Fallback estático para não falhar o turno.
    return renderAppRedirect(args.capability)
  }
}

/**
 * Copy sensível ao estado de assinatura pro reason `manage_subscription_plan`.
 * 3 variantes:
 *   - Trial ativo (plan_status='trial' com trial_expires_at futuro)
 *   - Plano pago ativo (pf_ ou pj_ prefix, com trial_expires_at futuro OU lifetime)
 *   - Sem acesso (expired_trial, suspended, sem plano, trial vencido)
 *
 * Usada quando o usuário pergunta preço/valor da Axia OU pede pra gerenciar
 * assinatura. Contexto muda a mensagem: quem está no trial recebe copy de
 * descoberta ("15 dias por minha conta"); quem já paga vai direto pro app;
 * quem não tem acesso vê a oferta pública.
 */
export function renderSubscriptionPlanRedirect(
  planStatus: string | null,
  trialExpiresAt: string | null,
): string {
  const url = REDIRECT_URLS.manage_subscription_plan
  const status = (planStatus ?? '').toLowerCase()
  const now = Date.now()
  const expiresMs = trialExpiresAt ? Date.parse(trialExpiresAt) : NaN
  const hasFutureExpiry = Number.isFinite(expiresMs) && expiresMs > now
  const isLifetime = Number.isFinite(expiresMs) && new Date(expiresMs).getFullYear() >= 2099
  const isPaidPlan = /^p[fj]_/.test(status)

  // Sem acesso: expired_trial, suspended, sem plano, ou trial vencido.
  const isNoAccess =
    status === 'expired_trial' ||
    status === 'suspended' ||
    !status ||
    (status === 'trial' && !hasFutureExpiry) ||
    (isPaidPlan && !hasFutureExpiry && !isLifetime)

  if (isNoAccess) {
    return [
      `Nossos planos começam em *${formatMinPriceCopy()}* via PIX, sem fidelidade e cancela em 1 clique. 🧡`,
      '',
      'Pra escolher e ativar agora:',
      `👉 *${url}*`,
    ].join('\n')
  }

  // Trial ativo
  if (status === 'trial' && hasFutureExpiry) {
    const daysLeft = Math.max(0, Math.ceil((expiresMs - now) / (1000 * 60 * 60 * 24)))
    const restam =
      daysLeft <= 0 ? 'Seu teste termina hoje.' :
      daysLeft === 1 ? 'Resta *1 dia* no seu teste.' :
      `Restam *${daysLeft} dias* no seu teste.`
    return [
      'Você tá no seu *teste grátis* — 7 dias com a Axia completa, sem cobrança. ✨',
      restam + ` Depois disso, planos a partir de *${formatMinPriceCopy()}* via PIX, sem fidelidade.`,
      '',
      'Pra ver detalhes ou já contratar:',
      `👉 *${url}*`,
    ].join('\n')
  }

  // Plano pago ativo (ou lifetime)
  const label = PLAN_LABELS_WA[status] ?? 'ativo'
  return [
    `Você já tá no plano *${label}* 🧡.`,
    'Pra trocar, cancelar ou ver a fatura da assinatura, é no app:',
    `👉 *${url}*`,
  ].join('\n')
}

// Labels espelham src/lib/adminOrgAccess.ts — mantém sincronizado à mão.
const PLAN_LABELS_WA: Record<string, string> = PLAN_DISPLAY_NAMES;

/**
 * Fallback observável e amigável quando uma ação chega sem handler implementado
 * (ex: select_active_item, resolve_ambiguity, edit_last sem field). NUNCA cai em
 * menu de saldo — reconhece a tentativa e pede pro usuário detalhar de outro jeito.
 */
export function renderEditNotYetPossible(args: {
  action: string
  description?: string | null
  redirect_reason?: string | null
}): string {
  // app_redirect: a IA reconheceu uma intenção que SÓ funciona direito no app.
  // Copy específica por motivo (saldo, deletar cartão, criar categoria, etc).
  if (args.action === 'escalate_to_app' && args.redirect_reason && isAppRedirectReason(args.redirect_reason)) {
    return renderAppRedirect(args.redirect_reason)
  }

  // Caso especial: ajustes complexos demais pra resolver no WhatsApp
  // (cancelar vários itens, editar múltiplos campos, mexer em lote antigo).
  // Aqui o usuário falou em linguagem natural — devolvemos handoff direto pro app
  // sem cair em "tropeço" genérico nem em menu numerado.
  if (args.action === 'escalate_to_app') {
    return [
      'Entendi o que você quer fazer 🧡',
      '',
      'Pra esse tipo de ajuste com mais de um lançamento (ou vários campos ao mesmo tempo) eu prefiro te levar pra tela certa, onde dá pra revisar item por item com segurança.',
      '',
      '👉 *app-axia.com.br/transacoes*',
      '',
      '_Por aqui, posso ajustar 1 lançamento por vez. Ex:_',
      '• `cancela o último`',
      '• `muda a categoria pra alimentação`',
      '• `troca pro Nubank`',
    ].join('\n')
  }

  const ctx = args.description ? `\n\nLançamento atual: _${args.description}_` : ''
  return [
    'Entendi sua correção, mas pra esse ajuste ainda preciso de mais detalhe. ✨',
    ctx,
    '',
    'Tenta de um desses jeitos:',
    '• `muda a descrição pra mercado`',
    '• `troca a categoria pra alimentação`',
    '• `troca pro Nubank`',
    '• `cancela esse lançamento`',
  ].filter(Boolean).join('\n')
}

export interface QueryRenderOpts {
  userName?: string | null
  /** Fala da própria Axia sobre a leitura. Sem ela, o recibo é o de sempre. */
  lead?: string
  /** slug L1 → rótulo humano. Recibo nunca imprime slug. */
  categoryLabels?: Record<string, string>
  /** `${slugL1}:${slugL2}` → rótulo humano da L2. */
  subcategoryLabels?: Record<string, string>
}

const QUERY_MONTH_NAMES = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
]

function formatMonthFromYYYYMM(ym: unknown): string {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym ?? '').trim())
  if (!m) return 'este mês'
  const y = Number(m[1])
  const mo = Number(m[2])
  const name = QUERY_MONTH_NAMES[mo - 1]
  if (!name) return 'este mês'
  const nowBrtYear = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCFullYear()
  return y !== nowBrtYear ? `${name}/${y}` : name
}

function formatPeriodHeader(period: unknown, label: unknown, month?: unknown): string {
  const raw = typeof label === 'string' && label.trim() ? label.trim() : ''
  if (raw) {
    if (raw.startsWith('hoje · ')) return `hoje (${raw.slice('hoje · '.length)})`
    return raw
  }
  if (month) return formatMonthFromYYYYMM(month)
  return period === 'day' ? 'hoje' : 'este mês'
}

function formatPeriodPhrase(period: unknown, label: unknown, month?: unknown): string {
  const raw = typeof label === 'string' && label.trim() ? label.trim() : ''
  if (period === 'day' || raw.startsWith('hoje')) {
    if (raw.startsWith('hoje · ')) return `*hoje (${raw.slice('hoje · '.length)})*`
    if (!raw || raw === 'hoje') return '*hoje*'
    return `em *${raw}*`
  }
  if (period === 'range' || raw.includes(' a ')) {
    return `de *${raw}*`
  }
  const mLbl = raw || formatMonthFromYYYYMM(month)
  if (mLbl === 'este mês') return 'neste mês'
  return `em *${mLbl}*`
}

export function renderQueryResult(
  topic: string,
  data: any,
  opts?: QueryRenderOpts,
): string {
  const body = renderQueryBody(topic, data, opts)
  const lead = opts?.lead?.trim()
  return lead ? `${lead}\n\n${body}` : body
}

function renderQueryBody(
  topic: string,
  data: any,
  opts?: QueryRenderOpts,
): string {
  switch (topic) {

    case 'balance': {
      // UX-saldo (30/06/2026): blocos Realizado/Pendente, copy acolhedora e
      // educação determinística de que baixa/recebimento é no app.
      // Não-regride o contrato: mesmos campos de `data` continuam suportados;
      // `despesas_pendentes_proximos_7d` é opcional (CTA contextual).
      const receitas = Number(data.receitas ?? 0)
      const despesas = Number(data.despesas ?? 0)
      const saldo = Number(data.saldo ?? (receitas - despesas))
      const recPend = Number(data.receitas_pendentes ?? 0)
      const despPend = Number(data.despesas_pendentes ?? 0)
      const next7 = Number(data.despesas_pendentes_proximos_7d ?? 0)
      const hasRealized = receitas > 0 || despesas > 0
      const hasPending = recPend > 0 || despPend > 0
      const firstName = String(opts?.userName ?? '').trim().split(/\s+/)[0] || ''

      try {
        console.log('[balance_render]', JSON.stringify({
          has_realized: hasRealized,
          has_pending: hasPending,
          edu_mode: !hasRealized && hasPending ? 'full' : (hasPending ? 'short' : 'none'),
          cta_branch: despPend > 0 ? (next7 > 0 ? 'next_bills' : 'all_bills')
            : (recPend > 0 ? 'incoming' : 'category'),
        }))
      } catch (_e) { /* noop */ }

      // ── Estado vazio: nada realizado, nada pendente ────────────────────
      if (!hasRealized && !hasPending) {
        const hi = firstName ? `${firstName}, ainda` : 'Ainda'
        return [
          `📊 *${firstName ? firstName + ', seu mês até agora' : 'Seu mês até agora'}*`,
          '',
          `${hi} não há movimentações registradas neste mês. ✨`,
          '',
          '_Quando quiser anotar algo, é só mandar por texto, áudio ou foto._',
        ].join('\n')
      }

      const lines: string[] = []
      lines.push(`📊 *${firstName ? firstName + ', seu mês até agora' : 'Seu mês até agora'}*`)
      lines.push('')

      // ── Bloco: Já realizado (caixa real) ───────────────────────────────
      if (hasRealized || !hasPending) {
        lines.push('✅ *Já realizado*')
        lines.push(`• Receitas — *${brl(receitas)}*`)
        lines.push(`• Despesas — *${brl(despesas)}*`)
        lines.push(`• Saldo — *${brl(saldo)}*`)
      }

      // ── Bloco: Ainda em aberto (pendente) ──────────────────────────────
      if (hasPending) {
        if (hasRealized) lines.push('')
        lines.push('⏳ *Em aberto*')
        if (recPend > 0) lines.push(`• A receber — *${brl(recPend)}*`)
        if (despPend > 0) lines.push(`• A pagar — *${brl(despPend)}*`)
        // A pergunta "quanto sobra depois de pagar tudo?" é a mais comum do
        // mês. Entregar o número aqui evita a volta ao mesmo lugar.
        if (despPend > 0) {
          lines.push('')
          lines.push(`Pagando tudo que ainda vence, sobra *${brl(saldo - despPend)}*.`)
        }
      }

      // ── No máximo 1 linha final (baixa pelo próprio WhatsApp, I.36) ────
      if (despPend > 0 && next7 > 0) {
        lines.push('')
        lines.push('_Para dar baixa, é só avisar "paguei [nome]" — ou me peça os próximos vencimentos._')
      } else if (hasPending) {
        lines.push('')
        lines.push('_Para dar baixa em alguma conta em aberto, é só me avisar "paguei [nome]" ou "recebi"._')
      }

      return lines.join('\n')
    }


    case 'expenses_month': {
      const scopedE = Boolean(data?.period && data.period !== 'month' && data?.period_label)
      if (data.empty) {
        if (scopedE) {
          return [
            `Nenhum gasto por aqui ${formatPeriodPhrase(data.period, data.period_label, data.month)}. ✨`,
            '',
            '_Se quiser, posso mostrar seus gastos do mês._',
          ].join('\n')
        }
        return [
          `Nenhum gasto registrado ${formatPeriodPhrase('month', data?.period_label, data?.month)} ainda. ✨`,
          '',
          '_Quando tiver algo, é só mandar por texto, áudio ou foto._',
        ].join('\n')
      }
      if (scopedE && Array.isArray(data.items) && data.items.length > 0 && data.items.length <= 8) {
        const countE = Number(data.count ?? data.items.length)
        const itemLines = (data.items as Array<{ description: string; amount: number }>)
          .map((it) => `• ${it.description} — *${brl(Number(it.amount || 0))}*`)
          .join('\n')
        return [
          `📊 *Seus gastos* · ${formatPeriodHeader(data.period, data.period_label, data.month)}`,
          `*${brl(data.total ?? 0)}* _(${countE} lançamento${countE === 1 ? '' : 's'})_`,
          '',
          itemLines,
        ].join('\n')
      }
      const humanCatE = (slug: string) =>
        opts?.categoryLabels?.[slug] ?? (humanizeTaxonomyLabel(slug) || slug)
      const top = Object.entries(data.byCategory ?? {})
        .sort((a: any, b: any) => b[1] - a[1])
        .slice(0, 5)
        .map(([cat, val]: any) => `• ${humanCatE(String(cat))} — *${brl(val)}*`)
        .join('\n')
      const hasPeriodLabel = Boolean(data?.period_label || data?.month)
      const head = hasPeriodLabel
        ? `📊 *Seus gastos* · ${formatPeriodHeader(data?.period ?? 'month', data?.period_label, data?.month)}`
        : '📊 *Seus gastos do mês*'
      return [
        head,
        `*${brl(data.total ?? 0)}* _(contas e faturas com vencimento no período)_`,
        '',
        top,
      ].join('\n')
    }

    case 'upcoming_bills': {
      const items = (data.items ?? []) as Array<{ descricao: string; valor: number; data_vencimento: string }>
      const monthRaw = typeof data.month === 'string' ? data.month : null
      const monthNames = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro']
      const monthLabelU = monthRaw ? (monthNames[Number(monthRaw.split('-')[1]) - 1] ?? null) : null
      const totalU = Number(data.total ?? items.reduce((s, b) => s + Number(b.valor ?? 0), 0))
      const countU = Number(data.count ?? items.length)

      if (items.length === 0) {
        return monthLabelU
          ? [
            `Nada pendente pra pagar em *${monthLabelU}*. ✨`,
            '',
            '_Se quiser, te mostro o resumo do mês._',
          ].join('\n')
          : 'Nenhuma conta a vencer nos próximos dias — tudo em dia por aqui. ✨'
      }

      const todayU = typeof data.today === 'string' ? data.today : ''
      const list = items
        .map((b) => {
          const [_y, m, d] = b.data_vencimento.split('-')
          const late = todayU && b.data_vencimento < todayU ? ' ⚠️ atrasada' : ''
          return `• ${d}/${m} — *${brl(Number(b.valor))}* — ${b.descricao}${late}`
        })
        .join('\n')

      const head = monthLabelU
        // Número primeiro: a pergunta era "quanto", não "quais".
        ? `📅 Em ${monthLabelU} ainda falta pagar *${brl(totalU)}* (${countU} ${countU === 1 ? 'conta' : 'contas'}).`
        : `📅 *Seus próximos vencimentos* — *${brl(totalU)}* em ${countU} ${countU === 1 ? 'conta' : 'contas'}.`

      const rest = countU > items.length ? `\n_+ ${countU - items.length} ${countU - items.length === 1 ? 'conta' : 'contas'} na lista completa do app._` : ''

      return [
        head,
        '',
        list + rest,
        '',
        // Move I.36/I.57/I.72: baixa pelo WhatsApp já funciona via settle_entries.
        '_Quando pagar alguma, é só me dizer "paguei [nome]" por aqui que eu dou baixa._',
      ].join('\n')
    }

    // ─── income_month (Carga 3 — Caso 1) ─────────────────────────────────
    case 'income_month': {
      const periodHdr = formatPeriodHeader(data?.period ?? 'month', data?.period_label, data?.month)
      const periodPhr = formatPeriodPhrase(data?.period ?? 'month', data?.period_label, data?.month)
      const focusCat = data.focus_category ? String(data.focus_category) : null
      const focusSub = data.focus_subcategory ? String(data.focus_subcategory) : null
      const focusLabel = focusCat
        ? (focusSub
          ? (opts?.subcategoryLabels?.[`${focusCat}:${focusSub.toLowerCase()}`] ?? (humanizeTaxonomyLabel(focusSub) || focusSub))
          : (opts?.categoryLabels?.[focusCat] ?? (humanizeTaxonomyLabel(focusCat) || focusCat)))
        : null
      if (data.empty) {
        return focusLabel
          ? `Nenhum recebimento em *${focusLabel}* (${periodHdr}). ✨`
          : `Nenhum recebimento registrado ${periodPhr}. ✨`
      }
      const recebido = Number(data.recebido ?? 0)
      const aReceber = Number(data.a_receber ?? 0)
      const totalInc = Number(data.total ?? 0)
      const totalMeta = aReceber > 0 && recebido > 0
        ? `_(${brl(recebido)} recebido · ${brl(aReceber)} a receber)_`
        : aReceber > 0
          ? '_(a receber)_'
          : '_(já recebido)_'
      const lines: string[] = [
        focusLabel ? `💰 *${focusLabel}* · ${periodHdr}` : `💰 *Recebimentos* · ${periodHdr}`,
        `*${brl(totalInc)}* ${totalMeta}`,
      ]
      const focusedItems = (data.items ?? []) as Array<{ descricao: string; valor: number; date: string; status: string }>
      if (focusLabel && focusedItems.length > 0) {
        lines.push('', '*Lançamentos*')
        for (const it of focusedItems) {
          const [, m, d] = String(it.date ?? '').split('-')
          const datePrefix = d && m ? `${d}/${m} — ` : ''
          lines.push(`• ${datePrefix}${it.descricao || 'sem descrição'} — *${brl(it.valor)}*`)
        }
      } else {
        const proximos = (data.proximos ?? []) as Array<{ descricao: string; valor: number; data_recebimento: string }>
        if (proximos.length > 0) {
          lines.push('', '*Próximos*')
          for (const p of proximos) {
            const [, m, d] = String(p.data_recebimento ?? '').split('-')
            lines.push(`• ${d && m ? `${d}/${m} — ` : ''}${p.descricao || 'sem descrição'} — *${brl(p.valor)}*`)
          }
        }
      }

      return lines.join('\n')
    }

    // ─── card_invoice (Carga 3) ──────────────────────────────────────────
    case 'card_invoice': {
      const byCard = (data.byCard ?? {}) as Record<string, number>
      const monthHdr = formatPeriodHeader('month', data?.period_label, data?.month)
      const monthPhr = formatPeriodPhrase('month', data?.period_label, data?.month)
      if (data.empty) {
        return [
          data.card_filter
            ? `Sem fatura aberta para *${data.card_filter}* ${monthPhr}. ✨`
            : `Sem fatura aberta ${monthPhr}. ✨`,
          '',
          '_Se quiser consultar outro mês, é só me dizer qual._',
        ].join('\n')
      }
      const lines = Object.entries(byCard)
        .sort((a, b) => b[1] - a[1])
        .map(([card, total]) => `• ${card} — *${brl(total)}*`)
        .join('\n')
      return [
        `💳 *Faturas* · ${monthHdr}`,
        `*${brl(data.total ?? 0)}*`,
        '',
        lines,
      ].join('\n')
    }

    // ─── cashflow (fluxo de caixa do mês) ────────────────────────────────
    case 'cashflow': {
      const periodHdr = formatPeriodHeader(data?.period ?? 'month', data?.period_label, data?.month)
      const periodPhr = formatPeriodPhrase(data?.period ?? 'month', data?.period_label, data?.month)
      if (data.empty) {
        return [
          `Sem movimentação registrada ${periodPhr}. ✨`,
          '',
          '_Quando quiser anotar algo, é só mandar por texto, áudio ou foto._',
        ].join('\n')
      }
      const lines: string[] = [`💸 *Fluxo de caixa* · ${periodHdr}`, '']
      lines.push('*Entradas*')
      lines.push(`• Recebido — *${brl(data.recebidas ?? 0)}*`)
      lines.push(`• A receber — *${brl(data.a_receber ?? 0)}*`)
      lines.push('')
      lines.push('*Saídas*')
      lines.push(`• Pago — *${brl(data.pagas ?? 0)}*`)
      lines.push(`• A pagar — *${brl(data.a_pagar ?? 0)}*`)
      lines.push('')
      const saldoAtual = Number(data.saldo_atual ?? 0)
      const saldoProj = Number(data.saldo_projetado ?? 0)
      lines.push(`Saldo atual: *${brl(saldoAtual)}*`)
      lines.push(`Saldo projetado: *${brl(saldoProj)}*`)
      const proximos = (data.proximos_vencimentos ?? []) as Array<{ descricao: string; valor: number; data_vencimento: string }>
      if (proximos.length > 0) {
        lines.push('', '*Próximos vencimentos*')
        for (const p of proximos) {
          const [, m, d] = p.data_vencimento.split('-')
          lines.push(`• ${d}/${m} — ${p.descricao || 'sem descrição'} — *${brl(p.valor)}*`)
        }
      }
      return lines.join('\n')
    }

    // ─── month_summary (resumo consolidado do mês) ───────────────────────
    case 'month_summary': {
      const isDay = data?.period === 'day'
      const dayLabel = (() => {
        const iso = String(data?.day ?? '')
        const [, m, d] = iso.split('-')
        return d && m ? `hoje · ${d}/${m}` : 'hoje'
      })()
      // Move I.11b: o rótulo é o recorte que a execução consultou.
      const effectivePeriod = data?.period ?? (isDay ? 'day' : 'month')
      const effectiveLabel = typeof data?.period_label === 'string' && data.period_label
        ? data.period_label
        : (isDay ? dayLabel : undefined)
      const periodHdr = formatPeriodHeader(effectivePeriod, effectiveLabel, data?.month)
      const periodPhr = formatPeriodPhrase(effectivePeriod, effectiveLabel, data?.month)
      if (data.empty) {
        return [
          `Nenhuma movimentação registrada ${periodPhr}. ✨`,
          '',
          data?.period && data.period !== 'month'
            ? '_Se quiser, posso mostrar o resumo do mês._'
            : '_Quando quiser anotar algo, é só mandar por texto, áudio ou foto._',
        ].join('\n')
      }
      const lines: string[] = [`📋 *Resumo* · ${periodHdr}`, '']
      lines.push(`💰 Entrou: *${brl(data.receitas ?? 0)}*`)
      lines.push(`💸 Saiu: *${brl(data.despesas ?? 0)}*`)
      const saldo = Number(data.saldo ?? 0)
      lines.push(`${saldo < 0 ? '🔻' : '🟢'} Saldo: *${brl(saldo)}*`)
      if (Number(data.faturas_total ?? 0) > 0) {
        lines.push(`💳 Faturas: *${brl(data.faturas_total)}*`)
      }

      const humanCatMS = (slug: string) =>
        opts?.categoryLabels?.[slug] ?? (humanizeTaxonomyLabel(slug) || slug)
      const humanSubMS = (cat: string, sub: string) =>
        opts?.subcategoryLabels?.[`${cat}:${sub.toLowerCase()}`] ?? (humanizeTaxonomyLabel(sub) || sub)
      // Detalhe pedido é detalhe entregue: lançamento por lançamento.
      const detalhes = (data.detalhes ?? []) as Array<{
        direction: string; description: string; amount: number
        category: string; subcategory: string | null
      }>
      if (data.detailed && detalhes.length > 0) {
        lines.push('', '*Lançamento por lançamento:*')
        for (const d of detalhes.slice(0, 15)) {
          const catLbl = humanCatMS(d.category)
          const path = d.subcategory ? `${catLbl} › ${humanSubMS(d.category, d.subcategory)}` : catLbl
          lines.push(`${d.direction === 'income' ? '💰' : '💸'} ${d.description} — *${brl(d.amount)}*`)
          lines.push(`   _${path}_`)
        }
        if (detalhes.length > 15) {
          lines.push(`_… e mais ${detalhes.length - 15} lançamento(s)._`)
        }
      }

      const top = (data.top_categorias ?? []) as Array<{ category: string; total: number; pct: number }>
      if (top.length > 0 && !(data.detailed && detalhes.length > 0)) {
        lines.push('', '*Onde o dinheiro foi:*')
        for (const t of top) {
          lines.push(`• ${humanCatMS(t.category)} — *${brl(t.total)}* _(${t.pct}%)_`)
        }
      }
      return lines.join('\n')
    }


    // ─── category_breakdown (Carga 3) ────────────────────────────────────
    case 'category_breakdown': {
      const humanCat = (slug: string) =>
        opts?.categoryLabels?.[slug] ?? slug.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())

      // I.58 + I.76: janela real com preposição gramatical correta.
      const winLabel = formatPeriodPhrase(data.period ?? 'month', data.period_label, data.month)

      // I.11c + I.58 + I.74 + I.77:
      // - Resumo-primeiro com contagem, subcategorias e totais no WhatsApp.
      // - Detalhado enxuto (5 por foco quando múltiplos, 8 quando foco único)
      //   + Magic Link seguro (`mode: 'report'`, Move I.12) para ver tudo e PDF.
      // - Nota factual honesta da categoria-mãe quando uma subcategoria volta zerada.
      if (Array.isArray(data.focuses) && data.focuses.length > 0) {
        const focuses = data.focuses as Array<any>
        const isMulti = focuses.length > 1
        const isDetailed = data.detailed === true
        const ITEMS_PER_FOCUS = isDetailed ? (isMulti ? 5 : 8) : 8
        const winHeader = formatPeriodHeader(data.period ?? 'month', data.period_label, data.month)
        const magicLink: string | null = data.magic_link_url ?? null
        const fmtSub = (cat: string, sub: string | null | undefined) => {
          if (!sub) return 'Geral'
          const k = `${cat}:${String(sub).toLowerCase()}`
          return opts?.subcategoryLabels?.[k] ?? humanizeTaxonomyLabel(String(sub)) ?? String(sub)
        }
        const fmtItem = (it: any, showCard: boolean) => {
          const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(it.date ?? ''))
          const parc = Number(it.installments || 1) > 1
            ? ` (${it.installments}× ${brl(Number(it.amount || 0) / Number(it.installments))})`
            : ''
          const card = showCard && it.card ? ` · ${it.card}` : ''
          return `• ${d ? `${d[3]}/${d[2]} ` : ''}${it.description} — *${brl(Number(it.amount || 0))}*${parc}${card}`
        }
        const fmtFocusName = (f: any) => {
          const subKey = `${f.focus_category}:${String(f.focus_subcategory ?? '').toLowerCase()}`
          return f.focus_subcategory
            ? (opts?.subcategoryLabels?.[subKey] ?? humanizeTaxonomyLabel(String(f.focus_subcategory)) ?? String(f.focus_subcategory))
            : humanCat(String(f.focus_category))
        }
        const fmtParentNote = (f: any, inline = false) => {
          const ps = f.parent_summary as { category: string; total: number; entries: number; by_subcategory?: Array<{ subcategory: string | null; total: number; count: number }> } | undefined
          if (!ps || !ps.entries) return ''
          const pCat = humanCat(String(ps.category))
          const countLabel = `${ps.entries} lançamento${ps.entries === 1 ? '' : 's'}`
          const subs = Array.isArray(ps.by_subcategory) ? ps.by_subcategory : []
          const subHint = !inline && subs.length > 0
            ? `: ${subs.map((s) => `${fmtSub(String(ps.category), s.subcategory)} ${brl(Number(s.total || 0))}`).join(', ')}`
            : ''
          return inline
            ? `_(em *${pCat}* você teve *${brl(Number(ps.total || 0))}* em ${countLabel})_`
            : `_(Em *${pCat}* você teve *${brl(Number(ps.total || 0))}* em ${countLabel}${subHint}.)_`
        }

        // ── Múltiplos focos (Modelo A = resumo limpo · Modelo B = detalhado enxuto) ──
        if (isMulti) {
          const nonEmpty = focuses.filter((f) => Number(f.entries || 0) > 0)
          const sumFocused = nonEmpty.reduce((s, f) => s + Number(f.total || 0), 0)
          const sumEntries = nonEmpty.reduce((s, f) => s + Number(f.entries || 0), 0)
          const blocks: string[] = []

          if (!isDetailed) {
            // Modelo A — Resumo-Primeiro
            const headLines: string[] = [`📊 *Seus gastos* · ${winHeader}`]
            for (const f of focuses) {
              const nome = fmtFocusName(f)
              if (!f.entries) {
                const pNote = fmtParentNote(f, true)
                blocks.push(pNote ? `*${nome}* — nada lançado ${winLabel}\n${pNote}` : `*${nome}* — nada lançado ${winLabel}`)
                continue
              }
              const fLines: string[] = [
                `*${nome}* — *${brl(Number(f.total || 0))}* _(${f.entries} lançamento${f.entries === 1 ? '' : 's'})_`,
              ]
              const bySub = Array.isArray(f.by_subcategory) ? f.by_subcategory as Array<{ subcategory: string | null; total: number; count: number }> : []
              if (!f.focus_subcategory && bySub.length > 0) {
                for (const s of bySub.slice(0, 5)) {
                  fLines.push(`· ${fmtSub(String(f.focus_category), s.subcategory)} — *${brl(Number(s.total || 0))}* _(${s.count})_`)
                }
                if (bySub.length > 5) {
                  const rest = bySub.slice(5)
                  const restTotal = rest.reduce((acc, r) => acc + Number(r.total || 0), 0)
                  fLines.push(`· Outras ${rest.length} — *${brl(restTotal)}*`)
                }
              } else if (f.focus_subcategory && Array.isArray(f.items) && f.entries <= 3) {
                for (const it of f.items) fLines.push(fmtItem(it, false))
              }
              blocks.push(fLines.join('\n'))
            }
            const outParts = [headLines.join('\n'), '', blocks.join('\n\n')]
            if (nonEmpty.length >= 2) {
              outParts.push(
                '',
                '━━━━━━━━━━━━━━━',
                `💰 *Soma dos ${nonEmpty.length}:* *${brl(sumFocused)}* _(${sumEntries} lançamento${sumEntries === 1 ? '' : 's'})_`,
              )
            }
            if (magicLink) {
              outParts.push(
                '',
                '👉 *Quer conferir lançamento por lançamento ou baixar em PDF?*',
                magicLink,
                '_(link seguro válido por 20 min)_',
              )
            }
            return outParts.join('\n')
          }

          // Modelo B — Detalhado enxuto (até 5 por foco + Magic Link completo)
          for (const f of focuses) {
            const nome = fmtFocusName(f)
            if (!f.entries) {
              const pNote = fmtParentNote(f, true)
              blocks.push(pNote ? `*${nome}* — nada lançado ${winLabel}\n${pNote}` : `*${nome}* — nada lançado ${winLabel}`)
              continue
            }
            const items = Array.isArray(f.items) ? f.items as Array<any> : []
            const shownItems = items.slice(0, ITEMS_PER_FOCUS)
            const distinctCards = new Set(shownItems.map((it) => String(it.card ?? '').trim()).filter(Boolean))
            const showCard = distinctCards.size > 1
            const fLines: string[] = [
              `*${nome}* — *${brl(Number(f.total || 0))}* _(${f.entries} lançamento${f.entries === 1 ? '' : 's'})_`,
              ...shownItems.map((it) => fmtItem(it, showCard)),
            ]
            if (distinctCards.size === 1) {
              fLines.push(`_Cartão: ${[...distinctCards][0]}_`)
            }
            if (items.length > ITEMS_PER_FOCUS) {
              fLines.push(`_… +${items.length - ITEMS_PER_FOCUS} lançamentos no relatório completo_`)
            }
            blocks.push(fLines.join('\n'))
          }
          const outParts = [
            `📋 *Detalhamento* · ${winHeader}`,
            '',
            blocks.join('\n\n━━━━━━━━━━━━━━━\n\n'),
          ]
          if (nonEmpty.length >= 2) {
            outParts.push(
              '',
              '━━━━━━━━━━━━━━━',
              `💰 *Total filtrado:* *${brl(sumFocused)}* _(${sumEntries} lançamento${sumEntries === 1 ? '' : 's'})_`,
            )
          }
          if (magicLink) {
            outParts.push(
              '',
              `🔗 *Veja todos os ${sumEntries} lançamentos, filtre e baixe em PDF:*`,
              magicLink,
              '_(link seguro válido por 20 min)_',
            )
          }
          return outParts.join('\n')
        }

        // ── Foco único (preserva Move I.74 + resumo de subcategoria grande) ──
        const f = focuses[0]
        const nome = fmtFocusName(f)
        if (!f.entries) {
          const pNote = fmtParentNote(f, false)
          return pNote
            ? `Nada lançado em *${nome}* ${winLabel}. 🙂\n\n${pNote}`
            : `Nada lançado em *${nome}* ${winLabel}. 🙂`
        }

        const metaParts = [`${f.entries} lançamento${f.entries === 1 ? '' : 's'}`]
        if (data.pct != null && Number(data.total) > 0) {
          metaParts.push(`${data.pct}% do mês · compras feitas no mês`)
        }
        const lines: string[] = [
          `📊 *${nome}* · ${winHeader}`,
          `*${brl(Number(f.total || 0))}* _(${metaParts.join(' · ')})_`,
        ]
        const prev = Number(data.previous_total ?? 0)
        if (prev > 0) {
          const diff = Number(f.total || 0) - prev
          lines.push(`${diff <= 0 ? '📉' : '📈'} ${brl(Math.abs(diff))} ${diff > 0 ? 'a mais' : 'a menos'} que o mês passado`)
        }

        const bySub = Array.isArray(f.by_subcategory) ? f.by_subcategory as Array<{ subcategory: string | null; total: number; count: number }> : []
        const isLargeCategorySummary = !f.focus_subcategory && !isDetailed && Number(f.entries) > 8 && bySub.length > 0
        const isLargeSubcategorySummary = !!f.focus_subcategory && !isDetailed && Number(f.entries) > 8

        if (isLargeCategorySummary || isLargeSubcategorySummary) {
          if (isLargeCategorySummary) {
            lines.push('', '*Por subcategoria*')
            const topSubs = bySub.slice(0, 5)
            for (const s of topSubs) {
              lines.push(`• ${fmtSub(String(f.focus_category), s.subcategory)} — *${brl(Number(s.total || 0))}* _(${s.count})_`)
            }
            if (bySub.length > 5) {
              const rest = bySub.slice(5)
              const restTotal = rest.reduce((acc, r) => acc + Number(r.total || 0), 0)
              lines.push(`• Outras ${rest.length} — *${brl(restTotal)}*`)
            }
          }
          const topItems = Array.isArray(f.top_items) && f.top_items.length > 0
            ? f.top_items as Array<any>
            : (Array.isArray(f.items) ? (f.items as Array<any>).slice().sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0)).slice(0, 3) : [])
          if (topItems.length > 0) {
            const distinctCards = new Set(topItems.map((it) => String(it.card ?? '').trim()).filter(Boolean))
            const showCard = distinctCards.size > 1
            lines.push('', '*Maiores gastos*')
            for (const it of topItems) lines.push(fmtItem(it, showCard))
          }
        } else {
          const items = Array.isArray(f.items) ? f.items as Array<any> : []
          const shownItems = items.slice(0, ITEMS_PER_FOCUS)
          const distinctCards = new Set(shownItems.map((it) => String(it.card ?? '').trim()).filter(Boolean))
          const showCard = distinctCards.size > 1
          lines.push('')
          for (const it of shownItems) lines.push(fmtItem(it, showCard))
          if (distinctCards.size === 1) {
            lines.push(`_Cartão: ${[...distinctCards][0]}_`)
          }
          if (items.length > ITEMS_PER_FOCUS) {
            lines.push(magicLink
              ? `_… +${items.length - ITEMS_PER_FOCUS} lançamentos no relatório completo_`
              : `_+${items.length - ITEMS_PER_FOCUS} no app, em Transações_`)
          }
        }

        if (magicLink) {
          lines.push(
            '',
            `👉 *Ver os ${f.entries} lançamentos e baixar PDF:*`,
            magicLink,
            '_(link seguro válido por 20 min)_',
          )
        }
        return lines.join('\n')
      }

      if (data.empty) {
        return `Sem gastos categorizados ${winLabel} ainda. ✨`
      }
      const top = (data.top ?? []) as Array<{ category: string; total: number; pct: number }>
      const lines = top.map((t) => `• ${humanCat(String(t.category))} — *${brl(t.total)}* _(${t.pct}%)_`).join('\n')
      const periodHdr = formatPeriodHeader(data.period ?? 'month', data.period_label, data.month)
      return [
        `📊 *Gastos por categoria* · ${periodHdr}`,
        `*${brl(data.total ?? 0)}*`,
        '',
        lines,
      ].join('\n')
    }



    case 'budget': {
      // Sem orçamento configurado — NLP-first, sem menu numerado
      if (data.empty) {
        const tgt = data.target ? ` de *${data.target}*` : ''
        return [
          `Você ainda não tem orçamento${tgt} configurado pra este mês. 🎯`,
          '',
          'Pra criar um orçamento novo, é rapidinho no app:',
          `👉 *${URLS.budgets}*`,
        ].join('\n')
      }

      // Categoria não encontrada — sugestões em texto livre
      if (data.not_found) {
        const suggestions: string[] = data.suggestions ?? []
        const available: string[] = data.available ?? []
        const pool = suggestions.length > 0 ? suggestions : available

        if (pool.length > 0) {
          const list = pool.slice(0, 3).map((c: string) => `• *${c}*`).join('\n')
          return [
            `Não achei orçamento de *${data.target}* exato 🤔`,
            '',
            'Você quis dizer alguma destas?',
            list,
            '',
            `_Me diz o nome certinho ou cria um novo no app: ${URLS.budgets}_`,
          ].join('\n')
        }

        return [
          `Não tenho orçamento de *${data.target}* pra este mês. 🤔`,
          '',
          `Pra criar, abre: 👉 *${URLS.budgets}*`,
        ].join('\n')
      }

      const items = (data.items ?? []) as Array<{
        category: string; subcategory?: string | null; limit: number; spent: number;
        remaining: number; pct: number; status: 'ok' | 'atencao' | 'estourado'
      }>

      if (items.length === 0) {
        return [
          'Nenhum orçamento ativo no mês. 🎯',
          '',
          `Pra criar um, abre: 👉 *${URLS.budgets}*`,
        ].join('\n')
      }

      // 1 orçamento → resposta detalhada NLP-first
      if (items.length === 1) {
        const it = items[0]
        const sub = it.subcategory ? ` › ${it.subcategory}` : ''
        const icon = it.status === 'estourado' ? '🚨' : it.status === 'atencao' ? '⚠️' : '✅'
        const status_line =
          it.status === 'estourado'
            ? `_Você passou em ${brl(it.spent - it.limit)}._`
            : it.status === 'atencao'
              ? `_Atenção: tá perto do limite._`
              : `_Tranquilo por aqui. ✨_`
        return [
          `${icon} *Orçamento de ${it.category}${sub}*`,
          '',
          `• Limite — *${brl(it.limit)}*`,
          `• Gasto — *${brl(it.spent)}* _(${it.pct}%)_`,
          `• Restam — *${brl(it.remaining)}*`,
          '',
          status_line,
          '',
          `_Quer ver os gastos de ${it.category} em detalhe? É só pedir._`,
        ].join('\n')
      }

      const lines = items.slice(0, 5).map((it) => {
        const icon = it.status === 'estourado' ? '🚨' : it.status === 'atencao' ? '⚠️' : '✅'
        const sub = it.subcategory ? ` › ${it.subcategory}` : ''
        return `${icon} *${it.category}${sub}* — *${brl(it.spent)}*/${brl(it.limit)} (${it.pct}%)`
      })
      return [
        '🎯 *Seus orçamentos do mês*',
        '',
        ...lines,
        '',
        '_Quer abrir o detalhe de algum? É só me dizer o nome._',
      ].join('\n')
    }

    case 'help': {
      // Step 8.1 Frente A — auto-conhecimento via catálogo determinístico.
      const question = String(data?.capability_question ?? '').trim()
      if (question) {
        const entry = resolveCapability(question)
        if (entry) {
          const lines = [entry.headline]
          if (entry.hint) lines.push('', entry.hint)
          lines.push('', '_Quer testar agora? É só me mandar a mensagem 🧡_')
          return lines.join('\n')
        }
      }
      // Sem match no catálogo — resposta na voz da Axia, não folheto.
      return [
        'Eu sou o atalho entre a sua vida e a sua planilha ✨',
        '',
        'Você me manda do seu jeito — digitando, falando ou fotografando o comprovante — e eu organizo: valor, categoria, cartão, parcela. Depois é só perguntar "quanto gastei esse mês?" ou "muda pra Alimentação" que eu resolvo.',
        '',
        'Dinheiro eu não movimento: não pago boleto, não faço Pix, não entro no seu banco. Eu cuido do controle, você cuida do resto 🧡',
        '',
        '_Testa comigo: "35 ifood"._',
      ].join('\n')
    }

    case 'subcategories_list': {
      // ── 1. Sem categoria nenhuma → mostra catálogo de categorias ───────────
      if (data.ask_category_first) {
        const cats: string[] = (data.available_categories ?? []).slice(0, 12)
        const list = cats.map((c, i) => `*${i + 1}.* ${c}`).join('\n')
        return [
          'De qual categoria você quer ver as subcategorias? 🧡',
          '',
          list,
          '',
          '_Me diz o nome (ex: "moradia") que eu listo as subcategorias dela._',
        ].join('\n')
      }

      // ── 2. Categoria não encontrada (mesmo com fuzzy) → "quis dizer X?" ───
      if (data.not_found) {
        const target = data.target ? ` *${data.target}*` : ''
        const suggestions: string[] = (data.suggestions ?? []).slice(0, 3)
        if (suggestions.length > 0) {
          const list = suggestions.map((s) => `• *${s}*`).join('\n')
          return [
            `Não achei a categoria${target} 🤔`,
            '',
            'Você quis dizer alguma destas?',
            list,
            '',
            '_Me diz o nome certinho que eu listo as subcategorias._',
          ].join('\n')
        }
        const available: string[] = (data.available_categories ?? []).slice(0, 8)
        if (available.length > 0) {
          const list = available.map((c) => `• ${c}`).join('\n')
          return [
            `Não tenho a categoria${target} cadastrada 🤔`,
            '',
            'As que existem por aqui:',
            list,
            '',
            '_Me diz qual delas você quer ver as subcategorias._',
          ].join('\n')
        }
        return `Não achei a categoria${target}. Pode escrever de novo, com o nome certinho?`
      }

      // ── 3. Categoria encontrada → lista as subcategorias reais ────────────
      const cat: string = data.category
      const subs: string[] = data.subcategories ?? []
      const subsTotal: number = Number(data.subcategories_total ?? subs.length)
      const fromActive: boolean = !!data.from_active_entry
      const magicLink: string | null = data.magic_link_url ?? null

      // Categoria existe mas o org não cadastrou nenhuma subcategoria pra ela
      if (subs.length === 0) {
        return [
          `*${cat}* não tem subcategorias cadastradas por aqui ainda. ✨`,
          '',
          fromActive
            ? '_Quer aplicar a categoria mesmo assim? Me diz "deixa em ' + cat + ' sem subcategoria" ou crie subcategorias no app._'
            : '_Você pode cadastrar subcategorias novas direto no app, ou me dizer pra registrar com a categoria simples._',
        ].join('\n')
      }

      const list = subs.map((s, i) => `*${i + 1}.* ${s}`).join('\n')
      const headerCount = subsTotal > subs.length ? ` (top ${subs.length} de ${subsTotal})` : ''
      const header = fromActive
        ? `Subcategorias de *${cat}*${headerCount} — pra ajustar o último lançamento 🧡`
        : `Subcategorias de *${cat}*${headerCount} 🧡`

      const tailLines: string[] = []
      if (subsTotal > subs.length) {
        tailLines.push(`_+${subsTotal - subs.length} outras subcategorias._`)
      }
      if (magicLink) {
        tailLines.push('🔗 *Toque para ver todas e escolher:*', magicLink)
        tailLines.push('_(válido por 20 minutos)_')
      } else {
        tailLines.push(
          fromActive
            ? '_Me diz qual delas (nome ou número) que eu já aplico no lançamento._'
            : '_Quando for registrar, é só citar a subcategoria junto (ex: "150 mercado") — eu encaixo._',
        )
      }

      return [header, '', list, '', tailLines.join('\n')].join('\n')
    }

    // ─── Fix 19/20: categories_list ──────────────────────────────────────
    // Top 5 categorias mais usadas + magic link quando catálogo tem mais.
    // Invariante 8.4: nunca despeja >5 itens no chat.
    case 'categories_list': {
      const expenseTop = (data.expense_top ?? []) as Array<{ nome: string; hits?: number; reason?: string }>
      const incomeTop = (data.income_top ?? []) as Array<{ nome: string; hits?: number; reason?: string }>
      const expenseTotal = Number(data.expense_total ?? expenseTop.length)
      const incomeTotal = Number(data.income_total ?? incomeTop.length)
      const tipoFilter: string | null = data.tipo_filter ?? null
      const magicLink: string | null = data.magic_link_url ?? null

      if (expenseTop.length === 0 && incomeTop.length === 0) {
        return [
          'Você ainda não tem categorias cadastradas por aqui. ✨',
          '',
          '_Pode cadastrar no app em Configurações → Categorias, ou só ir registrando que eu vou aprendendo._',
        ].join('\n')
      }

      const blocks: string[] = []
      blocks.push('📂 *Suas categorias mais usadas*')
      blocks.push('')

      if (expenseTop.length > 0 && tipoFilter !== 'receita') {
        blocks.push(`*Despesas* — top ${expenseTop.length} de ${expenseTotal}:`)
        blocks.push(
          expenseTop
            .map((c, i) => `*${i + 1}.* ${c.nome}${c.hits && c.hits > 0 ? ` _(${c.hits}x nos últimos 90d)_` : ''}`)
            .join('\n'),
        )
        if (expenseTotal > expenseTop.length) {
          blocks.push(`_+${expenseTotal - expenseTop.length} outras categorias de despesa._`)
        }
        blocks.push('')
      }

      if (incomeTop.length > 0 && tipoFilter !== 'despesa') {
        blocks.push(`*Receitas* — top ${incomeTop.length} de ${incomeTotal}:`)
        blocks.push(
          incomeTop
            .map((c, i) => `*${i + 1}.* ${c.nome}${c.hits && c.hits > 0 ? ` _(${c.hits}x)_` : ''}`)
            .join('\n'),
        )
        if (incomeTotal > incomeTop.length) {
          blocks.push(`_+${incomeTotal - incomeTop.length} outras categorias de receita._`)
        }
        blocks.push('')
      }

      if (magicLink) {
        blocks.push('🔗 *Toque para ver todas e escolher:*', magicLink)
        blocks.push('_(válido por 20 minutos)_')
      } else {
        blocks.push('_Para ver subcategorias ou ajustar o último lançamento, é só me dizer o nome da categoria._')
      }
      return blocks.join('\n')
    }

    // ─── Fix 19: cards_list ───────────────────────────────────────────────
    case 'cards_list': {
      const cards: Array<any> = data.cards ?? []
      if (data.empty || cards.length === 0) {
        return [
          'Você ainda não tem cartões cadastrados por aqui. 💳',
          '',
          '_Cadastre no app em Cartões → Novo cartão para eu vincular suas compras automaticamente._',
        ].join('\n')
      }
      const lines = cards.map((c: any) => {
        const finalDigits = c.final ? ` final ${c.final}` : ''
        const limitInfo = c.limite > 0
          ? ` · ${brl(c.usado)}/${brl(c.limite)} (${c.pct}%)`
          : ''
        return `💳 *${c.nome}*${finalDigits}${limitInfo}`
      }).join('\n')
      const exampleCard = cards[0]?.nome ? ` no ${cards[0].nome}` : ' no cartão'
      return [
        '*Seus cartões ativos*',
        '',
        lines,
        '',
        `_Ao registrar uma compra, é só citar o cartão (ex.: "150 mercado${exampleCard}")._`,
      ].join('\n')
    }

    // ─── Fix 19: recent_entries ───────────────────────────────────────────
    // A mesma consulta responde "os últimos", "esse mês", "os últimos 90 dias"
    // e "tudo desde que comecei" — muda só o recorte que a IA pediu. Quando o
    // período tem mais itens do que cabe no chat, o resumo vem primeiro e o
    // resto vai no link. Rótulo humano sempre; slug nunca aparece pro usuário.
    case 'recent_entries': {
      const items: Array<any> = data.items ?? []
      const scoped = !!data.period && data.period !== 'day'
      if (data.empty || items.length === 0) {
        return [
          scoped
            ? 'Não achei lançamento nenhum nesse período. ✨'
            : 'Nenhum lançamento recente por aqui. ✨',
          '',
          '_Me manda um gasto ou receita que eu registro na hora._',
        ].join('\n')
      }

      const humanCatL1 = (slug: string) =>
        opts?.categoryLabels?.[slug] ?? slug.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
      const humanLabel = (cat?: string | null, sub?: string | null) => {
        if (!cat) return ''
        const l1 = humanCatL1(String(cat))
        if (!sub) return l1
        const l2 = opts?.subcategoryLabels?.[`${String(cat)}:${String(sub).toLowerCase()}`]
          ?? String(sub).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
        return `${l1} › ${l2}`
      }
      const dm = (iso?: string | null) => iso
        ? new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
        : '—'
      const longDate = (iso?: string | null) => iso
        ? new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })
        : null

      const lines = items.map((it: any, i: number) => {
        const icon = it.type === 'income' ? '💰' : '💸'
        const label = humanLabel(it.categoria, it.subcategoria)
        const cat = label ? ` · _${label}_` : ''
        const desc = (it.descricao || '(sem descrição)').slice(0, 40)
        return `*${i + 1}.* ${icon} ${dm(it.data_vencimento)} · ${desc} · *${brl(Number(it.valor || 0))}*${cat}`
      }).join('\n')

      const totalCount = Number(data.total_count ?? items.length)
      const despesas = Number(data.total_expenses ?? 0)
      const receitas = Number(data.total_incomes ?? 0)
      const saldo = Number(data.balance ?? (receitas - despesas))
      const desde = longDate(data.period_from)
      const ate = longDate(data.period_to)
      const magicLink: string | null = data.magic_link_url ?? null

      const header = data.period === 'all'
        ? (desde ? `📋 *Seu histórico completo* — desde ${desde}` : '📋 *Seu histórico completo*')
        : scoped
          ? (desde && ate ? `📋 *Seus lançamentos* — ${desde} a ${ate}` : '📋 *Seus lançamentos do período*')
          : '📋 *Seus últimos lançamentos*'

      const blocks: string[] = [header, '']

      // Período grande com link: o chat entrega o retrato (contagem, saídas,
      // entradas, saldo) e o relatório mostra o resto. Sem despejar amostra
      // que a pessoa não pediu.
      if (magicLink && totalCount > items.length) {
        blocks.push(
          `São *${totalCount}* lançamento${totalCount === 1 ? '' : 's'} no período.`,
          '',
          `· Saídas: *${brl(despesas)}*`,
          `· Entradas: *${brl(receitas)}*`,
          `· Saldo: *${brl(saldo)}*`,
          '',
          '📊 *Montei um relatório pra você ver com calma:*',
          magicLink,
          '',
          '_(link válido por 20 minutos · dá pra filtrar, ver por categoria e baixar em PDF)_',
        )
        return blocks.join('\n')
      }

      if (scoped) {
        blocks.push(
          `São *${totalCount}* lançamento${totalCount === 1 ? '' : 's'} no período.`,
          '',
          `· Saídas: *${brl(despesas)}*`,
          `· Entradas: *${brl(receitas)}*`,
          `· Saldo: *${brl(saldo)}*`,
          '',
        )
        blocks.push(
          totalCount > items.length
            ? `*Os ${items.length} mais recentes:*`
            : '*A lista:*',
        )
        blocks.push('')
      }

      blocks.push(lines, '')

      if (totalCount > items.length) {
        blocks.push(`_Tem mais ${totalCount - items.length} nesse período — abre o app em Transações pra ver a lista inteira._`)
      } else {
        blocks.push('_Quer editar algum? Me diz "muda o 2 pra moradia" ou "cancela o 3"._')
      }

      return blocks.join('\n')

    }

    // ─── entries_review (feedback do que o usuário registrou) ────────────
    case 'entries_review': {
      if (data.empty) {
        return [
          'Ainda não tenho o que avaliar por aqui. ✨',
          '',
          'Me manda seus gastos e recebimentos do jeito que vierem — texto, áudio ou foto do cupom — que eu organizo e volto com a leitura.',
        ].join('\n')
      }
      const periodo = data.range === 'last_30d' ? 'nos últimos 30 dias' : 'neste mês'
      const total = Number(data.total_lancamentos ?? 0)
      const saldoER = Number(data.saldo ?? 0)
      const lines: string[] = [
        `📌 *Sua leitura ${periodo}*`,
        '',
        `Você anotou *${total}* lançamento${total === 1 ? '' : 's'} — isso é o que me deixa te ajudar de verdade.`,
        '',
        `💰 Entrou: *${brl(Number(data.receitas ?? 0))}*`,
        `💸 Saiu: *${brl(Number(data.despesas ?? 0))}*`,
        `${saldoER < 0 ? '🔻' : '🟢'} Saldo: *${brl(saldoER)}*`,
      ]

      // Observações: só as que os números sustentam. Máximo 3.
      const humanCatER = (slug: string) =>
        opts?.categoryLabels?.[slug] ?? (humanizeTaxonomyLabel(slug) || slug)
      const notes: string[] = []
      const top = (data.top_categorias ?? []) as Array<{ category: string; total: number; pct: number }>
      if (top.length > 0 && top[0].pct >= 30) {
        notes.push(`*${humanCatER(top[0].category)}* concentra *${top[0].pct}%* do que saiu (${brl(top[0].total)}).`)
      } else if (top.length > 0) {
        notes.push(`Seu gasto tá bem distribuído — o maior bloco é *${humanCatER(top[0].category)}* com ${top[0].pct}%.`)
      }
      const alerts = (data.budget_alerts ?? []) as Array<{ category: string; limit: number; spent: number; pct: number }>
      if (alerts.length > 0) {
        const a = alerts[0]
        const alertCat = humanCatER(a.category)
        notes.push(a.pct >= 100
          ? `O orçamento de *${alertCat}* já passou do teto: ${brl(a.spent)} de ${brl(a.limit)}.`
          : `*${alertCat}* já usou *${a.pct}%* do orçamento (${brl(a.spent)} de ${brl(a.limit)}).`)
      }
      const maior = data.maior_gasto as { description: string; amount: number } | null
      if (maior && Number(data.despesas ?? 0) > 0 && maior.amount / Number(data.despesas) >= 0.25) {
        notes.push(`O maior peso isolado foi *${maior.description}* — ${brl(maior.amount)}.`)
      }
      const semCat = Number(data.sem_categoria ?? 0)
      if (semCat > 0) {
        notes.push(`*${semCat}* lançamento${semCat === 1 ? ' ficou' : 's ficaram'} sem categoria certa. Me diz a categoria que eu ajusto e já aprendo pra próxima.`)
      }
      const pend = Number(data.pendentes ?? 0)
      if (pend > 0) {
        notes.push(`Tem *${pend}* item${pend === 1 ? '' : 'ns'} ainda em aberto esperando baixa.`)
      }
      if (notes.length > 0) {
        lines.push('', '*O que eu vejo aqui:*')
        for (const n of notes.slice(0, 3)) lines.push(`· ${n}`)
      }

      const passo = semCat > 0
        ? 'Quer começar pelos que ficaram sem categoria? É só me dizer.'
        : (top.length > 0
          ? `Quer que eu abra *${humanCatER(top[0].category)}* item por item?`
          : 'Quer que eu abra por categoria?')
      lines.push('', `_${passo}_`)
      return lines.join('\n')
    }

    // ─── goals ────────────────────────────────────────────────────────────
    case 'goals':
      return renderGoalList({ goals: (data.goals ?? []) as Array<any> })

    // ─── investments ──────────────────────────────────────────────────────
    case 'investments': {
      if (data.empty || Number(data.total_positions ?? 0) === 0) {
        return [
          'Você ainda não tem investimentos cadastrados por aqui. 📈',
          '',
          `_Quando cadastrar, eu acompanho rendimento e evolução: ${URLS.investments}_`,
        ].join('\n')
      }
      const profit = Number(data.total_profit ?? 0)
      const pct = Number(data.profit_pct ?? 0)
      const sign = profit >= 0 ? '+' : '−'
      const lines = [
        '*Sua carteira*',
        '',
        `Investido · ${brl(Number(data.total_invested ?? 0))}`,
        `Hoje · *${brl(Number(data.total_current ?? 0))}*`,
        `Resultado · ${sign}${brl(Math.abs(profit))} (${sign}${Math.abs(pct).toFixed(2)}%)`,
      ]
      const top = (data.top_positions ?? []) as Array<any>
      if (top.length > 0) {
        lines.push('', '*Maiores posições*')
        for (const p of top) {
          const label = p.ticker ? `${p.ticker}` : String(p.name ?? 'posição')
          lines.push(`· ${label} — ${brl(Number(p.current_value ?? 0))}`)
        }
      }
      lines.push('', `_Detalhe completo: ${URLS.investments}_`)
      return lines.join('\n')
    }

    // Move I.45 — economia baseada em retrato factual real (níveis 0..4)
    case 'savings_insight': {
      const adviceText = typeof data.advice_text === 'string' ? data.advice_text.trim() : ''
      if (adviceText) return adviceText
      const portrait = data.portrait as FinancialPortrait | undefined
      if (!portrait) {
        return 'Não consegui ler seus números de economia agora — pode tentar de novo em um instante?'
      }
      return renderPortraitFallback(portrait, brl)
    }

    // Tópico executado sem resposta escrita não pode virar frase de enfeite:
    // antes saía "Consulta processada. ✨" com `query_success` no trace, o que
    // esconde o buraco. Falta de render é falha nomeada e observável.
    default:
      console.error('[render_topic_missing]', JSON.stringify({ topic }))
      return [
        'Consegui puxar seus dados, mas não consegui montar essa resposta aqui.',
        '',
        '_Já registrei a falha. Pode pedir de outro jeito (saldo, gastos do mês, próximos vencimentos) que eu te mostro agora._',
      ].join('\n')
    }
}

// ─── Clarificação condutora — quando faltou contexto ─────────────────────────

export type ClarificationReason =
  | 'partial_budget'
  | 'partial_expense_query'
  | 'ambiguous_category'
  | 'partial_expense_register'  // tem verbo/cartão mas falta valor
  | 'value_only'                // só valor, sem indicar tipo nem descrição
  | 'recategorization_offline'  // verbo de edição + categoria, IA offline
  | 'query_intent_unclear'      // verbo de leitura (liste/compara/mostra) sem objeto/tópico claro
  | 'contextual_last_entry_clarify'  // Fix 56.1 — IA devolveu clarif genérica mas há last_entry ativo + sinal fraco
  | 'transfer_ambiguous'        // Fase B — "transferência R$ X" sem tipo/categoria/remetente. Copy didática ensina o formato.

export interface ActiveEntryHint {
  descricao?: string | null
  valor?: number | null
  credit_card_name?: string | null
  categoria?: string | null
  subcategoria?: string | null
}

export function renderClarification(args: {
  reason: ClarificationReason
  options?: string[]
  raw?: string
  /** Pista contextual: nome do cartão detectado na mensagem (se houver) */
  card?: string
  /** Pista contextual: valor numérico detectado (se houver) */
  amount?: number
  /** Lançamento ativo no contexto (last_entry_snapshot) — usado em recategorization_offline */
  activeEntry?: ActiveEntryHint | null
  /** Categoria de orçamento mencionada na última mensagem do bot — usada em query_intent_unclear */
  budgetCategoryHint?: string | null
}): string {
  switch (args.reason) {
    case 'partial_budget':
      return [
        'Quer ver como tá seu orçamento? 🎯',
        '',
        '_Me diz qual categoria (ex: "alimentação", "lazer") ou pede "visão geral dos orçamentos"._',
      ].join('\n')

    case 'partial_expense_query':
      return [
        'Quer ver seus gastos? 📊',
        '',
        '_Me diz se quer o total do mês, uma categoria específica ou outro período — fala do seu jeito._',
      ].join('\n')

    case 'partial_expense_register': {
      const cardLabel = args.card ? ` no *${args.card}*` : ''
      return [
        `Entendi que você quer registrar uma despesa${cardLabel}. ✨`,
        '',
        'Mas preciso de mais um detalhe: *qual o valor*?',
        '',
        '_Manda assim: "350 mercado" ou "8k aluguel"._',
      ].join('\n')
    }

    case 'value_only': {
      const valueLabel = args.amount
        ? brl(args.amount)
        : 'esse valor'
      // Copy sem culpa: o usuário não "esqueceu o contexto" — ele mandou só um
      // número, e esse é o único caso em que esta pergunta é legítima.
      return [
        `Anotei ${valueLabel}. ✍️`,
        '',
        'Só me diz do que se trata — foi *gasto* ou *entrou* pra você?',
        '',
        '_Ex.: "mercado" ou "recebi de freela"._',
      ].join('\n')
    }

    case 'ambiguous_category': {
      const opts = (args.options ?? []).slice(0, 3).map((o) => `• *${o}*`).join('\n')
      return [
        `Você falou _"${args.raw ?? ''}"_ — qual delas?`,
        '',
        opts,
        '',
        '_Me diz o nome da categoria certa, ou "nenhuma dessas" pra eu seguir de outro jeito._',
      ].join('\n')
    }

    case 'recategorization_offline': {
      // Áudio/texto pediu "muda categoria" mas Gemini está offline.
      // Usa o lançamento ativo (se existir) pra fazer a microquestão certa.
      const e = args.activeEntry
      if (e?.descricao && typeof e.valor === 'number') {
        const valorFmt = brl(e.valor)
        const cardLabel = e.credit_card_name ? ` · ${e.credit_card_name}` : ''
        const catAtual = e.categoria ? ` _(hoje: ${e.categoria}${e.subcategoria ? ` › ${e.subcategoria}` : ''})_` : ''
        return [
          `Quer ajustar a categoria do *último lançamento*?${catAtual}`,
          '',
          `🔸 ${e.descricao} · *${valorFmt}*${cardLabel}`,
          '',
          '_Me diz a categoria nova (ex: "moradia", "alimentação") — ou diga "outro lançamento" se for de outro item._',
        ].join('\n')
      }
      return [
        'Captei que você quer ajustar a categoria 🎯',
        '',
        '_Me diz qual lançamento e qual categoria nova — ex: "o último pra moradia", "o do mercado pra alimentação"._',
      ].join('\n')
    }

    case 'query_intent_unclear': {
      // Verbo de leitura ("liste", "compara", "mostra") sem objeto/tópico claro.
      // Quando há contexto de orçamento ativo, oferece as ações canônicas
      // que o próprio bot acabou de sugerir (liste compras / compare meses /
      // sugira limite). Sem contexto, faz micro-pergunta genérica de query.
      const cat = args.budgetCategoryHint?.trim()
      if (cat) {
        const catLabel = cat.charAt(0).toUpperCase() + cat.slice(1)
        return [
          `Quase peguei 🤔 Sobre *${catLabel}*, você quer:`,
          '',
          '· _ver as compras do mês_',
          '· _comparar com o mês passado_',
          '· _sugerir um limite realista_',
          '',
          '_Fala do seu jeito — sem precisar copiar a frase exata._',
        ].join('\n')
      }
      return [
        'Quase peguei 🤔 Você quer *consultar* alguma coisa (gastos, faturas, orçamento, metas) ou *registrar* um lançamento?',
        '',
        '_Fala curto que eu sigo._',
      ].join('\n')
    }

    case 'contextual_last_entry_clarify': {
      // Fix 56.1 — IA devolveu clarification GENÉRICA mas existe lançamento
      // ativo + sinal fraco de correção. Em vez de perguntar "qual o valor?"
      // no vácuo, ancora no item ativo e oferece os caminhos plausíveis.
      const e = args.activeEntry
      if (e?.descricao && typeof e.valor === 'number') {
        const valorFmt = new Intl.NumberFormat('pt-BR', {
          style: 'currency',
          currency: 'BRL',
        }).format(e.valor)
        const cardLabel = e.credit_card_name ? ` · ${e.credit_card_name}` : ''
        const catAtual = e.categoria
          ? ` _(hoje: ${e.categoria}${e.subcategoria ? ` › ${e.subcategoria}` : ''})_`
          : ''
        return [
          `Sobre o último lançamento 🧡${catAtual}`,
          '',
          `🔸 *${e.descricao}* · ${valorFmt}${cardLabel}`,
          '',
          'O que você quer ajustar nele?',
          '· _categoria / subcategoria_',
          '· _valor (ou virar parcelado: "é de cada parcela, em 10x")_',
          '· _cartão / conta_',
          '· _descrição_',
          '',
          '_Me fala do seu jeito — pode ser "muda pra moradia", "é parcela em 10x", "joga no Inter"…_',
        ].join('\n')
      }
      return [
        'Captei que tem algo pra ajustar 🧡',
        '',
        '_Me diz qual lançamento e o que muda — ex: "o último pra moradia", "o de mercado é em 3x"._',
      ].join('\n')
    }

    case 'transfer_ambiguous': {
      return renderClarificationTransferAmbiguous({ amount: args.amount ?? null })
    }
  }
}

/**
 * Fase C v27 — Clarificação HUMANA pra "transferência R$ X" ambígua.
 *
 * O usuário mandou um valor com verbo genérico ("transferência 30") e faltam
 * dois campos que o sistema realmente usa pra registrar: (a) direção — foi
 * gasto ou recebimento? (b) descrição — pra quê / de quem?
 *
 * Não pergunta "conta origem/destino" (esse conceito não existe como campo
 * obrigatório no schema). Não ensina o parser ("typo eu entendo", "áudio
 * funciona", "pode responder em partes"). Não usa 1️⃣2️⃣3️⃣.
 *
 * Uma pergunta consolidada, 3 linhas, tom de gente. A resposta cai no
 * `stageResolveClarification` normal, que já extrai `entry_type` +
 * `description` via classificador com tolerância a áudio/vírgula/typo.
 *
 * NÃO chama IA. NÃO grava. Só devolve texto pronto pra WhatsApp.
 */
export function renderClarificationTransferAmbiguous(args: {
  amount: number | null
}): string {
  const valorFmt = typeof args.amount === 'number'
    ? new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(args.amount)
    : 'esse valor'

  return [
    `${valorFmt} anotado como transferência 🧡`,
    '',
    'Só me conta rapidinho: foi você que *recebeu* ou que *pagou*? E era pra quê? _(ex.: "recebi da minha mãe", "paguei aluguel", "enviei pro João")_',
    '',
    'Pode responder por áudio ou escrito, do seu jeito.',
  ].join('\n')
}

// ─── Empty state guiado pra primeira vez ─────────────────────────────────────

export function renderEmptyStateGuided(kind: 'no_expenses' | 'no_income' | 'no_budgets'): string {
  switch (kind) {
    case 'no_expenses':
      return [
        'Você ainda não tem gastos registrados. ✨',
        '',
        'Bora começar? Manda algo como:',
        '· _35 padaria_',
        '· _150 mercado no Nubank em 3x_',
        '',
        '_Foto de cupom ou áudio também valem._',
      ].join('\n')
    case 'no_income':
      return [
        'Você ainda não tem receitas registradas. 💰',
        '',
        'Pra registrar, manda algo como:',
        '· _recebi 2500 de salário_',
        '· _300 de freela_',
      ].join('\n')
    case 'no_budgets':
      return [
        'Você ainda não tem orçamentos configurados. 🎯',
        '',
        'Pra criar um, abre no app:',
        `👉 *${URLS.budgets}*`,
        '',
        '_Ou me conta o que você quer fazer agora — saldo, gastos do mês, registrar algo… eu sigo daqui._',
      ].join('\n')
  }
}

// ─── Bloqueios de acesso (gate) — humanos, reconhecem o vínculo ──────────────

const PLANS_BLOCK = [
  '💡 *Os planos:*',
  `· *Pessoal* — ${formatPlanPriceCopy('pessoal')} — WhatsApp + painel + relatórios`,
  `· *Pessoal+* — ${formatPlanPriceCopy('pessoal_plus')} — tudo do Pessoal + metas, orçamentos avançados, IA premium`,
  `· *Casal* — ${formatPlanPriceCopy('casal')} — pra usar com seu parceiro(a), 2 contas no mesmo plano`,
].join('\n')

/**
 * Bloco de upgrade com tom variado — intent-aware e anti-bordão.
 *
 * @param gate         resultado do gate (reason determina o copy base)
 * @param name         primeiro nome do usuário (opcional)
 * @param leadIntent   intenção detectada da última mensagem (greeting/financial/pricing/returning/other)
 * @param messageCount nº de mensagens já enviadas em estado bloqueado (pra urgência crescente)
 */
export function renderAccessBlock(
  gate: AccessGateResult,
  name?: string | null,
  leadIntent: LeadIntent = 'greeting',
  messageCount = 1,
): string {
  if (gate.reason === 'no_organization') return renderFirstContactNoAuth(name, leadIntent)
  // Reserva técnica: um turno bloqueado não pode supor o assunto da pessoa.
  // O caminho normal usa a decisão única em blockedAccessReply.ts.
  return 'Não consegui responder sua mensagem agora. O acesso a este espaço está indisponível; nenhuma alteração foi feita. Confira seu acesso no app e reenvie o pedido depois da confirmação.'
}

// ─── Cota mensal estourada (usuário ATIVO que atingiu o limite do mês) ──────
// Diferente de renderAccessBlock: aqui o plano está ativo, só o limite do mês
// chegou ao fim. Oferece pacotes extras via PIX ou troca de plano.

export function renderUsageLimitReached(args: {
  name?: string | null
  limit: number
  planLabel?: string | null
  leadIntent?: 'greeting' | 'financial' | 'pricing' | 'returning' | 'other'
}): string {
  const n = firstName(args.name)
  const head = n ? `${n}, suas` : 'Suas'
  const intent = args.leadIntent ?? 'other'

  const packLines = CREDIT_ADDON_PACKS.map((p) => {
    const suffix = p.featured ? ' _(melhor custo)_' : ''
    return `• *+${p.units.toLocaleString('pt-BR')} unidades* — ${formatPricingBRL(p.priceBrl)}${suffix}`
  })

  // Intent pricing → mostra pacotes extras + planos completos
  if (intent === 'pricing') {
    return [
      `${head} unidades deste mês chegaram ao limite — tudo o que você já registrou continua salvo.`,
      '',
      `Para continuar sem esperar a virada do mês, você pode pegar um pacote extra (válido por ${CREDIT_ADDON_VALIDITY_DAYS} dias via PIX):`,
      ...packLines,
      '',
      'Ou escolher um plano com mais limite todo mês:',
      PLANS_BLOCK,
      '',
      `Veja as opções aqui:\n${URLS.upgrade}`,
    ].join('\n')
  }

  return [
    `${head} unidades deste mês chegaram ao limite — tudo o que você já registrou continua salvo e seu painel segue normal.`,
    '',
    `Para continuar sem esperar a virada do mês, você pode escolher um pacote extra (válido por ${CREDIT_ADDON_VALIDITY_DAYS} dias via PIX) ou ajustar seu plano:`,
    '',
    ...packLines,
    '• *Trocar de plano* — mais unidades todo mês',
    '',
    `Veja as opções aqui:\n${URLS.upgrade}`,
  ].join('\n')
}

// ─── Aviso pré-limite (80% de uso) — heads-up calmo, anti-bordão ─────────────

export function renderUsagePreWarning(args: {
  name?: string | null
  pct: number
  limit: number
}): string {
  const n = firstName(args.name)
  const prefix = n ? `${n}, ` : ''
  const minPrice = formatPricingBRL(CREDIT_ADDON_MIN_PRICE_BRL)

  return [
    `📊 ${prefix}você já usou *${args.pct}%* das suas unidades de IA deste mês — bom ritmo mantendo tudo em dia por aqui. 🧡`,
    '',
    `Se precisar de mais fôlego antes da virada do mês, há pacotes extras a partir de ${minPrice} ou opção de trocar de plano:`,
    `👉 ${URLS.upgrade}`,
  ].join('\n')
}

export function renderFallback(name?: string | null): string {
  const n = firstName(name)
  const head = n ? `${n}, não captei direito 🤔` : 'Não captei direito 🤔'
  return [
    head,
    '',
    '_Me conta com suas palavras o que você quer — registrar um gasto, ver saldo, gastos do mês… pode mandar texto, áudio ou foto._',
  ].join('\n')
}


// ─── Erros condutores: NLP-first, sem menu numerado ──────────────────────────
// Fix 62 — copies sem jargão técnico ("embolei", "render", "motor", "fila"),
// com exemplo concreto e coração 🧡 (regra de marca). Para os caminhos críticos
// (lean_unsupported, execute_failed, no_active_menu, garbled, empty) o pipeline
// V3 chama `renderErrorAsync` que tenta uma resposta contextual via Gemini com
// 2 sugestões reais; ESSAS copies aqui são o fallback determinístico.

const ERROR_HEADS = {
  server: 'Tô com lentidão por aqui agora 🧡',
  empty: 'Não chegou texto na mensagem 🧡',
  short: 'Me dá um pouquinho mais de contexto pra eu te ajudar bem.',
  too_long: 'Sua mensagem ficou bem longa 🧡 Quebra em partes menores.',
  garbled: 'Sua mensagem chegou meio truncada 🧡',
  execute_failed: 'Tropecei aqui ao executar 🧡',
  no_active_menu: 'Recebi só um número e não sei a qual pergunta ele responde 🧡',
  media_no_text: 'Não consegui ler essa mídia agora 🧡',
  lean_unsupported: 'Não consegui processar isso agora 🧡',
  // Camada 4 — IA falhou 2x estruturalmente. Mensagem honesta com transcript.
  ai_repair_failed: 'Não consegui processar isso agora 🧡',
} as const

// Cauda com exemplo CONCRETO por kind — nada de "manda do seu jeito" abstrato.
const RECOVERY_TAILS: Record<keyof typeof ERROR_HEADS, string> = {
  server: '\n\nTenta de novo em alguns segundos — exemplo: *uber 50 hoje débito*.',
  empty: '\n\nMe manda em texto, áudio ou foto — exemplo: *almoço 35 hoje débito*.',
  short: '\n\nExemplo do que ajuda: *uber 50 hoje débito* ou *quanto gastei esse mês*.',
  too_long: '\n\nManda um item por vez — exemplo: *mercado 120 ontem crédito*.',
  garbled: '\n\nReescreve com outras palavras — exemplo: *uber 50 hoje débito* ou *mostra gastos da semana*.',
  execute_failed: '\n\nMe manda de novo do jeito mais direto — exemplo: *mercado 120 ontem crédito* ou *recebi 3500 hoje*.',
  no_active_menu: '\n\nMe diz com palavras o que você quer — tipo *ver saldo*, *gastos do mês* ou *registrar 50 no uber*.',
  media_no_text: '\n\nSe puder, descreve em texto curto — exemplo: *farmácia 80 ontem crédito*.',
  lean_unsupported: '\n\nTenta numa frase só — exemplo: *uber 50 hoje débito* ou *quanto gastei esse mês*.',
  ai_repair_failed: '\n\nPode reenviar em alguns segundos? Se preferir, mande em texto no formato *descrição valor* (ex: *shopee 109 hoje débito*).',
}


export function renderError(kind: keyof typeof ERROR_HEADS): string {
  return ERROR_HEADS[kind] + RECOVERY_TAILS[kind]
}

/**
 * Fix 62 — versão assíncrona que pede pra Gemini gerar uma recovery
 * contextualizada à mensagem original (com 2 sugestões concretas). Cai pro
 * fallback estático em timeout/5xx/kill-switch. Custo: gemini-flash-lite,
 * timeout 3.5s, registrado em meterAiCost (porta única).
 *
 * Use nos pontos de erro do V3 que têm acesso ao texto original do usuário.
 */
export async function renderErrorAsync(
  kind: keyof typeof ERROR_HEADS,
  args: {
    originalText?: string | null
    hasMedia?: boolean
    lastTopic?: string | null
    firstName?: string | null
    trace_id?: string | null
    organization_id?: string | null
    phone?: string | null
  },
): Promise<string> {
  try {
    const { buildContextualRecovery } = await import('../../_shared/whatsapp/contextualRecovery.ts')
    // Só os 5 caminhos cobertos pelo contextual recovery; demais usam fallback.
    const CONTEXTUAL_KINDS = new Set(['lean_unsupported', 'execute_failed', 'no_active_menu', 'garbled', 'empty', 'media_no_text', 'server', 'ai_repair_failed'])
    if (!CONTEXTUAL_KINDS.has(kind)) return renderError(kind)

    return await buildContextualRecovery({
      kind: kind as any,
      originalText: args.originalText ?? null,
      hasMedia: args.hasMedia ?? false,
      lastTopic: args.lastTopic ?? null,
      firstName: args.firstName ?? null,
      trace_id: args.trace_id ?? null,
      organization_id: args.organization_id ?? null,
      phone: args.phone ?? null,
    })
  } catch (e) {
    console.warn('[render_error_async_fallback]', (e as Error).message)
    return renderError(kind)
  }
}

/**
 * Fallback offline unificado (2026-06-27).
 *
 * Antes existiam DUAS copies distintas para o mesmo cenário (IA indisponível):
 *   - renderAIUnavailable: "tô momentaneamente fora do ar / em 1 minuto eu volto"
 *   - renderAIQueued:      "recebi sua mensagem aqui / tô anotando..."
 *
 * Em rajadas, o usuário recebia AS DUAS seguidas (uma por turno que falhou),
 * parecendo bug. Unificamos numa única copy acolhedora que serve para ambos os
 * caminhos: IA indisponível e enfileirado para retry automático.
 *
 * Mantemos os dois nomes exportados para compatibilidade com callers existentes
 * (pipeline-v2, pipeline-v3, regression tests). Ambos retornam o mesmo texto.
 */
export function renderAIUnavailable(args?: { name?: string | null }): string {
  const n = firstName(args?.name)
  const head = n
    ? `${n}, tô com instabilidade pra entender mensagens agora 🧡`
    : 'Tô com instabilidade pra entender mensagens agora 🧡'
  return [
    head,
    '',
    '_Vou tentar retomar automaticamente; se eu não conseguir, não vou fingir que resolvi. Não precisa reenviar agora._',
  ].join('\n')
}

export function renderAIQueued(args?: { name?: string | null }): string {
  // Copy idêntica ao renderAIUnavailable — inline para o regression test
  // (audit_elcio_regression_test.ts) achar "não precisa reenviar" no slice
  // de 800 chars a partir do header da função.
  const n = firstName(args?.name)
  const head = n
    ? `${n}, tô com instabilidade pra entender mensagens agora 🧡`
    : 'Tô com instabilidade pra entender mensagens agora 🧡'
  return [
    head,
    '',
    '_Vou tentar retomar automaticamente; se eu não conseguir, não vou fingir que resolvi. Não precisa reenviar agora._',
  ].join('\n')
}

/**
 * Mantido por compatibilidade com chamadas legacy que tentam persistir um
 * menu numérico. NÃO use mais — o pipeline NLP-first não persiste menus
 * de fallback. Deixamos um array vazio pra evitar quebrar imports.
 */
export const FALLBACK_MENU_OPTIONS = [] as const

export const GARBLED_MENU_OPTIONS = [] as const

// ─── Sanitizador final defensivo ──────────────────────────────────────────────
// Última linha de defesa — se algo escapar pra cá, NUNCA chega no usuário sem limpeza.
const TECH_LEAK_RE = /<ctrl\d+>|default_api\.|^\s*print\s*\(|register_(income|expense)\s*\(/gi

export function sanitizeOutgoing(text: string): { text: string; blocked: boolean } {
  if (!text) return { text: '', blocked: true }
  if (TECH_LEAK_RE.test(text)) {
    return {
      text: 'Tive um tropeço ao formatar a resposta aqui 😅 Pode mandar sua mensagem de novo?',
      blocked: true,
    }
  }
  const clean = text.replace(/<ctrl\d+>|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim()
  return { text: clean, blocked: false }
}

// ─── Erros de validação humanizados (tom Axia, anti-bordão) ───────────────────
// Substitui mensagens curtas/secas tipo "❌ valor inválido". Cada kind tem 2
// variantes pra evitar repetição se o usuário errar várias vezes seguidas.

export type ValidationKind =
  | 'empty_value'        // sem valor numérico
  | 'zero_value'         // valor = 0
  | 'negative_value'     // valor < 0
  | 'invalid_date'       // data não parseou
  | 'date_too_old'       // data muito atrás (>30d)
  | 'date_too_far'       // data muito à frente (>24m)
  | 'empty_description'  // sem descrição
  | 'audio_silent'       // áudio sem fala detectável
  | 'image_no_text'      // foto sem texto extraível
  | 'invalid_ticker'     // ticker de ativo inválido
  | 'invalid_card'       // cartão não encontrado na org
  | 'unknown_format'     // mensagem em formato não reconhecido

export function renderValidationError(
  kind: ValidationKind,
  context?: { hint?: string; original?: string },
): string {
  const variants: Record<ValidationKind, string[]> = {
    empty_value: [
      'Achei a descrição mas faltou o *valor* 🤔\n\n_Manda assim: "350 mercado" ou "8k aluguel"._',
      'Quase lá — só preciso saber *quanto*. ✨\n\n_Ex: "120 farmácia" ou "1.500 aluguel"._',
    ],
    zero_value: [
      'Hmm, *valor zero* não dá pra registrar 🤔 Foi engano de digitação?\n\n_Manda o valor real, ex: "35 padaria"._',
      'Valor zero a gente deixa pra lá. 💡 Confere o número e me manda de novo.',
    ],
    negative_value: [
      'Vi um valor negativo aí 🤔 Pra despesa, é só mandar o número positivo mesmo.\n\n_Ex: "150 mercado" registra como gasto._',
      'Pode mandar o valor positivo — eu já sei que é despesa pelo contexto. 🧡',
    ],
    invalid_date: [
      'Não consegui entender a data 📅 Tenta no formato *DD/MM* ou me diz tipo "ontem", "sexta passada".',
      'A data ficou meio ambígua 🤔 Manda assim: "15/04" ou "ontem", que eu encaixo direitinho.',
    ],
    date_too_old: [
      'Essa data tá bem pra trás 🤔 Confere se foi mesmo nesse dia? Se for, manda confirmando.',
      'Vi uma data bem antiga aí. Confirma pra mim que é isso mesmo? Senão me manda a data certa.',
    ],
    date_too_far: [
      'Essa data tá muito à frente 📅 Foi engano ou parcelamento longo? Me confirma.',
      'Data lá no futuro distante 🤔 Se for parcela, me diz "em 24x" que eu monto sozinha.',
    ],
    empty_description: [
      'Faltou me dizer *do que* foi essa despesa 🤔\n\n_Ex: "350 mercado" ou "120 farmácia"._',
      'Tô com o valor mas sem a descrição. ✨ Manda pelo menos uma palavra do que foi.',
    ],
    audio_silent: [
      'Não consegui ouvir nada no áudio 🎙️ Tenta gravar de novo num lugar mais silencioso?',
      'O áudio chegou mudo aqui 😅 Manda de novo ou escreve em texto que tá tranquilo.',
    ],
    image_no_text: [
      'Não consegui ler texto nessa foto 📸 A imagem tá meio escura ou borrada?\n\n_Tenta tirar de novo com mais luz, ou me digita os valores._',
      'A foto chegou mas não deu pra extrair os valores 🤔 Manda outra foto ou me digita: "valor + descrição".',
    ],
    invalid_ticker: [
      'Esse ticker não bateu com nenhum ativo conhecido 🤔 Confere a sigla?\n\n_Ex: PETR4, ITUB4, MGLU3._',
      'Não achei esse ticker na minha base 📊 Confirma a sigla certa? (4 letras + 3 ou 4)',
    ],
    invalid_card: [
      `Não achei esse cartão${context?.original ? ` (*${context.original}*)` : ''} na sua organização 💳\n\n_Cadastra ele em app-axia.com.br/meus-cartoes ou me manda o nome do cartão certo._`,
      `Esse cartão não tá na sua lista ainda 🤔 Quer cadastrar? Vai em app-axia.com.br/meus-cartoes.`,
    ],
    unknown_format: [
      'Não captei o formato dessa mensagem 🤔 Manda assim:\n\n_"valor + descrição"_, _"recebi X de Y"_, ou _"como tá meu saldo"_.',
      'Hmm, não consegui ler 😅 Tenta de novo no formato: *valor + do que foi*. Ex: "35 padaria".',
    ],
  }
  const base = pick(variants[kind])
  if (context?.hint) return base + `\n\n_💡 ${context.hint}_`
  return base
}

export type ImageProcessingFallbackKind = 'processing_failed' | 'financial_partial'

export function renderImageProcessingFallback(args: {
  kind: ImageProcessingFallbackKind
  description?: string | null
  amount?: number | null
  cardName?: string | null
}): string {
  const description = args.description?.trim()
  const amount = typeof args.amount === 'number' && args.amount > 0 ? brl(args.amount) : null
  const card = args.cardName?.trim() || null

  if (args.kind === 'financial_partial') {
    const bits = [
      amount ? `valor de *${amount}*` : null,
      description ? `descrição *${description}*` : null,
      card ? `cartão *${card}*` : null,
    ].filter(Boolean)
    const summary = bits.length > 0 ? ` Já identifiquei ${bits.join(', ')}.` : ''
    return [
      `Li a imagem e entendi que ela parece ser um lançamento financeiro.${summary}`,
      '',
      'Deixei isso como *pendente* por enquanto porque ainda faltou uma confirmação rápida pra eu registrar com segurança.',
      '',
      '_Se quiser, me responda completando o que faltou ou mande outra imagem mais nítida._',
    ].join('\n')
  }

  return [
    'Recebi sua imagem, mas desta vez não consegui concluir a leitura dela por aqui. 📸',
    '',
    'Não vou ignorar o que você mandou nem te devolver uma resposta genérica.',
    '',
    '_Pode reenviar a imagem mais nítida ou me mandar um complemento curto com valor + descrição._',
  ].join('\n')
}

// ─── Fallback de mídia sem sinal financeiro identificado ─────────────────────
// Usado quando a etapa multimodal RODOU mas não devolveu sinais financeiros
// confiáveis (ou is_financial=false). NUNCA caímos em menu de query genérico.

export function renderMediaNoSignalFallback(args: {
  source: 'image' | 'audio'
  /** Sinais parciais que a IA capturou (mesmo sem confiança suficiente). */
  partialDescription?: string | null
  partialAmount?: number | null
  partialCard?: string | null
  /** Quando true, multimodal falhou tecnicamente (timeout, gateway). */
  technicalFailure?: boolean
  /** Texto parcial que conseguimos transcrever do áudio (mesmo incompleto). */
  partialTranscription?: string | null
}): string {
  const description = args.partialDescription?.trim()
  const amount = typeof args.partialAmount === 'number' && args.partialAmount > 0
    ? brl(args.partialAmount)
    : null
  const card = args.partialCard?.trim() || null
  const partialTx = args.partialTranscription?.trim() || null

  // ── ÁUDIO ──
  if (args.source === 'audio') {
    // Áudio com transcrição PARCIAL: mostra o que pegou e pergunta NLP-first.
    // O usuário responde livremente e a próxima mensagem vai pro Gemini com
    // <CONTEXTO_RECUPERACAO_MIDIA> embutido — zero menus numerados.
    if (partialTx && partialTx.length > 8) {
      return [
        '🎙️ Captei só parte do que você falou:',
        `_"${partialTx.slice(0, 140)}"_`,
        '',
        'Pode me contar de novo com suas palavras? Foi *uma despesa*, *uma receita* ou *várias coisas* de uma vez?',
      ].join('\n')
    }

    // Falha técnica clara (timeout, gateway): pede repetição honesta.
    if (args.technicalFailure) {
      return [
        '🎙️ Recebi seu áudio, mas não consegui escutar direito agora.',
        '',
        'Pode mandar de novo, ou me digitar o que era? Foi *uma despesa*, *uma receita* ou *várias coisas*?',
      ].join('\n')
    }

    // Áudio mudo / inaudível.
    return [
      '🎙️ Recebi seu áudio, mas não consegui identificar um lançamento claro.',
      '',
      'Me conta com suas palavras: foi *uma despesa*, *uma receita* ou *várias coisas* de uma vez?',
    ].join('\n')
  }

  // ── IMAGEM ──
  // Imagem com sinais parciais: mostra o que vi e pergunta o resto (NLP-first).
  const bits = [
    amount ? `valor de *${amount}*` : null,
    description ? `*${description}*` : null,
    card ? `cartão *${card}*` : null,
  ].filter(Boolean)

  if (bits.length > 0) {
    return [
      `📸 Vi na sua imagem ${bits.join(', ')}, mas faltou contexto pra registrar com segurança.`,
      '',
      'Me conta: foi *um comprovante de compra*, *uma notificação do banco* ou *outra coisa*?',
    ].join('\n')
  }

  if (args.technicalFailure) {
    return [
      '📸 Recebi sua imagem, mas não consegui ler direito agora.',
      '',
      'Me conta o que tinha nela: foi *um comprovante*, *uma fatura*, *uma notificação*? Quanto e onde?',
    ].join('\n')
  }

  // Imagem sem sinal financeiro nenhum: pergunta direta NLP.
  return [
    '📸 Recebi sua imagem, mas não consegui identificar um lançamento.',
    '',
    'Me conta com suas palavras: era *um comprovante*, *uma fatura*, *uma notificação do banco* — ou outra coisa? Pode escrever curto: _"valor + do que foi"_.',
  ].join('\n')
}

// ─── Marcos celebráveis (anexados ao recibo, não substituem) ─────────────────
// Chamados após executeExpense/executeIncome quando is_milestone(org_id) retorna
// um slug. NUNCA são standalone — sempre vêm como tail celebratório.

export type MilestoneKind = '100_entries' | '500_entries' | '1000_entries' | '6_months' | '1_year'

export function renderMilestoneReached(kind: MilestoneKind): string {
  const variants: Record<MilestoneKind, string[]> = {
    '100_entries': [
      '\n\n🎉 *100 lançamentos!* Você tá construindo um histórico que ano que vem vai te mostrar coisas incríveis.',
      '\n\n🎉 *Cem registros!* Cada um conta — e juntos viram a história das suas finanças.',
    ],
    '500_entries': [
      '\n\n🏆 *500 lançamentos!* Sério, isso é dedicação. Sua Axia já sabe muito sobre seu padrão. 💪',
      '\n\n🏆 *500 registros!* Você passou da fase "tô tentando" pra "tô no controle". 🧡',
    ],
    '1000_entries': [
      '\n\n🚀 *MIL lançamentos!* Você é oficialmente um(a) campeão(ã) de organização financeira. ✨',
      '\n\n🚀 *1000 registros!* Esse nível de consistência muda vida — parabéns de verdade. 🧡',
    ],
    '6_months': [
      '\n\n🎂 *6 meses comigo!* Que jornada bonita até aqui — obrigada pela parceria. 🧡',
      '\n\n🎂 *Meio ano de Axia!* O quanto sua relação com dinheiro mudou de lá pra cá? ✨',
    ],
    '1_year': [
      '\n\n🥳 *1 ANO de Axia!* Que orgulho dessa caminhada — bora pra mais um ciclo? 🧡',
      '\n\n🥳 *Um ano juntos!* Olha quanto histórico, quanto aprendizado. Tô feliz por essa parceria. ✨',
    ],
  }
  return pick(variants[kind])
}

// ─── Step 8.4 — Render: Goals (Sonhos) + Budgets via WhatsApp ───────────────

function pctBar(pct: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)))
  return '█'.repeat(filled) + '░'.repeat(10 - filled)
}

export function renderGoalCreated(d: {
  title: string
  target_amount: number
  current_amount: number
  deadline?: string | null
  monthly_suggestion?: number | null
  deadline_months?: number | null
  initial_amount?: number
}): string {
  const lines: string[] = []
  lines.push(`🎯 *Sonho criado: ${d.title}*`)
  lines.push('')
  lines.push(`Alvo: *${brl(d.target_amount)}*`)
  if (d.initial_amount && d.initial_amount > 0) {
    lines.push(`Já guardado: *${brl(d.initial_amount)}*`)
  }
  if (d.monthly_suggestion && d.deadline_months) {
    lines.push('')
    lines.push(`💡 Em *${d.deadline_months} meses*, dá *${brl(d.monthly_suggestion)}/mês*.`)
  } else {
    lines.push('')
    lines.push('Em quantos meses você quer juntar? Me diz e eu calculo o aporte mensal ideal.')
  }
  lines.push('')
  lines.push(`_Vê tudo aqui: ${URLS.goals}_`)
  return lines.join('\n')
}

export function renderGoalContributionAdded(d: {
  title: string
  amount_added: number
  current_amount: number
  target_amount: number
  is_completed: boolean
  progress_pct: number
}): string {
  if (d.is_completed) {
    return [
      `🏆 *SONHO REALIZADO: ${d.title}!*`,
      '',
      `Você juntou *${brl(d.current_amount)}* do alvo de *${brl(d.target_amount)}*.`,
      '',
      'Que vitória! 🧡 Bora pro próximo?',
    ].join('\n')
  }
  return [
    `✓ *Aporte de ${brl(d.amount_added)} no sonho ${d.title}*`,
    '',
    `${pctBar(d.progress_pct)} *${d.progress_pct}%*`,
    `${brl(d.current_amount)} de ${brl(d.target_amount)}`,
    '',
    `Faltam *${brl(Math.max(0, d.target_amount - d.current_amount))}* — você tá indo bem. 💪`,
  ].join('\n')
}

export function renderGoalDisambiguation(d: {
  reason: string
  amount?: number
  hint?: string
  candidates: Array<{ id: string; title: string; current_amount: number; target_amount: number }>
}): string {
  if (!d.candidates || d.candidates.length === 0) {
    if (d.amount && d.amount > 0) {
      return [
        `Não achei nenhum sonho parecido com *"${d.hint ?? ''}"*.`,
        '',
        `Quer que eu *crie um novo sonho* com esses ${brl(d.amount)}? Me diz o nome (ex: "viagem", "geladeira nova").`,
      ].join('\n')
    }
    return 'Você ainda não tem sonhos cadastrados. Quer criar um? Me diz o nome e o valor (ex: _"sonho viagem 5k"_).'
  }
  const list = d.candidates.slice(0, 3).map((g, i) => {
    const pct = Math.round((Number(g.current_amount) / Math.max(1, Number(g.target_amount))) * 100)
    return `*[${i + 1}]* ${g.title} — ${brl(g.current_amount)}/${brl(g.target_amount)} (${pct}%)`
  }).join('\n')
  const head = d.amount
    ? `Pra qual sonho aporto *${brl(d.amount)}*?`
    : 'Qual sonho?'
  return [head, '', list, '', '_Me diz o número ou o nome._'].join('\n')
}

export function renderGoalList(d: { goals: Array<any> }): string {
  if (!d.goals || d.goals.length === 0) {
    return [
      'Você ainda não tem sonhos cadastrados. 🎯',
      '',
      'Bora criar o primeiro? Me diz o nome e o valor — ex: _"sonho viagem Europa 15k em 12 meses"_.',
    ].join('\n')
  }
  const lines = d.goals.slice(0, 5).map((g) => {
    const cur = Number(g.current_amount ?? 0)
    const tgt = Number(g.target_amount ?? 0)
    const pct = Math.round((cur / Math.max(1, tgt)) * 100)
    return `🎯 *${g.title}*\n${pctBar(pct)} ${pct}% · ${brl(cur)}/${brl(tgt)}`
  }).join('\n\n')
  return [`*Seus sonhos ativos*`, '', lines, '', `_Acompanhe tudo: ${URLS.goals}_`].join('\n')
}

export function renderGoalCompleted(d: { title: string; target_amount: number }): string {
  return [
    `🏆 *${d.title} — REALIZADO!*`,
    '',
    `${brl(d.target_amount)} conquistados. 🧡`,
    '',
    'Que orgulho dessa caminhada. Bora pro próximo sonho?',
  ].join('\n')
}

export function renderGoalTargetUpdated(d: { title: string; old_target: number; new_target: number; current_amount: number }): string {
  const pct = Math.round((d.current_amount / Math.max(1, d.new_target)) * 100)
  return [
    `✓ *Alvo atualizado: ${d.title}*`,
    '',
    `Era ${brl(d.old_target)} → agora *${brl(d.new_target)}*.`,
    `Progresso: ${pct}% (${brl(d.current_amount)}).`,
  ].join('\n')
}

export function renderBudgetCreated(d: { category_display: string; limit_amount: number; month_year: string }): string {
  return [
    `✓ *Orçamento criado: ${d.category_display}*`,
    '',
    `Limite mensal: *${brl(d.limit_amount)}*`,
    '',
    'Te aviso quando chegar perto do teto. 👀',
    `_Vê todos: ${URLS.budgets}_`,
  ].join('\n')
}

export function renderBudgetUpdated(d: { category_display: string; old_limit: number; new_limit: number }): string {
  return [
    `✓ *Orçamento de ${d.category_display} atualizado*`,
    '',
    `Era ${brl(d.old_limit)} → agora *${brl(d.new_limit)}*.`,
  ].join('\n')
}

export function renderBudgetDeleted(d: { category_display: string; was_present: boolean }): string {
  if (!d.was_present) {
    return `Você não tinha orçamento ativo de *${d.category_display}* esse mês. Tudo certo. 👍`
  }
  return `✓ *Orçamento de ${d.category_display} removido* desse mês.`
}

export function renderBudgetList(d: { budgets: Array<any> }): string {
  if (!d.budgets || d.budgets.length === 0) {
    return [
      'Você ainda não definiu nenhum orçamento esse mês.',
      '',
      'Quer criar? Me diz tipo _"orçamento de mercado 800"_ — eu cuido.',
    ].join('\n')
  }
  const lines = d.budgets.slice(0, 8).map((b) => {
    const cat = String(b.category || '').replace(/^./, c => c.toUpperCase())
    return `📊 *${cat}* — ${brl(Number(b.monthly_limit))}/mês`
  }).join('\n')
  return [`*Seus orçamentos do mês*`, '', lines, '', `_Detalhes: ${URLS.budgets}_`].join('\n')
}
