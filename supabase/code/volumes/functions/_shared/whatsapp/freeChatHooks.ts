/**
 * Fix 44 — Free-Chat Hooks
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Mapa pequeno e ESTÁVEL de "ganchos financeiros" que o freeChatRenderer
 * (Gemini 2.0 Flash Lite) DEVE escolher pra fechar toda resposta livre da Axia.
 *
 * Regra de ouro do Fix 44: Axia nunca termina uma fala sem amarrar o usuário
 * de volta a uma ação concreta do sistema. Em vez de deixar a IA inventar
 * texto âncora (frágil, alucinatório), ela só escolhe um `hook_target` desta
 * whitelist. O renderer monta a frase a partir do template canônico daqui.
 *
 * Fluxo:
 *   1. freeChatRenderer chama Gemini com FREE_CHAT_HOOKS no prompt.
 *   2. IA devolve { reply: "...", hook_target: "goal.create" }.
 *   3. Renderer valida hook_target contra esta lista (rejeita se inválido).
 *   4. Renderer concatena reply + renderHookCTA(hook_target, vars).
 *
 * Cada hook aponta pra UMA capability real do CAPABILITY_MAP, garantindo que
 * o sistema sabe executar o que a Axia está oferecendo. O teste de paridade
 * `free_chat_hooks_test.ts` impede drift.
 */

import { OFFER } from '../offerCopy.ts'
import { CAPABILITY_MAP } from './capabilityMap.ts'

export type FreeChatHookId =
  // Operações cotidianas
  | 'finance.expense_record'
  | 'finance.income_record'
  | 'edit.last_field'
  | 'cancel.last_single'
  // Consultas rápidas
  | 'query.balance'
  | 'query.expenses_month'
  | 'query.category_breakdown'
  | 'budget.compare_months'
  | 'query.card_invoice'
  // Planejamento (pull pro app)
  | 'goal.create'
  | 'goal.list'
  | 'budget.suggest_limit'
  | 'budget.list'
  // Saída suave pro app
  | 'escalation.to_app'
  // Estados bloqueados — Axia escolhe quando faz sentido convidar (não força)
  | 'escalation.reactivate'
  | 'escalation.signup'
  // Sem hook — conversa puramente social/identidade/humor onde forçar CTA
  // financeiro soa robótico. Renderer NÃO concatena nada.
  | 'none'

export interface FreeChatHook {
  id: FreeChatHookId
  /** Capability real (do CAPABILITY_MAP) que executa esse hook. */
  capability_id: string
  /** Rótulo curto que a IA enxerga no prompt — descreve QUANDO usar. */
  when_to_use: string
  /** Template do CTA que o renderer concatena. Suporta {var}. */
  cta_template: string
}

export const FREE_CHAT_HOOKS: FreeChatHook[] = [
  {
    id: 'finance.expense_record',
    capability_id: 'finance.expense_record',
    when_to_use: 'usuário menciona algo que pode virar despesa (compra, gasto, conta).',
    cta_template: 'Quer registrar agora? É só me dizer o valor e o que foi.',
  },
  {
    id: 'finance.income_record',
    capability_id: 'finance.income_record',
    when_to_use: 'usuário menciona dinheiro entrando (salário, freela, venda).',
    cta_template: 'Posso lançar essa entrada — me passa o valor.',
  },
  {
    id: 'edit.last_field',
    capability_id: 'edit.last_field',
    when_to_use: 'usuário comenta sobre o último lançamento e talvez queira ajustar algo.',
    cta_template: 'Se quiser ajustar o último lançamento, me diz só o que muda.',
  },
  {
    id: 'cancel.last_single',
    capability_id: 'cancel.last_single',
    when_to_use: 'usuário sinaliza que algo registrado está errado.',
    cta_template: 'Se esse último não era pra estar aí, é só falar que eu cancelo.',
  },
  {
    id: 'query.balance',
    capability_id: 'query.balance',
    when_to_use: 'usuário curioso sobre quanto tem disponível agora.',
    cta_template: 'Quer que eu te mostre como tá o saldo do mês?',
  },
  {
    id: 'query.expenses_month',
    capability_id: 'query.expenses_month',
    when_to_use: 'usuário comenta sobre gastos recentes ou do mês.',
    cta_template: 'Se quiser, abro os gastos do mês pra você agora.',
  },
  {
    id: 'query.category_breakdown',
    capability_id: 'query.category_breakdown',
    when_to_use: 'usuário menciona uma categoria específica (mercado, lazer, etc.).',
    cta_template: 'Quer que eu abra o detalhe por categoria?',
  },
  {
    id: 'budget.compare_months',
    capability_id: 'budget.compare_months',
    when_to_use: 'usuário compara passado vs presente ("gastei mais", "tá pior").',
    cta_template: 'Quer que eu compare com o mês passado?',
  },
  {
    id: 'query.card_invoice',
    capability_id: 'query.card_invoice',
    when_to_use: 'usuário fala de cartão, fatura ou parcela.',
    cta_template: 'Quer que eu veja como estão suas faturas abertas?',
  },
  {
    id: 'goal.create',
    capability_id: 'goal.create',
    when_to_use: 'usuário fala de um sonho, objetivo, viagem ou compra futura.',
    cta_template: 'Bora transformar isso em meta? Abre o app em Meus Sonhos.',
  },
  {
    id: 'goal.list',
    capability_id: 'goal.list',
    when_to_use: 'usuário pergunta sobre progresso de meta/sonho já existente.',
    cta_template: 'Confere o avanço dos seus sonhos no app, aba Meus Sonhos.',
  },
  {
    id: 'budget.suggest_limit',
    capability_id: 'budget.suggest_limit',
    when_to_use: 'usuário diz que quer controlar/limitar gastos numa categoria.',
    cta_template: 'Quer que eu sugira um limite realista pra {categoria}?',
  },
  {
    id: 'budget.list',
    capability_id: 'budget.list',
    when_to_use: 'usuário pergunta como está o orçamento ou se está estourando.',
    cta_template: 'Quer que eu veja como andam seus orçamentos?',
  },
  {
    id: 'escalation.to_app',
    capability_id: 'escalation.to_app',
    when_to_use: 'pedido fora do escopo do WhatsApp (relatórios, gráficos, edição complexa).',
    cta_template: 'Pra isso o app entrega melhor — quer que eu te mande o link?',
  },
  {
    id: 'escalation.reactivate',
    capability_id: 'escalation.to_app',
    when_to_use: 'usuário tem plano expirado/cancelado/suspenso e faria sentido convidar a reativar (use com leveza, nunca toda mensagem).',
    cta_template: 'Confira seu acesso em app-axia.com.br/reativar. Se houver alguma dúvida, procure o suporte no app.',
  },
  {
    id: 'escalation.signup',
    capability_id: 'escalation.to_app',
    when_to_use: 'usuário sem cadastro e demonstra interesse real (não force em saudações puras).',
    cta_template: OFFER.waCta,
  },
  {
    id: 'none',
    capability_id: 'escalation.to_app', // capability fictícia só pra paridade do teste
    when_to_use: 'conversa puramente social, humor, identidade, pergunta existencial — não force CTA financeiro.',
    cta_template: '',
  },
]

const HOOK_INDEX = new Map(FREE_CHAT_HOOKS.map((h) => [h.id, h]))

/** Valida se um hook_target retornado pela IA está na whitelist. */
export function isValidHookTarget(target: unknown): target is FreeChatHookId {
  return typeof target === 'string' && HOOK_INDEX.has(target as FreeChatHookId)
}

/**
 * Estado da conta do usuário no momento do free-chat. Determina quais
 * "escalation hooks" são válidos pra evitar oferta absurda (ex: mandar
 * usuário com 3 meses ativos pra trial de 7 dias).
 *   - `active`       → tem org + plano ativo (trial ou pago em dia).
 *   - `blocked`      → tem org mas plano expirado/cancelado/suspenso.
 *   - `unregistered` → telefone não vinculado a nenhuma org.
 */
export type FreeChatAccountState = 'active' | 'blocked' | 'unregistered'

/**
 * Devolve a lista de hooks permitida pra um dado account_state, removendo
 * escalations que não fazem sentido (oferta de signup pra quem já tem conta,
 * reativação pra quem nem se cadastrou ainda, etc.).
 *
 * Default (estado desconhecido): comportamento histórico — devolve tudo,
 * pra não regredir callers antigos que ainda não passam account_state.
 */
export function getAllowedHooks(state?: FreeChatAccountState): FreeChatHook[] {
  if (!state) return FREE_CHAT_HOOKS
  return FREE_CHAT_HOOKS.filter((h) => {
    if (h.id === 'escalation.signup') return state === 'unregistered'
    if (h.id === 'escalation.reactivate') return state === 'blocked'
    return true
  })
}

/** Interpola {var} no template do CTA. */
function interpolate(template: string, vars: Record<string, string | number | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (full, key) => {
    const v = vars[key]
    if (v === undefined || v === null || v === '') return full
    return String(v)
  })
}

/** Renderiza o CTA final que vai concatenado na resposta livre. */
export function renderHookCTA(
  target: FreeChatHookId,
  vars: Record<string, string | number | undefined> = {},
): string {
  const hook = HOOK_INDEX.get(target)
  if (!hook) return ''
  return interpolate(hook.cta_template, vars)
}

/**
 * Bloco compacto que o freeChatRenderer injeta no prompt do Gemini.
 * Lista só id + when_to_use — IA escolhe, NÃO escreve o CTA (renderer monta).
 *
 * Quando `accountState` é informado, oculta hooks de escalation que não
 * fazem sentido pro estado (ex: NÃO mostra `escalation.signup` pra usuário
 * já cadastrado — evita "7 dias grátis" pra quem tem 3 meses ativos).
 */
export function renderFreeChatHooksBlock(accountState?: FreeChatAccountState): string {
  const lines: string[] = []
  lines.push('<HOOKS_FINANCEIROS>')
  lines.push(
    'Você PODE (não obrigatoriamente) terminar a resposta amarrando o usuário a uma destas ações concretas. Escolha o hook_target mais coerente com o que ele acabou de dizer. Você NÃO escreve o CTA — só devolve o id no campo hook_target.',
  )
  lines.push(
    'Use "none" quando a mensagem é puramente social/identidade/humor/elogio e amarrar CTA financeiro soaria robótico. Use "escalation.to_app" quando ele pediu algo que só o app resolve direito.',
  )
  if (accountState === 'active') {
    lines.push(
      'IMPORTANTE: este usuário JÁ TEM conta ativa e plano em dia. PROIBIDO oferecer cadastro, trial, "7 dias grátis" ou reativação — soa absurdo. Para esses casos, use "none" ou "escalation.to_app".',
    )
  } else if (accountState === 'blocked') {
    lines.push(
      'IMPORTANTE: este usuário tem conta mas o plano está bloqueado/expirado. Pode oferecer "escalation.reactivate" quando fizer sentido, NUNCA "escalation.signup".',
    )
  }
  const allowed = getAllowedHooks(accountState)
  for (const h of allowed) {
    lines.push(`- ${h.id}: ${h.when_to_use}`)
  }
  lines.push('</HOOKS_FINANCEIROS>')
  return lines.join('\n')
}

/** Teste-helper: garante que todo hook aponta pra capability real. */
export function validateHooksAgainstCapabilityMap(): { ok: boolean; missing: string[] } {
  const knownCaps = new Set(CAPABILITY_MAP.map((c) => c.id))
  const missing = FREE_CHAT_HOOKS
    .filter((h) => !knownCaps.has(h.capability_id))
    .map((h) => `${h.id} → ${h.capability_id}`)
  return { ok: missing.length === 0, missing }
}
