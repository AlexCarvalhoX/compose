/**
 * Fix 46 — NLP-First Resilience Copy
 *
 * Catálogo oficial das mensagens da Axia quando a IA está instável.
 * Tom: profissional, calmo, NUNCA assume incompetência ou fragilidade.
 * A Axia "está organizando" — nunca "está com erro".
 *
 * Estados:
 *   - wait_initial         → IA falhou (timeout/5xx), retry armado, segura por até 30s
 *   - wait_429             → Rate limit detectado (variação de wait_initial)
 *   - simplified_mode      → 30s expiraram, vai cair no offline acolhedor
 *   - simplified_register  → Confirmação de registro defensivo (formato do recibo)
 *   - credits_exhausted    → 402 (créditos esgotados), espera não vale, link direto
 *
 * Dedup: caller deve evitar disparar o mesmo estado mais de 1x por janela de 90s
 * pra não poluir a conversa quando o usuário manda 2 mensagens em sequência.
 */

export type ResilienceState =
  | 'wait_initial'
  | 'wait_429'
  | 'simplified_mode'
  | 'simplified_register'
  | 'credits_exhausted'

export interface SimplifiedRegisterContext {
  descricao: string
  valor: number
  categoria_basica: string
  exemplo_correcao?: string
}

const fmtBRL = (n: number) => {
  try {
    return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  } catch {
    return `R$ ${n.toFixed(2).replace('.', ',')}`
  }
}

/**
 * Mensagem acolhedora — IA falhou, retry foi armado.
 * Curta, sem alarme. Parece um humano pensando, não máquina falhando.
 */
export function copyWaitInitial(): string {
  return '⏳ _Anotando aqui — só um instantinho que tô organizando essa pra você._'
}

/**
 * Variação pra rate limit. Usuário entende que tem volume, não falha.
 */
export function copyWait429(): string {
  return '⏳ _Tô recebendo bastante mensagem agora. Já já te respondo direitinho._'
}

/**
 * 30s expiraram, vamos pro modo simplificado. Comunica claramente sem culpar nada.
 */
export function copySimplifiedMode(): string {
  return [
    '_Tô com um pouco mais de demora pra entender essa direitinho._',
    '',
    'Vou seguir do jeito mais seguro: anoto agora e você me confirma se ficou certo, beleza? 🧡',
  ].join('\n')
}

/**
 * Recibo do registro defensivo no offline. Mostra o que entendeu + abre caminho
 * pra correção em linguagem natural. Nunca pede desculpa, assume responsabilidade
 * pelo registro.
 */
export function copySimplifiedRegister(ctx: SimplifiedRegisterContext): string {
  const exemplo = ctx.exemplo_correcao ?? 'tráfego pago'
  return [
    `✅ Registrei *${ctx.descricao}* · ${fmtBRL(ctx.valor)} · ${ctx.categoria_basica}.`,
    '',
    `_Se quiser ajustar a categoria, é só me dizer "põe em ${exemplo}" — eu aprendo na hora._`,
  ].join('\n')
}

/**
 * 402 — créditos esgotados. Não tem como esperar voltar (é decisão comercial),
 * fala direto pro usuário com link de retomada. Sem drama.
 */
export function copyCreditsExhausted(reactivateUrl: string): string {
  return [
    '_Esse mês a gente já trocou bastante mensagem por aqui._ 🧡',
    '',
    `Pra voltar ao normal, dá uma olhadinha em ${reactivateUrl} — assim que renovar, retomamos.`,
  ].join('\n')
}

/**
 * Helper de seleção: dado o estado, devolve a string final.
 * Centraliza pra permitir A/B test futuro de copy sem tocar nos call sites.
 */
export function getResilienceCopy(
  state: ResilienceState,
  ctx?: SimplifiedRegisterContext | { reactivateUrl?: string },
): string {
  switch (state) {
    case 'wait_initial':
      return copyWaitInitial()
    case 'wait_429':
      return copyWait429()
    case 'simplified_mode':
      return copySimplifiedMode()
    case 'simplified_register':
      if (!ctx || !('descricao' in ctx)) {
        return '✅ Registrei sua mensagem. Se quiser ajustar algo, é só me dizer.'
      }
      return copySimplifiedRegister(ctx)
    case 'credits_exhausted': {
      const url =
        ctx && 'reactivateUrl' in ctx && ctx.reactivateUrl
          ? ctx.reactivateUrl
          : 'https://app-axia.com.br/configuracoes/plano'
      return copyCreditsExhausted(url)
    }
  }
}

/**
 * Marca interna pra excluir essas mensagens da quota de free-chat (Fix 44).
 * Usada pelo orchestrator ao registrar mensagem outbound.
 */
export const RESILIENCE_OUTBOUND_TAG = 'system_resilience'

/**
 * Janela de dedup por telefone. Caller deve checar antes de disparar.
 * 90s evita que duas mensagens rápidas do usuário gerem dois "anotando aqui".
 */
export const RESILIENCE_DEDUP_WINDOW_MS = 90_000
