/**
 * Move I.43 — fala única dos fatos da agenda. "Agendei no seu Google" só sai
 * com o id devolvido pelo Google (google === 'synced'). Nunca expõe horários
 * de grade (07h/12h/19h) nem URL crua de bastidor.
 */
import type { AgendaOutcome } from './agendaWrite.ts'

/** Google falhou: a Axia já mudou e vai repetir no Google sozinha. */
export const GOOGLE_PENDING_NOTICE = 'Guardei na Axia e vou atualizar no seu Google assim que ele responder.'

export function googleGaveUpNotice(title: string): string {
  return `Não consegui atualizar no seu Google Agenda o compromisso *${title}*. Na Axia continua salvo e eu sigo te avisando normalmente.`
}

export function renderAgendaOutcome(o: AgendaOutcome, opts?: { compact?: boolean }): string {
  if (o.kind === 'failed') return 'Não consegui salvar esse compromisso agora. Pode me mandar de novo daqui a pouco?'
  if (o.kind === 'rejected') {
    if (o.reason === 'past_time') return 'Esse horário já passou. Me diz o dia e a hora certinhos que eu agendo.'
    if (o.reason === 'target_not_found') return 'Não achei esse compromisso na sua agenda da Axia. Me diz qual é, com dia e hora?'
    if (o.reason === 'missing_title') return 'Qual é o compromisso? Me diz o nome junto com o dia e a hora.'
    return 'Não entendi o dia e a hora. Me manda assim: _reunião com Ana sexta às 15h_.'
  }
  const icon = o.agenda === 'meeting' ? '🗓️' : '📌'
  const pushReady = o.push_ready === true
  const morningSummary = o.morning_summary === true

  if (o.op === 'cancel') {
    const head = `${icon} Cancelado: *${o.title}* · ${o.when}.`
    if (o.google === 'synced') return `${head}\n\nJá tirei do seu Google Agenda também.`
    if (o.google === 'failed') return `${head}\n\nVou remover do seu Google Agenda assim que ele responder.`
    return head
  }

  const lead = o.op === 'create' ? 'Combinado!' : 'Remarcado!'
  const head = `${icon} ${lead} *${o.title}* · ${o.when}.`

  let detail: string
  if (o.google === 'synced') {
    if (pushReady) {
      detail = morningSummary
        ? 'Já está no seu Google Agenda e te aviso no celular 1h e 20 min antes, além do seu resumo da manhã.'
        : 'Já está no seu Google Agenda e te aviso no celular 1h e 20 min antes.'
    } else {
      detail = morningSummary
        ? 'Já está no seu Google Agenda e entra no seu resumo da manhã aqui.'
        : 'Já está no seu Google Agenda.'
    }
  } else if (o.google === 'failed') {
    if (pushReady) {
      detail = morningSummary
        ? `${GOOGLE_PENDING_NOTICE} Te aviso no celular 1h e 20 min antes e coloco no seu resumo da manhã.`
        : `${GOOGLE_PENDING_NOTICE} Te aviso no celular 1h e 20 min antes.`
    } else {
      detail = morningSummary
        ? `${GOOGLE_PENDING_NOTICE} Ele entra no seu resumo da manhã aqui.`
        : GOOGLE_PENDING_NOTICE
    }
  } else if (pushReady) {
    detail = morningSummary
      ? 'Te aviso no celular 1h e 20 min antes, e coloco no seu resumo da manhã.'
      : 'Te aviso no celular 1h e 20 min antes.'
  } else {
    detail = morningSummary
      ? 'Ele entra no seu resumo da manhã aqui. Para receber alerta antes da hora, ative as notificações no app Axia.'
      : 'Anotado na sua agenda da Axia. Ative as notificações no app para eu te avisar antes da hora.'
  }

  if (opts?.compact) {
    return `${head}\n${detail}`
  }

  const exampleHour = o.when.includes('hoje') ? '16h' : '11h'
  return `${head}\n\n${detail}\n\n_Quer mudar? É só dizer, tipo "passa pras ${exampleHour}"._`
}

export function renderAgendaBatch(outcomes: AgendaOutcome[], opts?: { compact?: boolean }): string {
  return outcomes.map((o) => renderAgendaOutcome(o, opts)).join('\n\n')
}

/** Compromisso sem hora dita vira pergunta — a Axia nunca inventa horário. */
export function agendaMissingTimeQuestion(title?: string): string {
  return title ? `Que horas é *${title}*? Me diz o dia e a hora que eu agendo.` : 'Que dia e que horas? Me diz que eu agendo.'
}
