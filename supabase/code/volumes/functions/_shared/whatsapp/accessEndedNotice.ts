// Fala do WhatsApp quando o espaço (Pessoal, Casal ou Empresa) está no Gratuito. Fonte única, sem IA.
// Diz O QUE aconteceu (teste acabou / plano pago acabou / sempre foi Gratuito),
// QUANDO, o que foi preservado e o que fazer — decidido só pelos dados do espaço.
import { isPaidPlan } from '../subscriptionStatus.ts'
import { planName } from '../planCatalog.ts'
import { planMonthlyPrice, canonicalPlanKey } from '../pricing.ts'

export type AccessEndedSituation = 'trial_ended' | 'paid_ended' | 'never_paid'

export interface AccessEndedOrg {
  plan_key_before_suspension?: string | null
  trial_expires_at?: string | null
  expired_at?: string | null
  /** Tipo do espaço: 'personal' | 'couple' | 'company'. Decide o plano sugerido. */
  type?: string | null
  /** Já houve cobrança real (cartão, PIX ou loja)? Vem de `_shared/orgEverPaid.ts`.
   *  false = o plano veio de cupom/cortesia → é TESTE, nunca "assinatura". null/ausente = não conferido. */
  ever_paid?: boolean | null
  /** Plano dado por cupom/cortesia enquanto o teste ainda corre (aviso ANTES do fim). */
  granted_plan_key?: string | null
}

const SUBSCRIBE_BASE = 'app-axia.com.br/assinar'

/** Plano que faz sentido reativar: o pago anterior; senão o de entrada do tipo do espaço. */
export function targetPlanKey(org: AccessEndedOrg): string {
  // Quem só testou (ou ganhou cupom) e nunca pagou recebe o plano de entrada
  // do seu tipo de espaço — nunca o plano cheio do teste grátis (ex.: Pessoal+).
  if (org.ever_paid !== false) {
    const before = org.plan_key_before_suspension
    if (before && isPaidPlan(before)) return canonicalPlanKey(before)
  }
  if (org.granted_plan_key && isPaidPlan(org.granted_plan_key)) return canonicalPlanKey(org.granted_plan_key)
  if (org.type === 'company') return 'empresarial'
  if (org.type === 'couple') return 'casal'
  return 'pessoal'
}

/** Link direto para o plano certo (a página /assinar lê ?plano=). */
export function subscribeLink(org: AccessEndedOrg): string {
  return `${SUBSCRIBE_BASE}?plano=${targetPlanKey(org)}`
}

/** Teste de cupom/cortesia leva o nome do plano ganho ("do plano Pessoal"). */
function giftedPlanSuffix(org: AccessEndedOrg): string {
  const key = org.plan_key_before_suspension && isPaidPlan(org.plan_key_before_suspension)
    ? org.plan_key_before_suspension
    : org.granted_plan_key && isPaidPlan(org.granted_plan_key) ? org.granted_plan_key : null
  return key ? ` do plano ${planName(canonicalPlanKey(key))}` : ''
}

/** "o espaço" do jeito que a pessoa reconhece. */
function isSharedSpace(org: AccessEndedOrg): boolean {
  return org.type === 'company' || org.type === 'couple'
}

function stillSavedBlock(org: AccessEndedOrg): string {
  return isSharedSpace(org)
    ? '🔒 *Os lançamentos deste espaço continuam guardados.*\nTudo o que vocês anotaram está no app, e lá vocês seguem lançando no plano Gratuito.'
    : '🔒 *Seus lançamentos continuam guardados.*\nTudo o que você anotou está no app, e lá você segue lançando no plano Gratuito.'
}

function offerBlock(org: AccessEndedOrg, title: string): string {
  const target = targetPlanKey(org)
  const pronoun = isSharedSpace(org) ? 'vocês' : 'você'
  return `✨ *${title}*\n` +
    `Texto, áudio ou foto — eu anoto e organizo pra ${pronoun}.\n` +
    `💳 Plano *${planName(target)}* · ${brl(planMonthlyPrice(target))}/mês\n\n` +
    `👉 ${subscribeLink(org)}`
}

export function accessEndedSituation(org: AccessEndedOrg): AccessEndedSituation {
  const before = org.plan_key_before_suspension
  if (before === 'trial') return 'trial_ended'
  // Plano de cupom/cortesia sem nenhuma cobrança é teste que acabou, não assinatura.
  if (before && isPaidPlan(before)) return org.ever_paid === false ? 'trial_ended' : 'paid_ended'
  return 'never_paid'
}

function brDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (isNaN(d.getTime())) return null
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(d)
}

function brl(v: number): string {
  return `R$ ${v.toFixed(2).replace('.', ',')}`
}

function greeting(firstName?: string | null): string {
  const first = firstName?.trim().split(/\s+/)[0]
  return first ? `Oi, ${first}! 🧡` : 'Oi! 🧡'
}

function notSavedPhrase(messageType?: string | null): string {
  if (messageType === 'audio') return 'Não anotei este áudio'
  if (messageType === 'image') return 'Não anotei esta foto'
  return 'Não anotei esta mensagem'
}

export interface AccessEndedInput {
  org: AccessEndedOrg
  firstName?: string | null
  messageType?: string | null
}

const RESEND_FOOTNOTE = 'Depois de ativar, é só me mandar de novo que eu anoto na hora. 😉'

/** Mensagem completa (1x a cada 7 dias). */
export function accessEndedInvite({ org, firstName, messageType }: AccessEndedInput): string {
  const hi = greeting(firstName)
  const situation = accessEndedSituation(org)
  const notSaved = `⏸️ *${notSavedPhrase(messageType)}.*`
  const target = targetPlanKey(org)

  if (situation === 'trial_ended') {
    const when = brDate(org.trial_expires_at ?? org.expired_at)
    // Sem número de dias: o teste pode ter sido de 7, 20 (indicação) ou do cupom.
    return `${hi}\n\n` +
      `${notSaved} Seu teste grátis${giftedPlanSuffix(org)} terminou${when ? ` em ${when}` : ''}, e o WhatsApp faz parte dos planos pagos.\n\n` +
      `${stillSavedBlock(org)}\n\n` +
      `${offerBlock(org, 'Quer voltar a me mandar gastos por aqui?')}\n\n` +
      RESEND_FOOTNOTE
  }
  if (situation === 'paid_ended') {
    const when = brDate(org.expired_at)
    const head = org.ever_paid === true
      ? `Sua assinatura do plano ${planName(target)} terminou${when ? ` em ${when}` : ''} sem renovação.`
      : `Seu acesso ao plano ${planName(target)} terminou${when ? ` em ${when}` : ''}.`
    return `${hi}\n\n` +
      `${notSaved} ${head}\n\n` +
      `${stillSavedBlock(org)}\n\n` +
      `${offerBlock(org, 'Quer reativar e voltar a lançar por aqui?')}\n\n` +
      RESEND_FOOTNOTE
  }
  const appFollow = isSharedSpace(org)
    ? 'no app vocês seguem anotando normalmente.'
    : 'no app você segue anotando normalmente.'
  return `${hi}\n\n` +
    `${notSaved} O WhatsApp não faz parte do plano Gratuito — ${appFollow}\n\n` +
    `${offerBlock(org, 'Quer me mandar gastos direto por aqui?')}\n\n` +
    RESEND_FOOTNOTE
}

/** Versão curta (repetições dentro dos 7 dias) — curta, mas com motivo e link. */
export function accessEndedShort({ org, messageType }: AccessEndedInput): string {
  const situation = accessEndedSituation(org)
  const reason = situation === 'trial_ended' ? 'seu teste grátis terminou'
    : situation === 'paid_ended' ? (org.ever_paid === true ? 'sua assinatura terminou' : 'seu acesso ao plano terminou')
    : 'o plano Gratuito não inclui o WhatsApp'
  return `⏸️ *${notSavedPhrase(messageType)}* — ${reason}. Seus lançamentos seguem no app 🔒\n\n` +
    `👉 ${subscribeLink(org)} 🧡`
}

/** Aviso ANTES de o teste acabar (lifecycle trial_ending_d2 / trial_ending_d0). */
export function trialEndingNotice(
  { org, firstName, lastDay }: { org: AccessEndedOrg; firstName?: string | null; lastDay: boolean },
): string {
  const hi = greeting(firstName)
  const when = brDate(org.trial_expires_at)
  const head = lastDay
    ? `⏳ *Hoje é o último dia do seu teste grátis${giftedPlanSuffix(org)}*${when ? ` (termina em ${when})` : ''}.`
    : `⏳ *Seu teste grátis${giftedPlanSuffix(org)} termina${when ? ` em ${when}` : ' em 2 dias'}.*`
  return `${hi}\n\n` +
    `${head} Depois disso, o WhatsApp pausa e passa a valer só nos planos pagos.\n\n` +
    `${stillSavedBlock(org)}\n\n` +
    offerBlock(org, 'Quer continuar me mandando gastos por aqui?')
}

/** Lembrete DEPOIS do fim do teste (lifecycle trial_expired_d3): mesmo fato, sem "não foi anotado". */
export function trialEndedFollowUp({ org, firstName }: { org: AccessEndedOrg; firstName?: string | null }): string {
  const hi = greeting(firstName)
  const when = brDate(org.trial_expires_at ?? org.expired_at)
  return `${hi}\n\n` +
    `⏳ *Seu teste grátis${giftedPlanSuffix(org)} terminou${when ? ` em ${when}` : ''}.*\n\n` +
    `${stillSavedBlock(org)}\n\n` +
    offerBlock(org, 'Quer voltar a me mandar gastos por aqui?')
}
