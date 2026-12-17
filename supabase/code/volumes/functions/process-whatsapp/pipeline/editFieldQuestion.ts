import { currentRenderCurrency } from './render.ts'
/**
 * editFieldQuestion — quando a EDIÇÃO é certa, mas o DESTINO é do usuário.
 *
 * "Coloca aqui como gastos para oficina" é obviamente uma correção — mas de
 * quê? Título? Observação? Categoria? A Axia entende o SENTIDO e NÃO PODE
 * presumir o destino: presumir é inventar. Então ela devolve a decisão ao
 * usuário, em linguagem humana, com o lançamento nomeado.
 *
 * O número respondido é resolvido por ÍNDICE (código), e a escolha volta ao
 * pipeline como frase natural — a mesma máquina de edição roda como se o
 * usuário tivesse dito a frase inteira de primeira.
 *
 * A Axia nunca cria categoria ou subcategoria: quando o destino pedido não
 * existe, ela diz a verdade, usa a opção mais próxima e oferece os caminhos
 * reais (criar a categoria ou abrir o lançamento no app).
 *
 * PROIBIDO: montar essa pergunta a partir de campo interno rejeitado. Falha de
 * contrato é problema nosso — nunca vira menu e nunca mostra identificador.
 */


import { readState, writeState, writePendingQuestion } from '../../_shared/whatsappInterceptor.ts'

export const EDIT_FIELD_TTL_MS = 30 * 60 * 1000

/** Tela onde o usuário cria a categoria/subcategoria que faltou. */
export const CATEGORIES_SCREEN_URL = 'app-axia.com.br/configuracoes?tab=categorias'
export const TRANSACTIONS_SCREEN_URL = 'app-axia.com.br/transacoes'

function formatBrl(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: currentRenderCurrency(), minimumFractionDigits: 2 }).format(value).replace(/\u00a0/g, ' ')
}

const normalizeTerm = (value: string): string =>
  value.trim().toLocaleLowerCase('pt-BR').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/**
 * A verdade sobre o destino pedido.
 *
 * O usuário escolheu "categoria/subcategoria" e disse um termo. Se a
 * classificação aplicada não é aquele termo, a organização simplesmente não
 * tem essa categoria — e isso se diz na cara limpa, com os dois caminhos
 * reais: criar a categoria ou ajustar o lançamento no app. A Axia nunca cria
 * categoria sozinha e nunca finge que atendeu ao pé da letra.
 */
export function buildClassificationHonestyNote(args: {
  requestedTerm: string
  appliedCategory?: string | null
  appliedSubcategory?: string | null
}): string | null {
  const term = args.requestedTerm.trim()
  if (!term) return null
  const wanted = normalizeTerm(term)
  if (!wanted) return null
  const applied = [args.appliedCategory, args.appliedSubcategory]
    .filter(Boolean)
    .map((v) => normalizeTerm(String(v)))
  // Pediu e recebeu exatamente aquilo: recibo normal, sem sermão.
  if (applied.some((label) => label.includes(wanted) || wanted.includes(label))) return null

  const destino = [args.appliedCategory, args.appliedSubcategory].filter(Boolean).join(' › ')
  const onde = destino ? ` Deixei em *${destino}*, que é o mais próximo do que você me disse.` : ''
  return [
    `_Não tenho "${term}" nas suas categorias.${onde}_`,
    `_Quer criar "${term}"? 👉 *${CATEGORIES_SCREEN_URL}*_`,
    `_Prefere ajustar esse lançamento na mão? 👉 *${TRANSACTIONS_SCREEN_URL}*_`,
  ].join('\n')
}


export type EditFieldTarget = {
  index: number
  id?: string | null
  table?: string | null
  description?: string | null
  amount?: number | null
  direction?: string | null
}

export type EditFieldOption = {
  option_id: string
  index: number
  label: string
  /** Frase reintroduzida no pipeline quando esta opção é escolhida. */
  rewrite: string | null
  /**
   * Palavras que NOMEIAM a opção. Vão no <MENU_PENDENTE> para que dizer o
   * nome valha o mesmo que dizer o número (12/08/2026, trace b313a34b).
   */
  answer_words?: string[]
}


export type EditFieldChoiceSlot = {
  kind: 'edit_field_choice'
  created_at: string
  term: string
  target: EditFieldTarget
  options: EditFieldOption[]
}

/**
 * Monta a pergunta com as quatro saídas humanas. Ordem fixa: título,
 * observação, classificação, deixar como está. Sem opção inventada, sem beco
 * sem saída, sem uma linha sequer de protocolo interno.
 */
export function buildEditFieldQuestion(args: {
  term: string
  target: EditFieldTarget
}): { text: string; slot: EditFieldChoiceSlot } {
  const term = args.term.trim()
  const alvo = args.target.description?.trim()
  const valor = Number.isFinite(Number(args.target.amount)) && Number(args.target.amount) > 0
    ? formatBrl(Number(args.target.amount))
    : null
  const options: EditFieldOption[] = [
    {
      option_id: 'edit_field:description',
      index: 1,
      label: `1️⃣ *Título* — o lançamento passa a se chamar "${term}"`,
      rewrite: `muda o título desse lançamento para ${term}`,
      answer_words: ['título', 'titulo', 'nome', 'descrição'],
    },
    {
      option_id: 'edit_field:observation',
      index: 2,
      label: `2️⃣ *Observação* — guardo "${term}" como anotação`,
      rewrite: `adiciona a observação ${term} nesse lançamento`,
      answer_words: ['observação', 'observacao', 'anotação', 'nota'],
    },
    {
      option_id: 'edit_field:category',
      index: 3,
      label: `3️⃣ *Categoria ou subcategoria* — classifico como "${term}"`,
      rewrite: `muda a categoria desse lançamento para ${term}`,
      answer_words: ['categoria', 'subcategoria', 'classificação', 'classificacao'],
    },
    {
      option_id: 'edit_field:none',
      index: 4,
      label: '4️⃣ *Deixar como está*',
      rewrite: null,
      answer_words: ['deixa como está', 'deixa assim', 'nenhuma', 'nada'],
    },
  ]


  const alvoTexto = alvo
    ? `*${alvo}*${valor ? ` · *${valor}*` : ''}`
    : 'esse lançamento'
  const cabecalho = `Entendi que é sobre ${alvoTexto} — onde eu coloco "${term}"? 🤔`

  const text = `${cabecalho}\n\n${options.map((o) => o.label).join('\n')}\n\n_Responde o número que eu ajusto na hora._`


  return {
    text,
    slot: {
      kind: 'edit_field_choice',
      created_at: new Date().toISOString(),
      term,
      target: args.target,
      options,
    },
  }
}

/** Persiste a pergunta viva. Qualquer outra pergunta numerada morre aqui. */
export async function persistEditFieldQuestion(
  supabase: any,
  phone: string,
  organizationId: string,
  slot: EditFieldChoiceSlot,
): Promise<void> {
  await writePendingQuestion(supabase, phone, organizationId, 'edit_field_choice', slot)
}

/** Lê o slot vivo (respeitando TTL). Não consome. */
export async function loadEditFieldSlot(
  supabase: any,
  phone: string,
): Promise<EditFieldChoiceSlot | null> {
  const state = await readState(supabase, phone)
  const slot = state?.menu_payload?.edit_field_choice as EditFieldChoiceSlot | undefined
  if (!slot || slot.kind !== 'edit_field_choice') return null
  const ageMs = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
  if (!Number.isFinite(ageMs) || ageMs > EDIT_FIELD_TTL_MS) return null
  return slot
}

export async function clearEditFieldSlot(
  supabase: any,
  phone: string,
  organizationId: string,
): Promise<void> {
  const state = await readState(supabase, phone)
  const payload = (state?.menu_payload && typeof state.menu_payload === 'object')
    ? { ...state.menu_payload as Record<string, unknown> }
    : {}
  delete payload.edit_field_choice
  await writeState(supabase, phone, organizationId, { menu_payload: payload })
}

/**
 * Número dito → opção. Menu que o próprio sistema numerou é ÍNDICE, nunca
 * interpretação do modelo (mesma regra do menu de cartão).
 */
export function resolveEditFieldByNumber(
  slot: EditFieldChoiceSlot,
  message: string,
): EditFieldOption | null {
  const raw = String(message ?? '')
    .replace(/[\u0030-\u0039]\uFE0F?\u20E3/g, (m) => m[0])
    .trim()
    .toLowerCase()
  const match = raw.match(/^(?:op(?:ç|c)(?:ão|ao)\s*)?(\d{1,2})[.)°º]?$/)
  if (!match) return null
  const wanted = Number(match[1])
  return slot.options.find((o) => o.index === wanted) ?? null
}

/**
 * O usuário JÁ escolheu o destino e o turno voltaria a montar a mesma
 * pergunta (12/08/2026, trace 0211ad23: resposta "3" caiu no laço e o dedup
 * de 90s engoliu o reenvio — silêncio total). Perguntar de novo é falha; o
 * que cabe aqui é a verdade sobre o que impediu a mudança e os caminhos
 * reais. Nunca a mesma frase, nunca mudo.
 */
export function buildEditFieldUnresolvedReply(args: {
  term: string
  optionId: string
  targetDescription?: string | null
}): string {
  const term = args.term.trim()
  const alvo = args.targetDescription?.trim()
  const alvoTexto = alvo ? `*${alvo}*` : 'esse lançamento'

  if (args.optionId === 'edit_field:category') {
    return [
      `Fui classificar ${alvoTexto} e não achei "${term}" nas suas categorias — por isso deixei como estava, sem inventar prateleira. 😕`,
      '',
      `_Quer criar "${term}"? 👉 *${CATEGORIES_SCREEN_URL}*_`,
      `_Prefere escolher uma que já existe? Me diz o nome dela que eu troco na hora._`,
    ].join('\n')
  }

  if (args.optionId === 'edit_field:observation') {
    return `Não consegui guardar "${term}" como observação de ${alvoTexto} agora e não mudei nada. 😕 Me manda de novo em instantes?`
  }

  return `Não consegui renomear ${alvoTexto} para "${term}" agora e não mudei nada. 😕 Me manda de novo em instantes?`
}
