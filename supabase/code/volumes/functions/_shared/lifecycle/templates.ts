/**
 * Templates determinísticos para mensagens proativas do Lovecycle.
 *
 * Princípio: nada genérico. Se um fato está vazio, omite a frase
 * (nunca cai pra fallback chato). Veja `PERSUASION_GUIDE.md`.
 *
 * IA generativa entra apenas no PR 4 (Wrapped). Aqui é tudo template
 * controlado para garantir tom da Axia + economia de custo.
 */

import type { MomentType } from './types.ts'
import {
  accessEndedInvite,
  subscribeLink,
  targetPlanKey,
  trialEndedFollowUp,
  trialEndingNotice,
} from '../whatsapp/accessEndedNotice.ts'
import { factValue, type MemoryFactsMap } from './memory.ts'
import { APP_DOWNLOAD_DISPLAY_URL } from '../appStoreLink.ts'
import { humanizeTaxonomyLabel } from '../whatsapp/textPolish.ts'
import { planName } from '../planCatalog.ts'
import { planMonthlyPrice } from '../pricing.ts'
import {
  REFERRAL_DISCOUNT_PCT,
  REFERRAL_LADDER,
  REFERRAL_TRIAL_DAYS,
  REFERRAL_TOTAL_MONTHS_YEAR,
  REFERRAL_TOTAL_UNITS_YEAR,
} from '../offerCopy.ts'

/** Categoria SEMPRE em rótulo humano ("alimentacao" → "Alimentação"). */
function cat(raw: unknown): string {
  return humanizeTaxonomyLabel(String(raw ?? '').trim())
}

function categoryEmoji(raw: unknown): string {
  const slug = String(raw ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  const map: Record<string, string> = {
    alimentacao: '🍽️',
    moradia: '🏠',
    transporte: '🚗',
    saude: '🩺',
    lazer: '🎉',
    compras: '🛍️',
    educacao: '📚',
    pet: '🐾',
    seguros: '🛡️',
    financeiro: '🏦',
    receita: '💰',
    servicos: '🛠️',
    transferencias: '🔄',
  }
  return map[slug] ?? '📌'
}

export interface RenderedMessage {
  whatsapp_text: string
  /** Segunda mensagem opcional (ex.: convite pronto para encaminhar ao amigo). */
  whatsapp_followup_text?: string
  inapp_payload: {
    variant:
      | 'dream' | 'debt' | 'streak' | 'micro_win' | 'birthday'
      | 'wrapped' | 'reunion' | 'farewell' | 'farewell_immediate'
      | 'welcome' | 'tour' | 'discover' | 'inactivity'
    title: string
    subtitle: string
    stats: Array<{ label: string; value: string }>
    primary_cta?: { label: string; route: string }
    secondary_cta?: { label: string; route?: string }
  }
}


function fmtBRL(value: number | string | null | undefined): string {
  const n = Number(value ?? 0)
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2 })
}

function pluralMonths(n: number): string {
  return n === 1 ? '1 mês' : `${n} meses`
}

function pluralDays(n: number): string {
  return n === 1 ? '1 dia' : `${n} dias`
}

function pluralEntries(n: number): string {
  return n === 1 ? '1 lançamento' : `${n.toLocaleString('pt-BR')} lançamentos`
}

/**
 * Link nunca vem colado no meio de uma frase (Move I.14: o bloco de fato não
 * carrega URL solta). Rótulo numa linha, endereço na seguinte.
 */
function linkBlock(label: string, url: string): string[] {
  return ['', `👉 ${label}`, url]
}

// ─── dream_realized ──────────────────────────────────────────────────────────
function renderDreamRealized(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const title = String(payload.goal_title ?? 'seu sonho')
  const target = Number(payload.target_amount ?? 0)
  const months = Number(payload.months_taken ?? 1)
  const countStr = factValue(facts, 'dreams_realized_count')
  const count = countStr ? parseInt(countStr, 10) : 1

  const ordinalLine = count > 1
    ? `Esse é seu *${count}º sonho realizado* na Axia.`
    : 'Esse foi o seu *primeiro sonho realizado* na Axia.'

  const text = [
    `*${n ? `${n}, você` : 'Você'} realizou: ${title}* ✨`,
    '',
    `${fmtBRL(target)} guardados em ${pluralMonths(months)}.`,
    ordinalLine,
    '',
    'Que bom acompanhar essa conquista com você. 🧡',
    '',
    '_Quer começar o próximo agora?_',
    '',
    '1️⃣ Sim, vamos',
    '2️⃣ Deixa eu curtir esse primeiro',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'dream',
      title: `Você realizou: ${title}`,
      subtitle: count > 1
        ? `Seu ${count}º sonho realizado.`
        : 'Seu primeiro sonho realizado.',
      stats: [
        { label: 'Guardado', value: fmtBRL(target) },
        { label: 'Tempo', value: pluralMonths(months) },
      ],
      primary_cta: { label: 'Começar próximo sonho', route: '/meus-sonhos?new=1' },
      secondary_cta: { label: 'Curtir esse momento' },
    },
  }
}

// ─── debt_cleared ────────────────────────────────────────────────────────────
function renderDebtCleared(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const label = String(payload.series_label ?? 'sua série')
  const totalPaid = Number(payload.total_paid ?? 0)
  const parcelas = Number(payload.parcelas_count ?? 0)
  const months = Number(payload.months_taken ?? 1)
  const relief = Number(payload.monthly_relief ?? 0)
  const dream = factValue(facts, 'active_dream')
  const nextSeries = payload.next_series_label ? String(payload.next_series_label) : null

  // Aviso é fato, não fala (I.14/I.15): reconhecimento calmo e proporcional.
  // Frases de superação forçada são banidas deste template — a lista exata
  // vive no guard tests/deno/lifecycle/debt-cleared-is-material.test.ts
  const reliefLine = relief > 0 ? `Isso libera ${fmtBRL(relief)}/mês daqui pra frente.` : null

  // Menu sai do estado real: cada opção só aparece se o fato existir.
  const options: string[] = []
  if (dream) options.push(`1️⃣ Ver o meu *${dream}* no app`)
  if (nextSeries) options.push(`${options.length + 1}️⃣ Ver a próxima série: *${nextSeries}*`)

  const text = [
    `${n ? `${n}, a` : 'A'} *${label}* ficou quitada. 🧡`,
    '',
    `Foram ${parcelas} parcelas, ${fmtBRL(totalPaid)} pagos no total.`,
    ...(reliefLine ? [reliefLine] : []),
    '',
    'Um compromisso concluído. Obrigada por contar comigo para acompanhar. 🧡',
    ...(options.length > 0
      ? ['', '_Quando quiser, é só responder:_', '', ...options]
      : []),
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'debt',
      title: `${label} quitada.`,
      subtitle: `${parcelas} parcelas em ${pluralMonths(months)}${reliefLine ? ` · libera ${fmtBRL(relief)}/mês` : ''}`,
      stats: [
        { label: 'Pago no total', value: fmtBRL(totalPaid) },
        { label: 'Parcelas', value: String(parcelas) },
        ...(relief > 0 ? [{ label: 'Alívio mensal', value: fmtBRL(relief) }] : []),
      ],
      ...(dream
        ? { primary_cta: { label: 'Colocar a folga no sonho', route: '/meus-sonhos' } }
        : {}),
    },
  }
}

// ─── micro_win_week ──────────────────────────────────────────────────────────
function renderMicroWin(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const mode = String(payload.mode ?? 'budget')
  const category = cat(payload.category) || 'uma categoria'
  const spent = Number(payload.spent ?? 0)
  const savings = Number(payload.savings_brl ?? 0)
  const dream = factValue(facts, 'active_dream')
  if (mode === 'average') return renderMicroWinAverage(payload, dream)

  const dreamLine = dream
    ? `Quer acompanhar o seu *${dream}* no app?`
    : 'Quer ver onde planejar um objetivo no app?'

  const text = [
    '*Um detalhe da sua semana para acompanhar.* 🧡',
    '',
    `Nas suas anotações dos últimos 7 dias, *${category}* somou ${fmtBRL(spent)}.`,
    `*${fmtBRL(savings)} abaixo* da referência semanal do seu orçamento mensal.`,
    '',
    dreamLine,
    '',
    '1️⃣ Sim',
    '2️⃣ Outra hora',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'micro_win',
      title: `Seus registros em ${category}`,
      subtitle: `${fmtBRL(savings)} abaixo do planejado.`,
      stats: [
        { label: 'Gasto', value: fmtBRL(spent) },
        { label: 'Abaixo da referência', value: fmtBRL(savings) },
      ],
      primary_cta: dream
        ? { label: `Ver ${dream}`, route: '/meus-sonhos' }
        : { label: 'Ver Meus Sonhos', route: '/meus-sonhos?new=1' },
      secondary_cta: { label: 'Outra hora' },
    },
  }
}

function renderMicroWinAverage(payload: any, dream: string | null): RenderedMessage {
  const spent = Number(payload.spent ?? 0)
  const average = Number(payload.average ?? 0)
  const savings = Number(payload.savings_brl ?? 0)
  const dreamLine = dream ? `Quer acompanhar o seu *${dream}* no app?` : 'Quer ver onde planejar um objetivo no app?'
  const text = [
    '*Semana mais leve.* 🧡',
    '',
    `Você anotou *${fmtBRL(spent)}* em gastos nos últimos 7 dias.`,
    `Nas anotações das semanas anteriores, a média era ${fmtBRL(average)}. Agora ficou *${fmtBRL(savings)} abaixo*.`,
    '',
    'Esse é um retrato dos registros desses dias, para você acompanhar com clareza.',
    '',
    dreamLine,
    '',
    '1️⃣ Sim',
    '2️⃣ Outra hora',
  ].join('\n')
  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'micro_win',
      title: 'Semana mais leve',
      subtitle: `${fmtBRL(savings)} abaixo da sua média.`,
      stats: [
        { label: 'Últimos 7 dias', value: fmtBRL(spent) },
        { label: 'Sua média', value: fmtBRL(average) },
      ],
      primary_cta: dream
        ? { label: `Ver ${dream}`, route: '/meus-sonhos' }
        : { label: 'Ver Meus Sonhos', route: '/meus-sonhos?new=1' },
      secondary_cta: { label: 'Outra hora' },
    },
  }
}

// ─── streak_* ────────────────────────────────────────────────────────────────
function renderStreak(moment: 'streak_7d' | 'streak_21d' | 'streak_30d' | 'streak_90d', _payload: any, _facts: MemoryFactsMap): RenderedMessage {
  const days = moment === 'streak_7d' ? 7 : moment === 'streak_21d' ? 21 : moment === 'streak_30d' ? 30 : 90

  const headlines: Record<typeof moment, string> = {
    streak_7d: '*7 dias direto.* 🔥',
    streak_21d: '*21 dias direto.* 🔥',
    streak_30d: '*30 dias direto.* 🔥',
    streak_90d: '*90 dias direto.* 🔥',
  }

  const bodies: Record<typeof moment, string> = {
    streak_7d: 'Você fez registros em 7 dias seguidos. Que bom acompanhar esses dias com você. 🧡',
    streak_21d: 'São 21 dias seguidos com registros. Seu histórico reúne o que você me contou nesse período. 🧡',
    streak_30d: 'São 30 dias seguidos com registros, um dia de cada vez. Obrigada por compartilhar esse caminho comigo. 🧡',
    streak_90d: 'Você fez registros em 90 dias seguidos. Esse histórico está no seu painel para consultar quando quiser. 🧡',
  }

  const text = [
    `${pickName(_facts, _payload) ? `${pickName(_facts, _payload)}, ` : ''}${headlines[moment]}`,
    '',
    bodies[moment],
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'streak',
      title: `${pluralDays(days)} direto`,
      subtitle: moment === 'streak_90d'
        ? '90 dias seguidos com registros.'
        : moment === 'streak_21d'
          ? '21 dias seguidos com registros.'
          : moment === 'streak_30d'
          ? '30 dias seguidos com registros.'
          : '7 dias seguidos com registros.',
      stats: [
        { label: 'Sequência', value: pluralDays(days) },
      ],
    },
  }
}

// ─── user_birthday ──────────────────────────────────────────────────────────
function renderBirthday(payload: any, _facts: MemoryFactsMap): RenderedMessage {
  const name = pickName(_facts, payload)
  return {
    whatsapp_text: [name ? `*Feliz aniversário, ${name}!* 🎂🧡` : '*Feliz aniversário!* 🎂🧡', '',
      'Hoje passei só para te desejar um dia com bons encontros e espaço para o que você gosta.', '',
      'Obrigada por compartilhar um pedacinho do seu caminho com a Axia. Que este novo ano tenha saúde, momentos felizes e planos que façam sentido para você.', '',
      '_Com carinho, Axia_'].join('\n'),
    inapp_payload: { variant: 'birthday', title: name ? `Feliz aniversário, ${name}` : 'Feliz aniversário',
      subtitle: 'Um dia com bons encontros e espaço para o que você gosta. 🧡', stats: [] },
  }
}

function renderWrappedAnniversary(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const years = Math.max(1, Number(payload.years ?? 1))
  const name = pickName(facts, payload)
  const label = years === 1 ? '1 ano' : `${years} anos`
  const giftDays = Number(payload.gift_days ?? 30)
  const confirmed = payload.gift_confirmed === true
  const lines = [name ? `*${name}, ${label} com a Axia.* 🧡` : `*${label} com a Axia.* 🧡`, '',
    'Que bom poder acompanhar esse caminho com você. Sua retrospectiva reúne seus registros para olhar esse período com calma.']
  if (confirmed) lines.push('', `Para celebrar, *${giftDays} dias grátis* foram creditados na sua conta. Confira os detalhes no painel.`)
  if (payload.gift_link) lines.push(...linkBlock('Ver minha retrospectiva:', String(payload.gift_link)))
  return { whatsapp_text: lines.join('\n'), inapp_payload: {
    variant: 'wrapped', title: `${label} com a Axia`, subtitle: 'Seus registros reunidos para olhar esse período com calma.',
    stats: [{ label: 'Tempo', value: label }, ...(confirmed ? [{ label: 'Presente', value: `${giftDays} dias grátis` }] : [])],
    primary_cta: payload.year ? { label: 'Ver retrospectiva', route: `/wrapped/${payload.year}` } : { label: 'Ver meu painel', route: '/dashboard' },
  } }
}

function renderReunion30d(payload: any, facts: MemoryFactsMap): RenderedMessage {
  if (['inactive', 'noplan'].includes(String(payload.access_bucket ?? ''))) return renderFreeReengagement(payload, facts)
  const name = pickName(facts, payload)
  const count = Math.max(0, Number(payload.entries_count ?? 0))
  const category = cat(payload.top_category)
  const detail = count > 0
    ? `Neste espaço, você tem *${pluralEntries(count)}* para consultar no app.${category ? ` *${category}* aparece entre os seus registros.` : ''}`
    : 'Quando quiser retomar, você pode abrir o app para consultar seus registros e olhar os gráficos por categoria.'
  return { whatsapp_text: [name ? `Oi, ${name}! 🧡` : 'Oi! 🧡', '',
    'Passei para te dar um oi.', '', detail,
    ...linkBlock('Abrir meu painel:', 'https://app-axia.com.br/dashboard')].join('\n'),
    inapp_payload: { variant: 'reunion', title: name ? `Oi, ${name}` : 'Oi',
      subtitle: 'Quando fizer sentido, seus registros têm um lugar para você consultar no app.', stats: [],
      primary_cta: { label: 'Abrir meu painel', route: '/dashboard' } },
  }
}

function renderFreeReengagement(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const name = pickName(facts, payload)
  return { whatsapp_text: [name ? `Oi, ${name}! 🧡` : 'Oi! 🧡', '',
    'Seu espaço segue no plano Gratuito. Quando quiser retomar, você pode anotar um gasto pelo app e consultar seus registros.', '',
    'Um passo do seu jeito, quando fizer sentido para você.', '',
    ...linkBlock('Abrir a Axia:', 'https://app-axia.com.br/dashboard')].join('\n'),
    inapp_payload: { variant: 'reunion', title: name ? `Oi, ${name}` : 'Oi',
      subtitle: 'Seu espaço segue no plano Gratuito. Retome pelo app quando fizer sentido.', stats: [],
      primary_cta: { label: 'Abrir a Axia', route: '/dashboard' } },
  }
}

function renderFarewell30d(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const name = pickName(facts, payload)
  const confirmed = payload.gift_confirmed === true
  const days = Number(payload.gift_days ?? 30)
  const lines = [name ? `Oi, ${name}! 🧡` : 'Oi! 🧡', '',
    'Passei para te dar um oi e deixar um convite de retorno. Quando fizer sentido, você pode abrir a Axia e retomar do seu jeito.']
  if (confirmed) lines.push('', `*${days} dias grátis* foram creditados na sua conta. Você pode conferir os detalhes no app.`)
  lines.push('', 'Tudo bem se não for o seu momento. 🧡')
  lines.push(...linkBlock(confirmed && payload.gift_link ? 'Ver meu presente:' : 'Abrir a Axia:', confirmed && payload.gift_link ? String(payload.gift_link) : 'https://app-axia.com.br/dashboard'))
  return { whatsapp_text: lines.join('\n'), inapp_payload: { variant: 'farewell',
    title: name ? `${name}, um convite` : 'Um convite de retorno', subtitle: 'Retome do seu jeito, quando fizer sentido.',
    stats: confirmed ? [{ label: 'Presente confirmado', value: `${days} dias grátis` }] : [],
    primary_cta: { label: 'Abrir a Axia', route: '/dashboard' } },
  }
}

function renderFarewellImmediate(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const firstName = String(payload.first_name ?? '').trim()
  const monthsTotal = Math.max(0, Number(payload.months_total ?? 0) || 0)
  const dreamsCount = Math.max(0, Number(payload.dreams_realized_count ?? 0) || 0)
  const entries = Math.max(0, Number(payload.entries_count ?? 0) || 0)
  const topCategory = cat(payload.top_category) || cat(factValue(facts, 'top_category'))

  const lines: string[] = [
    firstName ? `*${firstName}, obrigada.*` : '*Obrigada.*',
    '',
  ]

  // Memória da jornada: só fato. Sem fato nenhum, a frase inteira some —
  // nunca é substituída por "não é pouco pra ninguém".
  const journey: string[] = []
  if (monthsTotal > 0) journey.push(`*${pluralMonths(monthsTotal)}* aqui`)
  if (entries > 0) journey.push(`*${pluralEntries(entries)}* registrados`)
  if (journey.length > 0) {
    const tail = topCategory ? ` E *${topCategory}* foi o que mais apareceu na sua vida.` : ''
    lines.push(`Foram ${journey.join(', ')}. Isso é seu.${tail}`)
  } else {
    lines.push('Obrigada pelo tempo que você passou aqui.')
  }

  if (dreamsCount > 0) {
    lines.push('', `E *${dreamsCount === 1 ? '1 sonho' : `${dreamsCount} sonhos`}* saíram do papel nesse tempo. Isso fica.`)
  }

  // Fato calmo, sem tom de ameaça.
  lines.push(
    '',
    'Seus lançamentos continuam guardados no app: seu espaço segue no plano Gratuito para consultar, exportar ou retomar quando quiser. Nada é apagado sem você pedir.',
  )

  const giftLink = String(payload.gift_link ?? '').trim()
  if (giftLink) {
    lines.push(...linkBlock('💌 Guardei uma lembrança da jornada — seu Wrapped final:', giftLink))
  }

  lines.push('', 'A porta fica aberta, com tudo no lugar. Boa sorte com o que vem agora. 🧡')

  return {
    whatsapp_text: lines.join('\n'),
    inapp_payload: {
      variant: 'farewell_immediate',
      title: firstName ? `${firstName}, obrigada` : 'Obrigada',
      subtitle: monthsTotal > 0
        ? `${pluralMonths(monthsTotal)} de jornada. A porta fica aberta.`
        : 'A porta fica aberta.',
      stats: [
        ...(entries > 0 ? [{ label: 'Lançamentos', value: String(entries) }] : []),
        ...(topCategory ? [{ label: 'Categoria mais presente', value: topCategory }] : []),
        ...(dreamsCount > 0 ? [{ label: 'Sonhos realizados', value: String(dreamsCount) }] : []),
      ],
      primary_cta: giftLink ? { label: 'Ver meu Wrapped final', route: `/wrapped/${new Date().getUTCFullYear()}` } : undefined,
      secondary_cta: { label: 'Exportar meus dados', route: '/configuracoes?tab=plan' },
    },
  }
}

// ─── Régua de boas-vindas e ativação (primeiros 14 dias) ────────────────────
//
// Princípios editoriais (padrão Nubank):
//   1. Acolhimento antes de pedido.
//   2. 1 ação por mensagem (uma porta, nunca 3).
//   3. Microcompromisso ("manda 1 gasto qualquer", nunca "registre tudo").
//   4. Sem chantagem emocional.
//   5. Se o usuário responder, vira conversa real (Gemini livre da pipeline).

function pickName(facts: MemoryFactsMap, payload: any): string {
  return String(payload?.first_name ?? '').trim().split(/\s+/)[0] || ''
}

function renderWelcomeD0(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const head = n ? `Oi, ${n}! Eu sou a *Axia* 🧡` : 'Oi! Eu sou a *Axia* 🧡'
  // Move I.35 — boas-vindas mostram o que já existe, sem tutorial nem teste.
  // Só prometemos o que o sistema faz HOJE (baixa pelo WhatsApp entra quando
  // a Etapa B do I.33 passar na bancada).
  const text = [
    head,
    '',
    'Pode me mandar do jeito que você fala:',
    '',
    '▫️ _almoço 35 no débito_: anoto o gasto',
    '▫️ _aluguel 650 dia 21_: guardo como conta *a pagar* e os lembretes seguem suas preferências',
    '▫️ _paguei o aluguel_ ou _não paguei_: dou baixa ou volto pra a pagar',
    '▫️ _foto do cupom ou um áudio_: eu leio e organizo',
    '▫️ _quanto gastei esse mês?_: consulto seus registros para te responder',
    '',
    '_O que você quer anotar agora?_',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'welcome',
      title: n ? `Bem-vinda, ${n}!` : 'Bem-vinda à Axia!',
      subtitle: 'Sua parceira financeira no WhatsApp.',
      stats: [],
      primary_cta: { label: 'Fazer meu primeiro lançamento', route: '/transacoes' },
      secondary_cta: { label: 'Conhecer o app', route: '/dashboard' },
    },
  }
}

function renderTourD1(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const entries = Math.max(0, Number(payload?.entries_count ?? 0) || 0)
  if (entries > 0) {
    const text = [
      n ? `${n}, primeiro dia feito. 🧡` : 'Primeiro dia feito. 🧡',
      '',
      `Você já anotou *${pluralEntries(entries)}*. É assim que o retrato do seu mês começa a aparecer.`,
      '',
      'Daqui pra frente é só manter o ritmo leve: quando gastar, me manda do jeito que sair (texto, áudio ou foto). Eu organizo e, no fim da semana, te mostro o que apareceu.',
    ].join('\n')
    return {
      whatsapp_text: text,
      inapp_payload: {
        variant: 'tour',
        title: 'Primeiro dia feito',
        subtitle: `${pluralEntries(entries)} anotados.`,
        stats: [{ label: 'Lançamentos', value: String(entries) }],
        primary_cta: { label: 'Ver meu painel', route: '/dashboard' },
      },
    }
  }
  const text = [
    n ? `${n}, que bom ter você aqui. Sua Axia já está pronta 🧡` : 'Que bom ter você aqui. Sua Axia já está pronta 🧡',
    '',
    'Para começar, me conta por áudio o último gasto que você lembra, do jeito que contaria para um amigo.',
    '',
    'Eu leio o que você contar e te mostro o registro para conferir.',
    '',
    `📱 Prefere o app? Baixe aqui:\n${APP_DOWNLOAD_DISPLAY_URL}`,
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'tour',
      title: 'Seu primeiro registro, do seu jeito',
      subtitle: 'Pode me contar um gasto recente por áudio.',
      stats: [],
      primary_cta: { label: 'Fazer meu primeiro lançamento', route: '/transacoes' },
    },
  }
}

// Próximo passo = o jeito de anotar que a pessoa AINDA não usou (nunca repetir o que ela acabou de fazer).
export function firstRegisterNextStep(n: string | null | undefined, source: string | null | undefined): string[] {
  const who = n ? `${n}, ` : ''
  if (source === 'image') return [
    `${who}seu registro pela foto está aqui. 🧡 Quando quiser experimentar outro jeito, pode me contar um gasto por *áudio*.`,
  ]
  if (source === 'audio') return [
    `${who}seu registro pelo áudio está aqui. 🧡 Na próxima compra com cupom, você também pode me mandar uma *foto*.`,
  ]
  return [
    `${who}seu registro está aqui. 🧡 Se quiser anotar sem digitar, pode me contar um gasto por *áudio*, do seu jeito.`,
  ]
}

function renderFirstRegisterCelebration(payload: any, facts: MemoryFactsMap): RenderedMessage {
  // Usado INLINE no recibo do process-whatsapp (não é mensagem solta).
  // O orchestrator só registra o dispatch_log pra dedup; o texto vai colado
  // no recibo. Mantemos um whatsapp_text completo por consistência da API.
  const n = pickName(facts, payload)
  const text = [
    Number(payload?.first_amount) > 0
      ? `Anotado: ${fmtBRL(payload.first_amount)}${payload?.first_category ? ` em ${cat(payload.first_category)}` : ''} 👌`
      : 'Seu primeiro gasto está anotado 👌',
    '',
    ...firstRegisterNextStep(n, payload?.first_source),
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'welcome',
      title: 'Seu primeiro lançamento ✨',
      subtitle: 'Seu primeiro registro está no painel.',
      stats: [],
    },
  }
}

function renderDiscoverDreamsD3(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const count = Math.max(0, Number(payload?.entries_count ?? 0) || 0)
  const text = [
    n ? `${n}, seus planos também têm espaço na Axia. 🧡` : 'Seus planos também têm espaço na Axia. 🧡',
    '',
    '✨ Em *Meus Sonhos*, você define um objetivo, o valor e o prazo. A Axia calcula uma referência mensal para acompanhar, sem mexer no seu dinheiro.',
    '',
    '1️⃣ Ver onde criar meu sonho',
    '2️⃣ Outra hora',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'discover',
      title: 'Um espaço para os seus planos',
      subtitle: 'Defina valor e prazo e acompanhe seu objetivo.',
      stats: [{ label: 'Lançamentos', value: String(count) }],
      primary_cta: { label: 'Criar meu primeiro sonho', route: '/meus-sonhos' },
      secondary_cta: { label: 'Outra hora' },
    },
  }
}

function renderInactivityD7(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const text = [
    Number(payload?.last_amount) > 0
      ? `${n ? `Oi, ${n}! 🧡 Faz` : 'Oi! 🧡 Faz'} uma semana desde *${payload.last_category ? `${cat(payload.last_category)} de ` : ''}${fmtBRL(payload.last_amount)}*. Seu mês continua guardado aqui, do jeito que você deixou.`
      : `${n ? `${n}, seu` : 'Seu'} espaço continua pronto por aqui. 🧡`,
    '',
    '🎙️ Quando quiser retomar, manda num áudio o que lembrar desses dias, mesmo sem valor exato, que eu organizo.',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'inactivity',
      title: 'Quando fizer uma compra hoje 🧡',
      subtitle: 'Manda um áudio rápido ou foto do cupom pra retomarmos juntos.',
      stats: [],
      primary_cta: { label: 'Registrar um gasto', route: '/transacoes' },
    },
  }
}

function renderInactivityD14(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const text = [
    Number(payload?.entries_count) > 0
      ? `${n ? `Oi, ${n}! 🧡 Seus` : 'Oi! 🧡 Seus'} *${pluralEntries(Number(payload.entries_count))}* continuam guardados no app, nada se perdeu.`
      : `${n ? `Oi, ${n}! 🧡 Tudo` : 'Oi! 🧡 Tudo'} o que você já me mandou continua guardado no app, nada se perdeu.`,
    '',
    '🎙️ Quando quiser retomar, um áudio com o gasto de hoje já recomeça o retrato do seu mês.',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'inactivity',
      title: 'Seus dados continuam aqui 🧡',
      subtitle: 'Um áudio com o gasto de hoje recomeça o retrato do seu mês.',
      stats: [],
      primary_cta: { label: 'Voltar pra Axia', route: '/dashboard' },
    },
  }
}

function renderSignupNoOrg(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const head = n ? `Oi, ${n}! 👋 Aqui é a Axia.` : 'Oi! 👋 Aqui é a Axia.'
  const text = [
    head,
    '',
    'Seu WhatsApp já está confirmado ✅',
    'Falta só um toque: dizer se a Axia é pra você, pra vocês dois ou pra sua empresa.',
    '',
    '👉 app-axia.com.br/onboarding',
    '',
    'Depois disso, é só me mandar um gasto do jeito que sair:',
    '"café 12" · um áudio · ou a foto do cupom 📸',
    '',
    'Começar não tem custo e não pede cartão 🧡',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'welcome',
      title: 'Falta só um toque',
      subtitle: 'Diga se a Axia é pra você, pra vocês dois ou pra sua empresa. Começar não tem custo e não pede cartão.',
      stats: [],
      primary_cta: { label: 'Continuar cadastro', route: '/onboarding' },
    },
  }
}

// ─── Régua de cobrança (WhatsApp) ────────────────────────────────────────────
//
// Princípios:
//   - Tom calmo, sem urgência forçada, sem "última chance!!!".
//   - O CTA é o link clicável de /reativar — usuário decide.
//   - Mensagens financeiras não são festa: sem confete, sem emoji excessivo.

const REATIVAR_URL = 'https://app-axia.com.br/reativar'

function renderCheckoutAbandoned24h(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const head = n ? `Oi ${n}, tudo bem? 🧡` : 'Oi, tudo bem? 🧡'
  const text = [
    head,
    '',
    'Vi que você começou a escolher seu plano ontem, mas precisou parar no meio do caminho.',
    '',
    'Se ficou alguma dúvida sobre qual plano cabe melhor na sua rotina, é só me responder aqui.',
    ...linkBlock('Se quiser continuar de onde parou:', REATIVAR_URL),
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'reunion',
      title: 'Quer retomar seu plano?',
      subtitle: 'Você começou ontem — é só finalizar quando quiser.',
      stats: [],
      primary_cta: { label: 'Retomar checkout', route: '/reativar' },
    },
  }
}

function renderTrialExpiredD3(payload: any, facts: MemoryFactsMap): RenderedMessage {
  // Mesmo fato da fala de fim de acesso (accessEndedNotice): data, o que fica, plano certo.
  const org = {
    trial_expires_at: payload?.trial_expires_at ?? null, type: payload?.org_type ?? null,
    plan_key_before_suspension: payload?.plan_key_before_suspension ?? null, ever_paid: false,
  }
  return {
    whatsapp_text: trialEndedFollowUp({ org, firstName: pickName(facts, payload) || null }),
    inapp_payload: {
      variant: 'reunion',
      title: 'Seu teste grátis acabou',
      subtitle: 'Você segue no plano Gratuito, com seus lançamentos guardados.',
      stats: [],
      primary_cta: { label: 'Escolher plano', route: '/reativar' },
    },
  }
}

// ─── trial_ending_d2 / trial_ending_d0 ──────────────────────────────────────
// Fato puro (data, o que muda, o que fica, plano certo) — fala única em accessEndedNotice.
function renderTrialEnding(payload: any, facts: MemoryFactsMap, lastDay: boolean): RenderedMessage {
  const org = { trial_expires_at: payload?.trial_expires_at ?? null, type: payload?.org_type ?? null, granted_plan_key: payload?.granted_plan_key ?? null }
  return {
    whatsapp_text: trialEndingNotice({ org, firstName: pickName(facts, payload) || null, lastDay }),
    inapp_payload: {
      variant: 'reunion',
      title: lastDay ? 'Último dia do teste grátis' : 'Seu teste grátis termina em 2 dias',
      subtitle: 'Seus lançamentos ficam guardados. O WhatsApp precisa de um plano.',
      stats: [],
      primary_cta: { label: 'Ver planos', route: '/assinar' },
    },
  }
}

// ─── onboarding_d2_value_tip ────────────────────────────────────────────────
function renderOnboardingD2ValueTip(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const text = [
    n ? `Oi, ${n}! 🧡 Passei para te contar um atalho.` : 'Oi! 🧡 Passei para te contar um atalho.',
    '',
    'Na próxima compra, é só tirar uma *foto do cupom* e me mandar. Eu leio o valor e o lugar e deixo anotado para você.',
  ].join('\n')
  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'tour',
      title: 'Foto ou áudio também valem',
      subtitle: 'Você fala, eu organizo.',
      stats: [],
    },
  }
}

// ─── onboarding_d7_summary ──────────────────────────────────────────────────
// Primeiro raio-x. Sem fato, não monta (null) — nunca número inventado.
function renderOnboardingD7Summary(payload: any, facts: MemoryFactsMap): RenderedMessage | null {
  const n = pickName(facts, payload)
  const total = Number(payload?.total_expense ?? 0)
  const entries = Math.max(0, Number(payload?.entries_count ?? 0) || 0)
  const cats = Math.max(0, Number(payload?.categories_count ?? 0) || 0)
  const top = cat(payload?.top_category)
  const biggest = Number(payload?.biggest_amount ?? 0)
  const biggestCat = cat(payload?.biggest_category)
  if (entries < 3 || total <= 0) return null

  const lines = [
    n ? `*${n}, sua primeira semana em números:*` : '*Seus primeiros dias em números:*',
    '',
    ...(payload?.period_start && payload?.period_end ? [`Registros de ${String(payload.period_start).split('-').reverse().join('/')} a ${String(payload.period_end).split('-').reverse().join('/')}:`] : []),
    `Nos registros deste período, os gastos somam *${fmtBRL(total)}*, já considerando estornos${cats > 1 ? ` em *${cats} categorias*` : ''}.`,
  ]
  if (top) lines.push(`O que mais pesou foi *${top}*.`)
  if (biggest > 0) lines.push(`Seu maior gasto foi ${fmtBRL(biggest)}${biggestCat ? ` em ${biggestCat}` : ''}.`)
  if (top) lines.push('', `Na próxima semana, repara se ${top} continua no topo. Você pode acompanhar como essa categoria muda de uma semana para outra.`)
  return {
    whatsapp_text: lines.join('\n'),
    inapp_payload: {
      variant: 'micro_win',
      title: 'Seus primeiros dias',
      subtitle: `${pluralEntries(entries)} · ${fmtBRL(total)}`,
      stats: [
        { label: 'Gastos', value: fmtBRL(total) },
        ...(top ? [{ label: 'Mais pesou', value: top }] : []),
      ],
      primary_cta: { label: 'Ver meu painel', route: '/dashboard' },
    },
  }
}

// ─── bill_due_invite (C) ────────────────────────────────────────────────────
function renderBillDueInvite(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const text = [
    `${n ? `Oi, ${n}! 🧡 Posso` : 'Oi! 🧡 Posso'} cuidar dos vencimentos por você.`,
    '',
    '📅 Me manda a próxima que vai vencer, tipo _"luz 180 vence dia 15"_, e eu te aviso *antes do dia*. Vale para cada conta que você me mandar.',
  ].join('\n')
  return {
    whatsapp_text: text,
    inapp_payload: { variant: 'tour', title: 'Acompanhe os vencimentos', subtitle: 'Mande a conta com o vencimento e eu aviso antes.', stats: [], primary_cta: { label: 'Ver contas a pagar', route: '/contas-pagar' } },
  }
}

// ─── app_invite_d3 (D) ──────────────────────────────────────────────────────
function renderAppInviteD3(payload: any, facts: MemoryFactsMap): RenderedMessage | null {
  const n = pickName(facts, payload)
  const count = Number(payload?.entries_count) || 0
  if (count < 3) return null
  const text = [
    `Você já tem *${pluralEntries(count)}*${n ? `, ${n}` : ''}. 🧡`,
    '',
    '📊 No app, você pode acompanhar seus registros e os *gráficos por categoria*.',
    '',
    `👉 ${APP_DOWNLOAD_DISPLAY_URL}`,
  ].join('\n')
  return {
    whatsapp_text: text,
    inapp_payload: { variant: 'tour', title: 'Seus gastos em gráfico', subtitle: `${count} lançamentos já organizados.`, stats: [], primary_cta: { label: 'Ver meu painel', route: '/dashboard' } },
  }
}

// ─── inactivity_d3 ──────────────────────────────────────────────────────────
function renderInactivityD3(payload: any, facts: MemoryFactsMap): RenderedMessage {
  const n = pickName(facts, payload)
  const hasLast = Number(payload?.last_amount) > 0 && payload?.last_date
  const lastDate = hasLast ? String(payload.last_date).slice(0, 10).split('-').reverse().slice(0, 2).join('/') : ''
  const text = (hasLast
    ? [
        `${n ? `Oi, ${n}! 🧡 Sua` : 'Oi! 🧡 Sua'} última anotação foi *${payload.last_category ? `${cat(payload.last_category)} de ` : ''}${fmtBRL(payload.last_amount)}*, no dia ${lastDate}.`,
        '',
        '🎙️ Quer colocar em dia? Pode me contar um gasto recente por áudio, do seu jeito.',
      ]
    : [
        `${n ? `Oi, ${n}! 🧡 Com` : 'Oi! 🧡 Com'} o primeiro gasto anotado, eu já começo a te mostrar para onde vai seu dinheiro. Se quiser, me conte um gasto recente por áudio.`,
      ]).concat(['', '_Se preferir não receber essas mensagens, me diga que eu te mostro onde desligar._']).join('\n')
  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'inactivity',
      title: 'Uma nova anotação, do seu jeito 🧡',
      subtitle: 'Conte seus gastos do dia em áudio ou mande a foto do cupom no WhatsApp.',
      stats: [],
      primary_cta: { label: 'Registrar um gasto', route: '/transacoes' },
    },
  }
}

// ─── Programa de Indicação ───────────────────────────────────────────────────
const PUBLIC_ORIGIN = 'https://app-axia.com.br'

export function buildLifecycleReferralLink(code: string, _source = 'lifecycle_referral'): string {
  return `${PUBLIC_ORIGIN}/convite/${encodeURIComponent(code)}`
}

function fmtUnits(n: number): string {
  return n.toLocaleString('pt-BR')
}

function renderReferralNudge(payload: any, facts: MemoryFactsMap): RenderedMessage | null {
  const code = String(payload?.referral_code ?? '').trim()
  if (!code) return null

  const name = pickName(facts, payload)
  const triggerKind = String(payload?.trigger_kind ?? 'habit')
  const factLine = String(payload?.fact_line ?? '').trim()
  const entriesCount = Number(payload?.entries_count ?? 0)
  const currentLevel = Number(payload?.current_level ?? 0)
  const everPaid = payload?.ever_paid === true
  const link = buildLifecycleReferralLink(code, 'lifecycle_referral')

  const [s1, s2, s3] = REFERRAL_LADDER
  const monthLabel2 = everPaid ? `${s2.months} mês grátis` : `${s2.months} mês a mais de Axia`
  const monthLabel3 = everPaid ? `${s3.months} meses grátis` : `${s3.months} meses a mais de Axia`

  let header: string
  let openingFact: string
  if (triggerKind === 'celebration' && factLine) {
    header = name ? `*${name}, ainda tô lembrando de ontem.* 🧡` : '*Ainda tô lembrando de ontem.* 🧡'
    openingFact = factLine
  } else if (entriesCount >= 10) {
    header = name ? `*${name}, olha o marco que você construiu.* 🧡` : '*Olha o marco que você construiu.* 🧡'
    openingFact = `Já são *${pluralEntries(entriesCount)}* organizados por aqui.`
  } else {
    return null
  }

  const progressLine =
    currentLevel === 1
      ? `Você já está no nível 1: falta *1 amigo* pra destravar *${monthLabel2}*.`
      : currentLevel === 2
        ? `Você já está no nível 2: falta *1 amigo* pra destravar *${monthLabel3}* de uma vez.`
        : null

  const msg1Lines: string[] = [
    header,
    openingFact,
    '',
    `🎁 Se você indicar amigos com seu link, eles ganham *${REFERRAL_TRIAL_DAYS} dias grátis* (sem cartão) e *${REFERRAL_DISCOUNT_PCT}% de desconto* na 1ª assinatura.`,
    '',
    'Os prêmios são liberados após o pagamento e o prazo de confirmação:',
    `🥇 1º amigo: +${fmtUnits(s1.units)} unidades extras`,
    `🥈 2º amigo: +${monthLabel2} (+${fmtUnits(s2.units)} un)`,
    `🥉 3º amigo: +${monthLabel3} (+${fmtUnits(s3.units)} un)`,
    'As unidades são saldo para usar nas funções de IA da Axia. Não equivalem a um número fixo de mensagens.',
  ]
  if (progressLine) msg1Lines.push('', progressLine)
  msg1Lines.push(
    '',
    'Deixei uma mensagem curtinha logo abaixo com o seu link. É só encaminhar pra quem você quiser. 👇',
  )

  const msg2 = [
    'Tô usando a Axia aqui no WhatsApp pra organizar minhas contas 🧡 Mando um áudio ou a foto do comprovante e ela lê os dados e me mostra os registros para conferir.',
    '',
    `Pelo meu link você ganha ${REFERRAL_TRIAL_DAYS} dias grátis (sem cartão):`,
    link,
  ].join('\n')

  return {
    whatsapp_text: msg1Lines.join('\n'),
    whatsapp_followup_text: msg2,
    inapp_payload: {
      variant: 'micro_win',
      title: 'Indique um amigo e ganhe prêmios',
      subtitle: `Seu amigo ganha ${REFERRAL_TRIAL_DAYS} dias de teste e você sobe de nível.`,
      stats: [],
      primary_cta: { label: 'Abrir meu convite', route: '/configuracoes?tab=indicacoes' },
    },
  }
}

function renderReferralSignedUp(payload: any, _facts: MemoryFactsMap): RenderedMessage {
  const friend = String(payload?.referred_first_name ?? '').trim()
  const who = friend || 'Um amigo'
  const text = [
    `Boa notícia! *${who}* acabou de entrar na Axia pelo seu convite 🎉🧡`,
    '',
    `Agora ${friend ? friend : 'essa pessoa'} tem ${REFERRAL_TRIAL_DAYS} dias pra testar tudo por aqui.`,
    'O prêmio depende do primeiro pagamento confirmado e da passagem do prazo de 8 dias, sem reembolso. Você acompanha a liberação em Minhas indicações.',
  ].join('\n')

  return {
    whatsapp_text: text,
    inapp_payload: {
      variant: 'micro_win',
      title: `${who} entrou pelo seu convite`,
      subtitle: 'Assim que assinar e passar os 8 dias, seu prêmio libera.',
      stats: [],
      primary_cta: { label: 'Ver minhas indicações', route: '/configuracoes?tab=indicacoes' },
    },
  }
}

function renderReferralConverted(payload: any, _facts: MemoryFactsMap): RenderedMessage {
  const level = payload?.level ? Number(payload.level) : null
  const units = Number(payload?.units ?? 0)
  const months = Number(payload?.months ?? 0)
  const days = Number(payload?.days ?? 0)
  const everPaid = payload?.ever_paid === true
  const appleFallback = payload?.apple_fallback === true
  const friend = String(payload?.referred_first_name ?? '').trim()
  const totalMonths = Number(payload?.total_months_year ?? months)
  const totalUnits = Number(payload?.total_units_year ?? units)
  const [, s2, s3] = REFERRAL_LADDER

  const who = friend ? `${friend} assinou` : 'Seu amigo assinou'
  const monthPhrase = (m: number) => {
    if (appleFallback) return `*+${days || m * 30} dias de acesso extra* na Axia`
    if (!everPaid) return `*${pluralMonths(m)} a mais de Axia*`
    return m === 1 ? '*1 mês grátis*' : `*+${m} meses grátis*`
  }

  let title = 'Obrigado por indicar a Axia'
  let subtitle = 'Mais um amigo começou a organizar as contas com a gente.'
  let lines: string[]

  if (level === 1) {
    title = '1º amigo confirmado: +1.000 unidades'
    subtitle = 'Mais 1 amigo e você libera 1 mês grátis.'
    const nextPrize = everPaid ? `*${s2.months} mês grátis*` : `*${s2.months} mês a mais de Axia*`
    lines = [
      `🎉 *Seu 1º amigo assinou!* (${who})`,
        '',
      `Você destravou *+${fmtUnits(units)} unidades* (válidas por 1 ano). São saldo para usar nas funções de IA da Axia.`,
      '',
      `Próximo nível: falta só *1 amigo* assinar pra você ganhar ${nextPrize} + ${fmtUnits(s2.units)} unidades.`,
    ]
  } else if (level === 2) {
    title = everPaid && !appleFallback ? '2º amigo confirmado: 1 mês grátis' : '2º amigo confirmado: +30 dias na Axia'
    subtitle = 'Mais 1 amigo e você libera +2 meses grátis de uma vez.'
    const nextPrize = everPaid ? `*+${s3.months} meses grátis*` : `*+${s3.months} meses a mais de Axia*`
    lines = [
      `🎉 *2º amigo confirmado!* (${who})`,
        '',
      `Você ganhou ${monthPhrase(months)} + *${fmtUnits(units)} unidades* (válidas por 1 ano). São saldo para usar nas funções de IA da Axia.`,
      ...(appleFallback ? ['Os dias foram somados direto ao seu acesso na Axia.'] : []),
      '',
      `Nível topo: se mais *1 amigo* assinar, você ganha ${nextPrize} de uma vez + ${fmtUnits(s3.units)} unidades.`,
    ]
  } else if (level === 3) {
    title = everPaid && !appleFallback ? 'Nível topo atingido: +2 meses grátis' : 'Nível topo atingido: +60 dias na Axia'
    subtitle = `Total no ano: ${pluralMonths(totalMonths)} e ${fmtUnits(totalUnits)} unidades.`
    lines = [
      `🏆 *Nível topo atingido!* (${who})`,
        '',
      `Você ganhou ${monthPhrase(months)} + *${fmtUnits(units)} unidades* (válidas por 1 ano). São saldo para usar nas funções de IA da Axia.`,
      ...(appleFallback ? ['Os dias foram somados direto ao seu acesso na Axia.'] : []),
      '',
      `Total conquistado nos últimos 12 meses: *${pluralMonths(Math.min(totalMonths, REFERRAL_TOTAL_MONTHS_YEAR))}* e *${fmtUnits(Math.min(totalUnits, REFERRAL_TOTAL_UNITS_YEAR))} unidades*.`,
    ]
  } else {
    lines = [
      `🧡 *Obrigada por continuar indicando a Axia!* (${who})`,
        '',
      'Você já atingiu o teto anual de prêmios dos últimos 12 meses, mas cada pessoa que você traz faz diferença de verdade. Obrigada pela confiança!',
    ]
  }

  return {
    whatsapp_text: lines.join('\n'),
    inapp_payload: {
      variant: 'micro_win',
      title,
      subtitle,
      stats: [],
      primary_cta: { label: 'Ver minhas indicações', route: '/configuracoes?tab=indicacoes' },
    },
  }
}

// ─── Trilha "Descubra a Axia" (feature_discovery) ────────────────────────────
function renderFeatureDiscovery(payload: any, facts: MemoryFactsMap): RenderedMessage | null {
  const key = String(payload?.feature_key ?? '').trim()
  if (!key) return null
  const name = pickName(facts, payload)
  const topCat = cat(payload?.top_category)
  const cardName = String(payload?.card_name ?? '').trim()
  const subVariant = String(payload?.sub_variant ?? '').trim()
  const hi = name ? `Oi, ${name}! 🧡` : 'Oi! 🧡'

  const bodies: Record<string, { title: string; route: string; lines: string[] }> = {
    audio_multi: {
      title: 'Mande vários gastos num só áudio',
      route: '/transacoes',
      lines: [
        hi,
        '',
        '🎙️ *Dica rápida pra ganhar tempo:* você não precisa mandar um gasto por vez.',
        '',
        'Pode gravar um áudio falando tudo de uma vez — eu leio os itens e te mostro os registros para conferir.',
        '',
        '👉 *Testa agora:* me manda um áudio tipo _"almoço 38, estacionamento 15 e farmácia 42"_.',
      ],
    },
    photo_receipt: {
      title: 'Anote pela foto do comprovante',
      route: '/transacoes',
      lines: [
        hi,
        '',
        '📸 *Acabou de pagar no Pix ou no cartão?* Não precisa digitar nada.',
        '',
        'É só encaminhar a foto do comprovante ou do cupom fiscal aqui pra mim — eu leio o valor, a loja e já deixo o comprovante guardado no lançamento.',
        '',
        '👉 *Testa no próximo pagamento:* tira foto ou encaminha o print direto pra cá.',
      ],
    },
    agenda_reminders: {
      title: 'Agenda e lembretes pelo WhatsApp',
      route: '/dashboard',
      lines: [
        hi,
        '',
        '⏰ *Um lugar para lembrar dos compromissos também.* Você pode me contar um evento com dia e horário.',
        '',
        'É só me dizer o que precisa lembrar e eu agendo pra você (com sincronização se você conectar o Google Agenda).',
        '',
        '👉 *Testa agora:* me manda _"me lembra amanhã às 10h de ligar pro contador"_.',
      ],
    },
    conversational_edit: {
      title: 'Corrija conversando',
      route: '/transacoes',
      lines: [
        hi,
        '',
        '✏️ *Errou um valor ou categoria?* Você não precisa abrir o app pra arrumar.',
        '',
        'É só me responder logo em seguida — tipo _"na verdade foi 45"_ ou _"coloca em lazer"_ — que eu confiro a mudança e te mostro o resultado.',
        '',
        '👉 Se quiser mudar um antigo, basta responder citando o recibo dele aqui no WhatsApp.',
      ],
    },
    card_invoice_wa: {
      title: 'Cartão e fatura pelo WhatsApp',
      route: '/cartoes',
      lines: [
        hi,
        '',
        `💳 *Vi que você já tem o cartão ${cardName || 'cadastrado'} no app.*`,
        '',
        `Quando comprar parcelado ou no crédito, é só citar o cartão no áudio ou texto — tipo _"180 em 3x no ${cardName || 'cartão'}"_ — que eu uso o cartão informado para vincular a compra e te mostro o resultado para conferir.`,
        '',
        '👉 E quando quiser saber como está a fatura do mês, é só me perguntar aqui.',
      ],
    },
    score_axia: {
      title: 'Conheça seu Score Axia do mês',
      route: '/dashboard',
      lines: [
        hi,
        '',
        '📊 *Seu Score Axia tem um lugar no painel.*',
        '',
        'Ele reúne indicadores dos seus registros do mês para ajudar você a acompanhar sua organização financeira.',
        '',
        '👉 Abra o painel para conferir a leitura disponível: https://app-axia.com.br/dashboard',
      ],
    },
    financial_queries: {
      title: 'Pergunte sobre o seu dinheiro',
      route: '/assistente',
      lines: [
        hi,
        '',
        '💬 *Sabia que você pode tirar dúvidas sobre suas contas aqui no WhatsApp?*',
        '',
        topCat
          ? `Você pode perguntar coisas como _"quanto gastei com ${topCat} este mês?"_ ou _"quais contas vencem essa semana?"_.`
          : 'Você pode perguntar coisas como _"quanto gastei no mercado este mês?"_ ou _"quais contas vencem essa semana?"_.',
        '',
        '👉 *Testa agora:* me faz uma pergunta sobre o seu mês.',
      ],
    },
    goals_dreams: {
      title: 'Transforme um plano em sonho na Axia',
      route: '/meus-sonhos',
      lines: [
        hi,
        '',
        '🌟 *Tem uma viagem, reserva ou compra grande em mente?*',
        '',
        'Na aba *Metas e Sonhos* você coloca o valor e o prazo, e a Axia calcula quanto separar por mês — acompanhando cada passo com você.',
        '',
        '👉 Quando quiser, crie seu primeiro sonho aqui: https://app-axia.com.br/meus-sonhos',
      ],
    },
    category_budgets: {
      title: 'Defina um teto por categoria',
      route: '/orcamentos',
      lines: [
        hi,
        '',
        '🎯 *Um valor de referência para acompanhar seus gastos.*',
        '',
        topCat
          ? `Crie um orçamento mensal para *${topCat}* e acompanhe quanto já usou dessa referência.`
          : 'Crie um orçamento mensal para uma categoria e acompanhe quanto já usou dessa referência.',
        '',
        '👉 Você pode configurar aqui: https://app-axia.com.br/orcamentos',
      ],
    },
    pdf_or_invite: subVariant === 'invite_member'
      ? {
        title: 'Convide quem divide o espaço com você',
        route: '/configuracoes?tab=equipe',
        lines: [
          hi,
          '',
          '👥 *Seu plano já inclui vaga pra outra pessoa participar do mesmo espaço.*',
          '',
          'Cada pessoa manda os gastos pelo próprio WhatsApp e os registros ficam no mesmo espaço, respeitando as permissões de cada pessoa.',
          '',
          '👉 Envia o convite aqui: https://app-axia.com.br/configuracoes?tab=equipe',
        ],
      }
      : {
        title: 'Importe sua fatura em PDF de uma vez',
        route: '/cartoes',
        lines: [
          hi,
          '',
          '📄 *Quer trazer todas as compras do cartão de uma vez só?*',
          '',
          'Você pode importar o PDF da fatura no app (informe a senha no app, se houver) e a Axia lê, separa cada parcela e apresenta os lançamentos identificados para você conferir.',
          '',
          '👉 Testa na sua próxima fatura: https://app-axia.com.br/cartoes',
        ],
      },
  }

  const chosen = bodies[key]
  if (!chosen) return null
  return {
    whatsapp_text: chosen.lines.join('\n'),
    inapp_payload: {
      variant: 'micro_win',
      title: chosen.title,
      subtitle: 'Dica rápida para aproveitar ainda mais a Axia.',
      stats: [],
      primary_cta: { label: 'Conhecer', route: chosen.route },
    },
  }
}

// ─── dispatcher ──────────────────────────────────────────────────────────────
export function renderMoment(
  moment: MomentType,
  payload: any,
  facts: MemoryFactsMap,
): RenderedMessage | null {
  switch (moment) {
    case 'dream_realized':
      return renderDreamRealized(payload, facts)
    case 'debt_cleared':
      return renderDebtCleared(payload, facts)
    case 'micro_win_week':
      return renderMicroWin(payload, facts)
    case 'streak_7d':
    case 'streak_21d':
    case 'streak_30d':
    case 'streak_90d':
      return renderStreak(moment, payload, facts)
    case 'user_birthday':
      return renderBirthday(payload, facts)
    case 'wrapped_anniversary':
      return renderWrappedAnniversary(payload, facts)
    case 'reunion_30d':
      return renderReunion30d(payload, facts)
    case 'farewell_30d':
      return renderFarewell30d(payload, facts)
    case 'farewell_immediate':
      return renderFarewellImmediate(payload, facts)
    // ─── Régua de boas-vindas e ativação ─────────────────────────────────────
    case 'welcome_d0':
      return renderWelcomeD0(payload, facts)
    case 'tour_d1':
      return renderTourD1(payload, facts)
    case 'first_register_celebration':
      return renderFirstRegisterCelebration(payload, facts)
    case 'discover_dreams_d3':
      return renderDiscoverDreamsD3(payload, facts)
    case 'onboarding_d2_value_tip':
      return renderOnboardingD2ValueTip(payload, facts)
    case 'onboarding_d7_summary':
      return renderOnboardingD7Summary(payload, facts)
    case 'inactivity_d3':
      return renderInactivityD3(payload, facts)
    case 'bill_due_invite':
      return renderBillDueInvite(payload, facts)
    case 'app_invite_d3':
      return renderAppInviteD3(payload, facts)
    case 'inactivity_d7':
      return renderInactivityD7(payload, facts)
    case 'inactivity_d14':
      return renderInactivityD14(payload, facts)
    case 'signup_no_org':
      return renderSignupNoOrg(payload, facts)
    // ─── Régua de cobrança ───────────────────────────────────────────────────
    // Os toques 6h/72h e D+1/D+7 vão por email (sem WA). Mantemos só o
    // WhatsApp central da cadência.
    case 'checkout_abandoned_24h':
      return renderCheckoutAbandoned24h(payload, facts)
    case 'trial_expired_d3':
      return renderTrialExpiredD3(payload, facts)
    case 'trial_ending_d2':
      return renderTrialEnding(payload, facts, false)
    case 'trial_ending_d0':
      return renderTrialEnding(payload, facts, true)
    case 'access_ended_explained':
      return {
        whatsapp_text: accessEndedInvite({
          org: payload?.org ?? {}, firstName: pickName(facts, payload) || null, messageType: payload?.message_type ?? null,
        }),
        inapp_payload: { variant: 'reunion', title: 'Seu acesso pago terminou', subtitle: 'Seus lançamentos seguem guardados no app.', stats: [], primary_cta: { label: 'Ver planos', route: '/assinar' } },
      }
    case 'expired_trial_winback':
      return renderFreeReengagement(payload, facts)
    case 'referral_nudge':
      return renderReferralNudge(payload, facts)
    case 'referral_signed_up':
      return renderReferralSignedUp(payload, facts)
    case 'referral_converted':
      return renderReferralConverted(payload, facts)
    case 'feature_discovery':
      return renderFeatureDiscovery(payload, facts)
    default:
      return null
  }
}
