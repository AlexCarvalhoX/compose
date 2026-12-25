/**
 * contextEnvelope — UMA leitura de contexto por turno.
 *
 * Substitui as ~28 leituras espalhadas pelo pipeline atual. Tudo que a IA
 * precisa saber pra decidir o turno inteiro numa passada só:
 *
 *   - catálogo de categorias e subcategorias do org (pares L1 › L2 juntos)
 *   - cartões com nome/bandeira/final
 *   - LANÇAMENTOS RECENTES NUMERADOS (1, 2, 3…) — base do cancelamento por índice
 *   - último lançamento (alvo natural de edição)
 *   - preferência de status da org (pago | pendente)
 *   - últimas falas da Axia (anti-repetição / anti-alucinação)
 *
 * Regras:
 *  - Nunca lança. Falha vira envelope degradado, nunca exceção.
 *  - Determinístico: mesma entrada → mesmo bloco de texto.
 *  - Não decide nada. Só informa.
 */

import { loadMemberScope, OPEN_SCOPE, type MemberScope } from '../../_shared/whatsapp/memberScope.ts'
import { getOrgCards, type OrgCardLite } from '../../_shared/whatsapp/orgCards.ts'
import { defaultWorkspace, resolveWorkspaceOrgId } from './workspaceRouting.ts'

import { getWaStatusDefault } from '../../_shared/whatsapp/waStatusDefault.ts'
import { loadTurnMemory, reconcileTurnMemory, renderTurnMemoryBlock, type TurnMemoryRow } from './turnMemory.ts'
import { readState } from '../../_shared/whatsappInterceptor.ts'
import { CARD_CHOICE_TTL_MS, type CardChoiceSlot } from './cardQuestion.ts'
import { SUBCATEGORY_CHOICE_TTL_MS } from './classificationDispute.ts'
import { STATUS_DECISION_TTL_MS } from './statusDecisionQuestion.ts'
import { EDIT_FIELD_TTL_MS } from './editFieldQuestion.ts'
import { normalizeCategoriaSlug } from '../../_shared/categorySlug.ts'
import { todayBRT } from '../../_shared/dateUtils.ts'
import { instantToLocal } from '../../_shared/agenda/agendaTime.ts'





/**
 * Alvo concreto e editável que um fato do turno (mídia, edição nativa) já
 * produziu. O modelo precisa saber QUAL lançamento existe — dizer só
 * "já virou lançamento" o obriga a adivinhar (trace 6da9dba9).
 */
export interface MediaTarget {
  index: number
  description: string
  amount: number
  category: string | null
  subcategory: string | null
  date: string | null
}

/** Nome próprio que a organização já usou, com a classificação que ela deu. */
export interface KnownName {
  id: string
  name: string
  category: string | null
  subcategory: string | null
  uses: number
}

export interface NumberedEntry {
  index: number
  id: string
  /** Org REAL da linha. Com 2+ espaços o envelope enxerga as orgs do usuário
   * e o committer usa isto como alvo de edição/cancelamento (Move I.16 B). */
  org_id?: string
  table: 'contas_pagar' | 'contas_receber'
  description: string
  /** Valor TOTAL da operação (soma da série quando parcelado). */
  amount: number
  category: string | null
  subcategory: string | null
  status: string | null
  date: string | null
  /** Data efetiva de pagamento (`data_pagamento`) ou recebimento (`data_recebimento`). */
  payment_date?: string | null
  created_at: string | null
  updated_at: string | null
  /** Âncora durável da mensagem que originou o lançamento. */
  source_message_id: string | null
  origin_transaction_id: string | null
  recurrence_group_id: string | null
  installment_number: number | null
  installment_count: number | null
  credit_card_id: string | null
  direction: 'expense' | 'income'
  observation?: string | null
  /** IDs de todas as linhas da mesma operação (parcelas incluídas). */
  row_ids: string[]
  /**
   * Parcelas AINDA EM ABERTO da mesma operação, com data e id. Sem isso o
   * modelo via "InCruises 13x" e nenhuma data: "esta conta de 46 já paguei"
   * virava escolha às cegas e a Axia respondeu sem dizer QUAL parcela
   * (14/08/2026, +351 915 510 863). Dado puro — quem escolhe é o modelo.
   */
  open_installments?: Array<{
    id: string
    date: string | null
    installment_number: number | null
    status: string | null
  }>
}


export interface ContextEnvelope {
  /**
   * Move I.43 — agenda de QUEM mandou a mensagem (fato do banco, carregado no
   * pipeline com o user_id). Ausente = bloco não renderiza.
   */
  agenda?: import('../../_shared/agenda/agendaWrite.ts').AgendaContext
  /**
   * Relógio congelado da bancada de provas (ms UTC do momento em que o caso
   * foi capturado). Produção NUNCA preenche — `findOpenQuestion` usa `Date.now()`.
   */
  bench_now_ms?: number
  organization_id: string
  phone: string
  /** slug L1 → nomes de L2 */
  categories: Record<string, string[]>
  /** slug L1 → tipo ('pagar' | 'receber' | 'ambos') */
  category_types: Record<string, string>
  /** slug L1 → label de exibição */
  category_labels: Record<string, string>
  /** `${slugL1}:${slugL2}` → nome humano da L2 (recibo nunca imprime slug) */
  subcategory_labels: Record<string, string>
  /**
   * Identidade do catálogo: `s7` → { category: 'salario', subcategory: 'Receita' }.
   *
   * O modelo escolhe a L2 pelo ID, não pelo texto. Sem isso, qualquer forma
   * não prevista ("outros_receita", plural, slug, acento) morria no casamento
   * de string e o item saía sem L2 (trace 06/08/2026 11:03).
   */
  catalog_ids?: Record<string, { category: string; subcategory: string }>
  /** `${slugL1}:${nomeL2 minúsculo}` → id do catálogo (usado só na renderização). */
  catalog_id_by_option?: Record<string, string>
  /** I.58: id da categoria inteira (c*), só para consulta. */
  category_ids?: Record<string, { category: string }>
  category_id_by_slug?: Record<string, string>
  /**
   * Origem da opção do catálogo — `custom` é ontologia criada por ESTA
   * organização, `native` é a do sistema. As RPCs sempre devolveram
   * `is_native`; até 08/08/2026 o envelope descartava esse fato e o modelo
   * via nativa e customizada como opções indistinguíveis.
   *
   * L1: chave = slug. L2: chave = `${slugL1}:${nomeL2 minúsculo}`.
   */
  category_origin?: Record<string, 'custom' | 'native'>
  subcategory_origin?: Record<string, 'custom' | 'native'>
  /**
   * Nomes que ESTA organização já registrou (6 meses). É a fonte de verdade da
   * GRAFIA: áudio chega por som ("cranchrol") e o título tem que sair como o
   * usuário já escreve ("Crunchyroll"), com a classificação que ele já usou.
   */
  known_names?: KnownName[]
  /** `n3` → nome conhecido (o modelo escolhe pelo id, o código só traduz). */
  known_name_by_id?: Record<string, KnownName>
  /**
   * Espaços do usuário (2+ memberships ativas), ofertados ao modelo como
   * `w1`/`w2` no bloco <ESPACOS> (Move I.16). Etapa B — ativo: o DESTINO
   * PADRÃO é o espaço PESSOAL (o primeiro com type !== 'company'; o
   * carregador em index.ts já ordena pessoal primeiro). Sem sinal na fala,
   * o lançamento grava no pessoal — nunca na empresa por acidente.
   */
  workspaces?: Array<{ id: string; orgId: string; name: string; type: string; isDefault?: boolean }>




  /**
   * Move I.23: org de onde saíram catálogo, cartões, preferência de status e
   * nomes conhecidos — a org que de fato GRAVA sem citação (espaço pessoal),
   * nunca a org do painel. `organization_id` continua sendo a org da conversa.
   */
  catalog_org_id?: string

  /**
   * Cartões de TODOS os espaços do usuário (Move I.23). `org_id`/`workspace_id`
   * são fato: citar um cartão da empresa PROVA o espaço do lançamento.
   */
  cards: Array<OrgCardLite & { org_id?: string; workspace_id?: string }>

  recent_entries: NumberedEntry[]
  last_entry: NumberedEntry | null
  status_preference: 'pago' | 'pendente' | null
  recent_bot_lines: string[]
  /**
   * Diálogo recente COMPLETO (usuário + Axia), em ordem cronológica. Sem os
   * dois lados o modelo não enxerga o par pergunta→resposta e repete convite,
   * repergunta o que já foi dito e responde cardápio a um "bora" (auditoria
   * 11/08/2026, conversa +351 915 510 863).
   */
  recent_dialog?: Array<{ role: 'user' | 'assistant'; content: string; created_at: string }>
  learned_rules: Array<{
    keyword: string
    category: string
    subcategory: string | null
    type: string | null
    correction_count: number
  }>
  /** Memória curta: o que foi dito e alterado nos últimos turnos. */
  turn_memory: TurnMemoryRow[]
  /**
   * Menu numérico ainda aberto (dentro do TTL). Vai pro prompt como CONTEXTO:
   * quem resolve "2", "a segunda" ou "registra mesmo assim" é o modelo, não
   * uma rota determinística por dígito.
   */
  pending_menu: PendingMenu | null
  /**
   * Fase 3b — o usuário respondeu CITANDO uma resposta minha e o sistema sabe
   * qual lançamento aquela resposta gerou. É FATO, não interpretação: o código
   * só diz "ele apontou o dedo para o item N"; quem lê a frase é o modelo.
   */
  quoted_target?: {
    index: number
    description: string
    amount: number
  } | null
  /**
   * O usuário citou uma MÍDIA que ele mesmo mandou (imagem/áudio já lida). O
   * código entrega a leitura salva e o ALVO concreto que ela gerou;
   * interpretar se o texto é legenda, correção ou assunto novo continua sendo
   * trabalho seu.
   */
  quoted_media?: {
    source: 'audio' | 'image'
    reading: string
    had_entry: boolean
    targets?: MediaTarget[]
  } | null
  /**
   * Não houve citação, mas houve uma mídia lida há pouco neste mesmo telefone.
   * É PISTA, não ordem: o modelo decide se o texto de agora fala dela.
   */
  recent_media?: {
    source: 'audio' | 'image'
    reading: string
    had_entry: boolean
    minutes_ago: number
    targets?: MediaTarget[]
  } | null
  /** O usuário EDITOU no WhatsApp uma mensagem que já virou turno aqui. */
  native_edit?: {
    original_message_id: string
    targets?: MediaTarget[]
  } | null
  degraded: boolean
}





export interface PendingMenuOption {
  /** Identificador estável consumido pelo executor (ex.: 'media_dedup_ignore'). */
  option_id: string
  /** Número EXIBIDO ao usuário. O modelo copia o option_id da MESMA linha. */
  index?: number
  /** Texto literal que o usuário viu. */
  label: string
  /**
   * Palavras que NOMEIAM esta opção. Dizer o nome vale o mesmo que dizer o
   * número (12/08/2026, trace b313a34b: "subcategoria" respondida a um menu
   * aberto virou consulta `subcategories_list`). Não é interpretação: é a
   * legenda do próprio menu, escrita no envelope em vez de adivinhada.
   */
  answer_words?: string[]
}



export interface PendingMenu {
  source: string
  options: PendingMenuOption[]
  created_at: string
  ttl_ms: number
}



const RECENT_LIMIT = 12
/** Mensagens de diálogo (usuário + Axia) carregadas por turno. */
const DIALOG_LIMIT = 14
/** Teto de caracteres do bloco de conversa — custo previsível sem cegar. */
const DIALOG_CHAR_BUDGET = 2600
/** Últimas falas que entram INTEIRAS; as anteriores entram resumidas. */
const DIALOG_FULL_TAIL = 4
/** Nomes próprios já usados pela org enviados ao modelo (prefixo cacheável). */
const KNOWN_NAMES_LIMIT = 40
const RECENT_WINDOW_HOURS = 48
/**
 * Move I.54: pendentes antigos entram no MESMO bloco depois dos recentes.
 * "Recebi o salário" só casa com o salário em aberto se a IA enxergar a linha
 * (antes, só o que foi criado nas últimas 48h chegava ao modelo).
 */
const OPEN_ENTRIES_LIMIT = 5
const OPEN_WINDOW_PAST_DAYS = 45
const OPEN_WINDOW_FUTURE_DAYS = 10
const OPEN_STATUSES = ['pendente', 'vencido', 'atrasado']
function shiftIsoDate(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** "há 7 s", "há 2 min" — idade do lançamento gravado, só fato. */
function registeredAgo(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (sec < 60) return `há ${sec} s`
  return agoLabel(iso)
}

/** "há 2 min", "há 3 h", "ontem" — só fato, sem interpretação. */
function agoLabel(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const min = Math.max(0, Math.round((Date.now() - ts) / 60000))
  if (min < 1) return 'agora'
  if (min < 60) return `há ${min} min`
  const h = Math.round(min / 60)
  if (h < 24) return `há ${h} h`
  return `há ${Math.round(h / 24)} d`
}

/**
 * Transcrição do diálogo recente — OS DOIS LADOS, em ordem cronológica.
 *
 * Sem isso o modelo só via as próprias falas e não enxergava o par
 * pergunta→resposta: repetia convite, reperguntava o já dito e respondia
 * cardápio a um "bora" que aceitava a oferta dela mesma.
 *
 * Aqui não se interpreta nada: é transcrição com carimbo de tempo, cortada por
 * um teto de caracteres (as últimas falas inteiras, as antigas resumidas).
 */
export function renderRecentDialogBlock(
  dialog: Array<{ role: 'user' | 'assistant'; content: string; created_at: string }>,
): string {
  const rows = (dialog ?? []).filter((r) => r?.content?.trim())
  if (rows.length === 0) return ''

  const tailStart = Math.max(0, rows.length - DIALOG_FULL_TAIL)
  const lines: string[] = []
  let budget = DIALOG_CHAR_BUDGET
  // Preenche do mais recente pro mais antigo para o teto sacrificar o velho.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    const who = row.role === 'user' ? 'USUÁRIO' : 'AXIA'
    const limit = i >= tailStart ? 600 : 180
    const text = row.content.replace(/\s+/g, ' ').trim()
    const clipped = text.length > limit ? `${text.slice(0, limit)}…` : text
    const when = agoLabel(row.created_at)
    const line = `${who}${when ? ` (${when})` : ''}: ${clipped}`
    if (line.length > budget) break
    budget -= line.length
    lines.unshift(line)
  }
  if (lines.length === 0) return ''

  return [
    '<CONVERSA_RECENTE>',
    ...lines,
    '</CONVERSA_RECENTE>',
    'Essa é a conversa de verdade, na ordem em que aconteceu. Leia antes de responder.',
    'Se a última fala minha ofereceu algo ("quer que eu…?", "bora checar?") e a mensagem de agora é aceite ("bora", "sim", "pode ser", "quero", "manda"), EXECUTE a consulta oferecida — nunca devolva um cardápio de opções.',
    'É PROIBIDO repetir pergunta, convite ou CTA que já aparece aí em cima. Se o usuário não respondeu, escolha a melhor leitura e entregue o dado.',
    'Se já houve duas trocas sem entregar número nenhum, pare de oferecer: entregue o panorama mais provável e diga o que você fez.',
  ].join('\n')
}

/**
 * Pergunta que EU deixei em aberto no turno anterior.
 *
 * É FATO, não interpretação: o turno anterior terminou pedindo alguma coisa
 * (`action = 'perguntar'` / parada em clarification) e a minha última fala foi
 * uma pergunta. O bloco entrega isso ao modelo; quem decide se a mensagem de
 * agora responde àquilo continua sendo o modelo, numa passada só.
 *
 * Nasceu do caso real de 19/08/2026 (traces ddfbdffb → 0d23894d): o áudio
 * cortou no fim, eu perguntei os centavos, o usuário citou o áudio dizendo
 * "Faltou esse" — e eu respondi que aquilo estava fora do meu escopo.
 */
export interface OpenQuestion {
  question: string
  minutes_ago: number
  source: 'text' | 'audio' | 'image'
  /** Leitura da mídia que originou a pergunta, quando havia mídia. */
  reading: string | null
  /** Fala literal do usuário no exato turno que abriu a pergunta (raw_text/transcript). */
  user_text: string | null
  stop_reason?: string | null
}

const OPEN_QUESTION_WINDOW_MIN = 45

export function findOpenQuestion(env: ContextEnvelope): OpenQuestion | null {
  const previous = (env.turn_memory ?? [])[0]
  if (!previous) return null
  const perguntou = previous.action === 'perguntar'
    || /clarification|edit_field_question|card_question|question|plan_amount_unanchored|same_amount_edit_clarification/i.test(String(previous.stop_reason ?? ''))
  if (!perguntou) return null

  const askedAt = Date.parse(String(previous.created_at ?? ''))
  if (!Number.isFinite(askedAt)) return null
  const nowMs = typeof env.bench_now_ms === 'number' && Number.isFinite(env.bench_now_ms)
    ? env.bench_now_ms
    : Date.now()
  const minutes = Math.max(0, Math.round((nowMs - askedAt) / 60_000))
  if (minutes > OPEN_QUESTION_WINDOW_MIN) return null

  const lastAssistant = [...(env.recent_dialog ?? [])]
    .reverse()
    .find((row) => row.role === 'assistant' && row.content.trim())
  const question = (lastAssistant?.content ?? '').trim()
  // `plan_amount_unanchored` usa frase fixa sem '?' ("Me diz só o valor que eu
  // registro agora."), e `action === 'perguntar'` já declara o turno de pergunta.
  const isExplicitQuestionTurn = previous.action === 'perguntar'
    || String(previous.stop_reason ?? '') === 'plan_amount_unanchored'
  if (!question || (!isExplicitQuestionTurn && !question.includes('?'))) return null

  const reading = (previous.transcript ?? '').trim() || null
  const userText = (previous.raw_text ?? '').trim() || reading || null

  return {
    question: question.slice(0, 400),
    minutes_ago: minutes,
    source: (previous.source ?? 'text') as 'text' | 'audio' | 'image',
    reading,
    user_text: userText,
    stop_reason: previous.stop_reason ? String(previous.stop_reason) : null,
  }
}

/**
 * Decisão binária diante de um fato que JÁ virou lançamento. Fica num só lugar
 * para mídia citada e mídia recente dizerem exatamente a mesma coisa.
 */
const DECISAO_COM_ALVO = [
  'Essa mídia JÁ virou o(s) lançamento(s) acima — o alvo existe e é editável.',
  '(A regra da decisão está em CRITICAL_BLOCK:linked_target_is_edit.)',
].join('\n')

/** Lista os alvos editáveis que um fato do turno já produziu. */
function renderMediaTargets(targets?: MediaTarget[]): string {
  if (!targets || !targets.length) return ''
  const lines = targets.map((t) => {
    const cat = [t.category, t.subcategory].filter(Boolean).join(' › ') || '—'
    const data = t.date ? ` — ${t.date}` : ''
    return `${t.index}. ${t.description || '—'} — R$ ${t.amount.toFixed(2)} — ${cat}${data}`
  })
  return ['<ALVO_JA_LANCADO>', ...lines, '</ALVO_JA_LANCADO>'].join('\n')
}


function toNumber(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export async function buildContextEnvelope(args: {
  supabase: any
  phone: string
  organization_id: string
  /** Espaços do usuário (2+ memberships), vindos do resolvePhoneUser. */
  workspaces?: Array<{ id: string; orgId: string; name: string; type: string; isDefault?: boolean }>
  /** Quem escreveu: colaborador de empresa sem permissão só enxerga o que é dele. */
  user_id?: string
  /** Relógio congelado exclusivo da bancada quando o caso não salvou snapshot de recent_entries. */
  asOfIso?: string | null
}): Promise<ContextEnvelope> {
  const { supabase, phone, organization_id } = args
  const empty: ContextEnvelope = {
    organization_id,
    phone,
    categories: {},
    category_types: {},
    category_labels: {},
    subcategory_labels: {},
    catalog_ids: {},
    catalog_id_by_option: {},
    category_ids: {},
    category_id_by_slug: {},
    category_origin: {},
    subcategory_origin: {},
    cards: [],


    recent_entries: [],
    last_entry: null,
    status_preference: null,
    recent_bot_lines: [],
    recent_dialog: [],
    learned_rules: [],
    turn_memory: [],
    pending_menu: null,
    quoted_target: null,


    degraded: true,
  }
  if (!supabase || !organization_id) return empty

  const parsedAsOf = args.asOfIso ? Date.parse(args.asOfIso) : NaN
  const asOfIsoValid = Number.isFinite(parsedAsOf) ? new Date(parsedAsOf).toISOString() : null
  const refMs = asOfIsoValid ? parsedAsOf : Date.now()
  const sinceIso = new Date(refMs - RECENT_WINDOW_HOURS * 3600_000).toISOString()

  try {
    // Move I.16 (Etapa B): com múltiplos espaços o envelope enxerga os
    // lançamentos de TODAS as orgs do usuário — "apaga o açaí" acha o item
    // mesmo quando ele foi gravado na empresa. org_id viaja no NumberedEntry
    // e o committer usa como alvo da edição/cancelamento.

    // Move I.23: catálogo, cartões, preferência e grafia descrevem o espaço que
    // GRAVA sem citação (resolveWorkspaceOrgId), não a org aberta no painel.
    // Envelope descrevendo outro espaço não é contexto, é ruído — e derrubava o
    // commit com `category_not_in_catalog` quando a L1/L2 era customizada da
    // empresa e o destino era o pessoal.
    const catalogOrgId = resolveWorkspaceOrgId(args.workspaces, undefined, organization_id).orgId
    const recentOrgIds = args.workspaces && args.workspaces.length > 1
      ? args.workspaces.map((w) => w.orgId)
      : [organization_id]
    const cardOrgIds = args.workspaces && args.workspaces.length > 1
      ? args.workspaces.map((w) => w.orgId)
      : [catalogOrgId]
    const openToday = todayBRT()
    const openFrom = shiftIsoDate(openToday, -OPEN_WINDOW_PAST_DAYS)
    const openTo = shiftIsoDate(openToday, OPEN_WINDOW_FUTURE_DAYS)
    const pagarQueryBase = supabase
      .from('contas_pagar')
      .select('id, organization_id, descricao, valor, categoria, subcategoria, status, data_vencimento, data_pagamento, created_at, updated_at, source_message_id, origin_transaction_id, recurrence_group_id, parcela_atual, total_parcelas, user_id, credit_card_id, observacoes')
      .in('organization_id', recentOrgIds)
      .gte('created_at', sinceIso)
    const pagarQuery = (asOfIsoValid ? pagarQueryBase.lt('created_at', asOfIsoValid) : pagarQueryBase)
      .order('created_at', { ascending: false })
      .limit(RECENT_LIMIT)
    const receberQueryBase = supabase
      .from('contas_receber')
      .select('id, organization_id, descricao, valor, categoria, subcategoria, status, data_vencimento, data_recebimento, created_at, updated_at, source_message_id, origin_transaction_id, recurrence_group_id, parcela_atual, total_parcelas, user_id, observacoes')
      .in('organization_id', recentOrgIds)
      .gte('created_at', sinceIso)
    const receberQuery = (asOfIsoValid ? receberQueryBase.lt('created_at', asOfIsoValid) : receberQueryBase)
      .order('created_at', { ascending: false })
      .limit(RECENT_LIMIT)
    const [catsRes, subsRes, cardsPerOrg, pagarRes, receberRes, orgRes, rulesRes, botRes, turnMemory, pendingMenu, knownRes, openPagarRes, openReceberRes] = await Promise.all([
      supabase.rpc('get_categories_for_org', { p_org_id: catalogOrgId }),
      supabase.rpc('get_subcategories_for_org', { p_org_id: catalogOrgId }),
      Promise.all(cardOrgIds.map(async (orgId) => {
        const list = await getOrgCards(supabase, orgId)
        const ws = args.workspaces?.find((w) => w.orgId === orgId)
        return list.map((c) => ({ ...c, org_id: orgId, workspace_id: ws?.id }))
      })).then((groups) => groups.flat()),
      pagarQuery,
      receberQuery,
      getWaStatusDefault(supabase, catalogOrgId, 'expense'),
      supabase
        .from('classification_rules')
        .select('keyword, categoria, subcategoria, tipo, correction_count')
        .eq('organization_id', catalogOrgId)
        .order('correction_count', { ascending: false })
        .order('last_corrected_at', { ascending: false })
        .limit(80),
      supabase
        .from('whatsapp_conversations')
        .select('role, content, created_at')
        .eq('organization_id', organization_id)
        .eq('phone', phone)
        .in('role', ['user', 'assistant'])
        .order('created_at', { ascending: false })
        .limit(DIALOG_LIMIT),
      loadTurnMemory({ supabase, organization_id, phone, limit: 4 }),
      loadPendingMenu(supabase, phone),
      supabase.rpc('get_org_known_names', { p_org_id: catalogOrgId, p_limit: KNOWN_NAMES_LIMIT }),
      // Compra no cartão não se baixa sozinha (I.36): fica fora dos pendentes.
      supabase
        .from('contas_pagar')
        .select('id, organization_id, descricao, valor, categoria, subcategoria, status, data_vencimento, data_pagamento, created_at, updated_at, source_message_id, origin_transaction_id, recurrence_group_id, parcela_atual, total_parcelas, user_id, credit_card_id, observacoes')
        .in('organization_id', recentOrgIds)
        .in('status', OPEN_STATUSES)
        .is('credit_card_id', null)
        .gte('data_vencimento', openFrom)
        .lte('data_vencimento', openTo)
        .order('data_vencimento', { ascending: true })
        .limit(OPEN_ENTRIES_LIMIT),
      // `contas_receber` não tem credit_card_id (guard query-columns-exist).
      supabase
        .from('contas_receber')
        .select('id, organization_id, descricao, valor, categoria, subcategoria, status, data_vencimento, data_recebimento, created_at, updated_at, source_message_id, origin_transaction_id, recurrence_group_id, parcela_atual, total_parcelas, user_id, observacoes')
        .in('organization_id', recentOrgIds)
        .in('status', OPEN_STATUSES)
        .gte('data_vencimento', openFrom)
        .lte('data_vencimento', openTo)
        .order('data_vencimento', { ascending: true })
        .limit(OPEN_ENTRIES_LIMIT),
    ])
    // Escopo do colaborador (memberScope): em empresa, sem permissão, a IA só
    // vê os lançamentos DELE e não vê os cartões da empresa — nunca cita nem
    // mexe no que é do dono ou de colega.
    const scopeByOrg = new Map<string, MemberScope>()
    await Promise.all(Array.from(new Set([...recentOrgIds, ...cardOrgIds])).map(async (orgId) => {
      const ws = args.workspaces?.find((w) => w.orgId === orgId)
      if (ws && ws.type !== 'company') { scopeByOrg.set(orgId, OPEN_SCOPE); return }
      scopeByOrg.set(orgId, args.user_id ? await loadMemberScope(supabase, args.user_id, orgId) : OPEN_SCOPE)
    }))
    const visibleRow = (row: any) => {
      const scope = scopeByOrg.get(row?.organization_id) ?? OPEN_SCOPE
      return scope.canViewOthers || row?.user_id === args.user_id
    }
    for (const res of [pagarRes, receberRes, openPagarRes, openReceberRes] as any[]) {
      if (res && Array.isArray(res.data)) res.data = res.data.filter(visibleRow)
    }
    const cards = cardsPerOrg.filter((c: any) => (scopeByOrg.get(c.org_id) ?? OPEN_SCOPE).canViewCards)

    const categories: Record<string, string[]> = {}
    const category_types: Record<string, string> = {}
    const category_labels: Record<string, string> = {}
    const subcategory_labels: Record<string, string> = {}
    // A origem é FATO vindo das RPCs (`is_native`). Só é entregue ao modelo —
    // nenhuma decisão de classificação acontece aqui.
    const category_origin: Record<string, 'custom' | 'native'> = {}
    const subcategory_origin: Record<string, 'custom' | 'native'> = {}
    const originOf = (row: any): 'custom' | 'native' => (row?.is_native === false ? 'custom' : 'native')



    for (const c of catsRes?.data ?? []) {
      const slug = c.slug || String(c.nome ?? '').toLowerCase()
      if (!slug) continue
      categories[slug] = categories[slug] ?? []
      // Identidade de L1 é slug + tipo: "Outros (pagar)" e "Outros (receber)"
      // compartilham o slug. Enquanto o último `tipo` lido vencia, o item de
      // despesa era recusado por `catalog_id_direction_mismatch`. Duas direções
      // no mesmo slug = a L1 aceita as duas.
      const tipo = c.tipo || 'ambos'
      const previousTipo = category_types[slug]
      category_types[slug] = !previousTipo || previousTipo === tipo ? tipo : 'ambos'
      category_labels[slug] = c.nome ?? slug
      // Cópia da organização com o mesmo slug da nativa: a identidade da org vence.
      if (originOf(c) === 'custom' || !category_origin[slug]) category_origin[slug] = originOf(c)
    }

    // Mesma L2 nativa + cópia da org apareciam DUAS vezes no catálogo do turno
    // ("Combustível" duplicado em transporte) — o modelo via a mesma escolha em
    // duplicidade e gastávamos dois ids nela. Dedup por nome normalizado.
    //
    // Quem sobrevive à dedup deixou de ser sorteio alfabético (a RPC ordena por
    // nome): entre nativa e customizada com o MESMO nome no mesmo L1, a linha
    // da organização é a que fica com a identidade do catálogo.
    const seenSubKeys = new Set<string>()
    const normSubName = (v: string) =>
      v.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    // L1 fantasma: enquanto a chave nascia da própria L2, subcategoria apontando
    // para categoria inexistente criava uma opção que o banco recusa no commit
    // (`category_not_in_catalog`, trace c44eef78). O catálogo do turno só pode
    // conter L1 que existe de verdade no catálogo da organização.
    let orphanSubs = 0
    for (const s of subsRes?.data ?? []) {
      const cat = s.categoria
      if (!cat) continue
      if (!categories[cat]) { orphanSubs++; continue }

      const nome = s.nome ? String(s.nome) : null
      if (nome) {
        const key = `${cat}:${normSubName(nome)}`
        const origin = originOf(s)
        if (!seenSubKeys.has(key)) {
          seenSubKeys.add(key)
          categories[cat].push(nome)
          subcategory_origin[`${cat}:${nome.toLowerCase()}`] = origin
        } else if (origin === 'custom') {
          // A nativa já entrou com o mesmo nome — a versão da organização
          // assume a opção (mesmo texto, identidade da org).
          const previous = categories[cat].find((n) => normSubName(n) === normSubName(nome))
          if (previous) {
            delete subcategory_origin[`${cat}:${previous.toLowerCase()}`]
            categories[cat] = categories[cat].map((n) => (normSubName(n) === normSubName(nome) ? nome : n))
          }
          subcategory_origin[`${cat}:${nome.toLowerCase()}`] = 'custom'
        }
        // Recibo nunca imprime slug: guardamos o nome humano de cada L2 indexado
        // pelo slug E pelo próprio nome (o plano pode devolver qualquer um dos dois).
        if (s.slug) subcategory_labels[`${cat}:${String(s.slug).toLowerCase()}`] = nome
        subcategory_labels[`${cat}:${nome.toLowerCase()}`] = nome
      }
    }
    if (orphanSubs) {
      console.info('[subcategory_orphan_l1]', JSON.stringify({ dropped: orphanSubs }))
    }



    // Identidade do catálogo: cada L2 ganha um id estável no turno. É por esse
    // id que o modelo escolhe — o código nunca mais interpreta a forma do texto.
    const catalog_ids: Record<string, { category: string; subcategory: string }> = {}
    const catalog_id_by_option: Record<string, string> = {}
    // I.58: categoria INTEIRA também tem identidade (c1..cN) — só para
    // consulta ("quanto gastei em alimentação?"). Gravação continua só com s*.
    const category_ids: Record<string, { category: string }> = {}
    const category_id_by_slug: Record<string, string> = {}
    let categorySeq = 0
    for (const cat of Object.keys(categories)) {
      const cid = `c${++categorySeq}`
      category_ids[cid] = { category: cat }
      category_id_by_slug[cat.toLowerCase()] = cid
    }
    let catalogSeq = 0
    for (const [cat, subs] of Object.entries(categories)) {
      for (const sub of Array.from(new Set(subs))) {
        const key = `${cat}:${sub.trim().toLowerCase()}`
        if (catalog_id_by_option[key]) continue
        const id = `s${++catalogSeq}`
        catalog_ids[id] = { category: cat, subcategory: sub }
        catalog_id_by_option[key] = id
      }
    }

    // Nomes já usados pela organização: identidade `n1..nN`. O modelo escolhe
    // pelo id; o código só traduz no nome literal que o usuário já escreve.
    const known_names: KnownName[] = []
    const known_name_by_id: Record<string, KnownName> = {}
    let knownSeq = 0
    for (const row of knownRes?.data ?? []) {
      const name = String(row?.nome ?? '').trim()
      if (!name) continue
      const known: KnownName = {
        id: `n${++knownSeq}`,
        name,
        category: row?.categoria ? String(row.categoria) : null,
        subcategory: row?.subcategoria ? String(row.subcategoria) : null,
        uses: Number(row?.usos ?? 1),
      }
      known_names.push(known)
      known_name_by_id[known.id] = known
    }



    const rows: NumberedEntry[] = []
    const pushRow = (r: any, table: 'contas_pagar' | 'contas_receber') => {
      rows.push({
        index: 0,
        id: r.id,
        org_id: r.organization_id ?? undefined,
        table,
        description: r.descricao ?? '',
        amount: toNumber(r.valor),
        category: r.categoria ?? null,
        subcategory: r.subcategoria ?? null,
        status: r.status ?? null,
        date: r.data_vencimento ?? null,
        payment_date: table === 'contas_pagar' ? (r.data_pagamento ?? null) : (r.data_recebimento ?? null),
        created_at: r.created_at ?? null,
        updated_at: r.updated_at ?? null,
        source_message_id: r.source_message_id ?? null,
        origin_transaction_id: r.origin_transaction_id ?? null,
        recurrence_group_id: r.recurrence_group_id ?? null,
        installment_number: r.parcela_atual ?? null,
        installment_count: r.total_parcelas ?? null,
        credit_card_id: table === 'contas_pagar' ? (r.credit_card_id ?? null) : null,
        direction: table === 'contas_pagar' ? 'expense' : 'income',
        observation: typeof r.observacoes === 'string' && r.observacoes.trim() ? r.observacoes.trim() : null,
        row_ids: [r.id],
      })
    }
    for (const r of pagarRes?.data ?? []) pushRow(r, 'contas_pagar')
    for (const r of receberRes?.data ?? []) pushRow(r, 'contas_receber')
    rows.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))

    // Uma OPERAÇÃO, não uma parcela: parcelas do mesmo grupo viram um único
    // item numerado com o total e as referências internas de todas as linhas.
    const OPEN_STATUS = new Set(['pendente', 'vencido', 'atrasado'])
    const isOpen = (row: NumberedEntry) => OPEN_STATUS.has(String(row.status ?? '').toLowerCase())
    const openOf = (row: NumberedEntry) => ({
      id: row.id,
      date: row.date,
      installment_number: row.installment_number,
      status: row.status,
    })
    const grouped: NumberedEntry[] = []
    const byGroup = new Map<string, NumberedEntry>()
    for (const row of rows) {
      const key = row.recurrence_group_id ?? row.origin_transaction_id
      if (!key) { grouped.push(row); continue }
      const existing = byGroup.get(key)
      if (!existing) {
        const clone: NumberedEntry = {
          ...row,
          row_ids: [...row.row_ids],
          open_installments: isOpen(row) ? [openOf(row)] : [],
        }
        byGroup.set(key, clone)
        grouped.push(clone)
        continue
      }
      existing.amount = Number((existing.amount + row.amount).toFixed(2))
      existing.row_ids.push(row.id)
      if (isOpen(row)) (existing.open_installments ??= []).push(openOf(row))
      if (!existing.installment_count && row.installment_count) existing.installment_count = row.installment_count
      if ((row.installment_number ?? 99) < (existing.installment_number ?? 99)) {
        existing.installment_number = row.installment_number
        existing.id = row.id
        existing.date = row.date
        existing.updated_at = row.updated_at
      }
    }
    // Parcela em aberto é lida por DATA, não pela ordem em que a linha veio do banco.
    for (const entry of grouped) {
      entry.open_installments?.sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')))
    }

    const recentHead = grouped.slice(0, RECENT_LIMIT)
    // Pendentes entram DEPOIS dos recentes: os índices 1..N existentes não
    // mudam ("cancela o 2" continua apontando o mesmo item). Linha já presente
    // (por id ou pelo grupo da série) não se repete.
    const seenIds = new Set<string>()
    const seenGroups = new Set<string>()
    for (const e of recentHead) {
      for (const id of e.row_ids) seenIds.add(id)
      const g = e.recurrence_group_id ?? e.origin_transaction_id
      if (g) seenGroups.add(g)
    }
    const openRows: NumberedEntry[] = []
    const openStart = rows.length
    for (const r of openPagarRes?.data ?? []) pushRow(r, 'contas_pagar')
    for (const r of openReceberRes?.data ?? []) pushRow(r, 'contas_receber')
    for (const row of rows.splice(openStart)) {
      if (seenIds.has(row.id)) continue
      const g = row.recurrence_group_id ?? row.origin_transaction_id
      if (g && seenGroups.has(g)) continue
      seenIds.add(row.id)
      if (g) seenGroups.add(g)
      openRows.push(row)
    }
    openRows.sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')))
    const recent_entries = [...recentHead, ...openRows].map((r, i) => ({ ...r, index: i + 1 }))

    const status_preference: 'pago' | 'pendente' | null =
      orgRes === 'pago' || orgRes === 'pendente' ? orgRes : null

    // Memória histórica não é alvo atual: confere no banco a situação real
    // de cada lançamento que a memória aponta (vivo, cancelado, removido).
    const reconciledMemory = await reconcileTurnMemory({
      supabase,
      memories: turnMemory ?? [],
      orgIds: recentOrgIds,
    })

    return {
      organization_id,
      catalog_org_id: catalogOrgId,

      phone,
      categories,
      category_types,
      category_labels,
      subcategory_labels,
      catalog_ids,
      catalog_id_by_option,
      category_ids,
      category_id_by_slug,
      category_origin,
      subcategory_origin,
      known_names,
      known_name_by_id,
      // Só entra no envelope com 2+ espaços reais — um espaço só não gera
      // bloco, schema nem custo de token.
      workspaces: args.workspaces && args.workspaces.length > 1 ? args.workspaces : undefined,


      cards: cards ?? [],
      recent_entries,
      // Último lançamento é o último CRIADO, nunca um pendente antigo.
      last_entry: recentHead.length ? recent_entries[0] : null,
      status_preference,
      recent_bot_lines: (botRes?.data ?? [])
        .filter((row: any) => row?.role === 'assistant')
        .map((row: any) => String(row?.content ?? '').trim().slice(0, 500))
        .filter(Boolean),
      // Ordem cronológica (a query vem do mais novo pro mais velho).
      recent_dialog: (botRes?.data ?? [])
        .slice()
        .reverse()
        .map((row: any) => ({
          role: row?.role === 'user' ? 'user' as const : 'assistant' as const,
          content: String(row?.content ?? '').trim(),
          created_at: String(row?.created_at ?? ''),
        }))
        .filter((row: any) => row.content.length > 0),
      learned_rules: (rulesRes?.data ?? [])
        .filter((r: any) => r.keyword && r.categoria)
        .map((r: any) => ({
          keyword: String(r.keyword),
          category: String(r.categoria),
          subcategory: r.subcategoria ? String(r.subcategoria) : null,
          type: r.tipo ? String(r.tipo) : null,
          correction_count: Number(r.correction_count ?? 0),
        })),
      turn_memory: reconciledMemory,
      pending_menu: pendingMenu ?? null,
      quoted_target: null,


      degraded: false,
    }
  } catch (e) {
    console.warn('[context_envelope] failed:', (e as Error).message)
    return empty
  }
}

/** TTL do menu de dedup de mídia (mesmo valor do mediaDedupNotifier). */
const MEDIA_DEDUP_TTL_MS = 5 * 60_000

export const MENU_OPTION_IDS = {
  mediaDedupIgnore: 'media_dedup_ignore',
  mediaDedupForce: 'media_dedup_force',
} as const

/**
 * Lê o menu numérico ainda aberto. NÃO consome e NÃO decide nada — só informa
 * o modelo de que existe uma pergunta em aberto e quais são as opções.
 *
 * Duas perguntas podem estar vivas: a de duplicidade de mídia (5min) e a de
 * cartão ambíguo (60min). A mais curta e mais recente vence, porque é a que o
 * usuário acabou de ver na tela.
 */
async function loadPendingMenu(supabase: any, phone: string): Promise<PendingMenu | null> {
  try {
    const state = await readState(supabase, phone)
    const slot = state?.menu_payload?.media_dedup as
      | { kind?: string; created_at?: string; message_type?: string }
      | undefined
    if (slot && slot.kind === 'media_dedup_force') {
      const ageMs = Date.now() - new Date(String(slot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= MEDIA_DEDUP_TTL_MS) {
        const alvo = slot.message_type === 'audio'
          ? 'esse áudio'
          : slot.message_type === 'image'
          ? 'essa imagem'
          : 'essa mensagem'
        return {
          source: 'media_dedup',
          created_at: String(slot.created_at),
          ttl_ms: MEDIA_DEDUP_TTL_MS - ageMs,
          options: [
            { option_id: MENU_OPTION_IDS.mediaDedupIgnore, label: `1️⃣ Ignorar — ${alvo} repetida foi engano` },
            { option_id: MENU_OPTION_IDS.mediaDedupForce, label: '2️⃣ Registrar mesmo assim — foi de propósito' },
          ],
        }
      }
    }

    // Pergunta numerada viva. Só existe UMA (a gravação de uma pergunta apaga
    // a anterior em `writePendingQuestion`), mas estado legado pode ter duas —
    // e aí vale a MAIS RECENTE, que é a que o usuário tem na tela.
    //
    // A cascata por tipo que existia aqui (cartão → subcategoria → edição) foi
    // o que entregou o "1" de 14:53 à pergunta de cartão de 14:21
    // (12/08/2026, trace c8be15a1).
    const candidates: PendingMenu[] = []

    const cardSlot = state?.menu_payload?.card_choice as CardChoiceSlot | undefined
    if (cardSlot && cardSlot.kind === 'card_choice' && Array.isArray(cardSlot.options)) {
      const ageMs = Date.now() - new Date(String(cardSlot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= CARD_CHOICE_TTL_MS) {
        candidates.push({
          source: 'card_choice',
          created_at: String(cardSlot.created_at),
          ttl_ms: CARD_CHOICE_TTL_MS - ageMs,
          options: cardSlot.options.map((o, i) => ({
            option_id: o.option_id,
            index: o.index ?? i + 1,
            label: o.label,
          })),
        })
      }
    }

    // Desempate de categoria declarado pelo modelo: o lançamento já está
    // gravado, falta só a prateleira certa.
    const subSlot = state?.menu_payload?.subcategory_choice as
      | { kind?: string; created_at?: string; options?: Array<{ option_id: string; index?: number; label: string }> }
      | undefined
    if (subSlot && subSlot.kind === 'subcategory_choice' && Array.isArray(subSlot.options)) {
      const ageMs = Date.now() - new Date(String(subSlot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= SUBCATEGORY_CHOICE_TTL_MS) {
        candidates.push({
          source: 'subcategory_choice',
          created_at: String(subSlot.created_at),
          ttl_ms: SUBCATEGORY_CHOICE_TTL_MS - ageMs,
          options: subSlot.options.map((o, i) => ({
            option_id: o.option_id,
            index: o.index ?? i + 1,
            label: o.label,
          })),
        })
      }
    }

    // "Onde eu coloco isso?" — a pergunta de DESTINO da edição. Com o menu no
    // envelope, "quero colocar o título de Ferramentas oficina" resolve na
    // mesma passada, com memória.
    const editSlot = state?.menu_payload?.edit_field_choice as
      | { kind?: string; created_at?: string; term?: string; options?: Array<{ option_id: string; index?: number; label: string; answer_words?: string[] }> }
      | undefined
    if (editSlot && editSlot.kind === 'edit_field_choice' && Array.isArray(editSlot.options)) {
      const ageMs = Date.now() - new Date(String(editSlot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= EDIT_FIELD_TTL_MS) {
        candidates.push({
          source: 'edit_field_choice',
          created_at: String(editSlot.created_at),
          ttl_ms: EDIT_FIELD_TTL_MS - ageMs,
          options: editSlot.options.map((o, i) => ({
            option_id: o.option_id,
            index: o.index ?? i + 1,
            label: o.label,
            answer_words: Array.isArray(o.answer_words) ? o.answer_words : undefined,
          })),
        })
      }
    }

    // Escolha do espaço (pendente x já baixado) do primeiro lançamento da
    // empresa. Vive 24h: é decisão de política, não pergunta de lançamento.
    const statusSlot = state?.menu_payload?.status_decision as
      | { kind?: string; created_at?: string; options?: Array<{ option_id: string; index?: number; label: string }> }
      | undefined
    if (statusSlot && statusSlot.kind === 'status_decision' && Array.isArray(statusSlot.options)) {
      const ageMs = Date.now() - new Date(String(statusSlot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= STATUS_DECISION_TTL_MS) {
        candidates.push({
          source: 'status_decision',
          created_at: String(statusSlot.created_at),
          ttl_ms: STATUS_DECISION_TTL_MS - ageMs,
          options: statusSlot.options.map((o, i) => ({
            option_id: o.option_id,
            index: o.index ?? i + 1,
            label: o.label,
          })),
        })
      }
    }

    // Move I.42: possível repetição (o lançamento novo já está gravado).
    const dupSlot = state?.menu_payload?.possible_duplicate as
      | { kind?: string; created_at?: string; options?: Array<{ option_id: string; index?: number; label: string; answer_words?: string[] }> }
      | undefined
    if (dupSlot && dupSlot.kind === 'possible_duplicate' && Array.isArray(dupSlot.options)) {
      const ageMs = Date.now() - new Date(String(dupSlot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= 60 * 60_000) {
        candidates.push({
          source: 'possible_duplicate',
          created_at: String(dupSlot.created_at),
          ttl_ms: 60 * 60_000 - ageMs,
          options: dupSlot.options.map((o, i) => ({
            option_id: o.option_id,
            index: o.index ?? i + 1,
            label: o.label,
            answer_words: Array.isArray(o.answer_words) ? o.answer_words : undefined,
          })),
        })
      }
    }

    // I.62 — fatura ou compra parcelada? Nada gravado ainda.
    const invSlot = state?.menu_payload?.invoice_choice as
      | { kind?: string; created_at?: string; options?: Array<{ option_id: string; index?: number; label: string; answer_words?: string[] }> }
      | undefined
    if (invSlot && invSlot.kind === 'invoice_choice' && Array.isArray(invSlot.options)) {
      const ageMs = Date.now() - new Date(String(invSlot.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs <= 6 * 60 * 60_000) {
        candidates.push({
          source: 'invoice_choice',
          created_at: String(invSlot.created_at),
          ttl_ms: 6 * 60 * 60_000 - ageMs,
          options: invSlot.options.map((o, i) => ({
            option_id: o.option_id,
            index: o.index ?? i + 1,
            label: o.label,
            answer_words: Array.isArray(o.answer_words) ? o.answer_words : undefined,
          })),
        })
      }
    }

    // Lifecycle menus are a fallback: never override a financial question.
    const lifecycle = state?.menu_payload?.last_menu
    if (!candidates.length && lifecycle?.source?.startsWith('lifecycle_') && Array.isArray(lifecycle.options)) {
      const ageMs = Date.now() - new Date(String(lifecycle.created_at ?? '')).getTime()
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 2 * 60 * 60_000) {
        return {
          source: lifecycle.source, created_at: lifecycle.created_at, ttl_ms: 2 * 60 * 60_000 - ageMs,
          options: lifecycle.options.map((o: any, i: number) => ({ option_id: o.action, index: o.n ?? i + 1, label: o.label || String(o.action) })),
        }
      }
    }

    if (candidates.length) {
      candidates.sort((a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
      if (candidates.length > 1) {
        console.info('[pending_menu_multiple_live]', JSON.stringify({
          picked: candidates[0].source,
          dropped: candidates.slice(1).map((c) => c.source),
        }))
      }
      return candidates[0]
    }



    return null
  } catch (e) {
    console.warn('[pending_menu_load_failed]', (e as Error).message)
    return null
  }
}



/** Renderiza o envelope como bloco de texto pro prompt. Determinístico. */
export type EnvelopeProfile = 'text' | 'media'

/**
 * Fase 1 — o envelope sai em DUAS peças, sem mudar uma vírgula do conteúdo:
 *
 *   - `stable`: catálogo, cartões, regras aprendidas e preferência de status.
 *     Muda só quando a organização muda — é o mesmo texto por dias a fio.
 *   - `volatile`: lançamentos recentes, falas recentes, menu, memória do turno
 *     e o lançamento apontado por citação. Muda a cada turno.
 *
 * Quem monta o prompt coloca o estático global primeiro, depois `stable`,
 * depois `volatile`. É o que permite o provedor reaproveitar o prefixo entre
 * chamadas. Nenhuma regra é cortada, resumida ou reescrita.
 */
export function renderEnvelopeParts(
  env: ContextEnvelope,
  profile: EnvelopeProfile = 'text',
): { stable: string; volatile: string } {
  const parts: string[] = []
  const hot: string[] = []



  // Catálogo vai INTEIRO (custa ~700 tokens e evita chute), mas ordenado:
  // as L2 que a org realmente usa (lançamentos recentes e regras aprendidas)
  // aparecem primeiro, então a opção provável é a primeira que o modelo lê.
  const usage = new Map<string, number>()
  const bumpUsage = (sub?: string | null) => {
    const key = (sub ?? '').trim().toLowerCase()
    if (!key) return
    usage.set(key, (usage.get(key) ?? 0) + 1)
  }
  // Bloco ESTÁVEL: só regras aprendidas ordenam. Lançamento recente é volátil
  // (vai em <LANCAMENTOS_RECENTES>) e reordenar aqui matava o cache de prefixo.
  for (const rule of env.learned_rules) bumpUsage(rule.subcategory)

  // L1 que a org realmente usa vem primeiro e é marcada. Categoria global que a
  // org nunca usou (ex.: "Material") não pode competir de igual pra igual com
  // "Moradia" só porque o nome casa por acaso.
  const usedCats = new Set<string>()
  for (const rule of env.learned_rules) {
    if (rule.category) usedCats.add(String(rule.category).toLowerCase())
  }

  // Aliases aprendidos por L2, colados na IDENTIDADE (id) da opção.
  // 13/08/2026 (trace 2107cbcf): a memória manual do usuário existia no banco
  // ("agua → moradia › Água", 9 correções) mas era impressa num bloco paralelo,
  // em outra língua (nome/slug) que o contrato (`subcategory_id`) não aceita —
  // e 7 de 9 itens caíram em "Outros › Geral". O par (categoria, subcategoria)
  // da regra é resolvido pelo MESMO normalizador de slug usado na gravação, de
  // modo que tanto "Água" quanto "internet" achem sua opção real no catálogo.
  const aliases = new Map<string, Map<string, number>>()
  let offCatalogRules = 0
  const catBySlug = new Map<string, string>()
  for (const catKey of Object.keys(env.categories)) {
    const norm = normalizeCategoriaSlug(catKey)
    if (norm) catBySlug.set(norm, catKey)
  }
  for (const rule of env.learned_rules) {
    const keyword = (rule.keyword ?? '').trim()
    if (!keyword || !rule.subcategory) continue
    const catKey = catBySlug.get(normalizeCategoriaSlug(rule.category) ?? '')
    if (!catKey) { offCatalogRules++; continue }
    const ruleSub = normalizeCategoriaSlug(rule.subcategory)
    const sub = (env.categories[catKey] ?? []).find((s) => normalizeCategoriaSlug(s) === ruleSub)
    if (!sub) { offCatalogRules++; continue }
    const key = `${catKey}:${sub.trim().toLowerCase()}`
    if (!aliases.has(key)) aliases.set(key, new Map())
    const bucket = aliases.get(key)!
    const kw = keyword.toLowerCase()
    bucket.set(kw, Math.max(bucket.get(kw) ?? 0, Number(rule.correction_count ?? 0)))
  }
  if (offCatalogRules) {
    console.info('[learned_rule_off_catalog]', JSON.stringify({ dropped: offCatalogRules }))
  }


  // Genérica é ÚLTIMO RECURSO: "Geral"/"Outros" vão sempre pro fim da linha,
  // por mais usadas que sejam. Enquanto a ordenação era só por frequência,
  // "Geral" (a campeã de uso) era a primeira L2 que o modelo lia — e "Uber"
  // terminava em "Transporte › Geral" com a org tendo "Uber/Taxi".
  const isGeneric = (s: string) => {
    const n = s.trim().toLowerCase()
    return n === 'geral' || n === 'outros'
  }

  // Origem é fato, não decisão: marcamos SÓ o que é da organização (marcar as
  // duas origens dobraria o custo do bloco à toa).
  const isCustomSub = (slug: string, sub: string) =>
    env.subcategory_origin?.[`${slug}:${sub.trim().toLowerCase()}`] === 'custom'
  const isCustomCat = (slug: string) => env.category_origin?.[slug] === 'custom'

  const catLines = Object.entries(env.categories)
    .map(([slug, subs]) => {
      const label = env.category_labels[slug] ?? slug
      const tipo = env.category_types[slug] ?? 'ambos'
      const used = usedCats.has(slug.toLowerCase())
      const custom = isCustomCat(slug)
      const subList = Array.from(new Set(subs))
        .sort((a, b) => {
          const genericDelta = Number(isGeneric(a)) - Number(isGeneric(b))
          if (genericDelta !== 0) return genericDelta
          // Empate de especificidade: a opção da organização vem primeiro.
          const customDelta = Number(isCustomSub(slug, b)) - Number(isCustomSub(slug, a))
          if (customDelta !== 0) return customDelta
          return (usage.get(b.toLowerCase()) ?? 0) - (usage.get(a.toLowerCase()) ?? 0)
        })
        .map((sub) => {
          const optionKey = `${slug}:${sub.trim().toLowerCase()}`
          const bucket = aliases.get(optionKey)
          const extras = bucket
            ? Array.from(bucket.entries())
              .filter(([a]) => a !== sub.trim().toLowerCase())
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([a, n]) => (n > 0 ? `${a} ×${n}` : a))
            : []
          const id = env.catalog_id_by_option?.[optionKey]
          const optionLabel = extras.length ? `${sub} (${extras.join(', ')})` : sub
          const marked = isCustomSub(slug, sub) ? `${optionLabel}✎` : optionLabel
          return id ? `${id}=${marked}` : marked
        })
        .join(', ')
      return {
        used,
        custom,
        line: `- ${env.category_id_by_slug?.[slug.toLowerCase()] ? `${env.category_id_by_slug[slug.toLowerCase()]}=` : ''}${label} [${slug}] (${tipo})${custom ? ' ✎sua' : ''}${used ? ' ★usada' : ''}${subList ? `: ${subList}` : ''}`,
      }
    })
    // Dado neutro: a origem (opção da própria org) ainda desempata, mas o
    // simples "já usei essa L1" NÃO promove mais a categoria pro topo da
    // lista — ranking por uso era pré-decisão disfarçada de contexto e
    // empurrava o modelo para o favorito em turno sem objeto dito.
    .sort((a, b) => Number(b.custom) - Number(a.custom))
    .map((c) => c.line)


  if (catLines.length) {
    // ENVELOPE É DADO, NÃO PROMPT. O formato `id=Nome`, o peso do alias
    // aprendido e o uso da genérica moram numa fonte só:
    // CRITICAL_BLOCK:subcategory_copy_from_catalog. Instrução aqui embaixo
    // pedia `subcategory_slug` — campo que o contrato não tem (13/08/2026,
    // trace 2107cbcf). Guard: tests/deno/process-whatsapp/
    // single-classification-field.test.ts
    parts.push([
      '<CATALOGO_CATEGORIAS ordem="específicas primeiro, genéricas por último">',
      ...catLines,
      '</CATALOGO_CATEGORIAS>',
    ].join('\n'))
  }



  // Grafia é da organização, não do som. Vai no prefixo estável (cacheável).
  const knownNames = (env.known_names ?? []).slice(0, profile === 'media' ? 12 : 15)
  if (knownNames.length) {
    parts.push([
      '<NOMES_JA_USADOS>',
      ...knownNames.map((n) => {
        const cat = [n.category, n.subcategory].filter(Boolean).join(' › ')
        return `- ${n.id}=${n.name}${cat ? ` (${cat})` : ''}`
      }),
      '</NOMES_JA_USADOS>',
      'GRAFIA e CLASSIFICAÇÃO que esta organização já usa — nunca fonte do objeto. Só vale quando a fala ATUAL nomeia o objeto e é o MESMO desta lista (ainda que abreviado ou mal transcrito): devolva known_name_id. Palavra genérica ("compras", "mercado", "pagamento") ou fala só com valor não casa com nada aqui. Nunca copie um nome desta lista para description.',
    ].join('\n'))
  }



  if (env.cards.length) {
    // Move I.23: com múltiplos espaços, o cartão carrega o id do espaço dono.
    // É dado, não regra: citar um cartão da empresa PROVA o espaço do item.
    const multiSpace = (env.workspaces?.length ?? 0) > 1
    const cardLines = env.cards.map((c) => {
      const meta = [c.brand, c.last_four_digits ? `final ${c.last_four_digits}` : 'sem final cadastrado']
        .filter(Boolean)
        .join(', ')
      const space = multiSpace && c.workspace_id ? ` [espaço ${c.workspace_id}]` : ''
      return `- id=${c.id} · ${c.name}${meta ? ` (${meta})` : ''}${space}`
    })

    // ENVELOPE É DADO, NÃO PROMPT. A escada de decisão do cartão mora numa
    // única fonte: CRITICAL_BLOCK:card_evidence. Instrução repetida aqui
    // embaixo do catálogo criou um beco sem saída (13/08/2026, trace
    // ff806761: "final 1723 não existe no catálogo" → `none` em vez de
    // ambiguidade entre os dois Sicoob). Guard: tests/deno/process-whatsapp/
    // card-rule-single-source.test.ts
    parts.push([
      '<CARTOES>',
      ...cardLines,
      '</CARTOES>',
    ].join('\n'))
  }

  // Espaços do usuário (Move I.16, Etapa B — ativo) — dado estável por
  // usuário, no prefixo cacheável. O destino padrão é FATO: o espaço PESSOAL
  // (primeiro que não é empresa; o carregador já ordena pessoal primeiro).
  // A regra de escolha mora no prompt; aqui vai só o dado.
  if (env.workspaces && env.workspaces.length > 1) {
    const defaultOrgId = defaultWorkspace(env.workspaces)?.orgId
      ?? env.organization_id
    parts.push([
      '<ESPACOS>',
      ...env.workspaces.map((w) =>
        `- ${w.id}=${w.name} (${w.type})${w.orgId === defaultOrgId ? ' ← destino padrão' : ''}`
      ),
      '</ESPACOS>',
    ].join('\n'))
  }

  // <REGRAS_APRENDIDAS> não existe mais: a memória do usuário viaja COLADA à
  // identidade da opção (`s34=Água (agua ×9)`), na língua que o contrato aceita.
  // Lista paralela em outra língua era o que fazia a IA desistir do id.


  // Estável por organização: a preferência de status muda por configuração,
  // não por turno — fica no prefixo cacheável junto com catálogo e cartões.
  if (env.status_preference) {
    parts.push(
      `<PREFERENCIA_STATUS>${env.status_preference}</PREFERENCIA_STATUS>\nA preferência da organização é soberana. Só um pedido literal e explícito na mensagem ("já paguei", "marca como pago") pode divergir dela.`,
    )
  }

  // ─── daqui pra baixo: volátil, muda a cada turno ───────────────────────────

  if (env.recent_entries.length) {
    // Áudio e imagem recebem o MESMO detalhe do texto. Foi a versão pobre deste
    // bloco (só descrição e valor) que deixou a IA sem alvo quando o usuário
    // mandou "esse lançamento é em 5x" logo depois de um recibo.
    const recent = env.recent_entries.slice(0, (profile === 'media' ? 8 : 12) + OPEN_ENTRIES_LIMIT * 2)

    const cardNameById = new Map<string, string>(
      env.cards.map((c: any) => [String(c.id), String(c.name ?? '')]),
    )
    const today = todayBRT()
    const br = (iso?: string | null) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''))
      return m ? `${m[3]}/${m[2]}/${m[1]}` : null
    }
    const lines: string[] = []
    // Move I.16 (Etapa B): item fora do espaço padrão ganha o nome do espaço
    // — sem isso a IA não sabia em QUAL espaço "o açaí" foi gravado.
    const defaultOrgId = env.workspaces && env.workspaces.length > 1
      ? (defaultWorkspace(env.workspaces)?.orgId ?? env.organization_id)
      : env.organization_id
    const spaceNameByOrg = new Map((env.workspaces ?? []).map((w) => [w.orgId, w.name]))
    for (const e of recent) {
      const cat = [e.category, e.subcategory].filter(Boolean).join(' › ') || '—'
      const tipo = e.table === 'contas_receber' ? 'receita' : 'despesa'
      const parcelas = e.installment_count && e.installment_count > 1
        ? ` — ${e.installment_count}x (total já somado)`
        : ' — à vista'
      const card = e.credit_card_id ? ` — cartão ${cardNameById.get(String(e.credit_card_id)) ?? 'cadastrado'}` : ''
      const espaco = e.org_id && e.org_id !== defaultOrgId
        ? ` — espaço ${spaceNameByOrg.get(e.org_id) ?? 'outro'}`
        : ''
      // Data é FATO do lançamento. Sem ela o modelo não tinha como dizer QUAL
      // parcela nem escolher entre parcelas idênticas (trace 14/08/2026).
      const statusNorm = String(e.status ?? '').toLowerCase()
      const isSettled = statusNorm === 'pago' || statusNorm === 'recebido'
      const settledDate = br(e.payment_date || e.date)
      const venc = br(e.date)
      const atrasado = !isSettled && e.date && e.date < today && ['pendente', 'vencido', 'atrasado'].includes(statusNorm)
      const statusAndDate = isSettled
        ? (settledDate ? `${statusNorm} em ${settledDate}` : statusNorm)
        : `${e.status ?? '—'}${venc ? ` — vence ${venc}${atrasado ? ' (em atraso)' : ''}` : ''}`
      // I.22b: há quanto tempo o lançamento foi GRAVADO é fato — sem ele a IA
      // não distinguia "120 Mamão" 7s depois de "Recebido 120" de um gasto novo.
      const obsClean = e.observation ? e.observation.replace(/\s+/g, ' ').trim() : ''
      const obs = obsClean ? ` — obs: "${obsClean.length > 80 ? `${obsClean.slice(0, 80)}…` : obsClean}"` : ''
      const gravado = e.created_at ? registeredAgo(e.created_at) : ''
      lines.push(
        `${e.index}. ${e.description || '—'} — R$ ${e.amount.toFixed(2)} — ${cat} — ${tipo} — ${statusAndDate}${parcelas}${card}${espaco}${obs}${gravado ? ` — gravado ${gravado}` : ''}`,
      )
      const abertas = e.open_installments ?? []
      if (abertas.length > 1) {
        const mostradas = abertas.slice(0, 6).map((p) =>
          `${p.installment_number ? `${p.installment_number}${e.installment_count ? `/${e.installment_count}` : ''}` : '—'} ${br(p.date) ?? '—'}${p.date && p.date < today ? ' (em atraso)' : ''}`
        )
        const resto = abertas.length > mostradas.length ? ` … +${abertas.length - mostradas.length}` : ''
        lines.push(`   parcelas em aberto: ${mostradas.join(' · ')}${resto}`)
      }
    }

    hot.push(
      [
        '<LANCAMENTOS_RECENTES numerados="1..N">',
        ...lines,
        '</LANCAMENTOS_RECENTES>',
        'Estes números são a referência para cancelar/editar por índice. "Cancela 3, 4 - 5 e 6" = alvos [3,4,5,6] desta lista.',
        'Mensagem curta SEM VALOR próprio logo depois de um recibo ("é em 5x", "foi no crédito", "muda a categoria", "isso foi receita") edita o item 1. Mensagem com valor próprio é lançamento novo — salvo se repetir valor gravado há poucos segundos sem citar o recibo e ficar ambíguo entre novo lançamento e complemento/troca de tipo daquele item (nesse caso, ask_clarification).',
      ].join('\n'),
    )
  }

  // Fase 3b — o usuário respondeu CITANDO um recibo meu. O código só entrega o
  // fato de qual lançamento aquela resposta gerou; a frase inteira continua
  // sendo interpretada por você.
  if (env.quoted_target) {
    hot.push([
      `<LANCAMENTO_APONTADO indice="${env.quoted_target.index}">`,
      `${env.quoted_target.index}. ${env.quoted_target.description || '—'} — R$ ${env.quoted_target.amount.toFixed(2)}`,
      '</LANCAMENTO_APONTADO>',
      'O usuário respondeu CITANDO a minha mensagem que gerou este lançamento. Quando a fala dele for uma correção ("esse é no cartão X", "muda a categoria", "é em 5x"), o alvo é ESTE item — não o item 1 por padrão.',
      'Se a mensagem claramente não fala deste lançamento (é um lançamento novo, uma pergunta, outro assunto), ignore este bloco.',
    ].join('\n'))
  }

  // Um turno humano em duas mensagens: ele mandou a mídia e depois CITOU a
  // própria mídia escrevendo um complemento ("Pagamento assinatura TV"). A
  // leitura abaixo é a que EU já fiz daquela mídia — não é uma nova leitura.
  if (env.quoted_media) {
    const rotulo = env.quoted_media.source === 'image' ? 'imagem' : 'áudio'
    hot.push([
      `<MIDIA_APONTADA tipo="${env.quoted_media.source}" ja_lancada="${env.quoted_media.had_entry ? 'sim' : 'nao'}">`,
      env.quoted_media.reading.slice(0, 1200),
      renderMediaTargets(env.quoted_media.targets),
      '</MIDIA_APONTADA>',
      `O usuário citou ${rotulo === 'imagem' ? 'a imagem' : 'o áudio'} que ele mesmo mandou. Trate a mensagem de agora como COMPLEMENTO dessa mídia: o texto costuma ser a descrição/título e o valor está na leitura acima.`,
      env.quoted_media.had_entry
        ? DECISAO_COM_ALVO
        : 'Essa mídia AINDA não virou lançamento. Se leitura + complemento trouxerem objeto e dinheiro inequívocos, registre UMA vez. Se o complemento curto puder ser título, categoria ou subcategoria — ou não houver dinheiro na leitura — use ask_clarification e pergunte qual ajuste a pessoa quer; não use outro lançamento recente.',
      'Se o texto claramente não fala dessa mídia, ignore este bloco.',
    ].filter(Boolean).join('\n'))
  }

  // Sem citação, mas houve mídia lida há pouco. É PISTA — o WhatsApp nem sempre
  // entrega a citação (trace ea3878b3), e o usuário complementa a imagem em
  // mensagem solta. Quem decide se o texto fala dessa mídia é o modelo.
  if (!env.quoted_media && env.recent_media) {
    const rotuloRecente = env.recent_media.source === 'image' ? 'a imagem' : 'o áudio'
    hot.push([
      `<MIDIA_RECENTE tipo="${env.recent_media.source}" minutos_atras="${env.recent_media.minutes_ago}" ja_lancada="${env.recent_media.had_entry ? 'sim' : 'nao'}">`,
      env.recent_media.reading.slice(0, 1200),
      renderMediaTargets(env.recent_media.targets),
      '</MIDIA_RECENTE>',
      `Há ${env.recent_media.minutes_ago} minuto(s) o usuário mandou ${rotuloRecente} acima e eu já li. Esta é a leitura salva — não é uma leitura nova.`,
      'Se a mensagem de agora for claramente o complemento dessa mídia (título, descrição, correção de nome), use a leitura acima como fonte do valor.',
      env.recent_media.had_entry
        ? DECISAO_COM_ALVO
        : 'Essa mídia AINDA não virou lançamento: junte leitura + complemento e registre UMA vez, usando o valor da leitura.',
      'Se a mensagem de agora tem assunto próprio (outro lançamento, pergunta, papo), IGNORE este bloco por completo.',

    ].filter(Boolean).join('\n'))
  }

  // Edição nativa do WhatsApp: o texto de agora SUBSTITUI um texto anterior que
  // já virou turno aqui. Sem este bloco a correção virava um segundo registro.
  if (env.native_edit) {
    hot.push([
      '<MENSAGEM_EDITADA>',
      'O usuário EDITOU no WhatsApp uma mensagem que ele já tinha mandado. O texto de agora é a versão corrigida da mesma fala — não é uma fala nova.',
      renderMediaTargets(env.native_edit.targets),
      '</MENSAGEM_EDITADA>',
      env.native_edit.targets?.length
        ? 'Aquela mensagem já virou o lançamento acima: aplique a correção NELE (`editar`), nunca registre de novo.'
        : 'Aquela mensagem ainda não virou lançamento: trate a versão corrigida normalmente.',
    ].filter(Boolean).join('\n'))
  }

  // Pergunta que EU deixei em aberto. Contexto puro: quem decide se a mensagem
  // de agora responde a ela é o modelo (19/08/2026, "Faltou esse").
  const openQuestion = findOpenQuestion(env)
  if (openQuestion) {
    hot.push([
      `<PERGUNTA_ABERTA minutos_atras="${openQuestion.minutes_ago}" origem="${openQuestion.source}">`,
      openQuestion.question,
      openQuestion.reading ? `Leitura da mídia que gerou a pergunta: ${openQuestion.reading.slice(0, 600)}` : '',
      '</PERGUNTA_ABERTA>',
      'Eu terminei o turno anterior PERGUNTANDO isso e o usuário ainda não respondeu.',
      'Mensagem curta agora ("faltou esse", "é 88,50", "esse aí", "o de cima") quase sempre é a RESPOSTA a essa pergunta — trate como continuação do mesmo assunto, completando o que faltava.',
      'É PROIBIDO responder que o assunto está fora do meu escopo enquanto essa pergunta minha estiver de pé.',
      'Se a mensagem de agora abre assunto novo de verdade, ignore este bloco.',
    ].filter(Boolean).join('\n'))
  }






  const dialogBlock = renderRecentDialogBlock(env.recent_dialog ?? [])
  if (dialogBlock) hot.push(dialogBlock)
  else if (env.recent_bot_lines.length) {
    hot.push(
      ['<ULTIMAS_FALAS_DA_AXIA>', ...env.recent_bot_lines.slice(0, 3), '</ULTIMAS_FALAS_DA_AXIA>'].join('\n'),
    )
  }

  // Memória por último: é o contexto mais fresco e o modelo lê o fim do prompt
  // com mais peso. Vale para texto E para mídia.
  // Menu em aberto: contexto puro. Quem interpreta "2", "a segunda" ou
  // "registra mesmo assim" é o modelo, numa passada só — não existe rota
  // determinística por dígito antes da IA.
  if (env.pending_menu && env.pending_menu.options.length) {
    hot.push([
      `<MENU_PENDENTE origem="${env.pending_menu.source}">`,
      ...env.pending_menu.options.map((o, i) => {
        const words = (o.answer_words ?? []).filter(Boolean)
        const nomes = words.length ? ` · responde também dizendo: ${words.map((w) => `"${w}"`).join(', ')}` : ''
        return `- ${o.index ?? i + 1} → option_id=${o.option_id} · ${o.label}${nomes}`
      }),
      '</MENU_PENDENTE>',
      'Existe uma pergunta minha em aberto. Se a mensagem do usuário responde a ela — por número ("2"), por ordinal ("a segunda"), pelo NOME da opção ("subcategoria", "título", "observação") ou por sentido ("registra mesmo assim", "foi engano") — devolva `menu_choice` com o `option_id` acima e a citação literal do trecho que provou a escolha.',
      'REGRA DE ÍNDICE: cada linha começa com o número que o usuário viu. Se ele disser "4", copie o `option_id` da linha que começa com 4 — nunca o da linha seguinte nem o do item de posição 4 depois de reordenar.',
      'REGRA DE NOME: dizer o nome de uma opção vale exatamente o mesmo que dizer o número dela. Palavra ou expressão que ecoa o rótulo de uma opção NUNCA é consulta (`consultar`) nem conversa — é a resposta ao menu.',

      'Só ignore este bloco quando a mensagem claramente NÃO responde ao menu: um lançamento novo ancorado em valor, uma pergunta de verdade (com "quanto", "quais", "qual", "quando", "me mostra" ou interrogação explícita), ou outro assunto.',

    ].join('\n'))
  }

  // Move I.43 — agenda: relógio local da pessoa e compromissos futuros
  // numerados (alvo de remarcar/cancelar). Volátil: muda a cada turno.
  if (env.agenda) {
    const tz = env.agenda.time_zone
    const nowLocal = instantToLocal(env.agenda.now_iso ? new Date(env.agenda.now_iso) : new Date(), tz)
    hot.push([
      `<AGENDA fuso="${tz}" agora="${nowLocal}" google_conectado="${env.agenda.google_connected && env.agenda.allowed ? 'sim' : 'nao'}">`,
      ...(env.agenda.upcoming.length
        ? env.agenda.upcoming.map((u) => `- ${u.index} · ${u.kind === 'meeting' ? 'reunião' : 'lembrete'} · ${u.title} · ${instantToLocal(new Date(u.start_at), tz)}`)
        : ['(nenhum compromisso futuro)']),
      '</AGENDA>',
    ].join('\n'))
  }

  const memoryBlock = renderTurnMemoryBlock(env.turn_memory ?? [], env.recent_entries ?? [])

  if (memoryBlock) hot.push(memoryBlock)

  // Passo 2 do plano: o tamanho do envelope é FATO medido, não estimativa.
  // Sem esta sonda a entrada voltou a 26k tokens sem ninguém perceber.
  const tag = (block: string) => block.slice(1, block.indexOf('>') > 0 ? block.indexOf('>') : 20).split(' ')[0]
  console.info('[envelope_budget]', JSON.stringify({
    profile,
    stable_chars: parts.reduce((n, p) => n + p.length, 0),
    volatile_chars: hot.reduce((n, p) => n + p.length, 0),
    blocks: [...parts, ...hot].map((p) => ({ tag: tag(p), chars: p.length })),
  }))

  return { stable: parts.join('\n\n'), volatile: hot.join('\n\n') }
}


/** Bloco único (estável + volátil). Mantido para chamadores que não separam. */
export function renderEnvelope(env: ContextEnvelope, profile: EnvelopeProfile = 'text'): string {
  const { stable, volatile } = renderEnvelopeParts(env, profile)
  return [stable, volatile].filter(Boolean).join('\n\n')
}
