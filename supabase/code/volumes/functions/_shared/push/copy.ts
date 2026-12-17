/**
 * copy.ts — Fonte única das copies de push notification da Axia.
 *
 * Voz da Axia (ver mem://style/axia-voice-essence):
 *   - direta, calorosa, sem alarmismo e sem robotês
 *   - 1 ideia por push: título ≤ 40 chars, corpo ≤ 110 chars
 *   - termina com verbo de ação ou pergunta curta
 *   - 🧡 só em celebração; nunca empilhar emoji
 *   - proibido: "Prezado", CAIXA ALTA, clichê de banco ("jornada financeira",
 *     "descomplicar sua vida", "sem julgar", "surpresas na conta"...)
 *
 * Guard de regressão: `supabase/functions/_shared/push/copy_test.ts`
 */

export interface PushCopy {
  title: string
  body: string
}

export const PUSH_TITLE_MAX = 40
export const PUSH_BODY_MAX = 110

export function formatBRL(value: number): string {
  return Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

/** Encurta descrições longas sem cortar no meio de palavra quando dá. */
export function shortDesc(desc: string, max = 24): string {
  const clean = (desc ?? '').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, max - 1).trimEnd()}…`
}

/* ============================ Contas a pagar ============================ */

export function billPayableDueToday(desc: string, valor: number): PushCopy {
  return {
    title: `${shortDesc(desc, 22)} vence hoje`,
    body: `${formatBRL(valor)} pra hoje. Toque e deixe pago antes que vire atraso.`,
  }
}

export function billPayableDueTomorrow(desc: string, valor: number): PushCopy {
  return {
    title: `${shortDesc(desc, 20)} vence amanhã`,
    body: `${formatBRL(valor)} amanhã. Já deixo separado na sua lista — quer conferir?`,
  }
}

export function billPayableOverdue(desc: string, valor: number, days: number): PushCopy {
  return {
    title: `${shortDesc(desc, 18)} está atrasada`,
    body: `${formatBRL(valor)} há ${days} dia${days > 1 ? 's' : ''}. Toque para acertar ou remarcar.`,
  }
}

/* =========================== Contas a receber =========================== */

export function billReceivableDueToday(desc: string, valor: number): PushCopy {
  return {
    title: `Você tem ${formatBRL(valor)} pra receber`,
    body: `${shortDesc(desc, 26)} cai hoje. Confirme quando entrar que eu atualizo o saldo.`,
  }
}

export function billReceivableDueTomorrow(desc: string, valor: number): PushCopy {
  return {
    title: 'Recebimento previsto pra amanhã',
    body: `${shortDesc(desc, 24)} — ${formatBRL(valor)}. Deixo marcado pra você lembrar.`,
  }
}

/* ============================ Cartão de crédito ========================= */

export function cardInvoiceDue(cardName: string, total: number, days: number): PushCopy {
  if (days <= 0) {
    return {
      title: `Fatura ${shortDesc(cardName, 18)} vence hoje`,
      body: `${formatBRL(total)} fechados. Toque para ver o que entrou nessa fatura.`,
    }
  }
  return {
    title: `Fatura ${shortDesc(cardName, 16)} em ${days} dia${days > 1 ? 's' : ''}`,
    body: `${formatBRL(total)} até agora. Toque para conferir antes de pagar.`,
  }
}

export function cardLimitWarning(cardName: string, usedPct: number, available: number): PushCopy {
  return {
    title: `${shortDesc(cardName, 18)} em ${usedPct}% do limite`,
    body: `Sobram ${formatBRL(available)}. Dá pra segurar as próximas compras?`,
  }
}

/* ================================ Orçamento ============================= */

export function budgetWarning(category: string, spent: number, limit: number): PushCopy {
  return {
    title: `${shortDesc(category, 20)} chegando no limite`,
    body: `${formatBRL(spent)} de ${formatBRL(limit)} no mês. Ainda dá pra ajustar o ritmo.`,
  }
}

export function budgetExceeded(category: string, spent: number, limit: number): PushCopy {
  return {
    title: `${shortDesc(category, 18)} passou do combinado`,
    body: `${formatBRL(spent)} de ${formatBRL(limit)} no mês. Quer rever o valor do orçamento?`,
  }
}

/* ============================= Créditos de IA =========================== */

export function aiCreditsWarning(pct: number, label = 'IA'): PushCopy {
  return {
    title: `Créditos de ${shortDesc(label, 18)} em ${pct}%`,
    body: 'Sobra pouco até virar o mês. Toque para ver como liberar mais agora.',
  }
}

export function aiCreditsExhausted(_label = 'IA'): PushCopy {
  return {
    title: 'Seu saldo de IA do mês acabou',
    body: 'No app você segue lançando normalmente. Toque para liberar o WhatsApp com pacote extra.',
  }
}

/* ================================ Cobrança ============================== */

export function paymentConfirmed(planLabel: string): PushCopy {
  return {
    title: 'Pagamento confirmado 🧡',
    body: `Seu ${shortDesc(planLabel, 22)} está ativo. Pode voltar pro que importa que eu cuido do resto.`,
  }
}

export function paymentFailed(): PushCopy {
  return {
    title: 'A cobrança não passou',
    body: 'Vou tentar de novo automaticamente. Se quiser, atualize o cartão em segundos.',
  }
}

export function renewalUpcoming(days: number, valor: number): PushCopy {
  return {
    title: `Renovação em ${days} dia${days > 1 ? 's' : ''}`,
    body: `${formatBRL(valor)} no cartão cadastrado. Nada muda pra você — só um aviso.`,
  }
}

export function pixPending(valor: number): PushCopy {
  return {
    title: 'Seu PIX ainda está aberto',
    body: `${formatBRL(valor)} esperando confirmação. Toque para abrir o QR Code de novo.`,
  }
}

/* ================================ Lifecycle ============================= */

export function debtCleared(desc: string): PushCopy {
  return {
    title: 'Você zerou uma dívida 🧡',
    body: `${shortDesc(desc, 24)} saiu da lista. Quer direcionar essa folga pra um sonho?`,
  }
}

export function dreamRealized(dreamName: string): PushCopy {
  return {
    title: 'Sonho realizado 🧡',
    body: `${shortDesc(dreamName, 26)} bateu 100%. Toque para escolher o próximo.`,
  }
}

export function streakMilestone(days: number): PushCopy {
  return {
    title: `${days} dias de organização 🧡`,
    body: 'Você tem registrado direitinho — e eu aprendo mais do seu jeito a cada lançamento.',
  }
}

/* ============================= Reengajamento ============================ */

export function anonTouch(index: 1 | 2 | 3 | 4): PushCopy {
  if (index === 1) {
    // Gatilho: facilidade concreta. Nomeia o WhatsApp de propósito — registrar
    // por texto só existe lá (o assistente do app é somente leitura).
    return {
      title: 'Anotar gasto vira uma mensagem',
      body: 'No WhatsApp você manda "almoço 32" e eu categorizo, somo e guardo. Ativar leva 30 segundos.',
    }
  }
  if (index === 2) {
    // Gatilho: dor real. Só capacidades verificáveis, nenhuma promessa de resultado.
    return {
      title: 'O boleto não avisa. Eu aviso.',
      body: 'Eu categorizo seus gastos, somo a fatura do cartão e te chamo antes do vencimento. Ativar leva 30s.',
    }
  }
  if (index === 3) {
    // Gatilho: risco zero.
    return {
      title: '7 dias com a Axia completa, sem cartão',
      body: 'Crie sua conta em 30 segundos e teste tudo sem cartão. Cancela quando quiser.',
    }
  }
  // Gatilho: escassez honesta + reciprocidade. Encerra a régua sem prazo falso.
  return {
    title: 'Último toque meu por aqui',
    body: 'Deixo o trial de 7 dias guardado com você: quando quiser, é só criar a conta em app-axia.com.br. Sem cobrança, sem cartão.',
  }
}

/* ======================== Digest de lembretes =========================== */

export interface DigestItem {
  descricao: string
  valor: number
  /** true quando o vencimento já passou */
  overdue?: boolean
}

/**
 * Um push por dia em vez de um por conta.
 *
 * Ordena por atraso e depois por valor, para que o primeiro nome citado seja
 * sempre o que mais importa. Com 5+ itens o corpo troca a lista pelo maior
 * item — listar sete nomes num corpo de 110 chars não informa ninguém.
 */
export function billDigest(
  kind: 'pagar' | 'receber',
  when: 'hoje' | 'amanha',
  items: DigestItem[],
): PushCopy {
  const sorted = [...items].sort((a, b) => {
    if (!!b.overdue !== !!a.overdue) return b.overdue ? 1 : -1
    return b.valor - a.valor
  })
  const total = sorted.reduce((sum, i) => sum + Number(i.valor || 0), 0)
  const overdueCount = sorted.filter((i) => i.overdue).length
  const n = sorted.length

  if (n === 1) {
    const only = sorted[0]
    if (kind === 'pagar') {
      return when === 'hoje'
        ? billPayableDueToday(only.descricao, only.valor)
        : billPayableDueTomorrow(only.descricao, only.valor)
    }
    return when === 'hoje'
      ? billReceivableDueToday(only.descricao, only.valor)
      : billReceivableDueTomorrow(only.descricao, only.valor)
  }

  const prazo = when === 'hoje' ? 'hoje' : 'amanhã'

  if (kind === 'receber') {
    const title = fitTitle(`${n} recebimentos ${prazo} — ${formatBRL(total)}`, `${n} recebimentos ${prazo}`)
    const body = n <= 4
      ? `${sorted.map((i) => `${shortDesc(i.descricao, 16)} ${formatBRL(i.valor)}`).join(' · ')}. Confirme quando entrar.`
      : `Maior: ${shortDesc(sorted[0].descricao, 18)} ${formatBRL(sorted[0].valor)}. Toque pra ver todos.`
    return { title, body: trimBody(body) }
  }

  const title = fitTitle(`${n} contas vencem ${prazo} — ${formatBRL(total)}`, `${n} contas vencem ${prazo}`)
  const atraso = overdueCount > 0
    ? ` · ${overdueCount} já atrasada${overdueCount > 1 ? 's' : ''}`
    : ''
  const body = n <= 4
    ? `${sorted.map((i) => `${shortDesc(i.descricao, 16)} ${formatBRL(i.valor)}`).join(' · ')}${atraso}. Toque pra resolver.`
    : `Maior: ${shortDesc(sorted[0].descricao, 18)} ${formatBRL(sorted[0].valor)}${atraso}. Toque pra ver todas.`
  return { title, body: trimBody(body) }
}

/* ================================ Agenda ================================ */

/**
 * Push de compromisso agendado pela pessoa (1h antes ou 20 min antes).
 * Respeita estritamente PUSH_TITLE_MAX (40) e PUSH_BODY_MAX (110).
 */
export function agendaReminderPush(
  title: string,
  timeLabel: string,
  offsetMinutes: 60 | 20,
): PushCopy {
  const prefix = offsetMinutes === 60 ? 'Em 1 hora' : 'Daqui a 20 min'
  const fullTitle = timeLabel ? `${prefix} · ${timeLabel}` : prefix
  const cleanBody = (title ?? '').trim() || (offsetMinutes === 60 ? 'Seu compromisso está chegando.' : 'Seu compromisso começa em 20 min.')
  return {
    title: fitTitle(fullTitle, prefix),
    body: trimBody(cleanBody),
  }
}

function fitTitle(full: string, fallback: string): string {
  return full.length <= PUSH_TITLE_MAX ? full : fallback
}

function trimBody(body: string): string {
  if (body.length <= PUSH_BODY_MAX) return body
  return `${body.slice(0, PUSH_BODY_MAX - 1).trimEnd()}…`
}


