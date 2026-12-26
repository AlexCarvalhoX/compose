import { extractUsage } from '../../_shared/aiPricing.ts'
/**
 * turnResolver — A ÚNICA chamada de IA do turno.
 *
 * Entrada: mensagem crua (texto | áudio | imagem) + contextEnvelope.
 * Saída: TurnPlan validado. O executor apenas obedece — não reclassifica,
 * não chama IA, não decide rota.
 *
 * Não há pré-rota, não há regex de roteamento, não há fallback determinístico
 * que invente lançamento. Se a IA falhar, o plano vem `ok:false` e o caller
 * decide (hoje: sombra silenciosa; na virada: mensagem honesta de falha).
 */

import {
  buildTurnMessages,
} from '../prompts/turn-prompt.ts'
import { buildBlockedAccessTools, buildTurnActionTools, TURN_TOOL_ACTIONS } from '../prompts/turn-action-tools.ts'
import { sanitizeAgendaRequests, type AgendaRequest } from '../../_shared/agenda/agendaWrite.ts'
import { agendaMissingTimeQuestion } from '../../_shared/agenda/agendaCopy.ts'
import {
  isAccountExitCapability,
  normalizeContractAction,
  normalizeContractContentKind,
  normalizeSubcategoryState,
  reportContractDrift,
  type TurnSubcategoryState,
  TURN_APP_ONLY_CAPABILITIES,
  type TurnAppOnlyCapability,
} from '../../_shared/whatsapp/turnContract.ts'


import { findOpenQuestion, renderEnvelopeParts, type ContextEnvelope } from './contextEnvelope.ts'
import { meterAiCost, readGatewayRunId } from '../../_shared/aiCostMeter.ts'
import { fetchAiChat, getAiApiKey } from '../../_shared/aiProvider.ts'

import { audioSecondsFromDataUri } from './audioPayload.ts'
import { loadOrCreateCanonicalAudioSource, markCanonicalAudioMapped } from './longAudioSource.ts'
import { buildTemporalContext, todayBRT } from '../../_shared/dateUtils.ts'
import { parseModelNumber } from '../../_shared/whatsapp/modelNumber.ts'
import { isAmountSpokenIn } from '../../_shared/whatsapp/amountSpoken.ts'





/**
 * Modelo da ÚNICA leitura do turno.
 *
 * Bancada 13/08/2026 (cupom Poupe Mais, mídia real, mesmo prompt e mesmo
 * contrato): `gemini-2.5-flash-lite` devolveu `MALFORMED_FUNCTION_CALL` em
 * ~60% das chamadas com imagem — 0 token de saída, sem decisão, e a bisseção
 * provou que NENHUMA variação de schema (enxugar required, tirar
 * minimum/minItems, mandar uma ferramenta só, tirar reasoning) corrige: a
 * falha é de serialização do próprio modelo. `gemini-3-flash-preview`: 8/8
 * chamadas com tool_call correta, 1 operação de R$ 236,69, ~3s e ~5x menos
 * tokens de saída. Em texto ele também acerta o que o lite errava
 * ("Gastei 20 no Nosolo" vira lançamento em vez de pergunta).
 */
const MODEL = 'google/gemini-3-flash-preview'
const BLOCKED_ACCESS_MODEL = 'google/gemini-2.5-flash-lite'
// Com reasoning low, o raciocínio também consome o orçamento de saída. 2k
// interrompia até uma escolha simples de ferramenta antes do tool_call.
const OUT_FLOOR = 4_000
const OUT_CEIL = 16_000

const ITEM_TOKENS_ESTIMATE = 160
const ITEM_READING_OVERHEAD = 400
/** Piso de saída para qualquer canal de mídia (áudio/imagem). */
const MEDIA_FLOOR = 4_000
/** Tentativas extras quando a resposta é cortada pelo teto (×2 e ×4). */
const TRUNCATION_RETRIES = 2

/**
 * Estima quantos lançamentos distintos a mensagem contém.
 *
 * Heurística de ORÇAMENTO apenas: o gateway exige `max_tokens` antes de existir
 * resposta. Nenhuma decisão de negócio (valor, categoria, item) passa por aqui.
 * Superestimar é seguro: só aumenta o teto, nunca o tamanho real da resposta.
 *
 * Dois sinais, fica com o maior:
 *  1. valores monetários detectados (ignora parcelas como "10x");
 *  2. linhas/segmentos não vazios — cobre valor ditado por extenso.
 */
export function estimateTransactionItemsFromText(text: string | undefined): number {
  const normalized = (text ?? '').toLowerCase()
  if (!normalized.trim()) return 0

  // Milhares separados por ponto exigem pelo menos um grupo, ou número plano.
  // Isso evita que "2867" seja contado como "286" + "7".
  const re = /(?:r\$\s*)?(?:\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)\s*(?:reais?|real|contos?|pila)?/g
  const seen = new Set<number>()
  let count = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(normalized)) !== null) {
    const after = normalized.slice(re.lastIndex, re.lastIndex + 1)
    if (after === 'x' || after === 'X') continue
    if (seen.has(m.index)) continue
    seen.add(m.index)
    count++
  }

  const segments = normalized
    .split(/[\n;]+|(?:^|\s)[-•*]\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3)
  const segmentCount = segments.length > 1 ? segments.length : 0

  return Math.max(count, segmentCount)
}




/**
 * Áudio mais longo que isto é lido em trechos — fronteira de página OGG, sem
 * sobreposição, numeração `seq` contínua. O usuário nunca vê o corte: sai um
 * recibo só, com todos os lançamentos. NÃO é mais divisor de arquitetura:
 * escuta separada da interpretação vale para 2 segundos e para 4 minutos.
 */
export const AUDIO_SEGMENT_SECONDS = 120
/**
 * Não existe teto de trechos: a quantidade é função da duração real do áudio.
 * 10 minutos com 110 lançamentos é caso válido, não exceção. O que limita é a
 * tentativa POR TRECHO (abaixo), nunca o tamanho do arquivo.
 */
/**
 * Continuações permitidas quando a resposta é cortada pelo teto de saída.
 * Alto de propósito: cortar aqui é aceitar leitura incompleta. A parada real é
 * "duas rodadas seguidas sem item novo", não o contador.
 */
const CONTINUATION_MAX_ROUNDS = 12



/**
 * Valores ditados numa transcrição que NÃO viraram lançamento.
 *
 * Aceita três formas, porque em fala espontânea o "reais" some:
 *   1. marca explícita de dinheiro — "R$ 70", "70 reais";
 *   2. decimal com centavos — "99,38";
 *   3. **substantivo seguido de número** — "uber 70", "ifood 65".
 *
 * Fica de fora o que nunca é valor: parcela ("10x"), dia ("dia 25"),
 * quantidade ("3 unidades", "2 un") e hora ("às 8").
 *
 * Rede de segurança final do turno, sem custo de IA: só aponta a sobra no
 * recibo. Nunca dispara releitura.
 */
export function findSpokenAmountsMissingFromPlan(
  transcript: string,
  items: TurnItem[],
): string[] {
  const text = (transcript ?? '').toLowerCase()
  if (!text.trim()) return []

  const planned: number[] = []
  for (const it of items) {
    const total = Number(it.total_amount ?? it.amount ?? 0)
    if (Number.isFinite(total) && total > 0) planned.push(Number(total.toFixed(2)))
    const per = Number(it.installment_amount ?? 0)
    if (Number.isFinite(per) && per > 0) planned.push(Number(per.toFixed(2)))
  }
  if (!planned.length) return []

  /** Palavras que antes de um número indicam contagem/data, não dinheiro. */
  const NOT_MONEY_BEFORE = new Set([
    'dia', 'dias', 'as', 'às', 'hora', 'horas', 'vez', 'vezes', 'em', 'de',
    'parcela', 'parcelas', 'numero', 'número', 'n', 'no', 'na', 'ano', 'anos',
    'mes', 'mês', 'meses', 'grama', 'gramas', 'kg', 'ml', 'litro', 'litros',
  ])
  /** Unidades logo depois do número: é quantidade, não valor. */
  const RE_QTY_AFTER = /^\s*(un|und|unidade|unidades|pacote|pacotes|caixa|caixas|kg|g|gr|ml|l|litros?|vezes|vez|pessoas?)\b/

  const spoken: Array<{ label: string; value: number }> = []
  const re = /([a-zà-ú]+)?[\s,]*(r\$\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)(\s*(reais|real|conto|contos|pila))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const before = (m[1] ?? '').trim()
    const hasCurrency = !!m[2] || !!m[5]
    const rawNum = m[3]
    const hasCents = /,\d{1,2}$/.test(rawNum) || rawNum.includes('.')
    const after = text.slice(re.lastIndex, re.lastIndex + 12)
    // "10x" e "10 vezes" são parcela, não valor solto.
    if (/^\s*x\b/.test(after) && !hasCurrency) continue
    if (RE_QTY_AFTER.test(after) && !hasCurrency) continue
    // Substantivo + número ("uber 70") vale como valor ditado; conector não.
    const nounAnchored = before.length >= 3 && !NOT_MONEY_BEFORE.has(before)
    if (!hasCurrency && !hasCents && !nounAnchored) continue
    if (NOT_MONEY_BEFORE.has(before) && !hasCurrency) continue
    const value = Number(rawNum.replace(/\./g, '').replace(',', '.'))
    if (!Number.isFinite(value) || value <= 0) continue
    spoken.push({ label: m[0].trim().replace(/^[\s,]+/, ''), value: Number(value.toFixed(2)) })
  }

  const missing: string[] = []
  const seen = new Set<number>()
  for (const s of spoken) {
    if (seen.has(s.value)) continue
    seen.add(s.value)
    const covered = planned.some((p) => Math.abs(p - s.value) < 0.01)
    if (!covered) missing.push(s.label)
  }
  return missing
}


// Não existe segunda autoridade de leitura. Uma passada de IA lê a mensagem
// inteira; se a resposta for cortada, ela CONTINUA de onde parou (cursor `seq`)
// e, em áudio muito longo, o container é fracionado antes da leitura.



/**
 * Teto de saída derivado da ENTRADA do turno — nunca constante.
 *
 * Incidente 03/08/2026 (trace 475085e7): áudio de 3m38s com 39 lançamentos
 * ditados gravou 25. O degrau que respondeu carregava teto fixo de 900 tokens
 * e o JSON foi cortado no item 25. Um lançamento estruturado custa ~60 tokens
 * de saída; fala em pt-BR rende ~1 lançamento a cada 6s e ~4 tokens/s de
 * transcrição. O resolver novo dimensiona pelos DOIS sinais (mídia e texto) e
 * fica com o maior — assim nenhum caminho perde orçamento por perder o áudio.
 */
export function computeTurnOutputBudget(args: {
  mediaB64Len?: number
  textLen?: number
  text?: string
  messageType?: 'text' | 'audio' | 'image'
  /** Duração REAL lida do container. Quando existe, manda no orçamento. */
  audioSeconds?: number | null
}): { max_tokens: number; estimated_seconds: number; reason: 'media' | 'text' | 'items' } {
  const b64 = args.mediaB64Len ?? 0
  const isImage = args.messageType === 'image' && b64 > 0

  // Imagem: piso por tamanho do anexo (OCR de cupom rende resposta longa).
  const imageTokens = isImage ? Math.max(MEDIA_FLOOR, Math.ceil(b64 / 40)) : 0

  // Opus é VBR: estimar segundos por bytes subdimensionava fala longa (3m38s
  // virava ~1m20s) e o teto de saída nascia pequeno. A duração real do
  // container manda; a estimativa por bytes só cobre container desconhecido.
  const seconds = !isImage && b64 > 0
    ? (args.audioSeconds && args.audioSeconds > 0 ? args.audioSeconds : (b64 * 0.75) / 2048)
    : 0
  const audioTokens = seconds > 0
    ? Math.max(
      MEDIA_FLOOR,
      Math.ceil((Math.ceil(seconds * 4) + Math.ceil((seconds / 6) * 60)) * 1.35) + 300,
    )
    : 0
  const mediaTokens = Math.max(imageTokens, audioTokens)

  const textLen = args.textLen ?? 0
  const textTokens = textLen > 0 ? Math.ceil((textLen / 4) * 2) + 300 : 0

  // Contagem de itens vale para TODOS os canais: quando há transcrição/OCR
  // disponível, um áudio curto com muitos lançamentos deixa de nascer pequeno.
  const estimatedItems = estimateTransactionItemsFromText(args.text)
  const readingTokens = textLen > 0 ? Math.ceil(textLen / 4) + 300 : 0
  const itemsTokens = estimatedItems > 0
    ? estimatedItems * ITEM_TOKENS_ESTIMATE + readingTokens + ITEM_READING_OVERHEAD
    : 0

  const raw = Math.max(mediaTokens, textTokens, itemsTokens)
  const max = Math.min(OUT_CEIL, Math.max(OUT_FLOOR, raw))
  return {
    max_tokens: max,
    estimated_seconds: Math.round(seconds),
    reason: (estimatedItems > 0 && itemsTokens >= mediaTokens && itemsTokens >= textTokens)
      ? 'items'
      : mediaTokens >= textTokens && mediaTokens > 0 ? 'media' : 'text',
  }
}


export type TurnAction =
  | 'registrar'
  | 'cancelar'
  | 'editar'
  | 'desfazer'
  | 'consultar'
  | 'conversar'
  | 'perguntar'
  | 'menu'

export interface TurnMenuChoice {
  option_id: string
  quote: string
}

export interface TurnAppOnlyRequest {
  capability: TurnAppOnlyCapability
  target: number
  user_quote: string
  requested_value?: string
}


/**
 * Tópicos de consulta — MESMO enum do `QueryIntentSchema` (contracts/intent.ts).
 * O resolver só devolve tópico canônico; nada de pergunta livre virando query.
 */
export { QUERY_TOPICS } from './queryTopics.ts'
export type { TurnQueryTopic } from './queryTopics.ts'
import { QUERY_TOPICS } from './queryTopics.ts'
import { isMonthProven, resolveInvoiceLineDate } from './invoiceLine.ts'
import type { TurnQueryTopic } from './queryTopics.ts'




export interface TurnItem {
  /**
   * Índice sequencial do item DENTRO da leitura, começando em 1.
   *
   * É a identidade posicional do lançamento: dois "Uber 24" ditados na mesma
   * fala são itens diferentes e só o `seq` os distingue. Também é o cursor da
   * continuação — quando a resposta é cortada, pedimos "continue do seq N+1"
   * em vez de reler tudo.
   */
  seq?: number
  /** Entrada multimodal que contém a prova literal deste item. */
  source_seq?: number
  description: string
  /** Prova do título: trecho literal de onde o objeto saiu (contrato). */
  description_source_span?: string
  /** Prova do título: o que o modelo descartou como ato, valor ou meio de quitação. */
  description_dropped?: string
  /**
   * ID da linha do <NOMES_JA_USADOS> quando o objeto é um nome que a org já
   * registrou. Fecha a grafia fonética do áudio ("Crunchroll" → "Crunchyroll").
   */
  known_name_id?: string
  /** Move I.42: índice de <LANCAMENTOS_RECENTES> que parece o mesmo pagamento. */
  possible_duplicate_of?: number


  amount: number
  amount_quote: string
  direction: 'expense' | 'income'
  category_slug?: string
  subcategory_slug?: string
  /**
   * ID da opção no <CATALOGO_CATEGORIAS> numerado (ex: "s7"). É a IDENTIDADE
   * da escolha do modelo: o resolver traduz o id no nome literal do catálogo,
   * sem depender da grafia devolvida.
   */
  subcategory_id?: string
  subcategory_suggestion?: string
  /** Confiança declarada pelo modelo na L2 escolhida. */
  subcategory_confidence?: 'alta' | 'media' | 'baixa'
  /** Trecho literal que justifica a L2. Sem ele, "alta" não vale. */
  subcategory_quote?: string
  /** Estado da L2 declarado pelo modelo (contrato). Ausente = 'incerta'. */
  subcategory_state?: TurnSubcategoryState
  /**
   * Disputa DECLARADA pelo modelo: ids do catálogo entre os quais ele hesitou.
   * É a saída legítima da dúvida — o sistema grava e pergunta, em vez de
   * chamar outro modelo pra desempatar.
   */
  classification_dispute?: string[]

  /** O piso de confiança trocou a L2 por um genérico — avisa no recibo. */
  subcategory_estimated?: boolean
  /**
   * "Gastei 57" é lançamento legítimo sem objeto: a L2 genérica é a resposta
   * CERTA, não uma falha. Marca o item para o recibo sair limpo (sem ⚠️ e sem
   * "não achei a subcategoria").
   */
  no_detail?: boolean
  /**
   * L2 CRUA devolvida pelo modelo, antes de qualquer veto do resolver.
   * Sem isso não dá pra auditar se a IA errou ou se o código a sobrescreveu
   * (incidente 05/08/2026: "Envio Pix" gravou em `Financeiro › Dízimo`).
   */
  subcategory_model_raw?: string
  /** Motivo do descarte/troca da L2 do modelo. */
  subcategory_veto?: string


  observation?: string
  installments?: number
  installment_amount?: number
  total_amount?: number
  installments_quote?: string
  installment_current?: number
  installment_current_quote?: string
  /**
   * Sonda (Etapa A do plano do áudio longo 13/08): a citação de parcelamento
   * NÃO existe literalmente na fonte. Campo de AUDITORIA — não decide nada,
   * não é renderizado. Só quando a sonda ficar limpa é que a citação passa a
   * valer (Etapa B), conforme a cadência de implantação do plano mestre.
   */
  installments_quote_unanchored?: boolean
  /** Recorte literal que menciona entrada (DIRECTION_CONTRACT). */
  direction_quote?: string
  /** I.24: income sem citação literal — registrado e resolvido como despesa (direção padrão). */
  income_direction_unanchored?: boolean
  /**
   * Sonda (Move P.1): a citação da parcela em curso não existe literalmente
   * na fonte. Campo de AUDITORIA — não decide nada. Quando true, o commit trata
   * como parcela 1 (comportamento de hoje).
   */
  installment_current_unanchored?: boolean
  /** Espaço escolhido pela IA (id `w1`/`w2` de <ESPACOS>). Etapa A: observado, não roteia. */
  workspace_id?: string
  workspace_quote?: string
  /**
   * Sonda (Move I.16, Etapa A): `workspace_id` sem citação ancorada na fonte.
   * Campo de AUDITORIA — não decide nada, não é renderizado. O roteamento no
   * commit (Etapa B) só liga após rodada da bancada com a sonda limpa.
   */
  workspace_quote_unanchored?: boolean
  date?: string
  card?: string
  /** Escolha da IA: id do cartão no catálogo da org. */
  card_id?: string
  /** Trecho da fonte que prova o cartão (nome do banco, "final 1234"). */
  card_quote?: string
  /** Prova da escolha: nome(s) do catálogo copiados pela IA (" | " em ambiguidade). */
  card_match_reason?: string
  /** Emissor entendido, mas com 2+ cartões do mesmo emissor no catálogo. */
  card_ambiguous_ids?: string[]
  /**
   * Estado FINAL da leitura de cartão. Existe para que nenhuma etapa posterior
   * precise adivinhar o que aconteceu — descartar em silêncio é proibido.
   */
  card_state?: CardState
  /** A `card_quote` apareceu LITERALMENTE na fonte do turno? Só existe pra que
   *  etapas seguintes (reparo focal) não tentem resolver uma citação inventada. */
  card_quote_grounded?: boolean
  /** Move I.54: valor abate a fatura do cartão (gravado negativo). */
  card_credit?: boolean
  /** I.61 — modo fatura: mês (AAAA-MM) da fatura de cartão desta linha. */
  invoice_month?: string
  /** I.62 — o mês veio de cabeçalho impresso ou fala (senão o commit herda o da rajada). */
  invoice_month_proven?: boolean
  /** I.61 — vencimento impresso da fatura (AAAA-MM-DD), quando houver. */
  invoice_due_date?: string
  /** I.61 — natureza da linha da fatura. */
  invoice_line_kind?: 'compra' | 'estorno' | 'pagamento_fatura'
  card_credit_quote?: string
  /** Move C.1: mecânica de pagamento declarada ("no cartão de crédito"), sem emissor. */
  payment_method_quote?: string
  payment_method_quote_grounded?: boolean

  source_quote?: string
  field_quotes?: Record<string, string>
  needs_review?: boolean
  uncertainty_reason?: string
  status_request?: 'paid' | 'pending' | null
  asks_paid_explicitly?: boolean
  classification_origin?: 'user_rule' | 'catalog_exact' | 'resolver_suggestion' | 'generic_fallback'
}

export interface TurnDocument {
  kind?: 'cupom_fiscal' | 'nota_fiscal' | 'comprovante_pix' | 'comprovante_transferencia' | 'notificacao_cartao' | 'boleto' | 'fatura_cartao' | 'extrato' | 'outro_documento' | 'nenhum'
  total?: number
  total_quote?: string
  lines_read?: string[]
  payments_rationale?: string
}

export type TurnContentKind = 'transactions' | 'purchase_document' | 'statement' | 'non_financial'

export interface TurnPurchase {
  description: string
  amount: number
  total_quote: string
  direction: 'expense'
  category_slug: string
  subcategory_slug: string
  date?: string
  card?: string
  source_quote: string
  product_lines: string[]
}

export interface TurnPlan {
  content_kind: TurnContentKind
  action: TurnAction
  operations: TurnItem[]
  /** I.62 — fatura ou compra parcelada? Presente = perguntar antes de gravar. */
  invoice_choice?: { invoice: TurnItem[]; purchase: TurnItem[] }
  targets: number[]
  fields: Record<string, string>
  query?: string
  /** Tópico canônico da consulta — só o enum do QueryIntent. */
  query_topic?: TurnQueryTopic
  /**
   * Recorte de tempo pedido na frase ("resumo de hoje" → 'day', "últimos 90
   * dias" → 'range', "desde que comecei" → 'all'). Quem decide é a IA.
   */
  query_period?: 'day' | 'month' | 'range' | 'all'
  /** Mês citado na frase (AAAA-MM) — "quanto falta pagar em agosto". */
  query_month?: string
  /** Início da janela (AAAA-MM-DD) quando o recorte é `range`. */
  query_from?: string
  /** Fim da janela (AAAA-MM-DD). Ausente = até hoje. */
  query_to?: string
  /** true quando o usuário pediu detalhe/lista, não só totais. */
  query_detailed?: boolean
  /**
   * Recorte pedido na fala, pela IDENTIDADE do catálogo ("mercado" → `s12`).
   * O código nunca traduz palavra em categoria — só traduz id em fato.
   */
  query_focus_catalog_id?: string
  /** I.11c: um id do catálogo por assunto citado na fala. */
  query_focus_catalog_ids?: string[]
  /** I.22 — fala da consulta que acompanha um registro (register_entries.follow_up_query). */
  query_reply?: string

  /** Move I.45 — renda mensal declarada pelo usuário em savings_insight (ancorada na fala). */
  declared_monthly_income?: number
  declared_monthly_income_quote?: string
  /** Move I.45 — total geral impresso em print/lista de vários gastos (ancorado na leitura). */
  printed_total?: number
  printed_total_quote?: string
  question?: string
  /** Resposta a um menu em aberto — só quando action === 'menu'. */
  menu_choice?: TurnMenuChoice
  app_only_requests?: TurnAppOnlyRequest[]
  /** Move I.43 — pedidos de agenda (schedule_agenda ou register_entries.follow_up_schedule). */
  agenda_requests?: AgendaRequest[]
  /**
   * Termo literal que o usuário quer aplicar a um lançamento apontado quando o
   * modelo não sabe QUAL campo mudar. Vira pergunta ("título, categoria ou
   * observação?"), nunca recusa.
   */
  edit_term?: string


  reply?: string
  confidence: number
  reasoning_quote?: string
  dropped_not_anchored?: number
  /** Itens descartados pela conferência, com o motivo — rastro de auditoria. */
  discards?: Array<{ reason: string; description?: string; amount?: number; quote?: string }>
  /** Move I.54: itens que a IA mandou sem valor (fato dito, valor não dito). */
  dropped_no_amount?: number
  /** Termos literais dos itens sem valor (para o aviso do turno misto). */
  dropped_no_amount_terms?: string[]

  /** Leitura econômica da mídia feita pelo modelo — fonte de citação e conferência. */
  source_reading?: string
  /** A IA não devolveu a leitura; `source_reading` foi montada das frases ouvidas dos itens. */
  source_reading_synthesized?: boolean
  source_readings?: Array<{ seq: number; message_id: string; reading: string }>
  /**
   * Imagem: que tela é + instituição/produto financeiro visíveis (banco escrito
   * ou no logo, nome do cartão, bandeira, final). Campo obrigatório do contrato
   * em imagem — é a prova de emissor quando o logo não vira texto no `reading`.
   */
  screen_context?: string
  coverage_complete?: boolean
  /** AUDITORIA: texto do modelo. NUNCA é renderizado ao usuário. */
  coverage_note?: string
  /**
   * Lacunas de cobertura apuradas pelo verificador local. É FATO ESTRUTURADO,
   * de telemetria/artefato: NUNCA vira texto ao usuário (03/09/2026 — o código
   * `amount_not_in_reading:Energético` foi entregue cru no WhatsApp).
   */
  coverage_missing?: CoverageGap[]

  document?: TurnDocument
  purchase?: TurnPurchase
  grounding_source?: GroundingSource
}


export interface TurnResolverResult {
  ok: boolean
  plan: TurnPlan | null
  error?: string
  latency_ms: number
  model: string
  /** Resposta cortada por teto de saída — plano NUNCA conta como completo. */
  truncated?: boolean
  max_tokens?: number
  tokens_out?: number
  tokens_in?: number
  /** Entrada servida pela memória da IA (desconto de prefixo). */
  tokens_in_cached?: number
  finish_reason?: string
  raw_tool_arguments?: string
  recognized_text?: string
  /** Forma usada para recuperar o plano da mesma resposta do modelo. */
  response_source?: 'tool_call' | 'content_json'
  validation_errors?: TurnPlanValidationError[]
  /** Trechos lidos quando o áudio precisou ser fracionado (invisível ao usuário). */
  audio_segments?: number
  /** Transcrição literal do áudio — persistida no artifact do turno. */
  transcript?: string
}

export interface TurnPlanValidationError {
  code: string
  field?: string
  /** Valor cru recebido do modelo — diagnóstico sem precisar abrir o trace. */
  received?: string
}


export type TurnPlanValidationResult =
  | { ok: true; plan: TurnPlan; validation_errors: [] }
  | { ok: false; plan: null; validation_errors: TurnPlanValidationError[] }


function normalizeAmount(v: unknown): number {
  // Número do MODELO: o separador decimal é o que vem por último.
  const n = parseModelNumber(v)
  return Number.isFinite(n) ? n : NaN
}


/** Normaliza texto pra comparação de ancoragem: só dígitos. */
function digitsOf(s: string): string {
  return (s ?? '').replace(/\D+/g, '')
}

const normText = (t: string) => (t ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/**
 * Alguns provedores devolvem o objeto solicitado em `message.content` mesmo
 * com `tool_choice` forçado. Isso ainda é a MESMA resposta/uma passada. Só
 * aceitamos conteúdo que seja integralmente um objeto JSON (com ou sem fence),
 * nunca procuramos JSON dentro de prosa livre.
 */
export function parseTurnResponsePayload(message: any): {
  parsed: unknown | null
  raw: string
  source: 'tool_call' | 'content_json' | null
} {
  const toolCall = message?.tool_calls?.[0]
  const toolRaw = typeof toolCall?.function?.arguments === 'string'
    ? toolCall.function.arguments.trim()
    : ''
  if (toolRaw) {
    try {
      const decoded = JSON.parse(toolRaw)
      const action = TURN_TOOL_ACTIONS[toolCall.function.name as keyof typeof TURN_TOOL_ACTIONS]
      if (!action) return { parsed: null, raw: toolRaw, source: 'tool_call' }
      return {
        parsed: {
          ...decoded,
          action,
          content_kind: action === 'conversar' ? 'non_financial' : 'transactions',
          // O transporte fala em operações; o domínio interno mantém `items`
          // para não criar um segundo modelo financeiro na persistência.
          items: Array.isArray(decoded?.operations) ? decoded.operations : [],
          reading: typeof decoded?.source_reading === 'string' ? decoded.source_reading : undefined,
          source_readings: Array.isArray(decoded?.source_readings) ? decoded.source_readings : undefined,
          targets: Array.isArray(decoded?.targets) ? decoded.targets : [],
          fields: decoded?.fields && typeof decoded.fields === 'object' ? decoded.fields : {},
        },
        raw: toolRaw,
        source: 'tool_call',
      }
    } catch {
      return { parsed: null, raw: toolRaw, source: 'tool_call' }
    }
  }
  return { parsed: null, raw: '', source: null }
}

/**
 * Fonte de ancoragem do turno.
 *
 * - `text`: a mensagem crua é a fonte da verdade. O valor precisa aparecer nela.
 * - `media`: a mensagem crua é uma sentinela ("(áudio em anexo)") — não existe
 *   texto pra ancorar. A fonte passa a ser a CITAÇÃO do próprio item, que o
 *   modelo é obrigado a devolver (`amount_quote` / `source_quote`). Incidente
 *   03/08/2026: o guard olhava a sentinela e descartava 28 itens corretos.
 */
export type GroundingSource = 'text' | 'media'

/** "(áudio em anexo)", "(imagem em anexo)" — sentinela, não é fala do usuário. */
const MEDIA_SENTINEL_RX = /^\s*\(?\s*(áudio|audio|imagem|image|foto|document[oa]|arquivo)\b[^)]*\)?\s*$/i

/**
 * Fonte de ancoragem REAL do turno — nunca derivada só do `message_type`.
 *
 * Incidente 03/08/2026 (trace e61d17c0): o media-ingest rebaixa o turno para
 * `text` e deixa a sentinela "(áudio em anexo)" como mensagem crua. O guard
 * então procurava os valores DENTRO da sentinela e descartava os 39 itens
 * corretos — o resolver aparecia com `items: 0` e o turno caía no legado.
 */
export function resolveGroundingSource(args: {
  messageType?: 'text' | 'audio' | 'image'
  mediaDataUri?: string | null
  rawMessage?: string
}): GroundingSource {
  if (args.mediaDataUri) return 'media'
  if ((args.messageType ?? 'text') !== 'text') return 'media'
  if (MEDIA_SENTINEL_RX.test(args.rawMessage ?? '')) return 'media'
  return 'text'
}


/**
 * A citação é, ela própria, uma expressão de dinheiro?
 *
 * Só FATO: tem dígito, ou é numeral por extenso em PT-BR. Não interpreta a
 * frase, não decide intenção — apenas impede que uma palavra qualquer da
 * mensagem ("sábado", "corrigindo") ancore um valor que ninguém escreveu.
 */
const NUMERAL_WORDS_RX = new RegExp(
  '\\b(' +
    'zero|um|uma|dois|duas|tres|três|quatro|cinco|seis|sete|oito|nove|' +
    'dez|onze|doze|treze|quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|' +
    'vinte|trinta|quarenta|cinquenta|sessenta|setenta|oitenta|noventa|' +
    'cem|cento|duzentos|trezentos|quatrocentos|quinhentos|seiscentos|setecentos|oitocentos|novecentos|' +
    'mil|milhao|milhão|milhoes|milhões|meio|meia|' +
    'real|reais|conto|contos|pila|pilas|centavo|centavos' +
  ')\\b',
)

export function quoteLooksLikeMoney(quote: string): boolean {
  const q = (quote ?? '').trim()
  if (!q) return false
  if (/\d/.test(q)) return true
  return NUMERAL_WORDS_RX.test(normText(q))
}

/**
 * O span de objeto tem que NOMEAR alguma coisa. "88 reais" está literalmente na
 * fonte, mas não é objeto: é o mesmo dinheiro outra vez. Sem palavra que não
 * seja número, moeda ou conectivo, o fato é "valor sem objeto" — no_detail.
 * (20/08/2026, áudio "oitenta e oito reais": o modelo mandou no_detail:false e
 * o título saiu inventado.)
 */
const ORDINAL_NAME_RX = /(?:^|[^\p{L}\p{N}])\d+[ºª°](?=$|[^\p{L}\p{N}])/u

export function spanNamesObject(span: string): boolean {
  const s = normText(span ?? '').trim()
  if (!s) return false
  // Ordinal escrito ("13º", "1ª") é nome, não dinheiro: conferido no texto
  // original, antes de a limpeza de símbolos reduzi-lo a número puro
  // (15/12/2026, trace dd39ed0b: "Primeira parcela do 13º" perdeu o título).
  if (ORDINAL_NAME_RX.test(String(span ?? ''))) return true
  const words = s.split(/[^a-z0-9]+/).filter(Boolean)
  return words.some((w) => (
    !/\d/.test(w)
    && w.length > 1
    && !NUMERAL_WORDS_RX.test(w)
    && !['de', 'do', 'da', 'e', 'com', 'em', 'no', 'na', 'r$', 'rs', 'reais', 'real', 'gastei', 'paguei', 'foi', 'um', 'uma'].includes(w)
  ))
}

const CENTS_TAIL_RX = new RegExp(
  '^\\s*(?:e|com)\\s+(?:\\d{1,2}\\b|(?:' +
    'um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|' +
    'quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|vinte|trinta|' +
    'quarenta|cinquenta|sessenta|setenta|oitenta|noventa' +
  ')\\b)',
)

/**
 * Citação de valor pela METADE — verificação de fato, nunca interpretação.
 *
 * P0 10/08/2026 (trace 0e4073a5): a transcrição estava perfeita ("5 e 50
 * café"), mas o modelo citou só "5" e o guard aprovou — o "5" está mesmo no
 * texto. O café entrou como R$ 5,00. Aqui só olhamos o que vem DEPOIS da
 * citação na própria fonte: se a fala continua com centavos ligados ("e 50",
 * "com 23") e o valor gravado não tem centavos, a citação está truncada.
 */
export function amountQuoteTruncatesCents(
  quote: string,
  text: string,
  amount: number | undefined,
): boolean {
  const q = normText((quote ?? '').trim())
  const hay = normText(text ?? '')
  if (!q || !hay) return false
  // Citação que já carrega centavos ("5,50", "5 e 50") não está truncada.
  if (/[,.]\d{1,2}\s*$/.test(q) || CENTS_TAIL_RX.test(q.replace(/^.*?(\s(?:e|com)\s.*)$/, '$1'))) return false
  const amt = Number(amount)
  if (!Number.isFinite(amt) || amt <= 0) return false
  if (Math.round(amt * 100) % 100 !== 0) return false // valor gravado já tem centavos
  // Ocorrências da citação como TOKEN inteiro ("5" não casa dentro de "50").
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const occurrences: number[] = []
  const rx = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'gu')
  for (const m of hay.matchAll(rx)) occurrences.push((m.index ?? 0) + m[0].length)
  // Citação ambígua (aparece mais de uma vez) não autoriza conclusão.
  if (occurrences.length !== 1) return false
  return CENTS_TAIL_RX.test(hay.slice(occurrences[0]))
}


/**
 * Data de item NOVO — higiene de gravação, nunca edição.
 *
 * O modelo devolveu "2024-08-10" num turno de agosto de 2026 (trace 40b15b2d)
 * e o lançamento foi gravado um ano e meio no passado. Aqui a data é validada
 * contra uma janela sã (12 meses atrás / 24 meses à frente); fora dela, ou
 * impossível, cai para hoje (BRT).
 */
export function normalizeItemDate(
  raw: string | undefined,
  today: string,
  proof?: { dateQuote?: string; fromDocument?: boolean },
): string | undefined {
  const value = (raw ?? '').trim()
  if (!value) return undefined
  const dateQuote = normText(proof?.dateQuote ?? '')
  // Citação relativa é prova da DATA RELATIVA, não licença para o modelo
  // escolher qualquer dia/mês. O contexto BRT do mesmo turno é a âncora.
  if (dateQuote === 'hoje' || dateQuote === 'agora') return today

  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) {
    console.warn('[item_date_unparseable]', JSON.stringify({ received: value, applied: today }))
    return today
  }
  const [, y, mo, d] = m
  const parsed = new Date(`${value}T12:00:00Z`)
  const valid = !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCFullYear() === Number(y) &&
    parsed.getUTCMonth() + 1 === Number(mo) &&
    parsed.getUTCDate() === Number(d)
  if (!valid) {
    console.warn('[item_date_impossible]', JSON.stringify({ received: value, applied: today }))
    return today
  }
  const ref = new Date(`${today}T12:00:00Z`)
  const monthsApart = (parsed.getUTCFullYear() - ref.getUTCFullYear()) * 12 +
    (parsed.getUTCMonth() - ref.getUTCMonth())
  let value2 = value
  if (monthsApart < -12 || monthsApart > 24) {
    // Ano fora da janela é quase sempre ano errado: mantém dia/mês, corrige ano.
    const retargeted = `${ref.getUTCFullYear()}-${mo}-${d}`
    const retry = new Date(`${retargeted}T12:00:00Z`)
    value2 = Number.isNaN(retry.getTime()) ? today : retargeted
    console.warn('[item_date_out_of_window]', JSON.stringify({ received: value, applied: value2 }))
  }
  // Data que NINGUÉM disse e nenhum papel carimbou é dedução do modelo — vale
  // nos dois sentidos. Passado: 05→08 invertido, "vence em 10/05" virando data
  // do fato. Futuro: incidente 11/08/2026 (trace 3179541b) — "Hoje eu comprei
  // uma ferramenta" foi gravado com 15/11/2026. Sem prova, o fato é hoje.
  // Documento com data carimbada segue intocado; parcela futura é projetada
  // pela persistência, não por este campo.
  const spoken = String(proof?.dateQuote ?? '').trim().length > 0
  if (!spoken && !proof?.fromDocument && value2 !== today) {
    console.warn('[item_date_unproven]', JSON.stringify({
      received: value,
      applied: today,
      direction: parsed.getTime() < ref.getTime() ? 'past' : 'future',
    }))
    return today
  }
  return value2
}





/**
 * Ancoragem de valor — VERIFICAÇÃO ÚNICA da mesma definição que o contrato e o
 * prompt declaram (`AMOUNT_QUOTE_CONTRACT`).
 *
 * Aqui não existe interpretação: o código só confere se o trecho citado pela IA
 * existe literalmente na fonte do turno (mensagem do usuário + leitura do
 * áudio/imagem) e se o número decidido pertence a essa mesma citação quando ela
 * traz dígitos. Valor por extenso e valor em dígitos passam pelo MESMO caminho.
 *
 * 20/08/2026 (áudio "doze reais café da manhã"): a regra antiga exigia que os
 * dígitos do `amount` aparecessem na leitura. Fala por extenso não tem dígito,
 * então a decisão correta da IA era descartada depois de tomada. Essa exigência
 * saiu — junto com o caminho alternativo por `source_quote` e com a diferença
 * de tratamento entre mídia e texto.
 */
export function isAmountAnchored(
  item: TurnItem,
  rawMessage: string,
  source: GroundingSource = 'text',
  reading?: string,
): boolean {
  const quote = (item.amount_quote ?? '').trim()
  if (!quote) return false

  // A citação precisa SER dinheiro (dígito ou numeral por extenso). Sem isso,
  // qualquer palavra da frase ancorava qualquer valor (P0 05/08/2026,
  // "Corrigindo vou paga sábado" virou R$ 100).
  if (!quoteLooksLikeMoney(quote)) {
    console.warn('[amount_quote_not_money]', JSON.stringify({ quote, amount: item.amount }))
    return false
  }

  // Fonte do turno: a mensagem e a leitura da mídia. Em mídia sem leitura
  // provada, a frase ouvida do próprio item (`source_quote`) é o que sobrou da
  // fala; sem ela, a citação responde por si — em texto nada disso conta,
  // senão o modelo se auto-autorizaria.
  const mediaWithoutReading = source === 'media' && !(reading ?? '').trim()
  const itemSourceQuote = (item.source_quote ?? '').trim()
  const spokenPhrase = mediaWithoutReading
    ? (!itemSourceQuote || !quoteLooksLikeMoney(itemSourceQuote) ? quote : itemSourceQuote)
    : ''
  const sourceText = `${rawMessage ?? ''}\n${reading ?? ''}\n${spokenPhrase}`

  const literal = normText(sourceText).includes(normText(quote))
  const quoteDigits = digitsOf(quote)
  const sourceDigits = digitsOf(sourceText)

  const present = literal || (!!quoteDigits && sourceDigits.includes(quoteDigits))
  if (!present) {
    // Fala por extenso com citação já em dígitos (03/09/2026, trace 757bc532:
    // "trinta e quatro com oitenta e sete" citado como "34,87"). O número dito
    // e o número escrito são o MESMO fato — a conferência é aritmética da
    // própria fonte, e o valor continua sendo o que a IA decidiu.
    const spokenCandidates = [item.amount, item.installment_amount, item.total_amount]
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v) && v > 0)
    const spokenMatch = spokenCandidates.find((v) => isAmountSpokenIn(sourceText, v))
    if (spokenMatch != null) {
      console.info('[amount_quote_anchored_by_spoken]', JSON.stringify({
        quote, amount: item.amount, spoken_value: spokenMatch,
      }))
      return true
    }
    // Caso simétrico (c1f33bbc): fonte com dígito exato ("88 reais") e citação
    // por extenso ("oitenta e oito reais"). Comparação por token numérico inteiro
    // impede "oito reais" (8) de casar dentro de "88 reais" (88).
    if (!quoteDigits && spokenCandidates.length > 0) {
      const numericTokensInSource = (sourceText.match(/\d+(?:[.,]\d+)*/g) ?? [])
        .map((tok) => parseModelNumber(tok))
        .filter((n): n is number => Number.isFinite(n) && n > 0)
      const digitSourceMatch = spokenCandidates.find((v) =>
        isAmountSpokenIn(quote, v)
        && numericTokensInSource.some((n) => Math.abs(n - v) < 0.005)
      )
      if (digitSourceMatch != null) {
        console.info('[amount_quote_anchored_by_digit_source]', JSON.stringify({
          quote, amount: item.amount, digit_value: digitSourceMatch,
        }))
        return true
      }
    }
    console.warn('[amount_quote_not_in_source]', JSON.stringify({
      quote, amount: item.amount,
    }))
    return false
  }


  // Citação por extenso: a fala é a prova inteira — a IA é quem traduz
  // "doze reais" em 12, e o código não opina sobre a forma do número.
  if (!quoteDigits) return true

  // Citação com dígitos: o número gravado tem de ser o número citado. `amount`
  // é o TOTAL, mas quem foi falado pode ter sido a parcela ("10x 99,38") — as
  // duas faces do mesmo lançamento servem.
  const candidates = [item.amount, item.installment_amount, item.total_amount]
    .filter((v): v is number => Number.isFinite(Number(v)) && Number(v) > 0)
    .map((v) => digitsOf(String(v)))
    .filter((d) => !!d)
  if (!candidates.length) return false
  if (candidates.some((d) =>
    quoteDigits.includes(d) || d.includes(quoteDigits) || sourceDigits.includes(d)
  )) return true
  // Centavos ditos soltos junto de algarismos (16/12/2026, trace ee11dceb:
  // "Supergás 102 e 5" → 102,05). Colar algarismos dá "1025" contra "10205" e
  // o item caía mesmo com a citação literal na fala. A conferência é
  // aritmética da própria citação; qual leitura vale é decisão da IA.
  const readings = digitCentsReadings(quote)
  const spoken = [item.amount, item.installment_amount, item.total_amount]
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0)
  if (spoken.some((v) => readings.some((r) => Math.abs(r - v) < 0.005))) {
    console.info('[amount_quote_anchored_by_digit_cents]', JSON.stringify({ quote, amount: item.amount }))
    return true
  }
  return false
}

/**
 * Leituras possíveis de "<inteiro> e|com <centavos>" escrito em algarismos.
 * "102 e 5" admite 102,05 e 102,50; "113 com 22" só 113,22. Só confere — o
 * valor gravado continua sendo o que a IA decidiu.
 */
export function digitCentsReadings(quote: string): number[] {
  const m = normText(quote ?? '').match(/(\d[\d.]*)\s*(?:reais|real)?\s+(?:e|com)\s+(\d{1,2})(?!\d)/)
  if (!m) return []
  const whole = Number(m[1].replace(/\./g, ''))
  const cents = Number(m[2])
  if (!Number.isFinite(whole) || !Number.isFinite(cents)) return []
  const out = [Number((whole + cents / 100).toFixed(2))]
  if (m[2].length === 1 && cents > 0) out.push(Number((whole + cents / 10).toFixed(2)))
  return out
}


/**
 * Ancoragem de PARCELAMENTO — mesma família de verificação de FATO que
 * `isAmountAnchored`: a citação devolvida pelo modelo existe literalmente na
 * fonte (mensagem, leitura de áudio/imagem) ou não existe. Não interpreta
 * língua, não procura palavra de parcelamento, não decide semântica.
 *
 * Origem: áudio longo de 13/08/2026 (trace 3e07c09f/3e07c90f) — "quinhentos e
 * dezesseis reais" virou 16 parcelas e 56 linhas foram gravadas para 39
 * lançamentos ditados.
 *
 * ETAPA A (hoje): o resultado é apenas REGISTRADO. `installments` continua
 * exatamente como a IA mandou. Só depois da bancada sem regressão e da sonda
 * limpa é que o rebaixamento para 1x é ligado (Etapa B).
 */
/**
 * I.24 (Etapa B): `income` precisa de `direction_quote` literal na
 * mensagem, na leitura ou na fala da pessoa na conversa recente. Só observa.
 */
export function isIncomeDirectionAnchored(
  item: Pick<TurnItem, 'direction' | 'direction_quote'>,
  rawMessage: string,
  reading?: string,
  recentUserLines: string[] = [],
): boolean {
  if (item.direction !== 'income') return true
  const quote = normText(String(item.direction_quote ?? '').trim())
  if (!quote) return false
  const haystack = normText([rawMessage ?? '', reading ?? '', ...recentUserLines].join('\n'))
  return haystack.includes(quote)
}

export function isInstallmentsQuoteAnchored(
  item: TurnItem,
  rawMessage: string,
  reading?: string,
): boolean {
  const n = Number(item.installments)
  if (!Number.isFinite(n) || n < 2) return true
  const quote = (item.installments_quote ?? '').trim()
  if (!quote) return false
  const haystack = normText(`${rawMessage ?? ''}\n${reading ?? ''}`)
  return haystack.includes(normText(quote))
}

/**
 * Ancoragem de PARCELA EM CURSO — mesma família de verificação de FATO que
 * `isInstallmentsQuoteAnchored` (Move P.1): `installment_current` só vale se
 * sua citação existir literalmente na fonte. Não interpreta "segunda" como 2
 * sem recorte literal, não infere por recência.
 *
 * ETAPA A: o resultado é apenas REGISTRADO (`[installment_current_unanchored]`).
 * Sem citação, o commit trata como parcela 1 — zero regressão em quem já funciona.
 */
export function isInstallmentCurrentQuoteAnchored(
  item: TurnItem,
  rawMessage: string,
  reading?: string,
): boolean {
  const cur = Number(item.installment_current)
  const total = Number(item.installments)
  if (!Number.isFinite(cur) || cur < 1) return true
  if (!Number.isFinite(total) || total < 2) return true
  if (cur > total) return false
  const quote = (item.installment_current_quote ?? '').trim()
  if (!quote) return false
  const haystack = normText(`${rawMessage ?? ''}\n${reading ?? ''}`)
  return haystack.includes(normText(quote))
}

/**
 * Ancoragem de ESPAÇO — mesma família de verificação de FATO que
 * `isInstallmentsQuoteAnchored` (Move I.16, Etapa A): `workspace_id` só é
 * legítimo com `workspace_quote` existindo literalmente na fonte. Não
 * interpreta língua, não infere por categoria ou valor, não decide semântica.
 *
 * ETAPA A (hoje): o resultado é apenas REGISTRADO (`[workspace_quote_unanchored]`).
 * Nenhum roteamento depende desta sonda.
 */
export function isWorkspaceQuoteAnchored(
  item: { workspace_id?: string; workspace_quote?: string },
  rawMessage: string,
  reading?: string,
): boolean {
  if (!item.workspace_id) return true
  const quote = (item.workspace_quote ?? '').trim()
  if (!quote) return false
  const haystack = normText(`${rawMessage ?? ''}\n${reading ?? ''}`)
  return haystack.includes(normText(quote))
}

export type CardWorkspaceReconciliation =
  | { kind: 'ok' }
  | { kind: 'clear_overlap' }
  | { kind: 'conflict'; question: string }

/**
 * Reconciliação factual cartão × espaço (Frente 2):
 * - Sem conflito entre `card.workspace_id` e `item.workspace_id` → `ok`.
 * - `workspace_quote` ausente ou integralmente contido em `card_quote` (ex.: "empresa"
 *   dentro de "cartão Sicoob empresa") → `clear_overlap` (limpa `workspace_id` para
 *   seguir o espaço dono do cartão, conforme WORKSPACE_QUOTE_CONTRACT).
 * - `workspace_quote` aparece separadamente fora de `card_quote` (ex.: "One Dracma" +
 *   "cartão Sicoob") → `conflict` com pergunta factual única.
 */
export function reconcileCardWorkspaceConflict(
  item: { description?: string; workspace_id?: string; workspace_quote?: string; card_id?: string; card_quote?: string },
  envelope: ContextEnvelope | null | undefined,
  rawMessage: string,
  provenReading = '',
): CardWorkspaceReconciliation {
  if (!item.workspace_id || !item.card_id || !envelope?.cards?.length) return { kind: 'ok' }
  const chosenCard = envelope.cards.find((c) => String(c.id) === String(item.card_id))
  if (!chosenCard?.workspace_id || chosenCard.workspace_id === item.workspace_id) return { kind: 'ok' }

  const wsQ = normText(String(item.workspace_quote ?? '').trim())
  const cardQ = normText(String(item.card_quote ?? '').trim())
  const haystack = normText(`${rawMessage ?? ''}\n${provenReading ?? ''}`)
  const outsideCard = cardQ && haystack.includes(cardQ) ? haystack.replace(cardQ, ' ') : haystack
  const separateWorkspaceMention = !!wsQ && outsideCard.includes(wsQ)

  if (!separateWorkspaceMention) return { kind: 'clear_overlap' }

  const cardWsName = envelope.workspaces?.find((w) => w.id === chosenCard.workspace_id)?.name ?? chosenCard.workspace_id
  const targetWsName = envelope.workspaces?.find((w) => w.id === item.workspace_id)?.name ?? item.workspace_id
  const label = String(item.description ?? '').trim() || 'esse lançamento'
  return {
    kind: 'conflict',
    question: `O cartão *${chosenCard.name}* está no espaço *${cardWsName}*, não em *${targetWsName}*. Quer registrar *${label}* em *${targetWsName}* (sem cartão) ou em *${cardWsName}* no *${chosenCard.name}*?`,
  }
}



/**
 * Aritmética de parcelamento — contrato único de dinheiro.
 * `amount` e `total_amount` são SEMPRE o total; `installment_amount` é a parcela.
 * Aqui reconciliamos as três faces e corrigimos o caso clássico em que o
 * modelo devolve a parcela em `amount` ("10x 99,38" → amount 99,38).
 * Tolerância de 1% (arredondamento de parcela) ou R$ 1,00.
 */
export function reconcileInstallments(item: TurnItem): TurnItem {
  // I.61 — linha de fatura: o valor impresso JÁ é a cobrança deste mês.
  // Dividir pelo total de parcelas gravava "Parcela 01 de 12 R$ 24,58" como R$ 2,05.
  if (item.invoice_month) {
    return { ...item, total_amount: item.amount, installment_amount: item.amount }
  }
  const n = item.installments
  if (!n || n < 2) {
    return { ...item, total_amount: item.amount, installment_amount: undefined }
  }
  const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined)
  const round = (v: number) => Math.round(v * 100) / 100
  let total = num(item.total_amount)
  let per = num(item.installment_amount)
  const amount = num(item.amount)

  if (!total && !per && amount) {
    // Só o amount veio. Ele é o total por contrato.
    total = amount
    per = round(amount / n)
  } else if (total && !per) {
    per = round(total / n)
  } else if (!total && per) {
    total = round(per * n)
  } else if (total && per) {
    const expected = per * n
    const tolerance = Math.max(1, expected * 0.01)
    if (Math.abs(expected - total) > tolerance) {
      // O par não fecha. Se o total declarado é igual à parcela, o modelo
      // confundiu as faces — a leitura correta é parcela × n.
      if (amount && Math.abs(amount - per) < 0.01) {
        total = round(expected)
      } else {
        return { ...item, needs_review: true, uncertainty_reason: 'installment_math_mismatch' }
      }
    }
  }

  if (!total || !per) return item
  return { ...item, amount: total, total_amount: total, installment_amount: per }
}


function normalizeCatalogCategory(category: unknown, envelope?: ContextEnvelope): string {
  const value = String(category ?? '').trim()
  if (!value || !envelope) return value
  const wanted = normText(value)
  return Object.keys(envelope.categories).find((slug) =>
    normText(slug) === wanted || normText(envelope.category_labels[slug] ?? '') === wanted
  ) ?? value
}

/**
 * Categoria é identidade de catálogo, não interpretação local. Esta camada só
 * normaliza slug/label exatos. Categoria inválida permanece vazia para o
 * resgate NLP por pares; nunca escolhemos por palavra nem pela primeira opção.
 */
function resolveCatalogCategory(
  category: string | undefined,
  envelope: ContextEnvelope | undefined,
  hintText: string,
): string | undefined {
  if (!envelope) return category
  const keys = Object.keys(envelope.categories)
  if (!keys.length) return category
  if (category && keys.includes(category)) return category
  const wanted = normText(category ?? '')
  const matched = keys.find((slug) =>
    normText(slug) === wanted || normText(envelope.category_labels[slug] ?? '') === wanted
  )
  console.info('[turn_resolver_category_recovered]', JSON.stringify({
    from: category ?? null, to: matched ?? null, matched: Boolean(matched),
  }))
  return matched
}

/**
 * Identidade vence campo vago: a categoria segue o `subcategory_id`.
 *
 * Incidente 07/08/2026 (trace 75d2009b): comprovante de combustível chegou com
 * `subcategory_id: "s146"` (transporte › Combustível) e `category_slug:
 * "outros"`. O resolver mantinha `outros` e vetava a L2 (`off_catalog`), então
 * o recibo saiu "Outros › Geral ⚠️" pedindo pro usuário ensinar o que a IA já
 * tinha acertado. O id foi escolhido dentro do catálogo que NÓS mandamos —
 * ele é a decisão mais específica que existe no plano.
 */
const PAYMENT_MEANS_RE =
  /\b(dinheiro|especie|cartao|credito|debito|pix|boleto|transferencia|ted|doc|conta|carteira|vale|voucher|cheque)\b/

export function categoryFromSubcategoryId(
  item: { subcategory_id?: string; category_slug?: string; description?: string; direction?: 'expense' | 'income' },
  envelope?: ContextEnvelope,
): string | undefined {
  const id = String(item?.subcategory_id ?? '').trim().toLowerCase()
  if (!id || !envelope) return item?.category_slug
  const entry = envelope.catalog_ids?.[id]
  if (!entry) return item?.category_slug
  if (!envelope.categories?.[entry.category]) return item?.category_slug
  const categoryType = String(envelope.category_types?.[entry.category] ?? '').trim().toLowerCase()
  const acceptsExpense = !categoryType || ['ambos', 'both', 'despesa', 'expense', 'pagar'].includes(categoryType)
  const acceptsIncome = !categoryType || ['ambos', 'both', 'receita', 'income', 'receber'].includes(categoryType)
  if ((item.direction === 'expense' && !acceptsExpense) || (item.direction === 'income' && !acceptsIncome)) {
    console.warn('[catalog_id_direction_mismatch]', JSON.stringify({
      id,
      direction: item.direction,
      category: entry.category,
      category_type: categoryType || null,
    }))
    return undefined
  }
  if (entry.category === item?.category_slug) return item?.category_slug
  console.info('[category_followed_subcategory_id]', JSON.stringify({
    id,
    from: item?.category_slug ?? null,
    to: entry.category,
    subcategory: entry.subcategory,
    description: item?.description ?? null,
  }))
  return entry.category
}

/**
 * PROVA DE LEITURA (não decide nada).
 *
 * O contrato pede, junto do `subcategory_id`, o rótulo
 * `Categoria › Subcategoria` copiado do catálogo daquele mesmo id. Quando o
 * rótulo escrito não bate com o id numerado, o modelo se atrapalhou entre ler e
 * numerar — e isso precisa ficar visível no artefato, não corrigido às escondidas.
 */
function logCatalogLabelProof(
  it: { subcategory_id?: unknown; catalog_label?: unknown; description?: unknown },
  envelope?: ContextEnvelope,
): void {
  const id = String(it?.subcategory_id ?? '').trim().toLowerCase()
  const label = String(it?.catalog_label ?? '').trim()
  if (!id && !label) return
  const entry = id ? envelope?.catalog_ids?.[id] : undefined
  const expected = entry ? `${entry.category} › ${entry.subcategory}` : null
  const labelL2 = label.includes('›') ? label.split('›').pop()!.trim() : label
  const matches = !!entry && !!labelL2 && normText(labelL2) === normText(entry.subcategory)
  if (label && entry && matches) return
  console.info('[catalog_label_proof_mismatch]', JSON.stringify({
    id: id || null,
    label: label || null,
    expected,
    id_known: !!entry,
    description: it?.description ?? null,
  }))
}


function normalizeCatalogSubcategory(category: string, subcategory: unknown, envelope?: ContextEnvelope): string {
  const value = String(subcategory ?? '').trim()
  if (!value || !envelope) return value
  const wanted = normText(value)
  return (envelope.categories[category] ?? []).find((candidate) => normText(candidate) === wanted) ?? value
}

/** Stop-words que não provam nada sobre subcategoria. */
const SUBCATEGORY_STOP_TOKENS = new Set([
  'de', 'do', 'da', 'dos', 'das', 'e', 'o', 'a', 'os', 'as', 'um', 'uma', 'no', 'na',
  'nos', 'nas', 'em', 'com', 'por', 'pra', 'para', 'geral', 'outros', 'outras', 'outro',
  'r', 'rs', 'reais', 'real', 'sistema', 'servico', 'servicos', 'conta', 'contas',
])

const subcategoryTokens = (text: string): string[] =>
  Array.from(new Set(
    normText(text)
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !SUBCATEGORY_STOP_TOKENS.has(t)),
  ))

/**
 * Similaridade Dice entre o texto do item e um candidato do catálogo.
 * 0 = nada em comum, 1 = mesmos tokens úteis.
 */
export function scoreSubcategoryMatch(itemText: string, candidate: string): number {
  const a = subcategoryTokens(itemText)
  const b = subcategoryTokens(candidate)
  if (!a.length || !b.length) return 0
  const setA = new Set(a)
  // Um token do candidato conta quando aparece inteiro ou como prefixo forte
  // ("farmacia" casa "farmacias"), nunca como substring solta de 2 letras.
  const hits = b.filter((token) =>
    setA.has(token) || a.some((t) => t.startsWith(token) || token.startsWith(t))
  ).length
  return (2 * hits) / (a.length + b.length)
}

const SUBCATEGORY_CONFIDENCES = new Set(['alta', 'media', 'baixa'])
const ACCEPT_FLOOR = 0.45
const RESCUE_FLOOR = 0.60

/**
 * Catálogo com IDENTIDADE: o modelo escolhe a opção, o código só traduz.
 *
 * A versão anterior tentava adivinhar se a L2 do modelo "combinava" com o
 * texto (score léxico, pisos 0,45/0,60, promoção e veto). Isso é o oposto de
 * NLP-first: qualquer forma não prevista — slug (`outros_receita`), plural,
 * acento, sinônimo — caía fora e o item saía sem L2 mesmo com a decisão certa
 * (trace 06/08/2026 11:03: `Salário › Receita` marcado como estimado).
 *
 * Ordem de decisão agora:
 *   1. `subcategory_id` do <CATALOGO_CATEGORIAS> → nome literal da opção;
 *   2. a L2 do modelo é literalmente uma opção do L1 → aceita;
 *   3. nada disso → fica em aberto (`estimated`), e quem resolve é o resgate
 *      semântico por embeddings + tie-break do modelo. NUNCA um score de string.
 *
 * Genérica ("Geral"/"Outros") só é resposta final quando o modelo declarou
 * `generica_por_ausencia`; caso contrário fica em aberto para o resgate.
 */
/** Nomes de L2 que significam "não sei o objeto" — nunca destino de item com objeto dito. */
export function isGenericL2Name(name?: string | null): boolean {
  if (!name) return false
  return ['geral', 'outros', 'sem detalhe informado', 'sem categoria especifica'].includes(normText(name))
}

/**
 * Par genérico do catálogo real da organização para a direção do item.
 *
 * Existe porque TAXONOMIA NUNCA DERRUBA TURNO: id fora do catálogo (ou da
 * direção) é rótulo errado, não dinheiro inexistente. O item vai para uma
 * genérica que EXISTE no catálogo, marcado como estimado, e o usuário corrige
 * pelo recibo. Nunca inventa nome — se a organização não tem genérica, devolve
 * só a L1 e o item segue sem L2.
 */
export function genericCatalogPair(
  envelope: ContextEnvelope | undefined,
  direction?: 'expense' | 'income',
): { category: string; subcategory?: string } | null {
  const cats = envelope?.categories ?? {}
  const accepts = (cat: string) => {
    const t = String(envelope?.category_types?.[cat] ?? '').trim().toLowerCase()
    if (!t) return true
    return direction === 'income'
      ? ['ambos', 'both', 'receita', 'income', 'receber'].includes(t)
      : ['ambos', 'both', 'despesa', 'expense', 'pagar'].includes(t)
  }
  const names = Object.keys(cats).filter(accepts)
  if (names.length === 0) return null
  const category = (direction === 'income' ? names.find((c) => normText(c) === 'receita') : undefined)
    ?? names.find((c) => normText(c) === 'outros')
    ?? names[0]
  const subcategory = (cats[category] ?? []).find((s) => isGenericL2Name(s))
  return { category, subcategory }
}


export function resolveCatalogSubcategory(
  category: string | undefined,
  subcategory: string | undefined,
  envelope: ContextEnvelope | undefined,
  hintText: string,
  opts?: {
    confidence?: 'alta' | 'media' | 'baixa'
    quote?: string
    groundingText?: string
    description?: string
    state?: TurnSubcategoryState
    /** ID da opção no catálogo numerado (ex: "s7"). Identidade > texto. */
    id?: string
  },
): { slug: string | undefined; estimated: boolean; veto?: string; no_detail?: boolean } {
  if (!category || !envelope) return { slug: subcategory, estimated: false }
  const options = envelope.categories[category] ?? []
  if (!options.length) return { slug: undefined, estimated: true }

  const GENERIC_NAMES = new Set(['geral', 'outros', 'sem detalhe informado', 'sem categoria especifica'])
  const isGenericName = (name: string) => GENERIC_NAMES.has(normText(name))
  const state: TurnSubcategoryState = opts?.state ?? 'incerta'

  const settle = (name: string, source: string) => {
    if (isGenericName(name) && state !== 'generica_por_ausencia') {
      // Genérica sem declaração de ausência continua em aberto: é isso que
      // habilita o resgate semântico a achar a específica do mesmo L1.
      return { slug: name, estimated: true, veto: `generic_open:${source}` }
    }
    // Ausência declarada ("gastei 57") + genérica = resposta CERTA. Sai fechado
    // e marcado, para o recibo não culpar o catálogo por algo que o usuário
    // simplesmente não disse.
    if (isGenericName(name)) return { slug: name, estimated: false, no_detail: true }
    return { slug: name, estimated: false }
  }

  // 0. Ausência de objeto é determinística: o lançamento tem casa fixa. Antes
  //    de qualquer identidade/texto, resolvemos na genérica REAL do L1 (nunca
  //    inventamos "Geral" que não exista no catálogo da org).
  if (state === 'generica_por_ausencia') {
    const generic = options.find((o) => isGenericName(o))
    if (generic) {
      console.info('[subcategory_no_detail_resolved]', JSON.stringify({ category, subcategory: generic }))
      return { slug: generic, estimated: false, no_detail: true }
    }
  }

  // 1. Identidade: o id veio do próprio catálogo que enviamos.
  const id = String(opts?.id ?? '').trim().toLowerCase()
  if (id) {
    const entry = envelope.catalog_ids?.[id]
    if (entry) {
      if (entry.category === category) {
        console.info('[subcategory_resolved_by_id]', JSON.stringify({ id, category, subcategory: entry.subcategory }))
        return settle(entry.subcategory, 'id')
      }
      // A L1 do item é DERIVADA do próprio id (`categoryFromSubcategoryId`),
      // então divergir aqui é sinal de catálogo inconsistente — só observamos.
      console.info('[subcategory_id_cross_category]', JSON.stringify({
        id, id_category: entry.category, item_category: category,
      }))
    }
  }

  // 2. A L2 do modelo é literalmente uma opção do L1.
  const catalogHit = subcategory
    ? options.find((candidate) => normText(candidate) === normText(subcategory))
    : undefined
  if (catalogHit) return settle(catalogHit, 'catalog_literal')

  // 3. Fora do catálogo: nada de adivinhação por string. Fica em aberto para
  //    o resgate semântico (embeddings) e o tie-break do modelo.
  console.info('[subcategory_open_for_semantic]', JSON.stringify({
    category, model_raw: subcategory ?? null, state,
  }))
  return { slug: undefined, estimated: true, veto: 'off_catalog' }
}



/**
 * Estado final da leitura de cartão de um item.
 *
 * - `chosen`      → a IA escolheu um cartão que existe no catálogo da org.
 * - `ambiguous`   → a IA entendeu o emissor, mas há 2+ cartões candidatos.
 * - `unresolved`  → a IA citou um cartão e não concluiu qual é.
 * - `none`        → não há cartão no turno.
 */
export type CardState = 'chosen' | 'ambiguous' | 'unresolved' | 'none'

/**
 * NLP-first: quem escolhe o cartão é a IA, que recebeu o catálogo com ids no
 * prompt. O código NÃO faz matching de nome/emissor.
 *
 * Incidente 04/08/2026 (traces e5ce949f e 2582c089): a versão anterior exigia
 * que a `card_quote` aparecesse LITERALMENTE na fonte para aceitar o `card_id`.
 * Em imagem e áudio a leitura raramente é idêntica à citação, então a escolha
 * correta da IA era apagada em silêncio (`[card_choice_dropped]`) e a despesa
 * do Sicoob virava despesa sem cartão, sem uma única pergunta ao usuário.
 *
 * Regra atual: a decisão da IA nunca é descartada em silêncio. Ela é traduzida
 * em ESTADO, e a dúvida vira pergunta no recibo — não um campo vazio.
 */
// Higienização de flags: ancoragem de cartão no texto é comportamento fixo.
const CARD_TEXT_GROUNDING_ON = true

/**
 * Palavras que aparecem numa citação de cartão sem identificar EMISSOR nenhum.
 * "final 5110" prova cartão por dígito, não por banco.
 */
const CARD_QUOTE_NOISE = new Set([
  'cartao', 'cartão', 'card', 'final', 'finais', 'credito', 'crédito', 'debito', 'débito',
  'no', 'na', 'do', 'da', 'de', 'em', 'meu', 'minha', 'pelo', 'pela',
  'visa', 'master', 'mastercard', 'elo', 'amex', 'hipercard', 'platinum', 'gold', 'black',
])

function cardIssuerTokens(quote: string): string[] {
  return normText(quote)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !CARD_QUOTE_NOISE.has(t))
}

/** O nome do cartão do catálogo carrega algum token de emissor da citação? */
function cardMatchesIssuer(cardName: string, tokens: string[]): boolean {
  if (tokens.length === 0) return true // citação por final/dígito: emissor não foi citado
  const name = normText(cardName)
  return tokens.some((t) => name.includes(t))
}

/** Últimos 4 dígitos citados ("••1723", "final 1723") — só quando são exatamente 4. */
function quotedLastFour(quote: string): string | null {
  const groups = (quote.match(/\d{4,}/g) ?? []).map((g) => g.slice(-4))
  const unique = Array.from(new Set(groups))
  return unique.length === 1 ? unique[0] : null
}

/**
 * O nome do cartão escolhido está ancorado no que a IA LEU/OUVIU?
 * O catálogo não é fonte: fonte é o `reading` / o texto do usuário. Um nome
 * copiado do catálogo que não aparece na leitura é alucinação de emissor
 * (08/08/2026, trace 2b9f6e4f: print gritando "SICOOB" virou Mercado Pago).
 */
function cardNameGroundedInReading(cardName: string, groundingNorm: string): boolean {
  const tokens = cardIssuerTokens(cardName)
  if (tokens.length === 0) return true // nome só de ruído ("cartão de crédito"): nada a provar
  // Tolerância de OCR/áudio: "Sicred i", "Nubanck" continuam provando o emissor.
  return tokens.some((t) => {
    if (groundingNorm.includes(t)) return true
    if (t.length < 6) return false
    return groundingNorm.includes(t.slice(0, Math.max(5, t.length - 2)))
  })
}

function applyCardChoice(
  item: {
    card?: string
    card_id?: string
    card_quote?: string
    card_match_reason?: string
    card_ambiguous_ids?: string[]
    card_state?: CardState
    card_quote_grounded?: boolean
    payment_method_quote?: string
    payment_method_quote_grounded?: boolean
    source_quote?: string
    observation?: string
    description_source_span?: string
  },
  rawMessage: string,
  envelope?: ContextEnvelope,
  source: GroundingSource = 'text',
  reading?: string,
): void {
  // Em mídia a "fonte" do turno é a LEITURA do documento — o texto cru é só a
  // sentinela "(imagem em anexo)". As citações do próprio item (source_quote,
  // observação, trecho do título) também são leitura provada e por isso contam
  // como ancoragem: sem elas, "MASTERCARD" impresso no comprovante ficava sem
  // prova e o cartão morria em silêncio (07/08/2026, trace 3716ab29).
  // Em texto que confirma/complementa <MIDIA_RECENTE> (companionReading),
  // `reading` traz essa leitura provada e também ancora o cartão (Move I.47).
  const groundingText = source === 'media'
    ? [reading, item.source_quote, item.observation, item.description_source_span, rawMessage]
      .filter(Boolean).join('\n')
    : [rawMessage, reading].filter(Boolean).join('\n')
  const raw = normText(groundingText)
  const quote = normText(item.card_quote ?? '')
  const quoteIsGrounded = !!quote && raw.includes(quote)

  const known = new Map((envelope?.cards ?? []).map((c) => [String(c.id), c]))
  const ambiguousRaw = Array.from(new Set((item.card_ambiguous_ids ?? []).map(String)))
    .filter((id) => known.has(id))
  const chosenRaw = item.card_id ? known.get(String(item.card_id)) : undefined
  item.card_quote_grounded = quoteIsGrounded

  /**
   * Move C.1 — mecânica de pagamento é FATO CITADO, não identidade de cartão.
   * Aqui o resolver só confere a âncora: a citação tem que aparecer literal na
   * fonte. Nada de varrer texto atrás de "crédito" — quem declara é o modelo.
   */
  const methodQuote = normText(item.payment_method_quote ?? '')
  item.payment_method_quote_grounded = !!methodQuote && raw.includes(methodQuote)

  /**
   * FATO DE CATÁLOGO: final citado é identidade única.
   * Se a citação traz um final de 4 dígitos e EXATAMENTE um cartão da org tem
   * esse `last_four_digits`, o cartão é esse — não há o que interpretar.
   */
  const quotedFour = quotedLastFour(item.card_quote ?? '')
  if (quotedFour) {
    const byDigits = (envelope?.cards ?? []).filter(
      (c) => String((c as { last_four_digits?: string | null }).last_four_digits ?? '') === quotedFour,
    )
    if (byDigits.length === 1) {
      const only = byDigits[0]
      item.card_id = String(only.id)
      item.card = only.name
      item.card_ambiguous_ids = undefined
      item.card_state = 'chosen'
      console.info('[card_state]', JSON.stringify({ state: 'chosen', from: 'last_four_match', last_four: quotedFour }))
      return
    }
    // FINAL ÓRFÃO (08/08/2026, trace dd91ec77): "••1723" e nenhum cartão da org
    // com esse final. O dígito não prova nada — quem manda é o emissor lido.
    // Antes esse dígito ocupava o lugar da evidência e o turno morria mudo.
    if (byDigits.length === 0) {
      console.info('[card_last_four_orphan]', JSON.stringify({ last_four: quotedFour }))
    }
    if (byDigits.length > 1) {
      // Mesmo final em dois cartões: dúvida real, e dúvida real vira pergunta.
      item.card_id = undefined
      item.card = undefined
      item.card_ambiguous_ids = byDigits.map((c) => String(c.id))
      item.card_state = 'ambiguous'
      console.info('[card_state]', JSON.stringify({ state: 'ambiguous', from: 'last_four_collision', last_four: quotedFour }))
      return
    }
  }

  /**
   * ESCADA DE EVIDÊNCIA DO EMISSOR (13/08/2026).
   * Print "Sicredi Mastercard Platinum ••5110": o final não existe no catálogo,
   * mas o emissor lido existe. Se a org tem UM cartão daquele emissor, é ele —
   * o usuário não precisa responder o óbvio. Se tem DOIS (duas Sicoob), o
   * lançamento é gravado e a pergunta lista só os cartões daquele emissor.
   * Nada de dicionário de bancos: o emissor sai da citação/leitura.
   */
  // Em texto, citação não ancorada continua sendo assunto que ninguém abriu:
  // a escada só corre com prova (leitura de mídia ou citação real no texto).
  if (source !== 'text' || quoteIsGrounded || !CARD_TEXT_GROUNDING_ON) {
    const readTokens = cardIssuerTokens(item.card_quote ?? '')
    if (readTokens.length > 0) {

      const sameIssuer = (envelope?.cards ?? []).filter((c) => cardMatchesIssuer(c.name ?? '', readTokens))
      if (sameIssuer.length === 1) {
        const only = sameIssuer[0]
        item.card_id = String(only.id)
        item.card = only.name
        item.card_ambiguous_ids = undefined
        item.card_state = 'chosen'
        console.info('[card_state]', JSON.stringify({ state: 'chosen', from: 'single_issuer_in_org' }))
        return
      }
      if (sameIssuer.length > 1) {
        // 04/12/2026: quando a IA já desempatou explicitamente com card_state='chosen'
        // (sem final de 4 dígitos conflitante/órfão) e o cartão escolhido é válido no
        // envelope, bate o emissor e está ancorado na leitura, respeita a escolha da IA
        // em vez de sobrescrever com matching heurístico pós-IA (Plano Mestre Parte I §4).
        const modelChoseValidCard =
          item.card_state === 'chosen'
          && !quotedFour
          && !!chosenRaw
          && cardMatchesIssuer(chosenRaw.name ?? '', readTokens)
          && cardNameGroundedInReading(chosenRaw.name ?? '', raw)
        if (modelChoseValidCard) {
          item.card_id = String(chosenRaw.id)
          item.card = chosenRaw.name
          item.card_ambiguous_ids = undefined
          item.card_state = 'chosen'
          console.info('[card_state]', JSON.stringify({ state: 'chosen', from: 'model_chosen_preserved' }))
          return
        }
        item.card_id = undefined
        item.card = undefined
        item.card_ambiguous_ids = sameIssuer.map((c) => String(c.id))
        item.card_state = 'ambiguous'
        console.info('[card_state]', JSON.stringify({ state: 'ambiguous', from: 'issuer_has_many_cards', candidates: sameIssuer.length }))
        return
      }
    }
  }


  /**
   * PROVA ESTRUTURAL DO EMISSOR (incidente 05/08/2026, trace 8c4d9880).
   * O print dizia "Sicredi" — a org TEM um Sicredi — e a IA devolveu os dois
   * cartões Sicoob (os mesmos nomes que estavam no exemplo do prompt). Apontar
   * cartão de outro banco é pior que não apontar nenhum: suja a fatura errada.
   * Aqui a citação manda: id de emissor diferente é descartado ANTES de virar
   * menu, e o que sobra é uma pergunta aberta.
   */
  const issuerTokens = cardIssuerTokens(item.card_quote ?? '')
  const ambiguous = ambiguousRaw.filter((id) =>
    cardMatchesIssuer(known.get(id)!.name ?? '', issuerTokens)
    && cardNameGroundedInReading(known.get(id)!.name ?? '', raw))
  const chosen = chosenRaw && cardMatchesIssuer(chosenRaw.name ?? '', issuerTokens) ? chosenRaw : undefined
  const issuerMismatch = (ambiguousRaw.length > 0 && ambiguous.length === 0) || (!!chosenRaw && !chosen)

  /**
   * PORTA ÚNICA DO CARTÃO EM TEXTO (12/08/2026): a mensagem escrita É a fonte.
   * Sem citação ancorada nela, o assunto "cartão" NÃO FOI ABERTO pelo usuário —
   * e o que ninguém abriu não vira dúvida nem menu. Descarta em silêncio, antes
   * de qualquer diagnóstico de emissor. Mídia segue pela leitura (OCR/áudio).
   */
  if (source === 'text' && !quoteIsGrounded && CARD_TEXT_GROUNDING_ON) {
    if (chosenRaw || ambiguousRaw.length > 0 || quote) {
      console.info('[card_dropped_silently]', JSON.stringify({
        reason: 'text_quote_not_grounded',
        dropped_ids: [...(chosenRaw ? [String(chosenRaw.id)] : []), ...ambiguousRaw].slice(0, 5),
        quote: item.card_quote ?? null,
      }))
    }
    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = undefined
    item.card_quote = undefined
    item.card_state = 'none'
    return
  }

  if (issuerMismatch) {

    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = undefined
    item.card_state = 'unresolved'
    console.info('[card_issuer_mismatch]', JSON.stringify({
      quote: item.card_quote ?? null,
      match_reason: item.card_match_reason ?? null,
      dropped_ids: [...(chosenRaw ? [String(chosenRaw.id)] : []), ...ambiguousRaw].slice(0, 5),
    }))
    return
  }

  /**
   * O CATÁLOGO NÃO É FONTE (08/08/2026, trace 2b9f6e4f).
   * O print gritava "Sicoob Mastercard Gold ••1723" e a IA devolveu o nome de
   * outro cartão da org ("Mercado Pago") — nome que não existe na imagem. Se o
   * emissor do cartão escolhido não aparece no que foi lido/ouvido, a escolha
   * não tem prova nenhuma: vira pergunta, nunca fatura errada.
   */
  if (chosen && !cardNameGroundedInReading(chosen.name ?? '', raw)) {
    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = undefined
    item.card_state = 'unresolved'
    console.info('[card_issuer_not_in_reading]', JSON.stringify({
      quote: item.card_quote ?? null,
      match_reason: item.card_match_reason ?? null,
      dropped_card_id: String(chosen.id),
      reading_head: raw.slice(0, 160),
    }))
    return
  }



  // 1. Ambiguidade declarada pela IA vence a escolha: ela mesma disse que não sabe.
  if (ambiguous.length > 1) {
    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = ambiguous
    item.card_state = 'ambiguous'
    console.info('[card_state]', JSON.stringify({ state: 'ambiguous', candidates: ambiguous.length, quote_grounded: quoteIsGrounded }))
    return
  }

  // 1b. Sobrou UM candidato do emissor certo: um candidato nunca é pergunta.
  if (!chosen && ambiguous.length === 1) {
    const only = known.get(ambiguous[0])!
    item.card_id = String(only.id)
    item.card = only.name
    item.card_ambiguous_ids = undefined
    item.card_state = 'chosen'
    console.info('[card_state]', JSON.stringify({ state: 'chosen', from: 'single_issuer_candidate' }))
    return
  }


  // 2b. Texto puro sem citação na mensagem: a escolha não tem prova nenhuma —
  //     e sem prova NÃO EXISTE DÚVIDA. O usuário que escreveu "gastei 82,29"
  //     não abriu o assunto cartão; transformar o chute descartado em menu
  //     numerado é o código inventando pergunta (12/08/2026). Grava sem cartão,
  //     em silêncio. Mídia segue valendo sem literal (a leitura é a fonte).
  //     Kill switch: AXIA_CARD_TEXT_GROUNDING=0.
  if (chosen && source === 'text' && !quoteIsGrounded && CARD_TEXT_GROUNDING_ON) {
    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = undefined
    item.card_state = 'none'
    console.info('[card_dropped_silently]', JSON.stringify({
      reason: 'text_quote_not_grounded',
      dropped_card_id: String(chosen.id),
      quote: item.card_quote ?? null,
    }))
    return
  }


  /**
   * Move C.2 — ESCOLHA SEM CITAÇÃO É DÚVIDA, NÃO ESCOLHA (29/08/2026, trace
   * 6d4bc840). A org tinha DUAS Sicoob sem final cadastrado; o modelo devolveu
   * `chosen` na "Sicoob Mayra" sem nenhum `card_quote`, e sem citação toda a
   * escada acima (final, emissor) fica inerte — a fatura errada era escolhida
   * em silêncio. Isto é transporte, não semântica: prova ausente vira pergunta.
   */
  if (chosen && !quote) {
    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = undefined
    item.card_state = 'unresolved'
    console.info('[card_choice_without_quote]', JSON.stringify({
      dropped_card_id: String(chosen.id),
      match_reason: item.card_match_reason ?? null,
      source,
    }))
    return
  }

  // 2. Escolha explícita dentro do catálogo: vale, com ou sem citação literal.
  if (chosen) {
    item.card_id = String(chosen.id)
    item.card = chosen.name
    item.card_ambiguous_ids = undefined
    item.card_state = 'chosen'
    if (!quoteIsGrounded) {
      console.info('[card_quote_not_located]', JSON.stringify({
        card_id: String(chosen.id), source, had_quote: !!quote,
      }))
    }
    return
  }

  // 3. A IA citou cartão mas não escolheu nenhum id do catálogo: isso é dúvida,
  //    não ausência. Vira pergunta pós-registro — desde que a citação seja real.
  //    Em texto, citação que não está na mensagem é assunto que o usuário não
  //    abriu: fica `none`, sem menu.
  if (quote && (source !== 'text' || quoteIsGrounded || !CARD_TEXT_GROUNDING_ON)) {
    item.card_id = undefined
    item.card = undefined
    item.card_ambiguous_ids = ambiguous.length === 1 ? ambiguous : undefined
    item.card_state = 'unresolved'
    console.info('[card_state]', JSON.stringify({
      state: 'unresolved', quote: item.card_quote ?? null, quote_grounded: quoteIsGrounded,
    }))
    return
  }
  if (quote) {
    console.info('[card_dropped_silently]', JSON.stringify({
      reason: 'text_quote_not_grounded_no_id',
      quote: item.card_quote ?? null,
    }))
  }


  item.card_id = undefined
  item.card = undefined
  item.card_ambiguous_ids = undefined
  item.card_state = 'none'
}


/**
 * Observação (`n`) é TRANSCRIÇÃO, nunca texto novo.
 *
 * Incidente 04/08/2026 (trace 64f5be0f): "Pagamento seguro da casa 10x 99,38"
 * gravou observação "metade para cada filho" — frase que não existe na
 * mensagem, no histórico nem em lançamento anterior. Valor e cartão já tinham
 * prova de origem; a observação não tinha nenhuma. Agora tem: só sobrevive o
 * que aparece na fonte do turno (texto cru ou leitura da mídia).
 *
 * Nunca derruba o lançamento — no máximo descarta o campo.
 */
const OBSERVATION_NOISE_TOKENS = new Set([
  'r', 'rs', 'reais', 'real', 'de', 'do', 'da', 'dos', 'das', 'e', 'o', 'a', 'os', 'as',
  'um', 'uma', 'no', 'na', 'nos', 'nas', 'em', 'que', 'com', 'por', 'pra', 'para', 'foi',
])

export function groundObservation(
  observation: string | undefined,
  rawMessage: string,
  source: GroundingSource = 'text',
  reading?: string,
): string | undefined {
  const value = String(observation ?? '').trim()
  if (!value) return undefined
  const haystackText = (source === 'media' || (reading ?? '').trim())
    ? `${reading ?? ''}\n${rawMessage}`
    : rawMessage
  const hay = normText(haystackText)
  const hayDigits = digitsOf(haystackText)
  if (!hay.trim()) return undefined

  const tokens = normText(value)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !OBSERVATION_NOISE_TOKENS.has(t))

  if (!tokens.length) return undefined

  const grounded = tokens.every((token) => {
    if (/^\d+$/.test(token)) return hayDigits.includes(token)
    return hay.includes(token)
  })

  if (grounded) return value

  console.warn('[turn_resolver_observation_not_anchored]', JSON.stringify({
    observation: value,
    grounding_source: source,
  }))
  return undefined
}

/** Tempo não é detalhe: "agora", "hoje" não justificam observação. */
const TIME_NOISE_TOKENS = new Set([
  'agora', 'hoje', 'ontem', 'hj', 'anteontem', 'amanha', 'cedo', 'noite', 'tarde', 'manha',
  'min', 'mins', 'hora', 'horas', 'h', 'ha', 'atras',
])

/** Rótulo de dinheiro não é detalhe: "R$" já está no valor do recibo. */
const MONEY_LABEL_TOKENS = new Set(['r$', 'rs', 'brl', 'reais', 'real'])

/** Palavras que só embalam a fala e não contam como detalhe. */

const QUOTE_FILLER_TOKENS = new Set([
  ...OBSERVATION_NOISE_TOKENS,
  'gastei', 'paguei', 'comprei', 'compra', 'pagamento', 'gasto', 'reais', 'real',
  'ficou', 'deu', 'custou', 'foram', 'fiz', 'la', 'ai', 'tambem', 'mais', 'ainda',
  'parcelado', 'parcelas', 'vezes', 'x', 'no', 'na', 'ao',
])


/**
 * Detalhe dito vira observação.
 *
 * Incidente 05/08/2026: "Comprei duas calças, uma para mim e uma para o João.
 * Gastei 500 reais" gravou só `Duas calças · R$ 500` — o resto da fala existia
 * no `source_quote` e nunca chegava ao usuário. Aqui o que sobra da citação
 * (fora descrição, valor e conectivos) vira observação, cortada em 240
 * caracteres. Nada é inventado: o texto já está provado na fonte.
 */
export function observationFromSourceQuote(
  item: {
    description?: string
    amount?: number
    source_quote?: string
    amount_quote?: string
    card_quote?: string
  },
): string | undefined {
  const quote = String(item?.source_quote ?? '').trim()
  if (!quote) return undefined
  const descTokens = new Set(normText(String(item?.description ?? '')).split(/[^a-z0-9]+/).filter(Boolean))
  // Emissor/cartão NÃO é detalhe: "Sicoob" já vira vínculo de cartão. O OCR
  // quebra nomes em colunas ("Sic   oob"), então além dos tokens guardamos a
  // forma COLAPSADA da citação — é ela que absorve os fragmentos.
  const cardTokens = normText(String(item?.card_quote ?? '')).split(/[^a-z0-9]+/).filter(Boolean)
  for (const token of cardTokens) descTokens.add(token)
  const cardCollapsed = cardTokens.join('')
  const descCollapsed = normText(String(item?.description ?? '')).replace(/[^a-z0-9]+/g, '')
  const amountDigits = digitsOf(`${item?.amount ?? ''} ${item?.amount_quote ?? ''}`)

  // Fragmento de OCR ("sic", "oob") não é palavra de conteúdo: só conta como
  // detalhe o que sobreviver a este filtro E tiver 3+ letras.
  const isFragmentOf = (token: string, collapsed: string) =>
    collapsed.length >= 4 && token.length <= 3 && collapsed.includes(token)

  const meaningful = normText(quote)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3)
    .filter((token) => !descTokens.has(token))
    .filter((token) => !QUOTE_FILLER_TOKENS.has(token))
    .filter((token) => !TIME_NOISE_TOKENS.has(token))
    .filter((token) => !MONEY_LABEL_TOKENS.has(token))
    .filter((token) => !(/^\d+$/.test(token) && amountDigits.includes(token)))
    .filter((token) => !isFragmentOf(token, cardCollapsed))
    .filter((token) => !isFragmentOf(token, descCollapsed))

  // Detalhe de verdade tem substância: uma palavra solta é ruído.
  if (meaningful.length < 2) {
    console.info('[observation_rejected_no_substance]', JSON.stringify({
      quote: quote.slice(0, 120), left: meaningful.length,
    }))
    return undefined
  }

  const cleaned = quote.replace(/\s+/g, ' ').trim()
  return cleaned.length > 240 ? `${cleaned.slice(0, 239).trimEnd()}…` : cleaned
}


/*
 * A observação de comprovante NÃO é limpa por regex. Quem decide o que é
 * detalhe do lançamento e o que é mecânica do pagamento (pagador, PSP,
 * identificador, autenticação) é o modelo, pelo contrato — NLP-first.
 * O saneamento léxico que existia aqui foi removido junto com a amarra que
 * despejava o documento inteiro na observação.
 */






/**
 * Linhas de cupom viram observação LEGÍVEL, nunca dump de OCR.
 *
 * Incidente 04/08/2026: cupom da farmácia gravou
 * "ERVA DE BICHO 15GR CHA NATURA 2UN 6,90 13,80\nOMEGA 3 ... 1UN 56,00 56,00"
 * — caixa alta, colunas duplicadas de preço e quebras de linha que estouram o
 * itálico do WhatsApp. Aqui a linha é reduzida a `Nome 2un — R$ 13,80`,
 * juntada por ` · ` numa linha só. Só reformata: nada é inventado.
 */
const PRODUCT_LOWER_WORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'com', 'para', 'por', 'a', 'o', 'as', 'os',
])
const PRODUCT_UNIT_RX = /^\d+(?:[.,]\d+)?(?:mg|g|gr|kg|ml|l|cap|caps|comp|un|und|pc|cx|m)$/i

function titleCaseProduct(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((word, idx) => {
      if (PRODUCT_UNIT_RX.test(word)) return word.toLowerCase()
      if (/\d/.test(word)) return word.toLowerCase()
      const lower = word.toLowerCase()
      if (idx > 0 && PRODUCT_LOWER_WORDS.has(lower)) return lower
      if (word.length <= 2 && word === word.toUpperCase()) return word.toUpperCase()
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join(' ')
}

function formatProductLine(rawLine: string): string | null {
  let line = String(rawLine ?? '').replace(/\s+/g, ' ').trim()
  if (!line) return null
  line = line.replace(/^\d{1,3}\s*[-.)]\s*/, '') // índice de item do cupom

  // Colunas numéricas no fim da linha (qtd, unitário, total) — o total é a última.
  const moneyCols: string[] = []
  const moneyRx = /(?:r\$\s*)?\d{1,3}(?:\.\d{3})*,\d{2}$|(?:r\$\s*)?\d+[.,]\d{2}$/i
  let guard = 0
  while (guard++ < 6) {
    const m = line.match(moneyRx)
    if (!m) break
    moneyCols.unshift(m[0].replace(/r\$\s*/i, '').trim())
    line = line.slice(0, line.length - m[0].length).trim()
  }

  // Quantidade (2UN, 1 UN, x2)
  let qty: number | null = null
  const qtyMatch = line.match(/(?:^|\s)(?:x\s*)?(\d{1,3})\s*(?:un|und|unid|pc|cx)\b\.?$/i)
  if (qtyMatch) {
    qty = Number(qtyMatch[1])
    line = line.slice(0, qtyMatch.index).trim()
  }

  const name = titleCaseProduct(line.replace(/[.,;:\-–]+$/, '').trim())
  if (!name) return null

  const total = moneyCols.length ? moneyCols[moneyCols.length - 1] : null
  const parts = [name]
  if (qty && qty > 1) parts.push(`${qty}un`)
  const head = parts.join(' ')
  return total ? `${head} — R$ ${total}` : head
}

export function formatProductLines(lines: unknown[], maxItems = 8, maxChars = 400): string {
  const formatted = (Array.isArray(lines) ? lines : [])
    .map((l) => formatProductLine(String(l ?? '')))
    .filter((l): l is string => !!l)
  if (!formatted.length) return ''
  const shown = formatted.slice(0, maxItems)
  const rest = formatted.length - shown.length
  let out = shown.join(' · ')
  if (rest > 0) out += ` · +${rest} ${rest === 1 ? 'item' : 'itens'}`
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1).trimEnd()}…`
  return out
}

/**
 * `content_kind` é rótulo de FORMA, não é dinheiro. Nunca derruba um plano:
 * é derivado da própria evidência que o modelo mandou. O rótulo do modelo
 * só vale como desempate quando já é um valor válido do contrato.
 */
export function deriveContentKind(raw: any): TurnContentKind {
  // Fonte única do vocabulário: _shared/whatsapp/turnContract.ts.
  const declaredNorm = normalizeContractContentKind(raw?.content_kind)
  if (declaredNorm.value) {
    reportContractDrift(declaredNorm.drift)
    return declaredNorm.value as TurnContentKind
  }


  const docKind = String(raw?.document?.kind ?? '').trim().toLowerCase()
  const PURCHASE_DOC_KINDS = ['cupom_fiscal', 'nota_fiscal', 'boleto', 'cupom', 'nota', 'purchase_document']
  const STATEMENT_DOC_KINDS = ['extrato', 'statement', 'fatura_cartao']
  const derived: TurnContentKind = STATEMENT_DOC_KINDS.includes(docKind)
    ? 'statement'
    : PURCHASE_DOC_KINDS.includes(docKind)
    ? 'purchase_document'
    : Array.isArray(raw?.operations) && raw.operations.length
    ? 'transactions'
    : 'non_financial'

  console.info('[content_kind_coerced]', JSON.stringify({
    declared: String(raw?.content_kind ?? '') || null,
    derived,
    items: Array.isArray(raw?.operations) ? raw.operations.length : 0,
  }))

  return derived
}



// P0 05/08/2026 (trace d997994e): aqui existia `OPERATIONAL_TITLE_RX` +
// `titleIsResolved` — uma lista de verbos em português que vetava qualquer
// descrição começando com "pagamento/paguei/comprei/...". "Pagamento seguro da
// casa 10x 99,38" chegou PERFEITO do modelo (R$ 993,80, 10x 99,38, moradia >
// seguro) e o turno inteiro morreu com `item_title_unresolved`.
//
// PROIBIDO reintroduzir: título é LINGUAGEM, é decisão do modelo. A regra de
// nomear o objeto do lançamento mora no prompt (`CRITICAL_BLOCK:description_
// hygiene`), não em regex no resolver. O código só checa FATO (descrição
// vazia → fallback), nunca estilo. Guard de CI:
// `tests/deno/process-whatsapp/title-is-model-decision.test.ts`.


function validateTurnPlanInternal(
  raw: any,
  rawMessage: string,
  envelope?: ContextEnvelope,
  source: GroundingSource = 'text',
  validationErrors: TurnPlanValidationError[] = [],
  /**
   * Leituras JÁ feitas neste mesmo turno (trechos anteriores de um áudio
   * longo). Serve SÓ como prova de subcategoria — nunca ancora dinheiro,
   * senão um valor de outro trecho validaria um item deste.
   */
  extraGrounding = '',
  /**
   * Leitura da mídia companheira do MESMO turno humano (comprovante mandado
   * segundos antes). Esta ancora dinheiro: o valor está provado no fato
   * durável já persistido, não inventado pelo modelo.
   */
  companionReading = '',
  turnTexts = '',
): TurnPlan | null {

  const reject = (code: string, field?: string, received?: unknown): null => {
    const entry: TurnPlanValidationError = { code, ...(field ? { field } : {}) }
    if (received !== undefined) entry.received = String(received).slice(0, 120)
    validationErrors.push(entry)
    // Rejeição vira diagnóstico: antes o log dizia só `action_invalid` e era
    // impossível saber que o modelo tinha mandado "register" (trace c73d19ee).
    console.warn('[turn_plan_rejected]', JSON.stringify(entry))
    return null
  }
  const sourceReadings = Array.isArray(raw?.source_readings)
    ? raw.source_readings.map((entry: any) => ({
        seq: Number(entry?.seq),
        message_id: String(entry?.message_id ?? '').trim(),
        reading: String(entry?.reading ?? '').trim(),
      })).filter((entry: { seq: number; message_id: string; reading: string }) =>
        Number.isFinite(entry.seq) && entry.seq > 0 && !!entry.message_id && !!entry.reading)
    : []
  // Leituras da MESMA mídia são uma fonte só. O contrato só deixa a operação
  // apontar o número da mídia (`source_seq` é enum das mídias enviadas), mas a
  // IA pode devolver uma leitura por linha impressa: 1 foto com 3 compras veio
  // como leituras 1, 2 e 3, todas as operações apontando "1", e os nomes das
  // linhas 2 e 3 foram trocados por "Gasto sem detalhe" (17/12/2026, turno
  // d7948a8e). Com duas ou mais mídias, cada operação só confere na mídia dela.
  const readingOfSameMedia = (seq: number | undefined): string => {
    if (!sourceReadings.length) return ''
    const join = (entries: Array<{ reading: string }>) => entries.map((entry) => entry.reading).join('\n')
    const mediaIds = new Set(sourceReadings.map((entry: { message_id: string }) => entry.message_id))
    if (mediaIds.size === 1) return join(sourceReadings)
    const pointed = sourceReadings.find((entry: { seq: number }) => entry.seq === seq)
    return pointed
      ? join(sourceReadings.filter((entry: { message_id: string }) => entry.message_id === pointed.message_id))
      : ''
  }
  const reading = sourceReadings.length
    ? sourceReadings.map((entry: { seq: number; reading: string }) => `[${entry.seq}] ${entry.reading}`).join('\n')
    : (typeof raw?.source_reading === 'string' ? raw.source_reading.trim() : '')
  // Contexto da tela: leitura do cabeçalho/arte do cartão. Não ancora dinheiro
  // (não é transcrição de valor), mas é prova de EMISSOR.
  const screenContext = typeof raw?.screen_context === 'string' ? raw.screen_context.trim() : ''
  // Prova literal do turno humano: o que a IA leu agora + o que ela já tinha
  // lido da mídia companheira (comprovante mandado segundos antes). O texto do
  // complemento ("Pagamento assinatura TV") não traz o valor — o comprovante traz.
  // Texto mandado SEPARADO da mídia no mesmo turno (I.12d) é fala literal da
  // pessoa: prova valor, cartão e citações exatamente como já prova o título.
  const provenReading = [reading, companionReading, turnTexts]
    .filter((v) => !!String(v ?? '').trim())
    .join('\n')
    .trim()
  // Total que a IA declarou ter lido no documento. É prova de dinheiro no mesmo
  // nível da leitura: se ela diz "o total pago é 236,69", o item que vale
  // exatamente isso está ancorado no próprio documento.

  // Existe lançamento concreto já vinculado ao fato deste turno humano
  // (imagem citada, mídia recente ou edição nativa). Com alvo na mão, o
  // complemento textual é EDIÇÃO — não pode virar lançamento novo sem dinheiro
  // dito agora.
  const hasLinkedTarget = [
    ...(envelope?.quoted_media?.targets ?? []),
    ...(envelope?.recent_media?.targets ?? []),
    ...(envelope?.native_edit?.targets ?? []),
  ].length > 0


  if (!raw || typeof raw !== 'object') return reject('plan_not_object')
  // Fonte única do vocabulário de protocolo: _shared/whatsapp/turnContract.ts.
  // O contrato correto vai no prompt (<CONTRATO_DE_RESPOSTA>); esta
  // reconciliação é rede de segurança medida — divergência de vocabulário no
  // campo de protocolo nunca pode apagar dinheiro do usuário.
  const actionNorm = normalizeContractAction(raw.action)
  reportContractDrift(actionNorm.drift)
  const action = actionNorm.value as TurnAction
  let contentKind = deriveContentKind(raw)

  // O contrato vivo (`register_entries`) NÃO tem bloco `purchase`: documento
  // financeiro chega como operações, igual a texto e áudio — plano mestre,
  // Parte I §1 (nada de payload financeiro concorrente). Rótulo estrutural sem
  // o bloco correspondente é só rótulo: segue pelo caminho canônico. Turno sem
  // operação nenhuma já é recusado antes por `register_operations_required`.
  if (contentKind === 'purchase_document' && !raw?.purchase) {
    console.info('[purchase_reconciled_to_transaction]', JSON.stringify({
      document_kind: String(raw?.document?.kind ?? '') || null,
      declared_content_kind: String(raw?.content_kind ?? '') || null,
    }))
    contentKind = 'transactions'
  }


  if (!action) return reject('action_invalid', 'action', raw?.action)

  // Compatibilidade de leitura de artefatos/testes anteriores ao transporte
  // por ferramentas. Respostas novas sempre chegam como `operations`.
  const rawItemsForAction = Array.isArray(raw.operations)
    ? raw.operations
    : (Array.isArray(raw.items) ? raw.items : [])
  const hasPurchase = !!raw?.purchase
  if (action === 'registrar' && rawItemsForAction.length === 0 && !hasPurchase) {
    return reject('register_operations_required', 'operations')
  }
  if (action === 'editar') {
    const hasFields = !!raw?.fields && typeof raw.fields === 'object' && Object.keys(raw.fields).length > 0
    const hasEditTerm = !!String(raw?.edit_term ?? '').trim()
    const hasQuestion = !!String(raw?.question ?? '').trim()
    const hasAppOnly = Array.isArray(raw?.app_only_requests) && raw.app_only_requests.length > 0
    if (!hasFields && !hasEditTerm && !hasQuestion && !hasAppOnly) {
      return reject('edit_change_required', 'fields')
    }
  }


  // Escolha de menu sem option_id citado não é escolha — é chute. Degrada pra
  // conversa em vez de executar algo que o usuário não pediu.
  let menuChoice: TurnMenuChoice | undefined
  if (action === 'menu') {
    const optionId = String(raw?.menu_choice?.option_id ?? '').trim()
    const quote = String(raw?.menu_choice?.quote ?? '').trim()
    if (!optionId) return reject('menu_choice_missing', 'menu_choice')
    menuChoice = { option_id: optionId, quote }
  }


  // I.61 — modo fatura de cartão. O mês é data (não dinheiro): vale com formato
  // AAAA-MM numa janela plausível (-12/+3 meses). Sem mês válido, não há modo
  // fatura e as linhas seguem como lançamentos comuns.
  const sourceKind = (['fatura', 'compra', 'incerto'] as const).find((k) => k === String(raw?.source_kind ?? ''))
  if (action === 'registrar' && sourceKind && !String(raw?.source_kind_quote ?? '').trim()) {
    console.info('[source_kind_unquoted]', JSON.stringify({ source_kind: sourceKind }))
  }
  const invoiceMode = (() => {
    if (action !== 'registrar') return null
    const ci = raw?.card_invoice
    const month = String(ci?.month ?? '').trim()
    // I.62 — rolagem de fatura sem mês impresso (ou dúvida a confirmar):
    // usa a fatura aberta deste mês. Mês é data, não dinheiro.
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return sourceKind === 'fatura' || sourceKind === 'incerto'
        ? { month: todayBRT().slice(0, 7), due_date: undefined as string | undefined, proven: false }
        : null
    }
    const [y, m] = month.split('-').map(Number)
    const [ty, tm] = todayBRT().slice(0, 7).split('-').map(Number)
    const diff = (y - ty) * 12 + (m - tm)
    if (diff < -12 || diff > 3) return null
    // Mês sem prova (cabeçalho impresso ou fala) é escolha do modelo: cai no
    // mês atual aqui, e o commit serial herda o mês provado da rajada (11/12/2026:
    // 5 prints sem mês foram para novembro). Nunca recusa (Regra 9).
    const proven = isMonthProven({
      month, monthQuote: ci?.month_quote, source: `${rawMessage ?? ''}\n${provenReading}`,
      userText: rawMessage ?? '',
      lineDateQuotes: (Array.isArray(rawItemsForAction) ? rawItemsForAction : []).map((it: any) => it?.date_quote),
    })
    if (!proven) {
      console.info('[invoice_month_unquoted]', JSON.stringify({ model_month: month }))
      return { month: todayBRT().slice(0, 7), due_date: undefined as string | undefined, proven: false }
    }
    const due = String(ci?.due_date ?? '').trim()
    return { month, due_date: /^\d{4}-\d{2}-\d{2}$/.test(due) && due.startsWith(month) ? due : undefined, proven: true }
  })()

  const items: TurnItem[] = []
  let droppedNotAnchored = 0
  let cardWorkspaceConflictQuestion: string | undefined
  // Motivo de cada descarte, para o rastro do turno (antes só `console.warn`).
  const discards: Array<{ reason: string; description?: string; amount?: number; quote?: string }> = []
  const noteDiscard = (reason: string, item: { description?: string; amount?: number; amount_quote?: string }) => {
    discards.push({
      reason,
      description: String(item.description ?? '').slice(0, 80) || undefined,
      amount: Number.isFinite(Number(item.amount)) ? Number(item.amount) : undefined,
      quote: String(item.amount_quote ?? '').slice(0, 80) || undefined,
    })
  }

  let inputItems = action === 'registrar' ? rawItemsForAction : []
  // Mídia sem `source_readings`: a frase ouvida de cada item é o que a IA
  // registrou da fala. Serve para dizer o que foi ouvido e para a auditoria;
  // NÃO entra em nenhuma conferência de valor, cartão ou parcela.
  const heardReading = source === 'media' && !reading
    ? [...new Set((Array.isArray(rawItemsForAction) ? rawItemsForAction : [])
        .map((entry: any) => String(entry?.source_quote ?? '').trim())
        .filter((v: string) => !!v))].join('. ').slice(0, 600)
    : ''
  let purchase: TurnPurchase | undefined
  const purchaseNode = raw?.purchase
  if (contentKind === 'purchase_document' && purchaseNode) {
    const p = purchaseNode
    // Fallback: se o modelo não preencheu amount, usa document.total — evita
    // rejeitar cupom em que a IA leu o total mas esqueceu o campo (traces
    // ba92b8d6, fa174424). O bloco "document" às vezes chega ANINHADO dentro de
    // "purchase" (trace f020f287) — aceitar isso é tolerância de forma, não de
    // conteúdo: o total continua tendo que estar provado.
    const documentNode = (raw?.document && typeof raw.document === 'object' ? raw.document : undefined)
      ?? (p?.document && typeof p.document === 'object' ? p.document : undefined)
    const documentAmount = normalizeAmount(documentNode?.total)
    let amount = normalizeAmount(p?.amount)
    if (!Number.isFinite(amount) || amount <= 0) {
      amount = Number.isFinite(documentAmount) && documentAmount > 0 ? documentAmount : amount
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      // Último recurso: o modelo enumerou as linhas do cupom em items[] em vez
      // de consolidar. A soma delas só vale se o total citado confirmar.
      const enumerated = Array.isArray(raw?.operations) ? raw.operations : []
      const enumeratedSum = enumerated.reduce((acc: number, it: any) => {
        const v = normalizeAmount(it?.amount)
        return Number.isFinite(v) && v > 0 ? acc + v : acc
      }, 0)
      const quotedTotalDigits = digitsOf(String(p?.total_quote ?? documentNode?.total_quote ?? ''))
      if (enumeratedSum > 0 && quotedTotalDigits && quotedTotalDigits.includes(digitsOf(enumeratedSum.toFixed(2)))) {
        amount = Number(enumeratedSum.toFixed(2))
        console.info('[purchase_amount_from_enumerated_items]', JSON.stringify({
          items: enumerated.length,
          sum: amount,
        }))
      }
    }
    if (!Number.isFinite(amount) || amount <= 0) return reject('purchase_amount_invalid', 'purchase.amount')
    // Fallback de descrição: se o modelo não extraiu o nome, tenta o
    // estabelecimento detectado no documento ou na leitura. Ainda assim a
    // higiene do prompt limpa sujeira jurídica.
    let description = String(p.description ?? '').trim()
    if (!description) {
      const fallbackDesc = String(p.establishment_quote ?? documentNode?.establishment_name ?? '').trim()
      if (fallbackDesc) description = fallbackDesc
    }
    if (!description) return reject('purchase_description_missing', 'purchase.description')
    if (Number.isFinite(documentAmount) && documentAmount > 0 && Math.abs(documentAmount - amount) > 0.01) {
      return reject('purchase_document_total_mismatch', 'purchase.amount')
    }
    logCatalogLabelProof(p, envelope)
    // A L1 do cupom também sai do `subcategory_id`: identidade única, sem campo
    // de categoria concorrendo.
    let categorySlug = categoryFromSubcategoryId(
      { subcategory_id: p.subcategory_id ? String(p.subcategory_id) : undefined, description, direction: 'expense' },
      envelope,
    ) ?? ''
    let purchaseCatalogEntry = envelope?.catalog_ids?.[String(p.subcategory_id ?? '').trim().toLowerCase()]
    // Compatibilidade de forma para envelopes antigos sem catálogo numerado:
    // aceita apenas o par EXATO devolvido, sem inferência ou semelhança.
    if (!envelope?.catalog_ids && p.category_slug && p.subcategory_slug) {
      const exactCategory = normalizeCatalogCategory(String(p.category_slug), envelope)
      const exactSubcategory = (envelope?.categories?.[exactCategory] ?? []).find(
        (option) => normText(option) === normText(String(p.subcategory_slug)),
      )
      if (exactCategory && exactSubcategory) {
        categorySlug = exactCategory
        purchaseCatalogEntry = { category: exactCategory, subcategory: exactSubcategory }
      }
    }
    let purchaseCatalogDegraded = false
    if (!categorySlug || !purchaseCatalogEntry) {
      // Cupom com id fora do catálogo continua sendo uma compra real: degrada
      // o rótulo, nunca o dinheiro.
      const fallback = genericCatalogPair(envelope, 'expense')
      console.warn('[catalog_id_degraded_to_generic]', JSON.stringify({
        scope: 'purchase',
        subcategory_id: p.subcategory_id ?? null,
        fallback: fallback?.category ?? null,
      }))
      purchaseCatalogDegraded = true
      if (fallback) {
        categorySlug = fallback.category
        purchaseCatalogEntry = { category: fallback.category, subcategory: fallback.subcategory ?? '' }
      }
    }
    const subcategorySlug = purchaseCatalogEntry?.subcategory || undefined

    const totalQuote = String(p.total_quote ?? documentNode?.total_quote ?? '').trim()
    const sourceQuote = String(p.source_quote ?? totalQuote).trim()
    const productLines = Array.isArray(p.product_lines) ? p.product_lines.map((line: unknown) => String(line).trim()).filter(Boolean) : []
    if (!totalQuote) return reject('purchase_total_quote_missing', 'purchase.total_quote')
    if (!sourceQuote) return reject('purchase_source_quote_missing', 'purchase.source_quote')
    // Ancoragem do cupom é o TOTAL: os dígitos do valor têm de aparecer na
    // citação do total ou na leitura do documento. Anexar o item ao teste
    // genérico de itens derrubava cupons válidos (total citado como
    // "Valor total R$ 77,30" e leitura cheia de linhas de produto).
    const totalDigits = digitsOf(String(amount))
    const anchorHaystack = digitsOf(`${totalQuote} ${sourceQuote} ${reading ?? ''}`)
    let anchoredBy: 'quote' | 'arithmetic' | null =
      totalDigits && anchorHaystack.includes(totalDigits) ? 'quote' : null
    if (!anchoredBy) {
      // A citação sai truncada quando o modelo é econômico ("Valor total R$",
      // sem dígitos). Isso é verbosidade, não invenção: se a soma das linhas do
      // próprio cupom bate com o total, o valor está provado pelo documento.
      const lineSum = productLines.reduce((acc: number, line: string) => {
        const m = String(line).match(/(\d{1,3}(?:\.\d{3})*,\d{2}|\d+[.,]\d{2})\s*$/)
        if (!m) return acc
        const v = normalizeAmount(m[1])
        return Number.isFinite(v) && v > 0 ? acc + v : acc
      }, 0) || (Array.isArray(raw?.operations) ? raw.operations : []).reduce((acc: number, it: any) => {
        const v = normalizeAmount(it?.amount)
        return Number.isFinite(v) && v > 0 ? acc + v : acc
      }, 0)
      if (lineSum > 0 && Math.abs(lineSum - amount) <= Math.max(0.05, amount * 0.01)) {
        anchoredBy = 'arithmetic'
      }
    }
    console.info('[purchase_total_anchor]', JSON.stringify({
      anchored_by: anchoredBy,
      total_quote_has_digits: /\d/.test(totalQuote),
      product_lines: productLines.length,
    }))
    if (!anchoredBy) {
      return reject('purchase_total_not_anchored', 'purchase.total_quote')
    }
    // Correção de categoria pelo estabelecimento: quando o tipo de loja é
    // evidência clara, ele vence produtos genéricos (farmácia vendendo água/chá).
    const establishmentType = String(p.establishment_type ?? '').trim().toLowerCase()
    const establishmentQuote = String(p.establishment_quote ?? '').trim()
    // `establishment_type` é evidência entregue ao modelo, nunca autorização
    // para um dicionário local trocar a categoria escolhida por ele.
    const categoryFromEstablishment = categorySlug
    purchase = { description, amount, total_quote: totalQuote, direction: 'expense', category_slug: categoryFromEstablishment, subcategory_slug: subcategorySlug ?? '', date: normalizeItemDate(p.date ? String(p.date) : undefined, todayBRT(), { fromDocument: true }), card: p.card ? String(p.card) : undefined, source_quote: sourceQuote, product_lines: productLines }
    inputItems = [{
      description,
      amount,
      amount_quote: totalQuote,
      direction: 'expense',
      category_slug: categoryFromEstablishment,
      subcategory_slug: subcategorySlug,
      __catalog_category: categoryFromEstablishment,
      __catalog_subcategory: subcategorySlug,
      subcategory_state: normalizeSubcategoryState(p.subcategory_state),
      subcategory_id: purchaseCatalogDegraded ? undefined : (p.subcategory_id ? String(p.subcategory_id) : undefined),
      subcategory_estimated: purchaseCatalogDegraded || undefined,

      date: normalizeItemDate(p.date ? String(p.date) : undefined, todayBRT(), { fromDocument: true }),
      card: undefined,
      card_id: p.card_id ? String(p.card_id) : undefined,
      card_quote: p.card_quote ? String(p.card_quote) : undefined,
      payment_method_quote: p.payment_method_quote ? String(p.payment_method_quote) : undefined,
      card_match_reason: p.card_match_reason ? String(p.card_match_reason) : undefined,
      card_ambiguous_ids: Array.isArray(p.card_ambiguous_ids)
        ? p.card_ambiguous_ids.map((id: unknown) => String(id))
        : undefined,
      source_quote: sourceQuote,
      // A observação é DECISÃO DO MODELO e só nasce do que a PESSOA disse.
      // Lista de produtos do cupom NUNCA vira observação: o usuário não quer o
      // inventário da nota de volta.
      observation: String(p.observation ?? '').trim(),
      __pre_anchored: true,
    }]
  }

  // Termo dito pela pessoa que veio dentro de um item sem valor: é o que o
  // turno usa para PERGUNTAR ao dono do lançamento vinculado o que mudar.
  const droppedNoAmountTerms: string[] = []
  let droppedNoAmount = 0
  for (const [i, it] of inputItems.entries()) {
    let amount = normalizeAmount(it?.amount)
    // SOMA É CONTA, NÃO LEITURA: quando o papel não traz a linha de total (foto
    // cortada), o modelo lê as linhas e ERRA a soma (18/08/2026, cupom Poupe
    // Mais: 216,51 / 231,14 / 231,57 em três leituras do mesmo papel, com
    // 236,69 impresso nas linhas). Aqui não há reinterpretação semântica: são
    // os MESMOS números que a IA declarou ter lido, somados sem arredondar.
    const readLines = Array.isArray(it?.amount_line_totals)
      ? it.amount_line_totals.map((v: unknown) => normalizeAmount(v)).filter((v: number) => Number.isFinite(v) && v > 0)
      : []
    // Total que é SOMA das linhas lidas nunca aparece impresso — exigir o
    // dígito do total na leitura descartava o cupom inteiro em silêncio
    // (18/08/2026, cupom Poupe Mais: plano `registrar` com zero operações).
    // A âncora aqui são as PARCELAS lidas, cada uma provada na leitura.
    let amountFromLineSum = false
    if (readLines.length >= 2) {
      const lineSum = Number(readLines.reduce((acc: number, v: number) => acc + v, 0).toFixed(2))
      const readingDigits = digitsOf(`${rawMessage}\n${provenReading ?? ''}`)
      amountFromLineSum = readLines.every((v: number) => readingDigits.includes(digitsOf(String(v))))
      if (lineSum > 0 && Math.abs(lineSum - amount) > 0.01) {
        console.info('[document_total_recomputed_from_lines]', JSON.stringify({
          lines: readLines.length,
          model_amount: amount,
          line_sum: lineSum,
        }))
        amount = lineSum
      }
    }

    // Item sem valor NÃO derruba o turno (12/08/2026, trace c416ad0a): o modelo
    // fabricou `amount: 0` para não deixar `items` vazio e o turno inteiro morreu
    // em falha genérica, mesmo com o alvo do comprovante impresso no envelope.
    // Item sem valor simplesmente não é item — é descartado, e o turno segue pelo
    // caminho de "plano sem itens", que sabe perguntar quando há alvo vinculado.
    if (!Number.isFinite(amount) || amount <= 0) {
      const term = String(it?.description ?? '').trim()
      if (term) droppedNoAmountTerms.push(term)
      droppedNoAmount++
      console.warn('[item_without_amount_dropped]', JSON.stringify({
        description: term.slice(0, 60),
        received: it?.amount ?? null,
      }))
      continue
    }
    // IDENTIDADE ÚNICA: a classificação do item é o `subcategory_id`. Categoria
    // e nome da L2 saem DELE (via catálogo), nunca de um segundo campo que o
    // modelo teria de repetir — era essa duplicidade que colocava o código para
    // arbitrar entre número e texto (12/08/2026, traces 7b69c4af e 02f37aa4).
    const legacyExactPairAllowed = !envelope?.catalog_ids
    const categorySlug = it?.__catalog_category
      ?? (legacyExactPairAllowed ? (it?.category_slug ?? it?.category) : undefined)
    const subcategorySlug: string | undefined = it?.__catalog_subcategory
      ?? (legacyExactPairAllowed ? it?.subcategory_slug : undefined)
    logCatalogLabelProof(it, envelope)
    const fieldQuotes: Record<string, string> = {}
    if (it?.field_quotes && typeof it.field_quotes === 'object') {
      for (const [key, value] of Object.entries(it.field_quotes)) {
        if (value != null) fieldQuotes[key] = String(value)
      }
    }
    const item: TurnItem = {
      description: String(it?.description ?? '').trim(),
      description_source_span: it?.description_source_span ? String(it.description_source_span) : undefined,
      description_dropped: it?.description_dropped != null ? String(it.description_dropped) : undefined,
      known_name_id: it?.known_name_id ? String(it.known_name_id) : undefined,
      possible_duplicate_of: Number.isInteger(Number(it?.possible_duplicate_of)) && Number(it?.possible_duplicate_of) >= 1
        ? Number(it.possible_duplicate_of)
        : undefined,

      amount,
      amount_quote: String(it?.amount_quote ?? '').trim(),
      // I.61 — linha de fatura (compra OU estorno) é sempre conta a pagar:
      // estorno abate a fatura (negativo), nunca vira receita (11/12/2026,
      // Hubla -865,08 gravada em Contas a receber).
      direction: invoiceMode ? 'expense' : (it?.direction === 'income' ? 'income' : 'expense'),
      direction_quote: it?.direction_quote ? String(it.direction_quote).trim() : undefined,
      category_slug: categorySlug ? String(categorySlug) : undefined,
      subcategory_slug: subcategorySlug ? String(subcategorySlug) : undefined,
      subcategory_id: it?.subcategory_id ? String(it.subcategory_id) : undefined,
      subcategory_suggestion: it?.subcategory_suggestion ? String(it.subcategory_suggestion) : undefined,
      subcategory_confidence: SUBCATEGORY_CONFIDENCES.has(String(it?.subcategory_confidence))
        ? (String(it.subcategory_confidence) as 'alta' | 'media' | 'baixa')
        : undefined,
      subcategory_quote: it?.subcategory_quote ? String(it.subcategory_quote) : undefined,
      subcategory_state: normalizeSubcategoryState(it?.subcategory_state),
      classification_dispute: Array.isArray(it?.classification_dispute)
        ? it.classification_dispute.map((id: unknown) => String(id ?? '').trim()).filter(Boolean).slice(0, 4)
        : undefined,


      observation: (it?.observation ?? it?.note) ? String(it.observation ?? it.note) : undefined,
      installments: Number.isFinite(Number(it?.installments)) && Number(it.installments) > 1
        ? Number(it.installments)
        : undefined,
      installment_current: Number.isFinite(Number(it?.installment_current)) && Number(it.installment_current) >= 1
        ? Number(it.installment_current)
        : undefined,
      installment_current_quote: it?.installment_current_quote ? String(it.installment_current_quote) : undefined,
      installment_amount: Number.isFinite(Number(it?.installment_amount)) ? Number(it.installment_amount) : undefined,
      total_amount: Number.isFinite(Number(it?.total_amount)) ? Number(it.total_amount) : amount,
      installments_quote: it?.installments_quote ? String(it.installments_quote) : undefined,
      workspace_id: it?.workspace_id ? String(it.workspace_id) : undefined,
      workspace_quote: it?.workspace_quote ? String(it.workspace_quote) : undefined,
      date: normalizeItemDate(it?.date ? String(it.date) : undefined, todayBRT(), {
        dateQuote: it?.date_quote ? String(it.date_quote) : undefined,
        fromDocument: !!raw?.document,
      }),
      // Move E.4: `card` não é mais campo do modelo — o nome do cartão só
      // nasce de `applyCardChoice`, a partir do id real de <CARTOES>.
      card: undefined,
      card_id: it?.card_id ? String(it.card_id) : undefined,
      card_quote: it?.card_quote ? String(it.card_quote) : undefined,
      payment_method_quote: it?.payment_method_quote ? String(it.payment_method_quote) : undefined,
      card_match_reason: it?.card_match_reason ? String(it.card_match_reason) : undefined,
      card_ambiguous_ids: Array.isArray(it?.card_ambiguous_ids)
        ? it.card_ambiguous_ids.map((id: unknown) => String(id))
        : undefined,
      card_state: ['chosen', 'ambiguous', 'unresolved', 'none'].includes(String(it?.card_state))
        ? (String(it.card_state) as CardState)
        : undefined,
      // Abatimento só com prova literal na fonte (mesma regra de toda citação).
      card_credit: (it?.card_credit === true && isQuoteInSource(it?.card_credit_quote, rawMessage, provenReading))
        || (invoiceMode && String(it?.invoice_line_kind) === 'estorno') ? true : undefined,
      invoice_month: invoiceMode?.month,
      invoice_month_proven: invoiceMode ? invoiceMode.proven : undefined,
      invoice_due_date: invoiceMode?.due_date,
      invoice_line_kind: invoiceMode
        ? ((['compra', 'estorno', 'pagamento_fatura'] as const).find((k) => k === String(it?.invoice_line_kind)) ?? 'compra')
        : undefined,
      card_credit_quote: it?.card_credit === true && it?.card_credit_quote ? String(it.card_credit_quote).slice(0, 80) : undefined,
      source_quote: it?.source_quote ? String(it.source_quote) : undefined,
      field_quotes: Object.keys(fieldQuotes).length ? fieldQuotes : undefined,
      needs_review: it?.needs_review === true,
      uncertainty_reason: it?.uncertainty_reason ? String(it.uncertainty_reason) : undefined,
      status_request: it?.status_request === 'paid' || it?.status_request === 'pending' ? it.status_request : null,
      asks_paid_explicitly: it?.asks_paid_explicitly === true,
      seq: Number.isFinite(Number(it?.seq)) && Number(it.seq) > 0 ? Number(it.seq) : undefined,
      source_seq: Number.isFinite(Number(it?.source_seq)) && Number(it.source_seq) > 0 ? Number(it.source_seq) : undefined,
    }
    if (invoiceMode) {
      // I.61 — data da compra é a IMPRESSA na linha (dd/mm/aaaa, "19 NOV",
      // "Quinta, 30 de jul"); hoje só quando não há data impressa. Nunca recusa.
      const printed = resolveInvoiceLineDate({
        dateQuote: it?.date_quote,
        sourceQuote: it?.source_quote,
        source: `${rawMessage ?? ''}\n${provenReading}`,
        today: todayBRT(),
        fallback: item.date,
      })
      if (!printed.printed) console.info('[invoice_date_unquoted]', JSON.stringify({ applied: printed.date ?? null }))
      item.date = printed.date
    }
    if (!item.description) {
      // Rótulo NUNCA derruba turno (plano mestre, Parte IV, regras 3 e 8) —
      // nem em mídia. Descrição vazia vira telemetria e fallback, jamais
      // recusa: dinheiro provado vale mais que título.
      if (source === 'media') {
        console.warn('[media_description_missing]', JSON.stringify({ index: i, amount: item.amount }))
      }
      const fromCatalog = String((it as any)?.catalog_label ?? '').split('›').pop()?.trim() ?? ''
      const fromQuote = String(item.source_quote ?? '').trim().slice(0, 60)
      item.description = fromCatalog || fromQuote || 'Lançamento'
    }
    // Proveniência em rajada é OBSERVAÇÃO, nunca descarte: se a citação de um
    // item não aparece na leitura da entrada que ele aponta, isso vira sinal
    // auditável. Derrubar o turno por dúvida estrutural foi exatamente a
    // regressão de 19→20/08 (guard `reject-codes-are-closed-list`).
    if (source === 'media' && sourceReadings.length) {
      const sourceReading = readingOfSameMedia(item.source_seq)
      const quoted = [item.description_source_span, item.source_quote, item.amount_quote]
        .filter((value): value is string => !!value?.trim())
      const mismatch = !sourceReading
        || quoted.some((value) => !normText(sourceReading).includes(normText(value)))
      if (mismatch) {
        console.warn('[burst_source_provenance_weak]', JSON.stringify({
          index: i,
          source_seq: item.source_seq ?? null,
          has_reading: !!sourceReading,
        }))
      }
    }

    // Memória é contexto da passada, nunca autoridade pós-IA. `known_name_id`
    // fica no plano como referência auditável da decisão do modelo, mas o
    // resolver NÃO traduz o id, completa nem substitui `description`.
    //
    // Incidentes 20/08/2026: "Material para casa" virou "Mercado Livre" e
    // "Diesel" virou "Spotify" porque este ponto sobrescrevia a IA com um nome
    // de outro lançamento. O caminho contratual é linear: IA decide, a prova
    // literal é validada abaixo e o commit persiste exatamente a decisão.
    {
      const modelNoDetail = it?.no_detail === true

      // A prova não pode provar a si própria: `description_source_span` é uma
      // declaração do modelo e só vale quando existe literalmente na FONTE da
      // mesma entrada. Antes ele entrava no próprio haystack; qualquer trecho
      // inventado passava na validação por construção.
      //
      // Move I.21: quando o turno tem UMA leitura só, ela É a fonte da operação
      // — ligar 1 para 1 é transporte de identidade, não escolha semântica.
      const matchingReading = sourceReadings.length
        ? readingOfSameMedia(item.source_seq)
        : provenReading
      // Move I.53 — resposta curta a <PERGUNTA_ABERTA> ("Compra na internet" →
      // pergunta valor → "1.608"): a fala literal do usuário que abriu a
      // pergunta prova APENAS título/observação; valor continua exigindo prova
      // estrita na mensagem/mídia atual (nunca herdado da pergunta anterior).
      const openQuestion = source === 'text' && envelope ? findOpenQuestion(envelope) : null
      const openQuestionSource = openQuestion
        ? [openQuestion.user_text, openQuestion.reading].filter((v) => !!String(v ?? '').trim()).join('\n')
        : ''
      // Em turno de mídia, o que a pessoa digitou também é fonte literal do
      // título (I.12d): conferência de presença, nunca escolha semântica.
      // Em texto que confirma/complementa <MIDIA_RECENTE>, `companionReading`
      // também é fonte literal provada — sem ele os títulos viravam "Gasto sem
      // detalhe" mesmo quando o dinheiro passava por `provenReading` (Move I.47).
      // Mídia sem leitura devolvida (16/12/2026, 4 áudios de 15 viraram "Gasto
      // sem detalhe" com o nome dito): a sentinela "(áudio em anexo)" NÃO é
      // fonte — contava como fonte e reprovava todo título. O que sobrou da
      // fala é a frase ouvida do próprio item, a mesma regra de
      // `isAmountAnchored`.
      const heardPhrase = source === 'media' && !String(matchingReading ?? '').trim()
        ? String(it?.source_quote ?? '').trim()
        : ''
      const literalRaw = source === 'media' && MEDIA_SENTINEL_RX.test(String(rawMessage ?? '')) ? '' : rawMessage
      const sourceForTitle = source === 'media'
        ? [matchingReading, heardPhrase, literalRaw, turnTexts].filter((v) => !!String(v ?? '').trim()).join('\n')
        : [rawMessage, companionReading, openQuestionSource].filter((v) => !!String(v ?? '').trim()).join('\n')
      const objectSpan = String(item.description_source_span ?? '').trim()
      const spanNamesRealObject = !!objectSpan && spanNamesObject(objectSpan)
      // Sem fonte para conferir, a prova não é FALSA — ela é NÃO VERIFICÁVEL.
      // Converter lacuna de transporte em veredito semântico foi a falha de
      // 26/08/2026 (Bistek e Zaffari): o código apagava título já provado.
      const canVerify = !!String(sourceForTitle ?? '').trim()
      const objectSpanGrounded = spanNamesRealObject
        && (!canVerify || normText(sourceForTitle).includes(normText(objectSpan)))
      // Achado 3: typo de 1 letra na cópia do `description_source_span` não
      // apaga título que existe literalmente na fonte e nomeia objeto real.
      const descCandidate = String(item.description ?? '').trim()
      const descriptionGrounded = !modelNoDetail
        && !!descCandidate
        && spanNamesObject(descCandidate)
        && canVerify
        && normText(sourceForTitle).includes(normText(descCandidate))
      const titleGrounded = objectSpanGrounded || descriptionGrounded

      if (spanNamesRealObject && !canVerify) {
        console.info('[title_source_unverifiable]', JSON.stringify({
          index: i,
          span: objectSpan,
          source_seq: item.source_seq ?? null,
          readings: sourceReadings.length,
        }))
      }

      // Rótulo não derruba dinheiro provado, mas também não pode inventar o
      // objeto: sem span literal, o título contratual é neutro. Não há decisão
      // semântica do código — apenas validação da prova que o modelo declarou.
      if (modelNoDetail || !titleGrounded) {
        console.warn(modelNoDetail ? '[title_from_memory_blocked]' : '[title_not_in_source]', JSON.stringify({
          index: i,
          blocked: item.description,
          span: objectSpan || null,
          source_seq: item.source_seq ?? null,
          known_name_id: item.known_name_id ?? null,
        }))
        item.description = item.direction === 'income' ? 'Recebimento sem detalhe' : 'Gasto sem detalhe'
        item.known_name_id = undefined
        item.no_detail = true
      }
    }



    // Grafia é do MODELO, não do código. A lista de nomes já usados pela
    // organização vai no envelope justamente para o modelo escolher a grafia
    // ("Crunchyroll" em vez de "Crunchroll"). Aqui o código NÃO decide
    // conteúdo: título é o que foi dito.
    //
    // Incidente 11/08/2026 (trace 3179541b, org 5521996751657): "comprei uma
    // ferramenta e gastei 222,39" virou "Lanche" porque "Lanche" tinha sido
    // gravado 1 minuto antes e o código sobrescrevia a descrição pelo nome
    // conhecido. O modelo tinha entregue a prova (`description_source_span:
    // "ferramenta"`) e o código a ignorou. Da memória só se aproveita o que
    // ficou VAZIO — classificação, nunca título.
    // Escolha de cartão é da IA (card_id do catálogo). Aqui só conferimos que
    // o id existe e que a citação aparece na FONTE do turno.
    applyCardChoice(
      item,
      rawMessage,
      envelope,
      source,
      `${provenReading ?? ''}\n${screenContext ?? ''}\n${extraGrounding ?? ''}`.trim(),
    )
    // Alvo já lançado + `registrar`: o dinheiro de um lançamento NOVO só pode
    // vir da mensagem de agora. A leitura do comprovante prova o valor do alvo
    // existente — nunca autoriza um segundo lançamento. Sem essa trava, o
    // modelo devolveu `amount:1` citando "Pagamento assinatura TB" (sem um
    // dígito sequer) e fabricou R$ 1,00 (trace eca39f8d).
    if (it?.__pre_anchored !== true && hasLinkedTarget && action === 'registrar') {
      const moneyDigits = [item.amount, item.installment_amount, item.total_amount]
        .filter((v): v is number => Number.isFinite(Number(v)) && Number(v) > 0)
        .map((v) => digitsOf(String(v)))
        .filter((d) => !!d)
      const rawDigits = digitsOf(rawMessage)
      const provedNow = moneyDigits.length > 0 && moneyDigits.some((d) => rawDigits.includes(d))
      if (!provedNow) {
        droppedNotAnchored++
        noteDiscard('linked_target_needs_money_in_message', item)
      console.warn('[linked_target_register_blocked]', JSON.stringify({
          description: item.description,
          amount: item.amount,
          quote: item.amount_quote,
          reason: 'new_entry_needs_money_in_current_message',
        }))
        continue
      }
    }
    // Direção (I.24): receita exige citação literal; sem ela vale o padrão.
    // Achado 1C: lançamento individual já gravado em `recent_entries` não é
    // anúncio de lote — só falas anteriores sem valor de item gravado contam.
    const oqForDir = source === 'text' && envelope ? findOpenQuestion(envelope) : null
    const recordedAmounts = (envelope?.recent_entries ?? [])
      .map((e) => Number(e.amount))
      .filter((n) => Number.isFinite(n) && n > 0)
    const dialogAnnouncementLines = (envelope?.recent_dialog ?? [])
      .filter((d) => d.role === 'user')
      .map((d) => String(d.content ?? ''))
      .filter((text) => {
        if (oqForDir && oqForDir.user_text && normText(text) === normText(oqForDir.user_text)) return true
        const nums = (text.match(/\d+(?:[.,]\d+)*/g) ?? [])
          .map((tok) => parseModelNumber(tok))
          .filter((n): n is number => Number.isFinite(n) && n > 0)
        return !nums.some((n) => recordedAmounts.some((amt) => Math.abs(amt - n) < 0.005))
      })
    if (!isIncomeDirectionAnchored(
      item, rawMessage, provenReading,
      [
        ...dialogAnnouncementLines,
        // Move I.54: pergunta feita sobre um ÁUDIO guarda só "(áudio em anexo)"
        // no diálogo; a fala real ("Recebi o salário") mora na pergunta aberta.
        ...(oqForDir ? [oqForDir.user_text, oqForDir.reading].filter((v): v is string => !!String(v ?? '').trim()) : []),
      ],
    )) {
      item.income_direction_unanchored = true
      // Etapa B (04/10/2026, rodadas a1153b4d + 8c99b331): direção PADRÃO,
      // não recusa — o turno segue e grava. Na dúvida é despesa; a pessoa
      // corrige depois ("isso foi receita"), e a fala dela vira a citação.
      item.direction = 'expense'
      // O rótulo neutro acompanha a direção FINAL: despesa nunca se chama
      // "Recebimento sem detalhe" (15/12/2026, trace dd39ed0b).
      if (item.description === 'Recebimento sem detalhe') item.description = 'Gasto sem detalhe'
      console.warn('[income_direction_unanchored]', JSON.stringify({
        description: item.description,
        amount: item.amount,
        quote: item.direction_quote ?? null,
        grounding_source: source,
      }))
    }
    // Sonda de parcelamento (Etapa A) — observa, não decide.
    if (item.installments && !isInstallmentsQuoteAnchored(item, rawMessage, provenReading)) {
      item.installments_quote_unanchored = true
      console.warn('[installments_quote_unanchored]', JSON.stringify({
        description: item.description,
        amount: item.amount,
        installments: item.installments,
        quote: item.installments_quote ?? null,
        grounding_source: source,
      }))
    }
    // Sonda de parcela em curso (Move P.1, Etapa A) — observa, não decide.
    if (item.installment_current && !isInstallmentCurrentQuoteAnchored(item, rawMessage, provenReading)) {
      item.installment_current_unanchored = true
      console.warn('[installment_current_unanchored]', JSON.stringify({
        description: item.description,
        amount: item.amount,
        installments: item.installments,
        installment_current: item.installment_current,
        quote: item.installment_current_quote ?? null,
        grounding_source: source,
      }))
    }
    // Sonda de espaço (Move I.16, Etapa A) — observa, não decide.
    if (item.workspace_id && !isWorkspaceQuoteAnchored(item, rawMessage, provenReading)) {
      item.workspace_quote_unanchored = true
      console.warn('[workspace_quote_unanchored]', JSON.stringify({
        description: item.description,
        workspace_id: item.workspace_id,
        quote: item.workspace_quote ?? null,
      }))
    }
    // Reconciliação factual cartão × espaço (Frente 2) — nunca cria reject().
    if (item.workspace_id && item.card_id && envelope?.cards?.length) {
      const cw = reconcileCardWorkspaceConflict(item, envelope, rawMessage, provenReading)
      if (cw.kind === 'clear_overlap') {
        console.info('[card_workspace_overlap_cleared]', JSON.stringify({
          description: item.description,
          card_id: item.card_id,
          dropped_workspace_id: item.workspace_id,
          workspace_quote: item.workspace_quote ?? null,
          card_quote: item.card_quote ?? null,
        }))
        delete item.workspace_id
        delete item.workspace_quote
      } else if (cw.kind === 'conflict') {
        const chosenCard = envelope.cards.find((c) => String(c.id) === String(item.card_id))
        if (!cardWorkspaceConflictQuestion) cardWorkspaceConflictQuestion = cw.question
        console.warn('[card_workspace_mismatch]', JSON.stringify({
          description: item.description,
          card_id: item.card_id,
          card_workspace_id: chosenCard?.workspace_id ?? null,
          workspace_id: item.workspace_id,
          card_quote: item.card_quote ?? null,
          workspace_quote: item.workspace_quote ?? null,
        }))
      }
    }
    const oqForAmt = source === 'text' && !digitsOf(rawMessage) && envelope ? findOpenQuestion(envelope) : null
    const allowOpenQuestionAmount = !!oqForAmt?.user_text && (
      oqForAmt.stop_reason === 'same_amount_edit_clarification'
      || (envelope?.recent_entries ?? []).some((e) => Math.abs(Number(e.amount) - Number(item.amount)) < 0.005)
    )
    const rawForAmountAnchor = allowOpenQuestionAmount
      ? `${rawMessage}\n${oqForAmt!.user_text}`
      : rawMessage
    if (it?.__pre_anchored !== true && !amountFromLineSum && !isAmountAnchored(item, rawForAmountAnchor, source, provenReading)) {
      droppedNotAnchored++
      noteDiscard('amount_not_anchored', item)
      console.warn(
        '[turn_resolver_amount_not_anchored]',
        JSON.stringify({
          description: item.description,
          amount: item.amount,
          quote: item.amount_quote,
          grounding_source: source,
        }),
      )
      continue
    }


    // Centavos amputados: a fonte continua o valor ("5 e 50") e o item gravaria
    // só a parte inteira. Dinheiro mutilado não grava — o turno pergunta.
    if (
      it?.__pre_anchored !== true &&
      inputItems.length === 1 &&
      amountQuoteTruncatesCents(
        item.amount_quote ?? '',
        `${rawMessage}\n${provenReading ?? ''}`,
        item.amount,
      )
    ) {
      droppedNotAnchored++
      noteDiscard('amount_quote_truncated_cents', item)
      console.warn('[amount_quote_truncated_cents]', JSON.stringify({
        description: item.description,
        amount: item.amount,
        quote: item.amount_quote,
        grounding_source: source,
      }))
      continue
    }


    // Observação sem prova na fonte é descartada ANTES de virar sinal de
    // classificação — texto inventado não pode puxar categoria/subcategoria.
    if (it?.__pre_anchored !== true) {
      const openQuestionForObs = source === 'text' && envelope ? findOpenQuestion(envelope) : null
      const obsReading = [
        provenReading,
        // Mídia sem leitura: a frase ouvida do item é a fonte (mesma regra do título).
        source === 'media' && !String(provenReading ?? '').trim() ? String(it?.source_quote ?? '') : '',
        openQuestionForObs?.user_text ?? '',
        openQuestionForObs?.reading ?? '',
      ].filter((v) => !!String(v ?? '').trim()).join('\n')
      item.observation = groundObservation(item.observation, rawMessage, source, obsReading)
    }
    // A IDENTIDADE VEM PRIMEIRO. O `subcategory_id` escolhido pelo modelo já
    // carrega a própria L1 — é a decisão da passada única, não um palpite.
    // Resolver a L1 por semelhança de palavra ANTES disso reabria a porta que o
    // contrato fechou: "ferramenta" era empurrada para Material › Construção
    // por parecença textual (12/08/2026), mesmo com id válido no plano.
    // Não há resgate por texto: um id válido é a única identidade aceita.
    let categoryFromId = categoryFromSubcategoryId(item, envelope)
    let catalogEntry = envelope?.catalog_ids?.[String(item.subcategory_id ?? '').trim().toLowerCase()]
    // Mesmo contrato de compatibilidade do cupom: sem `catalog_ids`, somente o
    // par literal existente no envelope é aceito. Não há score nem resgate NLP 2.
    if (!envelope?.catalog_ids && item.category_slug && item.subcategory_slug) {
      const exactCategory = normalizeCatalogCategory(item.category_slug, envelope)
      const exactSubcategory = (envelope?.categories?.[exactCategory] ?? []).find(
        (option) => normText(option) === normText(item.subcategory_slug ?? ''),
      )
      if (exactCategory && exactSubcategory) {
        categoryFromId = exactCategory
        catalogEntry = { category: exactCategory, subcategory: exactSubcategory }
      }
    }
    let catalogDegraded = false
    if (!categoryFromId || !catalogEntry) {
      // Rótulo errado NÃO apaga dinheiro provado: cai numa genérica real do
      // catálogo, marcada como estimada, e o recibo convida à correção.
      const fallback = genericCatalogPair(envelope, item.direction)
      console.warn('[catalog_id_degraded_to_generic]', JSON.stringify({
        subcategory_id: item.subcategory_id ?? null,
        direction: item.direction ?? null,
        fallback: fallback?.category ?? null,
      }))
      catalogDegraded = true
      item.subcategory_id = undefined
      if (fallback) {
        categoryFromId = fallback.category
        catalogEntry = { category: fallback.category, subcategory: fallback.subcategory ?? '' }
      }
    }

    item.category_slug = categoryFromId ?? item.category_slug ?? ''
    item.subcategory_slug = catalogEntry?.subcategory || undefined
    // Move I.18: quem hesitou não saiu exato. Isto NÃO troca, resgata nem veta a
    // L2 escolhida pelo modelo — só honra o campo que ele mesmo mandou, para o
    // recibo convidar a conferir em vez de carimbar certeza que não existe.
    item.subcategory_estimated = catalogDegraded || item.subcategory_state === 'incerta'
    // Sonda Move I.19 (Etapa A): `incerta` sem disputa declarada é hesitação
    // não comprovada — só observa, nunca decide (Regra 9 do plano mestre).
    if (item.subcategory_state === 'incerta' && !(item.classification_dispute?.length)) {
      console.info('[classification_dispute_missing]', JSON.stringify({
        description: item.description || null,
        category: item.category_slug || null,
        subcategory: item.subcategory_slug ?? null,
      }))
    }
    // "Valor sem objeto" já decidido na validação do título é FATO da fonte e
    // não pode ser rebaixado pela classificação: aqui só ACRESCENTA o caso da
    // L2 genérica por ausência (20/08/2026, áudio "88 reais").
    item.no_detail = item.no_detail === true || (
      !catalogDegraded
      && item.subcategory_state === 'generica_por_ausencia'
      && isGenericL2Name(catalogEntry?.subcategory)
    )

    // Sonda do peso de ontologia: só observa (origem escolhida × havia opção da
    // organização concorrendo no mesmo L1). Nenhuma decisão acontece aqui.
    {
      const l1 = item.category_slug ?? ''
      const chosenOrigin = item.subcategory_slug
        ? (envelope?.subcategory_origin?.[`${l1}:${String(item.subcategory_slug).toLowerCase()}`] ?? 'native')
        : null
      const customAvailable = (envelope?.categories?.[l1] ?? []).some(
        (o) => envelope?.subcategory_origin?.[`${l1}:${String(o).toLowerCase()}`] === 'custom',
      )
      console.info('[category_origin_choice]', JSON.stringify({
        category: l1 || null,
        category_origin: envelope?.category_origin?.[l1] ?? null,
        subcategory: item.subcategory_slug ?? null,
        subcategory_origin: chosenOrigin,
        custom_available_in_l1: customAvailable,
      }))
    }
    if (item.category_slug && item.subcategory_slug) {
      const normalizedDescription = normText(item.description)
      const learned = envelope?.learned_rules?.some((rule) =>
        normalizedDescription.includes(normText(rule.keyword))
        && normText(rule.category) === normText(item.category_slug ?? '')
      )
      // `incerta` e `catalog_exact` são incompatíveis: hesitação vira sugestão.
      item.classification_origin = learned
        ? 'user_rule'
        : (item.subcategory_state === 'incerta' ? 'resolver_suggestion' : 'catalog_exact')
    }
    items.push(reconcileInstallments(item))
  }

  // I.61 — cada linha de fatura precisa da SUA ocorrência na leitura da foto.
  // A IA repetiu linhas (caso Raissa: 8 impressas viraram 16 operações).
  if (invoiceMode && reading) {
    const kept = capInvoiceLinesByReading(items, reading)
    if (kept.length < items.length) {
      console.warn('[invoice_line_repeated]', JSON.stringify({ before: items.length, after: kept.length }))
      items.splice(0, items.length, ...kept)
    }
  }

  const targets = (Array.isArray(raw.targets) ? raw.targets : [])
    .map((n: unknown) => Number(n))
    .filter((n: number) => Number.isInteger(n) && n > 0)

  const fields: Record<string, string> = {}
  if (raw.fields && typeof raw.fields === 'object') {
    for (const [k, v] of Object.entries(raw.fields)) {
      if (v == null) continue
      fields[k] = String(v).trim()
    }
  }
  // Sonda de espaço na edição (Move I.16, Etapa A) — observa, não decide.
  if (action === 'editar' && fields.workspace) {
    const anchored = isWorkspaceQuoteAnchored(
      { workspace_id: fields.workspace, workspace_quote: fields.workspace_quote },
      rawMessage,
      reading,
    )
    if (!anchored) {
      console.warn('[workspace_quote_unanchored]', JSON.stringify({
        via: 'editar',
        workspace_id: fields.workspace,
        quote: fields.workspace_quote ?? null,
      }))
    }
  }

  // Direção na edição (I.24): trocar lançamento para `income` exige citação
  // literal na mensagem ou leitura atual — não herda fala antiga sem âncora.
  if (action === 'editar' && fields.direction === 'income') {
    const dirQuote = fields.direction_quote || String(raw.reasoning_quote ?? '')
    if (!isIncomeDirectionAnchored({ direction: 'income', direction_quote: dirQuote }, rawMessage, reading)) {
      console.warn('[edit_income_direction_unanchored]', JSON.stringify({
        quote: dirQuote || null,
        message: rawMessage.slice(0, 120),
      }))
      delete fields.direction
    }
  }

  // Dinheiro só existe se alguém disse — TAMBÉM na edição.
  //
  // O guard de âncora protegia só o registro. Na edição, "O vencimento é dia
  // 16" voltou com `amount: 237,60` e o valor do lançamento foi trocado por um
  // número que ninguém falou (18/08/2026, +351 915 510 863). Aqui não se exige
  // valor em edição nenhuma: quem edita título, categoria, cartão ou tipo
  // segue intocado. A regra vale SÓ quando o plano traz campo de dinheiro —
  // e então esse número precisa estar dito na mensagem (ou na leitura da
  // mídia). Sem prova, o campo cai; o resto da edição continua.
  if (action === 'editar' && (fields.amount || fields.installment_amount)) {
    // MESMA definição de citação do registro (`AMOUNT_QUOTE_CONTRACT`): a fala
    // por extenso vale igual à escrita em dígitos. Antes, só dígitos ancoravam,
    // então "muda pra doze reais" perdia o campo em silêncio.
    const editQuote = String(fields.amount_quote ?? '').trim()
    const spokenQuote = quoteLooksLikeMoney(editQuote) &&
      normText(`${rawMessage}\n${reading}`).includes(normText(editQuote)) &&
      !digitsOf(editQuote)
    const moneyHaystack = digitsOf(`${rawMessage}\n${reading}\n${editQuote}`)
    for (const key of ['amount', 'installment_amount']) {
      const value = fields[key]
      if (!value) continue
      const spoken = digitsOf(String(normalizeAmount(value) || value))
      const rawDigits = digitsOf(value)
      const anchored = spokenQuote ||
        (!!spoken && moneyHaystack.includes(spoken)) ||
        (!!rawDigits && moneyHaystack.includes(rawDigits))
      if (anchored) continue
      console.warn('[edit_amount_not_anchored]', JSON.stringify({
        field: key,
        value,
        quote: fields.amount_quote ?? null,
        message: rawMessage.slice(0, 120),
      }))
      delete fields[key]
    }
    if (Object.keys(fields).filter((key) => key !== 'amount_quote').length === 0) {
      return reject('edit_amount_not_anchored', 'fields.amount', raw?.fields)
    }
  }

  const appOnlyCapabilities = new Set<string>(TURN_APP_ONLY_CAPABILITIES)
  // Prova estrutural: `app_only` é desvio de escopo e por isso exige citação
  // que EXISTA na mensagem. Sem isso, "coloca aqui como gastos para oficina"
  // virava "a forma de pagamento a gente não guarda" (traces d8a661ab /
  // 7d98c7ff) — nem pergunta, nem grava. Aqui não há lista de palavras: só a
  // conferência de que o trecho citado é literal.
  const appOnlyHaystack = normText(`${rawMessage}\n${reading}`)
  const appOnlyRequests: TurnAppOnlyRequest[] = (Array.isArray(raw.app_only_requests) ? raw.app_only_requests : [])
    .map((request: unknown) => {
      if (!request || typeof request !== 'object') return null
      const candidate = request as Record<string, unknown>
      const capability = String(candidate.capability ?? '')
      const target = Number(candidate.target)
      const userQuote = String(candidate.user_quote ?? '').trim()
      // Capacidade sem alvo: nada existe ainda no sistema (fatura por importar,
      // sonho por criar, orçamento por definir). Exigir `target` derrubava o
      // acolhimento e a IA improvisava link solto.
      const needsTarget = capability !== 'import_card_invoice'
        && capability !== 'create_goal'
        && capability !== 'create_budget'
        && !isAccountExitCapability(capability)
      if (!appOnlyCapabilities.has(capability) || (needsTarget && (!Number.isInteger(target) || target < 1)) || !userQuote) return null
      // Coerência estrutural (12/08/2026): `payment_method_not_tracked` é
      // correção sobre lançamento que JÁ EXISTE. Num turno que está criando o
      // lançamento agora ("gastei 82,29"), ela não tem alvo nem sentido — o
      // acolhimento de escopo virava ruído colado no recibo.
      if (capability === 'payment_method_not_tracked' && action === 'registrar') {
        console.info('[app_only_dropped_on_register]', JSON.stringify({
          capability, quote: userQuote.slice(0, 80),
        }))
        return null
      }
      // A capacidade só existe se a CITAÇÃO nomear um meio de pagamento. Sem
      // isso o "a gente não guarda forma de pagamento" aparecia colado em
      // edições de categoria, respondendo pergunta que ninguém fez.
      if (capability === 'payment_method_not_tracked' && !PAYMENT_MEANS_RE.test(normText(userQuote))) {
        console.info('[app_only_quote_names_no_payment_means]', JSON.stringify({ quote: userQuote.slice(0, 80) }))
        return null
      }
      if (!appOnlyHaystack.includes(normText(userQuote))) {
        console.warn('[app_only_quote_not_grounded]', JSON.stringify({ capability, quote: userQuote.slice(0, 80) }))
        return null
      }

      return {
        capability: capability as TurnAppOnlyCapability,
        target,
        user_quote: userQuote,
        requested_value: candidate.requested_value ? String(candidate.requested_value).trim() : undefined,
      }
    })
    .filter((request: TurnAppOnlyRequest | null): request is TurnAppOnlyRequest => request !== null)


  // Invariante: cancelar nunca gera lançamento.
  // I.61 — pagamento da fatura anterior não é gasto nem receita: some do plano.
  const safeItems = action === 'cancelar' ? [] : items.filter((it: TurnItem) => it.invoice_line_kind !== 'pagamento_fatura')
  // I.62 — dúvida real entre fatura e compra parcelada: NADA é gravado; as duas
  // leituras ficam prontas e a pessoa escolhe (número ou palavras). Só pergunta
  // quando a escolha muda dinheiro (há parcela) e o modelo não deu mês impresso.
  const invoiceChoice = action === 'registrar' && sourceKind === 'incerto' && !raw?.card_invoice?.month
    && safeItems.some((it: TurnItem) => (it.installments ?? 0) >= 2)
    ? {
        invoice: safeItems,
        purchase: items.map((it: TurnItem) => reconcileInstallments({
          ...it,
          invoice_month: undefined,
          invoice_due_date: undefined,
          invoice_line_kind: undefined,
          total_amount: undefined,
          installment_amount: undefined,
        })),
      }
    : undefined

  // Invariante: editar sem alvo explícito mira o lançamento mais recente (1).
  // Exceção (Move I.52): redirects sem alvo (importar fatura, sonho, orçamento,
  // excluir conta, pausar mensagens) não apontam nenhum lançamento.
  const isTargetlessRedirect = appOnlyRequests.length > 0
    && Object.keys(fields).length === 0
    && !String(raw.edit_term ?? '').trim()
    && appOnlyRequests.every((r) =>
      r.capability === 'import_card_invoice'
      || r.capability === 'create_goal'
      || r.capability === 'create_budget'
      || isAccountExitCapability(r.capability),
    )
  if (action === 'editar' && targets.length === 0 && !isTargetlessRedirect) targets.push(1)

  // Cobertura: a conferência é feita sobre a LEITURA que o modelo devolveu
  // (`reading`), no `resolveTurn`. Aqui nada bloqueia lote.

  const doc = raw?.document && typeof raw.document === 'object' ? raw.document : null
  const VALID_DOC_KINDS = ['cupom_fiscal', 'nota_fiscal', 'comprovante_pix', 'comprovante_transferencia', 'notificacao_cartao', 'boleto', 'fatura_cartao', 'extrato', 'outro_documento', 'nenhum']
  const document: TurnDocument | undefined = doc
    ? {
      kind: VALID_DOC_KINDS.includes(String(doc.kind))
        ? doc.kind
        : undefined,
      total: Number.isFinite(Number(doc.total)) && Number(doc.total) > 0 ? Number(doc.total) : undefined,
      total_quote: doc.total_quote ? String(doc.total_quote) : undefined,
      lines_read: Array.isArray(doc.lines_read) ? doc.lines_read.map((l: unknown) => String(l)) : undefined,
      payments_rationale: doc.payments_rationale ? String(doc.payments_rationale) : undefined,
    }
    : undefined

  // Move I.43 — hora do compromisso só existe com citação literal que traga
  // número (dígito ou por extenso). Sem prova, o pedido cai; agenda pura sem
  // pedido restante vira pergunta — a Axia nunca inventa horário.
  const agendaRaw = sanitizeAgendaRequests(action === 'registrar' ? raw?.follow_up_schedule : raw?.agenda_requests)
  const agendaRequests = agendaRaw.filter((req) => {
    if (req.op === 'cancel') return true
    const tq = String(req.time_quote ?? '').trim()
    const ok = !!tq && appOnlyHaystack.includes(normText(tq)) && quoteLooksLikeMoney(tq)
    if (!ok) console.info('[agenda_time_unanchored]', JSON.stringify({ op: req.op, quote: tq.slice(0, 60) }))
    return ok
  })
  const agendaUnanchored = agendaRaw.length > 0 && agendaRequests.length === 0 && action === 'conversar'

  // I.22 — consulta que acompanha um registro vem em follow_up_query.
  const fq = action === 'registrar' && raw?.follow_up_query && typeof raw.follow_up_query === 'object'
    ? raw.follow_up_query
    : null
  const q: any = fq ?? raw

  // Move I.45 — valida `printed_total` (só em registro com leitura/mensagem que traz o valor)
  // e `declared_monthly_income` (só em savings_insight com valor ancorado na fala).
  // Nenhum dos dois rejeita o turno: sem âncora, apenas descartamos o campo.
  const anchorMoneyField = (valRaw: unknown, quoteRaw: unknown): { value?: number; quote?: string } => {
    const val = normalizeAmount(valRaw)
    const quote = typeof quoteRaw === 'string' ? quoteRaw.trim() : ''
    if (!(val > 0) || !quote || !quoteLooksLikeMoney(quote)) return {}
    const haystack = `${rawMessage ?? ''}\n${reading ?? ''}\n${companionReading ?? ''}`
    const literal = normText(haystack).includes(normText(quote))
    const qDigits = digitsOf(quote)
    const hDigits = digitsOf(haystack)
    const present = literal || (!!qDigits && hDigits.includes(qDigits)) || isAmountSpokenIn(haystack, val)
    return present ? { value: val, quote } : {}
  }
  const anchoredPrintedTotal = action === 'registrar'
    ? anchorMoneyField(raw?.printed_total, raw?.printed_total_quote)
    : {}
  const anchoredDeclaredIncome = String(q?.query_topic ?? '') === 'savings_insight'
    ? anchorMoneyField(q?.declared_monthly_income, q?.declared_monthly_income_quote)
    : {}

  const cardWorkspaceClarify = action === 'registrar' && safeItems.length === 1 && !!cardWorkspaceConflictQuestion

  return {
    content_kind: contentKind,
    action: agendaUnanchored || cardWorkspaceClarify ? 'perguntar' : action,
    operations: cardWorkspaceClarify ? [] : safeItems,
    invoice_choice: invoiceChoice,
    targets,
    fields,
    query: q.query ? String(q.query) : undefined,
    query_period: (['day', 'month', 'range', 'all'] as const).includes(String(q.query_period) as never)
      ? (String(q.query_period) as 'day' | 'month' | 'range' | 'all')
      : undefined,
    query_detailed: q.query_detailed === true ? true : undefined,
    query_focus_catalog_id: q.focus_catalog_id
      ? String(q.focus_catalog_id).trim().slice(0, 16)
      : (Array.isArray(q.focus_catalog_ids) && q.focus_catalog_ids.length
        ? String(q.focus_catalog_ids[0]).trim().slice(0, 16)
        : undefined),
    query_focus_catalog_ids: Array.isArray(q.focus_catalog_ids)
      ? [...new Set((q.focus_catalog_ids as unknown[]).map((v) => String(v).trim().slice(0, 16)).filter(Boolean))].slice(0, 6)
      : undefined,

    query_month: /^\d{4}-\d{2}$/.test(String(q.query_month ?? ''))
      ? String(q.query_month)
      : undefined,
    query_from: /^\d{4}-\d{2}-\d{2}$/.test(String(q.query_from ?? ''))
      ? String(q.query_from)
      : undefined,
    query_to: /^\d{4}-\d{2}-\d{2}$/.test(String(q.query_to ?? ''))
      ? String(q.query_to)
      : undefined,
    query_topic: QUERY_TOPICS.has(String(q.query_topic))
      ? (String(q.query_topic) as TurnQueryTopic)
      : undefined,
    query_reply: fq?.reply ? String(fq.reply) : undefined,
    declared_monthly_income: anchoredDeclaredIncome.value,
    declared_monthly_income_quote: anchoredDeclaredIncome.quote,
    printed_total: anchoredPrintedTotal.value,
    printed_total_quote: anchoredPrintedTotal.quote,
    question: agendaUnanchored
      ? agendaMissingTimeQuestion(agendaRaw[0]?.title)
      : cardWorkspaceClarify
      ? cardWorkspaceConflictQuestion
      : (raw.question ? String(raw.question) : undefined),
    reply: raw.reply ? String(raw.reply) : undefined,
    menu_choice: menuChoice,
    app_only_requests: appOnlyRequests,
    agenda_requests: agendaRequests.length ? agendaRequests : undefined,
    edit_term: raw.edit_term
      ? String(raw.edit_term).trim().slice(0, 80)
      : (droppedNoAmountTerms[0]?.slice(0, 80) || undefined),


    confidence: Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : 0,
    reasoning_quote: raw.reasoning_quote ? String(raw.reasoning_quote) : undefined,

    source_reading: reading || heardReading || undefined,
    source_reading_synthesized: !reading && !!heardReading ? true : undefined,
    source_readings: sourceReadings.length ? sourceReadings : undefined,
    screen_context: screenContext || undefined,
    coverage_complete: raw?.coverage_complete === true
      ? true
      : raw?.coverage_complete === false
      ? false
      : undefined,
    coverage_note: raw?.coverage_note ? String(raw.coverage_note) : undefined,
    document,
    purchase,

    dropped_not_anchored: droppedNotAnchored,
    discards: discards.length ? discards : undefined,
    dropped_no_amount: droppedNoAmount || undefined,
    dropped_no_amount_terms: droppedNoAmountTerms.length ? droppedNoAmountTerms.slice(0, 5) : undefined,
    grounding_source: source,
  }
}

export function validateTurnPlanDetailed(
  raw: any,
  rawMessage: string,
  envelope?: ContextEnvelope,
  source: GroundingSource = 'text',
  extraGrounding = '',
  /**
   * Leitura da mídia COMPANHEIRA do mesmo turno humano (imagem/áudio citado ou
   * lido há minutos). Diferente de `extraGrounding`, esta PODE ancorar dinheiro:
   * é fato durável do próprio turno, não trecho de outro pedaço de áudio.
   */
  companionReading = '',
  /**
   * Palavras que a pessoa DIGITOU neste turno de mídia (textos separados da
   * foto). São fonte literal do título tanto quanto a leitura da imagem —
   * sem isso "11,50 kebab" mandado depois da foto virava "Gasto sem detalhe".
   */
  turnTexts = '',
): TurnPlanValidationResult {
  const validationErrors: TurnPlanValidationError[] = []
  const plan = validateTurnPlanInternal(
    raw,
    rawMessage,
    envelope,
    source,
    validationErrors,
    extraGrounding,
    companionReading,
    turnTexts,
  )

  return plan
    ? { ok: true, plan, validation_errors: [] }
    : { ok: false, plan: null, validation_errors: validationErrors.length ? validationErrors : [{ code: 'unknown_validation_error' }] }
}

export function validateTurnPlan(
  raw: any,
  rawMessage: string,
  envelope?: ContextEnvelope,
  source: GroundingSource = 'text',
): TurnPlan | null {
  return validateTurnPlanDetailed(raw, rawMessage, envelope, source).plan
}

/**
 * REMOVIDO (12/08/2026) — resgate semântico, desempate de L2 com modelo e
 * reparo de título com modelo.
 *
 * Os três eram segunda opinião sobre uma decisão que já é do modelo na passada
 * única. Cada um custava outra chamada com os ~20 mil tokens de contexto
 * reenviados, e nenhum deles sabia mais do que a chamada principal — que tem a
 * mensagem, o catálogo e a memória do turno.
 *
 * Regra que substitui os três: o contrato exige prova. Sem prova, o modelo
 * DECLARA disputa com as opções reais do catálogo e a Axia pergunta. Código
 * não escolhe conteúdo.
 */





/**
 * Lacuna de cobertura como FATO, nunca como código de máquina.
 *
 * 03/09/2026 (traces d9e6d732 e cdfd7ab0): o verificador devolvia
 * `amount_not_in_reading:<descrição>` e o pipeline imprimia essa string crua na
 * fala da Axia. Identificador técnico não é fala — a frase nasce em
 * `_shared/whatsapp/failureNotice.ts` a partir deste fato.
 */
/** Recorte literal presente na fonte (normalizado: caixa e acento). */
export function isQuoteInSource(quote: unknown, rawMessage: string, reading?: string | null): boolean {
  const n = (v: string) => v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim()
  const q = n(String(quote ?? ''))
  if (q.length < 3) return false
  return n(`${rawMessage ?? ''}\n${reading ?? ''}`).includes(q)
}

/** Move I.54: fato dito sem valor vira lacuna de cobertura (mesmo aviso). */
export function noAmountCoverageGaps(terms: string[] | undefined): CoverageGap[] {
  return (terms ?? []).map((t) => ({ kind: 'amount_not_in_reading' as const, description: t }))
}

export type CoverageGap = {
  kind: 'amount_not_in_reading' | 'line_not_quoted' | 'document_total_missing'
  description?: string
  quote?: string
}

/**
 * Conferência ESTRUTURAL de cobertura sobre a leitura salva.
 *
 * Não varre números da mídia: CNPJ, telefone, chave fiscal, protocolo, data,
 * agência, quantidade e preço unitário não são lançamentos. A prova de que a
 * passada única leu tudo é o próprio contrato — cada item declarado precisa
 * citar de onde veio (`source_quote`) e qual valor usou (`amount_quote`), e
 * essas citações precisam existir na leitura.
 */
export function findUncoveredAmounts(
  reading: string,
  items: TurnItem[],
  contentKind: TurnContentKind = 'transactions',
  document?: TurnDocument,
): CoverageGap[] {

  if (!reading) return []
  const haystack = normText(reading)
  const readingDigits = digitsOf(reading)

  const quoteIsPresent = (quote: string | undefined): boolean => {
    const value = String(quote ?? '').trim()
    if (!value) return false
    if (haystack.includes(normText(value))) return true
    const d = digitsOf(value)
    return d.length >= 2 && readingDigits.includes(d)
  }

  const amountIsPresent = (amount: number | undefined, quote: string | undefined): boolean => {
    if (quoteIsPresent(quote)) return true
    const n = Number(amount)
    if (!Number.isFinite(n) || n <= 0) return false
    const fixed = n.toFixed(2)
    const variants = [
      fixed,
      fixed.replace('.', ','),
      n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      String(Math.round(n)),
    ]
    if (variants.some((v) => haystack.includes(normText(v)))) return true
    const d = digitsOf(fixed)
    if (d.length >= 2 && readingDigits.includes(d)) return true
    // Move A.2: valor por extenso e valor em dígito são o MESMO fato. A âncora
    // já aceita as duas formas; a cobertura precisa usar a mesma autoridade,
    // senão todo áudio falado ("vinte e um com cinquenta") acusa como não
    // registrado um item que foi registrado (03/09/2026, trace cdfd7ab0).
    return isAmountSpokenIn(reading, n)
  }

  // Cupom/NFC-e é uma compra única: a cobertura financeira é o TOTAL citado.
  if (contentKind === 'purchase_document') {
    const total = Number(document?.total ?? items[0]?.amount)
    const quote = document?.total_quote ?? items[0]?.amount_quote
    if (!Number.isFinite(total) || total <= 0) return [{ kind: 'document_total_missing' }]
    return amountIsPresent(total, quote)
      ? []
      : [{ kind: 'amount_not_in_reading', description: items[0]?.description, quote: quote ?? String(total) }]
  }

  // Extrato e transações avulsas: cada item precisa estar ancorado na leitura.
  const problems: CoverageGap[] = []
  for (const it of items) {
    const amount = Number.isFinite(Number(it.total_amount)) && Number(it.total_amount) > 0
      ? Number(it.total_amount)
      : Number(it.amount)
    if (!amountIsPresent(amount, it.amount_quote)) {
      problems.push({ kind: 'amount_not_in_reading', description: it.description, quote: it.amount_quote })
      continue
    }
    if (contentKind === 'statement' && !quoteIsPresent(it.source_quote)) {
      problems.push({ kind: 'line_not_quoted', description: it.description, quote: it.source_quote })
    }
  }
  return problems

}



export async function resolveTurn(args: {
  envelope: ContextEnvelope
  rawMessage: string
  messageType?: 'text' | 'audio' | 'image'
  mediaDataUri?: string | null
  /** Rajada do mesmo turno humano: TODAS as mídias, na ordem de envio. */
  mediaDataUris?: string[] | null
  mediaInputs?: Array<{ seq: number; message_id: string }> | null
  separateTexts?: Array<{ seq: number; text: string }> | null
  originalCaption?: string | null

  userName?: string | null
  supabase?: any
  phone?: string | null
  trace_id?: string | null
  /** Leituras dos trechos anteriores deste mesmo áudio (prova de L2). */
  priorReadings?: string
  /**
   * Leitura da mídia companheira do mesmo turno humano (comprovante mandado
   * segundos antes). Diferente de `priorReadings`, ancora dinheiro.
   */
  companionReading?: string
  /** Leitura de um trecho de áudio já fracionado — não fraciona de novo. */

  segmentPass?: boolean
  /** Mapeamento textual de uma fonte canônica de áudio longo já persistida. */
  canonicalAudioMapping?: boolean
  /** O portão já negou acesso: o mesmo decisor só pode conversar, sem ferramentas de escrita. */
  blockedAccess?: { reason: string; url: string }
  /**
   * SÓ BANCADA: descrições enxutas das ferramentas (Onda 2, Passo B). Produção
   * nunca passa — o padrão é `current`, byte a byte o que já era enviado.
   */
  toolsVariant?: 'current' | 'lean'
  /**
   * SÓ BANCADA: dia (AAAA-MM-DD, BRT) da conversa original. Produção nunca
   * passa — o relógio é sempre `todayBRT()`. Reproduzir "do mês" em 01/10
   * com o relógio de hoje mede outra pergunta.
   */
  benchToday?: string | null
}): Promise<TurnResolverResult> {
  const started = Date.now()
  const apiKey = getAiApiKey()
  if (!apiKey) {
    return { ok: false, plan: null, error: 'missing_api_key', latency_ms: 0, model: MODEL }
  }

  // Áudio LONGO (> AUDIO_SEGMENT_SECONDS): a mídia é ouvida UMA vez e
  // persistida como fonte canônica, exatamente como o plano mestre autoriza
  // ("áudio longo preserva a leitura canônica já estável e passa por uma única
  // decisão semântica; não será relido nem remontado heuristicamente").
  //
  // Áudio CURTO volta a ser UMA PASSADA nativa: o modelo que decide OUVE o
  // arquivo (`input_audio`), como já acontece com imagem. Transcrever antes
  // fazia a leitura do STT — que pode vir cortada — ser a única verdade do
  // turno (19/08/2026, rajada 51997804800: "339 reais de…", "oitenta e oito
  // reais com…"). Precisão de centavos é responsabilidade do contrato
  // (`amount_quote` ancorado), nunca de uma segunda chamada.
  const burstUris = (args.mediaDataUris ?? []).filter(Boolean)
  const isBurst = burstUris.length > 1
  const audioSecondsForRouting = args.messageType === 'audio' && args.mediaDataUri && !isBurst
    ? (audioSecondsFromDataUri(args.mediaDataUri) ?? 0)
    : 0
  if (
    args.messageType === 'audio' && args.mediaDataUri && !args.segmentPass && args.supabase
    && !isBurst && audioSecondsForRouting > AUDIO_SEGMENT_SECONDS
  ) {

    const seconds = audioSecondsForRouting
    {
      try {
        const source = await loadOrCreateCanonicalAudioSource({
          supabase: args.supabase,
          organizationId: args.envelope.organization_id,
          phone: args.phone ?? null,
          traceId: args.trace_id ?? null,
          mediaDataUri: args.mediaDataUri,
          durationSeconds: seconds,
          // Só GRAFIA: nomes que a org já registrou. Nada de valor, categoria
          // ou cartão — a escuta não pode saber que existe dinheiro em jogo.
          knownNames: (args.envelope.known_names ?? []).map((n) => n.name),
        })
        const mapped = await resolveTurn({
          ...args,
          rawMessage: source.transcript,
          messageType: 'text',
          mediaDataUri: null,
          canonicalAudioMapping: true,
          segmentPass: true,
        })
        if (mapped.ok && mapped.plan) {
          mapped.plan.source_reading = source.transcript
          const uncovered = findUncoveredAmounts(
            source.transcript, mapped.plan.operations, mapped.plan.content_kind, mapped.plan.document,
          )
          mapped.plan.coverage_complete = uncovered.length === 0
          mapped.plan.coverage_missing = uncovered.slice(0, 20)
          mapped.plan.coverage_note = uncovered.length
            ? `Trechos sem item resolvido: ${uncovered.slice(0, 20).map((g) => `${g.kind}:${g.description ?? '?'}`).join(', ')}`
            : undefined

          // Trava monetária: o original canônico está preservado, mas um mapa
          // incompleto não pode virar commit parcial. A próxima execução retoma
          // do texto salvo; não relê nem recobra a mídia.
          if (uncovered.length) {
            return {
              ...mapped,
              ok: false,
              plan: null,
              transcript: source.transcript,
              error: 'canonical_mapping_money_incomplete',
              tokens_in: (mapped.tokens_in ?? 0) + source.tokensIn,
              tokens_out: (mapped.tokens_out ?? 0) + source.tokensOut,
              audio_segments: 1,
            }
          }
          await markCanonicalAudioMapped({
            supabase: args.supabase,
            organizationId: args.envelope.organization_id,
            artifactTurnId: source.artifactTurnId,
            plan: mapped.plan,
            itemsSpoken: mapped.plan.operations.length,
          })
        }
        return {
          ...mapped,
          transcript: source.transcript,
          tokens_in: (mapped.tokens_in ?? 0) + source.tokensIn,
          tokens_out: (mapped.tokens_out ?? 0) + source.tokensOut,
          audio_segments: 1,
        }
      } catch (error) {
        return {
          ok: false, plan: null,
          error: (error as Error).message,
          latency_ms: Date.now() - started,
          model: MODEL,
        }
      }
    }
  }

  const groundingSource = resolveGroundingSource({
    messageType: args.messageType,
    mediaDataUri: args.mediaDataUri,
    rawMessage: args.rawMessage,
  })
  // Move I.21: as identidades das mídias deste turno entram no CONTRATO, do
  // mesmo jeito que catálogo, cartões e espaços — o modelo só pode apontar um
  // seq que nós realmente enviamos, e apontar é obrigatório.
  const mediaSeqs = groundingSource === 'media'
    ? ((args.mediaInputs?.length ? args.mediaInputs.map((entry) => Number(entry.seq)) : [1])
      .filter((seq) => Number.isFinite(seq) && seq > 0))
    : []
  const envelopeParts = renderEnvelopeParts(args.envelope, groundingSource === 'media' ? 'media' : 'text')

  const clockToday = /^\d{4}-\d{2}-\d{2}$/.test(String(args.benchToday ?? '')) ? String(args.benchToday) : todayBRT()
  const temporalContext = `<CONTEXTO_TEMPORAL_BRT>\n${buildTemporalContext(clockToday)}\n</CONTEXTO_TEMPORAL_BRT>`
  const messages = buildTurnMessages({
    envelopeStable: envelopeParts.stable,
    envelopeVolatile: [temporalContext, envelopeParts.volatile].filter(Boolean).join('\n\n'),
    userText: args.rawMessage,
    mediaDataUri: args.mediaDataUri ?? null,
    mediaDataUris: burstUris.length ? burstUris : null,
    mediaInputs: args.mediaInputs ?? undefined,
    separateTexts: args.separateTexts ?? undefined,
    originalCaption: args.originalCaption ?? undefined,
    messageType: args.messageType ?? 'text',
    userName: args.userName ?? null,
    hasWorkspaces: (args.envelope.workspaces?.length ?? 0) > 1,
    blockedAccess: args.blockedAccess,
  })

  const allMedia = burstUris.length ? burstUris : (args.mediaDataUri ? [args.mediaDataUri] : [])
  const mediaB64Len = allMedia.reduce((sum, uri) => sum + uri.length, 0)
  const audioSeconds = args.messageType === 'audio'
    ? allMedia.reduce<number | null>((sum, uri) => {
      const s = audioSecondsFromDataUri(uri)
      if (s == null) return sum
      return (sum ?? 0) + s
    }, null)
    : null

  const budget = computeTurnOutputBudget({
    mediaB64Len,
    textLen: args.rawMessage?.length ?? 0,
    text: args.rawMessage,
    messageType: args.messageType ?? 'text',
    audioSeconds,
  })
  console.info('[turn_resolver_budget]', JSON.stringify({
    trace_id: args.trace_id ?? null,
    max_tokens: budget.max_tokens,
    estimated_seconds: budget.estimated_seconds,
    reason: budget.reason,
    timeout_ms: null,
    media_type: args.messageType ?? 'text',
    prompt_chars: JSON.stringify(messages).length,
  }))

  const operation = groundingSource === 'media'
    ? (args.messageType === 'image' ? 'turn_resolve_image' : 'turn_resolve_audio')
    : 'turn_resolve_text'
  const activeModel = args.blockedAccess ? BLOCKED_ACCESS_MODEL : MODEL
  const recordFailedCall = (error: string) => {
    if (!args.trace_id || !args.supabase) return
    args.supabase.from('ai_call_log').insert({
      trace_id: args.trace_id,
      organization_id: args.envelope.organization_id,
      model: activeModel,
      operation,
      tokens_in: 0,
      tokens_out: 0,
      est_cost_usd: 0,
      latency_ms: Date.now() - started,
      success: false,
      error_message: error.slice(0, 500),
    }).then(() => {}, () => {})
  }
  /**
   * Uma passada = uma leitura da mensagem, uma ferramenta, um contrato.
   *
   * `MALFORMED_FUNCTION_CALL` é erro TERMINAL de serialização: a leitura não
   * aconteceu, e repetir a mesma requisição (ou repetir em JSON sem tools)
   * só cria uma segunda rota e cobra o turno duas vezes. O turno falha com a
   * causa real no trace, a mídia vai pra bancada e a resposta é honesta.
   * Só 429 e 5xx transitórios podem repetir.
   */
  const allowedTools = args.blockedAccess
    ? buildBlockedAccessTools(args.envelope, mediaSeqs)
    : buildTurnActionTools(args.envelope, mediaSeqs, args.toolsVariant ?? 'current', {
      textOnly: groundingSource !== 'media',
    })
  const UNDO_TOOL_NAME = 'undo_change'
  const hasUndoTool = allowedTools.some((t: any) => t?.function?.name === UNDO_TOOL_NAME)
  const callGateway = async (maxTokens: number, opts: { withoutUndo?: boolean } = {}) => {
    const body: Record<string, unknown> = {
      model: activeModel,
      messages,
      max_tokens: maxTokens,
      reasoning: { effort: 'low' },
      tools: opts.withoutUndo
        ? allowedTools.filter((t: any) => t?.function?.name !== UNDO_TOOL_NAME)
        : allowedTools,
      tool_choice: 'required',
    }
    return await fetchAiChat(body, { apiKey })
  }


  /**
   * Continuação da MESMA leitura. Não é uma segunda opinião nem uma releitura:
   * o modelo recebe a própria mensagem e o cursor do último `seq` entregue, e
   * responde só com o que falta. Custo marginal, zero duplicidade.
   */
  const callGatewayContinuation = async (lastSeq: number, maxTokens: number) => {
    const body: Record<string, unknown> = {
      model: MODEL,
      messages: [
        ...messages,
        {
          role: 'assistant',
          content: `Já entreguei as operações de seq 1 até seq ${lastSeq}.`,
        },
        {
          role: 'system',
          content:
            `Sua resposta anterior foi cortada no seq ${lastSeq}. CONTINUE A MESMA LEITURA a partir do seq ${lastSeq + 1}, `
            + 'na mesma ordem da mensagem original, usando a ferramenta register_entries. Em "source_readings" mande apenas os '
            + 'fatos econômicos ainda não entregues e em "operations" SOMENTE as operações restantes, cada uma com seu "seq" '
            + `(> ${lastSeq}). Não repita nenhuma operação já entregue e não recomece do início.`,
        },

      ],
      max_tokens: maxTokens,
      reasoning: { effort: 'low' },
      tools: allowedTools,
      tool_choice: { type: 'function', function: { name: 'register_entries' } },
    }
    return await fetchAiChat(body, { apiKey })
  }


  const readInBandError = (data: any, finish: string, recovered: ReturnType<typeof parseTurnResponsePayload>): string | null => {
    if (data?.error) {
      return String(data.error?.message ?? data.error?.code ?? JSON.stringify(data.error)).slice(0, 300)
    }
    const parsedRecord = recovered.parsed && typeof recovered.parsed === 'object'
      ? recovered.parsed as Record<string, unknown>
      : null
    const parsedItems = parsedRecord?.items
    const partialRegister = parsedRecord?.action === 'registrar'
      && (!Array.isArray(parsedItems) || parsedItems.length === 0)
    if ((finish === 'error' || finish.includes('malformed')) && (!recovered.source || !recovered.parsed || partialRegister)) {
      const native = String(data?.choices?.[0]?.native_finish_reason ?? 'unknown')
      return `provider_error:${native}`
    }
    return null
  }

  try {
    // Mapeamento canônico de áudio não precisa de tool call: o texto já está
    // transcrito e persistido. Ir direto em JSON elimina por construção o
    // MALFORMED_FUNCTION_CALL — que é falha de serialização da tool, não de
    // compreensão — em vez de só reagir a ele depois.
    let maxTokens = budget.max_tokens
    let callStartedAt = Date.now()
    let resp = await callGateway(maxTokens)

    // Move I.67: rede de segurança. Recusa 400 com "desfazer" na lista é
    // refeita UMA vez sem ela (o provedor já recusou o pedido inteiro por
    // causa dessa ferramenta). A recusa fica registrada mesmo se a segunda
    // tentativa passar: falha sem linha é queda invisível.
    if (!resp.ok && resp.status === 400 && hasUndoTool) {
      const refusedBody = await resp.text().catch(() => '')
      recordFailedCall(`http_400:${refusedBody.slice(0, 200)}`)
      console.warn('[turn_resolver_400_undo_retry]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        tools: allowedTools.length,
      }))
      callStartedAt = Date.now()
      resp = await callGateway(maxTokens, { withoutUndo: true })
    }

    if (!resp.ok) {
      const body = await resp.text().catch(() => '')
      recordFailedCall(`http_${resp.status}:${body.slice(0, 200)}`)
      return {
        ok: false,
        plan: null,
        error: `http_${resp.status}:${body.slice(0, 200)}`,
        latency_ms: Date.now() - started,
        model: MODEL,
        max_tokens: budget.max_tokens,
      }
    }

    let data = await resp.json()
    meterAiCost({
      stage: 'turn_resolver',
      model: activeModel,
      data,
      phone: args.phone ?? null,
      organization_id: args.envelope.organization_id,
      supabase: args.supabase,
      trace_id: args.trace_id ?? null,
      operation,
      run_id: readGatewayRunId(resp),
      latency_ms: Date.now() - callStartedAt,
    })

    let finish = String(
      data?.choices?.[0]?.finish_reason ?? data?.choices?.[0]?.native_finish_reason ?? '',
    ).toLowerCase()
    let recovered = parseTurnResponsePayload(data?.choices?.[0]?.message)
    let inBandError = readInBandError(data, finish, recovered)

    if (inBandError) {
      console.warn('[turn_resolver_gateway_error]', JSON.stringify({
        trace_id: args.trace_id ?? null, error: inBandError,
        canonical_audio_mapping: !!args.canonicalAudioMapping,
      }))
    }

    // Completude de plano NÃO se julga aqui. O juiz é único: `buildTurnPlan`
    // (validador do contrato), que conhece as quatro formas válidas de `editar`
    // — inclusive `app_only_requests`, usada por `redirect_to_app`. Um segundo
    // guard nesta altura conhecia só metade do contrato e transformava decisão
    // correta em falha técnica (traces ef381d06 / 8128aa02 / c48c7369).





    let tokensOut = Number(data?.usage?.completion_tokens ?? 0) || undefined
    let tokensIn = Number(data?.usage?.prompt_tokens ?? 0) || undefined
    let tokensInCached = extractUsage(data).tokens_in_cached || undefined
    // Corte por teto de saída — o que veio está pela metade, por definição.
    let truncated = finish === 'length' || finish === 'max_tokens'
    let responseMessage = data?.choices?.[0]?.message
    let rawArguments = recovered.raw
    let recognizedText = String(responseMessage?.content ?? '').trim() || undefined

    // Retry de truncamento: plano cortado é plano incompleto, mesmo quando o
    // JSON parcial ainda parseia. Refazemos do zero em JSON mode (sem a
    // sobrecarga de schema/tool), com teto dobrado a cada tentativa.
    // Com pelo menos um item COMPLETO já entregue, refazer do zero paga a mesma
    // leitura de novo: a continuação por cursor (abaixo) é o único caminho.
    // O retry do zero fica só para corte antes do primeiro item fechar.
    const hasUsablePartial = (): boolean => {
      const partial = recovered.parsed && typeof recovered.parsed === 'object'
        ? recovered.parsed as Record<string, unknown>
        : null
      const items = Array.isArray(partial?.items) ? partial!.items as unknown[] : []
      return items.length - 1 > 0
    }
    for (let attempt = 1; attempt <= (args.canonicalAudioMapping ? 0 : TRUNCATION_RETRIES); attempt++) {
      if (!truncated || inBandError) break
      if (hasUsablePartial()) break
      if (maxTokens >= OUT_CEIL) break
      const newMaxTokens = Math.min(OUT_CEIL, maxTokens * 2)
      console.warn('[turn_resolver_truncated_retry]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        attempt,
        tokens_out: tokensOut,
        max_tokens: maxTokens,
        new_max_tokens: newMaxTokens,
        had_partial_plan: !!recovered.source,
      }))
      maxTokens = newMaxTokens
      callStartedAt = Date.now()
      const retry = await callGateway(maxTokens)
      if (!retry.ok) break
      data = await retry.json()
      meterAiCost({
        stage: 'turn_resolver_retry',
        model: activeModel,
        data,
        phone: args.phone ?? null,
        organization_id: args.envelope.organization_id,
        supabase: args.supabase,
        trace_id: args.trace_id ?? null,
        operation,
        run_id: readGatewayRunId(retry),
        latency_ms: Date.now() - callStartedAt,
      })
      finish = String(
        data?.choices?.[0]?.finish_reason ?? data?.choices?.[0]?.native_finish_reason ?? '',
      ).toLowerCase()
      recovered = parseTurnResponsePayload(data?.choices?.[0]?.message)
      inBandError = readInBandError(data, finish, recovered)
      truncated = finish === 'length' || finish === 'max_tokens'
      responseMessage = data?.choices?.[0]?.message
      rawArguments = recovered.raw
      recognizedText = String(responseMessage?.content ?? '').trim() || undefined
      tokensOut = Number(data?.usage?.completion_tokens ?? 0) || undefined
      tokensIn = Number(data?.usage?.prompt_tokens ?? 0) || undefined
      tokensInCached = extractUsage(data).tokens_in_cached || undefined
      console.info('[turn_resolver_truncated_retry_result]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        attempt,
        recovered: !!recovered.source,
        error: inBandError,
        truncated,
      }))
    }

    // ── Continuação por cursor `seq` ──────────────────────────────────────
    // Resposta cortada não vira releitura do zero (isso dobrava custo e
    // duplicava item). Pedimos a MESMA leitura a partir do último `seq`
    // entregue e emendamos as listas. Sem merge heurístico: a identidade é
    // posicional, então dois "Uber 24" continuam sendo dois lançamentos.
    let continuationRounds = 0
    let emptyContinuations = 0
    while (!args.canonicalAudioMapping && truncated && !inBandError && continuationRounds < CONTINUATION_MAX_ROUNDS) {
      const partial = recovered.parsed && typeof recovered.parsed === 'object'
        ? recovered.parsed as Record<string, unknown>
        : null
      const partialItems = Array.isArray(partial?.items) ? partial!.items as any[] : []
      // O último item de uma lista cortada costuma estar pela metade: descarta.
      const usable = partialItems.slice(0, Math.max(0, partialItems.length - 1))
      if (!partial || usable.length === 0) break
      const lastSeq = usable.reduce(
        (mx: number, it: any, i: number) => Math.max(mx, Number(it?.seq) > 0 ? Number(it.seq) : i + 1),
        0,
      )
      continuationRounds++
      console.warn('[turn_resolver_continuation]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        round: continuationRounds,
        delivered: usable.length,
        last_seq: lastSeq,
      }))
      callStartedAt = Date.now()
      const contResp = await callGatewayContinuation(lastSeq, maxTokens)
      if (!contResp.ok) break
      const contData = await contResp.json()
      meterAiCost({
        stage: 'turn_resolver_continuation',
        model: MODEL,
        data: contData,
        phone: args.phone ?? null,
        organization_id: args.envelope.organization_id,
        supabase: args.supabase,
        trace_id: args.trace_id ?? null,
        operation,
        run_id: readGatewayRunId(contResp),
        latency_ms: Date.now() - callStartedAt,
      })
      const contFinish = String(
        contData?.choices?.[0]?.finish_reason ?? contData?.choices?.[0]?.native_finish_reason ?? '',
      ).toLowerCase()
      const contRecovered = parseTurnResponsePayload(contData?.choices?.[0]?.message)
      const contParsed = contRecovered.parsed && typeof contRecovered.parsed === 'object'
        ? contRecovered.parsed as Record<string, unknown>
        : null
      const contItems = Array.isArray(contParsed?.items) ? contParsed!.items as any[] : []
      const fresh = contItems.filter((it) => Number(it?.seq) > lastSeq)
      const contTruncated = contFinish === 'length' || contFinish === 'max_tokens'
      const contUsable = contTruncated && fresh.length > 1 ? fresh.slice(0, -1) : fresh
      tokensOut = (tokensOut ?? 0) + (Number(contData?.usage?.completion_tokens ?? 0) || 0)
      tokensIn = (tokensIn ?? 0) + (Number(contData?.usage?.prompt_tokens ?? 0) || 0)
      tokensInCached = (tokensInCached ?? 0) + extractUsage(contData).tokens_in_cached || undefined
      if (!contUsable.length) {
        // Uma rodada vazia pode ser hiccup do modelo; duas seguidas significam
        // que a leitura acabou mesmo. Só então paramos.
        emptyContinuations++
        if (emptyContinuations >= 2) {
          recovered.parsed = { ...partial, items: usable }
          truncated = false
          break
        }
        continue
      }
      emptyContinuations = 0
      const mergedItems = [...usable, ...contUsable]
      const mergedReading = [String(partial.reading ?? ''), String(contParsed?.reading ?? '')]
        .filter(Boolean)
        .join(' ')
      recovered.parsed = { ...partial, items: mergedItems, reading: mergedReading || partial.reading }
      truncated = contTruncated
      finish = contFinish
      console.info('[turn_resolver_continuation_result]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        round: continuationRounds,
        added: contUsable.length,
        total: mergedItems.length,
        still_truncated: truncated,
      }))
    }

    // Sonda: schema crescendo aparece na telemetria antes de virar falha.
    if (!truncated && tokensOut && tokensOut >= maxTokens * 0.9) {
      console.warn('[turn_resolver_budget_near_ceiling]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        tokens_out: tokensOut,
        max_tokens: maxTokens,
        pct: Math.round((tokensOut / maxTokens) * 100),
      }))
    }



    if (inBandError) {
      console.error('[turn_resolver_gateway_error_final]', JSON.stringify({ trace_id: args.trace_id ?? null, error: inBandError }))
      recordFailedCall(inBandError)
      return {
        ok: false,
        plan: null,
        error: `gateway_error:${inBandError}`,
        latency_ms: Date.now() - started,
        model: MODEL,
        max_tokens: maxTokens,
        finish_reason: finish || undefined,
        recognized_text: recognizedText,
      }
    }
    const meta = {
      max_tokens: maxTokens,
      tokens_out: tokensOut,
      tokens_in: tokensIn,
      tokens_in_cached: tokensInCached,
      truncated,
      finish_reason: finish || undefined,
      raw_tool_arguments: rawArguments || undefined,
      recognized_text: recognizedText,
      response_source: recovered.source ?? undefined,
    }


    if (!recovered.source) {
      return {
        ok: false,
        plan: null,
        error: truncated ? 'output_truncated' : 'no_tool_call',
        latency_ms: Date.now() - started,
        model: MODEL,
        ...meta,
      }
    }
    if (!recovered.parsed) {
      return {
        ok: false,
        plan: null,
        error: truncated ? 'output_truncated' : 'invalid_json',
        latency_ms: Date.now() - started,
        model: MODEL,
        ...meta,
      }
    }
    const parsed = recovered.parsed

    console.info('[turn_resolver_response_source]', JSON.stringify({
      trace_id: args.trace_id ?? null,
      source: recovered.source,
    }))

    // Rajada multimodal: a prova só existe se a MESMA resposta devolveu uma
    // leitura para cada identidade enviada, na mesma ordem. Sem isso não há
    // como saber qual arquivo provou título/valor — commit parcial é proibido.
    // Desfazer não lê dinheiro da mídia nem carrega leituras (I.67): usa alvos
    // e memória do turno, então fica fora desta prova.
    if (groundingSource === 'media' && (args.mediaInputs?.length ?? 0) > 1 && (parsed as any)?.action !== 'desfazer') {
      const expectedInputs = args.mediaInputs ?? []
      const returned: any[] = Array.isArray((parsed as any)?.source_readings) ? (parsed as any).source_readings : []
      const identitiesMatch = returned.length === expectedInputs.length
        && expectedInputs.every((expected, index) => {
          const actual = returned[index]
          return Number(actual?.seq) === expected.seq
            && String(actual?.message_id ?? '') === expected.message_id
            && String(actual?.reading ?? '').trim().length > 0
        })
      if (!identitiesMatch) {
        const validationErrors: TurnPlanValidationError[] = [{
          code: 'burst_source_identity_incomplete',
          field: 'source_readings',
          received: `${returned.length}/${expectedInputs.length}`,
        }]
        console.warn('[turn_resolver_invalid_burst_provenance]', JSON.stringify({
          trace_id: args.trace_id ?? null,
          expected: expectedInputs,
          returned: returned.map((entry: any) => ({
            seq: entry?.seq,
            message_id: entry?.message_id,
            has_reading: !!String(entry?.reading ?? '').trim(),
          })),
        }))
        return {
          ok: false,
          plan: null,
          error: 'invalid_plan',
          validation_errors: validationErrors,
          latency_ms: Date.now() - started,
          model: MODEL,
          ...meta,
        }
      }
    }

    const validation = validateTurnPlanDetailed(
      parsed,
      args.rawMessage,
      args.envelope,
      groundingSource,
      args.priorReadings ?? '',
      args.companionReading ?? '',
      (args.separateTexts ?? []).map((t) => t.text).join('\n'),
    )

    const plan = validation.plan

    // O filtro das ferramentas não é uma autorização: JSON em texto também
    // passa pelo parser. Negação de acesso só aceita conversa, nunca escrita.
    // Exceção (Move I.52): redirect restrito a delete_my_account / pause_messages
    // (sem operações, sem fields, sem baixa mark_as_*).
    const isAllowedBlockedExitRedirect = plan?.action === 'editar'
      && (!plan.operations || plan.operations.length === 0)
      && Object.keys(plan.fields ?? {}).length === 0
      && Array.isArray(plan.app_only_requests)
      && plan.app_only_requests.length > 0
      && plan.app_only_requests.every((r) => isAccountExitCapability(r.capability))
    if (args.blockedAccess && plan?.action !== 'conversar' && !isAllowedBlockedExitRedirect) {
      return { ok: false, plan: null, error: 'blocked_action_rejected', latency_ms: Date.now() - started, model: activeModel, ...meta }
    }

    if (!plan) {
      console.warn('[turn_resolver_invalid_plan]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        validation_errors: validation.validation_errors,
      }))
      return {
        ok: false,
        plan: null,
        error: 'invalid_plan',
        validation_errors: validation.validation_errors,
        latency_ms: Date.now() - started,
        model: MODEL,
        ...meta,
      }
    }
    if (truncated) {
      // JSON pode até ter parseado, mas o plano está incompleto: na calibração
      // ele NUNCA conta como acerto. Isso é o que impede a tabela de mentir.
      console.warn('[turn_resolver_truncated]', JSON.stringify({
        trace_id: args.trace_id ?? null,
        items: plan.operations.length,
        max_tokens: maxTokens,
        tokens_out: tokensOut ?? null,
      }))
      return {
        ok: false,
        plan,
        error: 'output_truncated',
        latency_ms: Date.now() - started,
        model: MODEL,
        ...meta,
      }
    }
    // Uma passada é atômica. Lacuna de cobertura invalida o plano; nunca chama
    // uma segunda IA nem grava o subconjunto parcial.
    if (plan.action === 'registrar' && groundingSource === 'media') {
      const uncovered = findUncoveredAmounts(
        plan.source_reading ?? '',
        plan.operations,
        plan.content_kind,
        plan.document,
      )
      if (uncovered.length > 0) {
        plan.coverage_complete = false
        plan.coverage_missing = uncovered.slice(0, 20)
        plan.coverage_note = plan.coverage_note || `Valores sem item: ${uncovered.slice(0, 20).map((g) => `${g.kind}:${g.description ?? '?'}`).join(', ')}`
        console.warn('[turn_resolver_coverage_incomplete]', JSON.stringify({
          trace_id: args.trace_id ?? null,
          items: plan.operations.length,
          uncovered: uncovered.slice(0, 20),
        }))
      } else {
        // O verificador local é a autoridade de cobertura. Em cupons, a IA pode
        // marcar false por não converter linhas de produto em lançamentos — o
        // que é precisamente o comportamento correto do contrato de compra única.
        plan.coverage_complete = true
        plan.coverage_missing = undefined
        plan.coverage_note = undefined
      }
    }

    // Sem passo de conserto: a classificação e o título já vieram provados da
    // passada única. Item sem prova vira disputa declarada (pergunta), nunca
    // uma segunda chamada de modelo.



    return {
      ok: true,
      plan,
      latency_ms: Date.now() - started,
      model: MODEL,
      ...meta,
      // A leitura do próprio modelo É a transcrição do turno. Não existe STT de
      // conferência: uma passada, uma autoridade.
      ...(groundingSource === 'media' && plan.source_reading ? { transcript: plan.source_reading } : {}),
    }


  } catch (e) {
    const error = (e as Error).message
    recordFailedCall(error)
    return {
      ok: false,
      plan: null,
      error,
      latency_ms: Date.now() - started,
      model: MODEL,
    }
  }
}


/**
 * I.61 — Multiplicidade de linha de fatura é FATO da leitura: o mesmo valor só
 * entra tantas vezes quantas aparece impresso. Duas compras iguais na foto
 * continuam duas; a mesma linha devolvida duas vezes pela IA vira uma.
 */
export function capInvoiceLinesByReading<T extends { amount?: number; invoice_month?: string }>(
  items: T[],
  reading: string,
): T[] {
  const occurrences = (value: number): number => {
    const abs = Math.abs(value)
    const br = abs.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    const plain = abs.toFixed(2).replace('.', ',')
    const count = (needle: string) => {
      let n = 0
      let from = 0
      while (true) {
        const i = reading.indexOf(needle, from)
        if (i < 0) break
        const before = reading[i - 1] ?? ' '
        const after = reading[i + needle.length] ?? ' '
        if (!/[0-9.,]/.test(before) && !/[0-9]/.test(after)) n++
        from = i + needle.length
      }
      return n
    }
    return Math.max(count(br), br === plain ? 0 : count(plain))
  }
  const used = new Map<string, number>()
  return items.filter((it) => {
    if (!it.invoice_month) return true
    const amount = Number(it.amount)
    if (!Number.isFinite(amount) || amount === 0) return true
    const key = Math.abs(amount).toFixed(2)
    const allowed = occurrences(amount)
    if (allowed === 0) return true // sem prova de contagem: não decide aqui
    const n = (used.get(key) ?? 0) + 1
    used.set(key, n)
    return n <= allowed
  })
}
