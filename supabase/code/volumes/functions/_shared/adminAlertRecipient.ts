/**
 * Para quem mandamos alerta interno.
 *
 * Existe porque endereço fixo escrito em três arquivos vira três verdades — e
 * porque um endereço sem caixa postal (`admin@app-axia.com.br`) devolve, entra
 * na lista de bloqueio e cala justamente o aviso de que algo caiu.
 *
 * Regra: o destino vem SEMPRE do ambiente. Sem ambiente configurado, o sistema
 * assume que não tem para onde mandar e avisa no log — nunca chuta um endereço.
 */

const SYNTAX_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i

let warned = false

export function adminAlertEmail(): string | null {
  const raw = (Deno.env.get('ADMIN_ALERT_EMAIL') || '').trim().toLowerCase()

  if (!raw) {
    if (!warned) {
      warned = true
      console.warn('[admin_alert_recipient_missing] ADMIN_ALERT_EMAIL não configurado — alerta interno não será enviado por e-mail')
    }
    return null
  }

  if (!SYNTAX_RE.test(raw)) {
    if (!warned) {
      warned = true
      console.warn('[admin_alert_recipient_invalid] ADMIN_ALERT_EMAIL com formato inválido — alerta interno não será enviado por e-mail')
    }
    return null
  }

  return raw
}

/** Apenas para testes. */
export function _resetAdminAlertWarnForTests(): void {
  warned = false
}
