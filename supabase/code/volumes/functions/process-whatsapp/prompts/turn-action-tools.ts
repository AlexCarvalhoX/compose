import type { ContextEnvelope } from '../pipeline/contextEnvelope.ts'
import { QUERY_TOPICS } from '../pipeline/queryTopics.ts'
import { findUndoCandidate } from '../pipeline/turnMemory.ts'
import { ACCOUNT_EXIT_CAPABILITIES, AMOUNT_QUOTE_CONTRACT, SUBCATEGORY_STATE_CONTRACT, TURN_APP_ONLY_CAPABILITIES, TURN_SUBCATEGORY_STATES, WORKSPACE_QUOTE_CONTRACT } from '../../_shared/whatsapp/turnContract.ts'

/**
 * Variante das descrições (Onda 2, Passo B). `current` é o que a produção
 * envia. `lean` troca SÓ o texto de descrições que repetem uma regra já
 * escrita no system prompt por uma referência curta a ela — mesmos campos,
 * tipos, enums e obrigatórios. Só a bancada pede `lean`, para provar por
 * família antes de qualquer troca.
 */
export type TurnToolsVariant = 'current' | 'lean'

// A regra completa de direção (DIRECTION_CONTRACT) vive UMA vez no system
// prompt; repeti-la em cada campo custava ~600 tokens por turno.
const DIRECTION_REF = 'Siga a REGRA DE DIREÇÃO do sistema: income só com menção literal de entrada dita pela pessoa; sem ela, expense.'
// Variante `lean`: as duas definições abaixo já vão inteiras no system prompt
// (turn-prompt.ts importa os mesmos contratos); o campo só aponta para elas.
const AMOUNT_QUOTE_REF = 'Recorte LITERAL da fonte de onde o valor saiu, na forma exata em que apareceu (regra amount_quote do sistema). Sem esse trecho literal, não registre o valor.'
const WORKSPACE_QUOTE_REF = 'Id copiado de <ESPACOS> para o espaço de destino DESTE lançamento, só quando a fala nomeia o espaço (regra de ESPAÇOS do sistema). OBRIGA workspace_quote.'
const DIRECTION_QUOTE_REF = 'Recorte literal da fala que menciona a entrada e prova income (REGRA DE DIREÇÃO); nunca palavra que a pessoa não disse. Vazio quando expense.'


export const TURN_TOOL_ACTIONS = {
  register_entries: 'registrar',
  edit_entries: 'editar',
  cancel_entries: 'cancelar',
  undo_change: 'desfazer',
  query_finances: 'consultar',
  reply_conversation: 'conversar',
  ask_clarification: 'perguntar',
  choose_menu_option: 'menu',
  redirect_to_app: 'editar',
  settle_entries: 'editar',
  // Move I.43: agenda não muda dinheiro — a fala da IA acompanha o fato.
  schedule_agenda: 'conversar',
} as const

const confidence = { type: 'number', minimum: 0, maximum: 1 }
const quote = { type: 'string' }
function sourceReadingsSchema(compact = false) {
  return {
    type: 'array',
    description: compact
      ? 'Mesmo contrato de register_entries.source_readings.'
      : 'Obrigatório em áudio/imagem: leitura literal de cada entrada atual, preservando ordem, palavras, números incompletos e ausência de detalhe. Nunca complete pela memória.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seq: { type: 'number', minimum: 1 },
        message_id: { type: 'string' },
        reading: { type: 'string' },
      },
      required: ['seq', 'message_id', 'reading'],
    },
  }
}

/**
 * Move E.4: identidade de cartão é UMA só. Register e Edit usam exatamente
 * estes campos — enum de ids reais de <CARTOES>, estado declarado e citação.
 * Sem cartão cadastrado, o bloco inteiro NÃO EXISTE no schema: a IA não pode
 * preencher o que o contexto não entregou (era por onde "Crédito" entrava no
 * campo livre e derrubava o turno — trace 751de68c).
 */
function cardIdentityFields(cardIds?: string[]): Record<string, unknown> {
  if (!cardIds || cardIds.length === 0) return {}
  return {
    card_id: { type: 'string', enum: cardIds, description: 'Id do cartão de <CARTOES> (cada cartão carrega seu [espaço wX]). NUNCA o nome digitado nem a bandeira ("Crédito" não é cartão).' },
    // Move C.2 (29/08/2026, trace 6d4bc840): escolher cartão sem citar é
    // escolher sem prova — duas Sicoob sem final na org, e o modelo mandou
    // `chosen` sem card_quote, pulando a escada de ambiguidade inteira.
    card_quote: { type: 'string', description: 'Trecho LITERAL da fonte que prova qual cartão (nome do emissor, qualificador do nome do cartão ou final lido). Palavra que compõe o nome do cartão pertence a card_quote, não a workspace_quote. Obrigatório sempre que card_id vier preenchido, e também quando card_state for unresolved/ambiguous. Se não houver trecho para copiar, você NÃO tem prova: devolva card_state ambiguous/unresolved em vez de escolher. Vazio só quando não há menção a cartão no lançamento (card_state none).' },
    card_match_reason: { type: 'string', description: 'Nome do cartão copiado de <CARTOES> que justifica o vínculo.' },
    card_ambiguous_ids: { type: 'array', items: { type: 'string' }, description: 'Ids candidatos quando mais de um cartão casa a evidência.' },
    card_state: { type: 'string', enum: ['chosen', 'ambiguous', 'unresolved', 'none'], description: 'chosen=card_id resolvido; ambiguous/unresolved=dúvida (vira pergunta); none=sem carta/sem menção.' },
    // Move I.54: antecipação/estorno/desconto no cartão ABATE a fatura (valor
    // negativo na gravação, igual à importação). amount continua positivo.
    card_credit: { type: 'boolean', description: 'true só quando a fala diz que o valor ABATE a fatura do cartão: antecipação/pagamento parcial adiantado, estorno, crédito ou "descontar, não somar". amount continua positivo. Quitar a fatura inteira NÃO é isto (vai ao app). Omita em compra normal.' },
    card_credit_quote: { type: 'string', description: 'Recorte LITERAL da fala que prova o abatimento ("antecipei", "estorno", "descontar"). Obrigatório com card_credit.' },
  }
}

const COMPACT_CARD_DESCRIPTIONS: Record<string, string | undefined> = {
  card_id: 'Id de <CARTOES> (mesmo contrato de register_entries).',
  card_quote: 'Trecho literal da fonte que prova o cartão (mesmo contrato de register_entries).',
  card_match_reason: 'Nome copiado de <CARTOES>.',
  card_ambiguous_ids: 'Ids candidatos em dúvida.',
  card_state: undefined,
  card_credit: 'true = abate a fatura (antecipação/estorno/"descontar, não somar"); quitar a fatura inteira não é isto.',
  card_credit_quote: 'Recorte literal que prova o abatimento.',
}

/** Encurta só as descrições da cópia em edit_entries mantendo os mesmos campos e enums. */
function compactCardIdentity(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields)) {
    const clone = { ...(v as Record<string, unknown>) }
    const short = COMPACT_CARD_DESCRIPTIONS[k]
    if (short) clone.description = short
    else delete clone.description
    out[k] = clone
  }
  return out
}

function tool(
  name: keyof typeof TURN_TOOL_ACTIONS,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties,
        required,
      },
    },
  }
}

/**
 * Identidade estrutural: quando o turno tem catálogo, `subcategory_id` só
 * aceita um id REAL daquele catálogo. Não é trava semântica — é a identidade
 * do dado que nós mesmos enviamos. Sem isso o modelo devolvia item sem id e o
 * resolver degradava em silêncio pra "Outros › Geral" (13/08, trace 2107cbcf).
 */
function subcategoryIdSchema(catalogIds?: string[], compact = false, lean = false): Record<string, unknown> {
  const base = {
    type: 'string',
    description: compact
      ? 'ID de <CATALOGO_CATEGORIAS> (mesmo contrato de register_entries).'
      : lean
      ? 'ID copiado do catálogo da organização no contexto. Classifique o OBJETO do lançamento, nunca o lugar (regra de classificação do sistema). O lugar só classifica quando ele é o próprio objeto (mensalidade, diária, consumo sem produto nomeado).'
      : 'ID copiado do catálogo da organização no contexto. A classificação descreve o OBJETO do lançamento, nunca o lugar onde ele aconteceu: água comprada na academia é bebida, remédio comprado no mercado é farmácia. O lugar só classifica quando ele é o próprio objeto (mensalidade, diária, consumo sem produto nomeado).',
  }
  return catalogIds && catalogIds.length ? { ...base, enum: catalogIds } : base
}

function operationSchema(
  catalogIds?: string[],
  knownNameIds?: string[],
  workspaceIds?: string[],
  cardIds?: string[],
  mediaSeqs?: number[],
  lean = false,
  textOnly = false,
): Record<string, unknown> {
  const knownNameId: Record<string, unknown> = {
    type: 'string',
    description: 'Referência AUDITÁVEL à linha de <NOMES_JA_USADOS> quando a fonte nomeia literalmente o mesmo objeto. Não autoriza código posterior a traduzir, completar ou substituir description. Palavra genérica ou fala só com valor não casa com nada: deixe vazio. Nunca copie o nome da lista para description.',
  }
  // Move I.21: identidade da fonte é ESTRUTURAL, igual a subcategory_id/card_id.
  // Em turno com mídia, `source_seq` só aceita um seq REALMENTE enviado — e é
  // obrigatório. Identidade opcional não é identidade: sem ela o resolver não
  // conseguia localizar a leitura e neutralizava título já provado (26/08/2026,
  // traces b222db8a "Bistek" e 6d3400df "Zaffari").
  const hasMedia = !!mediaSeqs && mediaSeqs.length > 0
  return {
    type: 'object',
    additionalProperties: false,
    properties: {

      seq: { type: 'number', minimum: 1 },
      source_seq: hasMedia
        ? { type: 'number', enum: mediaSeqs, description: 'seq da entrada atual que prova esta operação.' }
        : { type: 'number', minimum: 1, description: 'seq da entrada atual que prova esta operação.' },

      description: { type: 'string', description: lean ? 'Título completo decidido nesta única passada a partir da fonte atual, pela regra COMPLEMENTO DITADO do sistema: o núcleo do objeto, sem a moldura do ditado. O resolver preserva este valor; known_name_id nunca o substitui.' : 'Título completo decidido nesta única passada a partir da fonte atual: o NÚCLEO do objeto em linguagem natural, sem a moldura do ditado ("na compra de", "para o meu/minha", "gastei", "paguei") — "31 na compra de ração para o meu cachorro" tem título "Ração do cachorro". Normalizar a gramática do que foi dito é permitido; acrescentar fato não dito é inventar. O resolver preserva este valor; known_name_id nunca o substitui.' },
      description_source_span: {
        type: 'string',
        description: 'Trecho LITERAL da fonte que contém o OBJETO deste lançamento (o nome da coisa, loja ou serviço), copiado sem alteração. Valor, moeda e verbo NÃO são objeto: "oitenta e oito reais" não serve. Fica VAZIO — e no_detail vira true — quando a fala não nomeou objeto OU quando o nome saiu inaudível/ilegível (abafado, cortado, sobreposto, ou você hesitou entre duas palavras plausíveis). Os dois campos andam juntos: com no_detail=true, description e description_source_span são obrigatoriamente vazios; com no_detail=false, os dois são obrigatoriamente preenchidos.',
      },
      no_detail: {
        type: 'boolean',
        description: 'Obrigatório em toda operação. É o DISCRIMINADOR do título: true quando a fonte trouxe só o valor OU quando o objeto não foi audível/legível com certeza — aí description e description_source_span ficam vazios, o título é neutro, a subcategoria é a genérica da direção e você faz UMA pergunta na fala final. false só quando existe span com o nome real do objeto, ouvido/lido sem hesitação. Escolher a palavra mais provável, ou a que combina com um lançamento anterior, é inventar fato. Proibido puxar objeto da memória ou de lançamentos recentes.',
      },

      known_name_id: knownNameIds && knownNameIds.length ? { ...knownNameId, enum: knownNameIds } : knownNameId,
      possible_duplicate_of: {
        type: 'number',
        minimum: 1,
        description: 'Índice de <LANCAMENTOS_RECENTES> somente quando a fonte identifica O MESMO pagamento já anotado. Valor parecido e proximidade no histórico não bastam: confronte estabelecimento ou destinatário e dados do documento, como data e identificador da transação. Outro estabelecimento ou outro identificador de pagamento é outro fato, não suspeita de repetição. Sem evidência de identidade, deixe vazio. Quem confirma a repetição é o usuário: nunca recuse nem troque por conversa — registre a operação mesmo assim e o sistema pergunta. Vazio também quando a fonte diz "de novo", "outro" ou "mais um".',
      },
      description_dropped: {
        type: 'string',
        description: 'Auditoria do título: o TRECHO LITERAL CONTÍGUO da fonte que ficou de fora do título, copiado como foi dito — nunca um amontoado de palavras soltas. Quando o que ficou de fora não é moldura de ditado (lugar, ocasião, companhia, motivo), a mesma operação OBRIGA observation preenchida com esse texto.',
      },

      amount: { type: 'number', minimum: 0 },
      amount_quote: { type: 'string', description: lean ? AMOUNT_QUOTE_REF : AMOUNT_QUOTE_CONTRACT },
      ...(textOnly
        ? {}
        : {
          amount_line_totals: {
            type: 'array',
            items: { type: 'number', minimum: 0 },
            description: 'Só quando a linha de TOTAL não estiver impressa/legível no documento: os totais de CADA linha lida, na ordem impressa, copiados dígito a dígito. Não some você mesmo — mande as linhas dentro da MESMA operação (o cupom é UM pagamento) e nunca devolva operations vazio por causa de total ilegível.',
          },
        }),

      direction: { type: 'string', enum: ['expense', 'income'], description: DIRECTION_REF },
      direction_quote: { type: 'string', description: DIRECTION_QUOTE_REF },
      subcategory_id: subcategoryIdSchema(catalogIds, false, lean),
      catalog_label: { type: 'string' },
      subcategory_quote: {
        type: 'string',
        description: lean ? 'Recorte LITERAL da fonte que nomeia o OBJETO classificado, nunca o lugar. Obrigatório quando subcategory_state é "catalogo".' : 'Recorte LITERAL da fonte que nomeia o OBJETO classificado — a palavra "água", nunca o lugar ("academia"). Obrigatório quando subcategory_state é "catalogo".',
      },
      subcategory_confidence: { type: 'string', enum: ['alta', 'media', 'baixa'] },
      subcategory_state: { type: 'string', enum: [...TURN_SUBCATEGORY_STATES], description: SUBCATEGORY_STATE_CONTRACT },
      subcategory_suggestion: { type: 'string' },
      classification_dispute: {
        type: 'array',
        items: { type: 'string' },
        description: 'Obrigatório quando subcategory_state é "incerta": os ids de <CATALOGO_CATEGORIAS> que você comparou antes de escolher, inclusive de L1s diferentes. Prova de que a dúvida foi real — sem ela, a escolha sai marcada como não comprovada.',
      },
      observation: { type: 'string', description: 'Circunstância declarada pelo usuário que explica o lançamento (ex: "teve multa de 260"). Proibido: produto, item de cupom, código, CNPJ, forma de pagamento ou repetição do valor.' },
      installments: {
        type: 'number',
        minimum: 2,
        description: lean ? 'Número de parcelas, só com marcador explícito de parcelamento na fonte (regra PARCELAMENTO do sistema). Preencher este campo OBRIGA installments_quote.' : 'Número de parcelas. Só existe com marcador explícito de parcelamento na fonte ("parcelado em N vezes", "Nx", "em N vezes"). Número que faz parte do valor por extenso ("quinhentos e dezesseis") NÃO é parcela. Preencher este campo OBRIGA installments_quote.',
      },
      installment_amount: {
        type: 'number',
        minimum: 0,
        description: 'Valor DE UMA parcela. Quando o valor falado vier junto do marcador de parcela ("parcela 99,38", "12 parcelas 153,01", "10x de 250"), esse valor é a PARCELA: preencha installment_amount com ele e amount/total_amount com parcela × installments. Só trate o valor como total quando a fala disser total do gasto ("comprei 3000 em 10x").',
      },
      total_amount: { type: 'number', minimum: 0 },

      installments_quote: {
        type: 'string',
        description: 'Trecho LITERAL da fonte que prova o parcelamento, copiado sem alteração. Obrigatório sempre que installments vier preenchido.',
      },
      installment_current: {
        type: 'number',
        minimum: 1,
        description: 'Qual parcela do total está sendo registrada AGORA, quando o usuário disser explicitamente (ex: "parcela 2", "segunda de 10"). Só preencha quando a fala citar o número da parcela em curso; senão omita.',
      },
      ...(textOnly
        ? {}
        : {
          invoice_line_kind: {
            type: 'string',
            enum: ['compra', 'estorno', 'pagamento_fatura'],
            description: 'Só quando card_invoice existe (fatura de cartão): o que esta linha da fatura é. "compra" = cobrança (parcelada ou não); "estorno" = crédito/devolução de compra; "pagamento_fatura" = pagamento/"pagamento recebido" da fatura anterior (não é gasto nem receita). Sinal pela convenção da TELA INTEIRA: se todas as compras do print vêm com "-R$", são "compra"; só é "estorno" a linha negativa isolada entre compras positivas (ou escrita estorno/crédito). Linha cortada na borda de cima/baixo do print (valor ou texto pela metade, ou qualquer dígito com parte escondida pela borda) NÃO entra: nunca adivinhe dígito cortado; ela aparece inteira na foto vizinha.',
          },
        }),
      installment_current_quote: {
        type: 'string',
        description: 'Trecho LITERAL da fonte que prova a parcela em curso ("parcela 2", "segunda parcela"). Obrigatório sempre que installment_current vier preenchido.',
      },
      date: { type: 'string' },
      date_quote: { type: 'string', description: 'Recorte LITERAL da data dita ou impressa (ex.: "19/08/2026", "19 NOV", "Quinta, 30 de jul"). Em fatura, copie a data impressa da linha ou do cabeçalho do dia.' },
      ...cardIdentityFields(cardIds),
      // Move C.1: mecânica de pagamento é fato citado, e existe SEMPRE — até
      // quando a org não tem cartão (era o caso do trace b5f80aeb: "gastei
      // cinquenta reais no cartão de crédito" virou lançamento à vista, mudo).
      // Não é identidade de cartão: não escolhe cartão, não substitui card_id.
      payment_method_quote: {
        type: 'string',
        description: 'Trecho LITERAL da fonte que declara a MECÂNICA de pagamento sem identificar emissor ("no cartão de crédito", "no débito", "no crédito"). Copie exatamente como foi dito. Vazio quando a fala não citou mecânica, quando o pagamento é Pix/dinheiro/transferência, ou quando o emissor foi nomeado (aí é card_quote).',
      },
      source_quote: quote,
      needs_review: { type: 'boolean' },
      uncertainty_reason: { type: 'string' },
      status_request: { type: 'string', enum: ['paid', 'pending'] },
      asks_paid_explicitly: { type: 'boolean' },
      // Move I.16 (Etapa A): espaço de destino por operação. Só existe quando
      // o envelope ofertou <ESPACOS> — sem espaços, o campo nem aparece.
      ...(workspaceIds && workspaceIds.length
        ? {
          workspace_id: {
            type: 'string',
            enum: workspaceIds,
            description: lean ? WORKSPACE_QUOTE_REF : WORKSPACE_QUOTE_CONTRACT,
          },
          workspace_quote: { type: 'string' },
        }
        : {}),
    },
    required: [
      'seq', 'description', 'description_source_span', 'description_dropped',
      'amount', 'amount_quote', 'direction', 'subcategory_id', 'catalog_label', 'no_detail',
      'source_quote',
      ...(hasMedia ? ['source_seq'] : []),
      // Move C.2 + 04/12/2026: com cartões no envelope, citação e estado do
      // cartão são transporte obrigatório em texto E mídia — vazios/none só
      // quando a fala não mencionou cartão. Evita silenciar cartão citado.
      ...(cardIds && cardIds.length ? ['card_quote', 'card_state'] : []),
    ],

  }
}

function editFieldsSchema(catalogIds?: string[], workspaceIds?: string[], cardIds?: string[], textOnly = false): Record<string, unknown> {
  // Move E.2: o Edit herdava um `card: { type: 'string' }` livre, onde a IA
  // enfiava "Crédito" (modo de pagamento) e o executor quebrava o turno com
  // `card_not_found`. Agora o Edit usa o MESMO contrato de identidade do
  // Register: enum de ids reais + state + quote. Sem cartão cadastrado, o
  // campo NÃO EXISTE no schema — a IA não pode preencher o que o contexto
  // não entregou. (Incidente 26/08, trace 751de68c — "Aptamil" numa org sem
  // cartão.)
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      description: { type: 'string' },
      amount: { type: 'string' },
      // Move I.73: em texto puro, o enum completo vive uma única vez em
      // `register_entries.operations[].subcategory_id` (I.1) — aqui fica string livre
      // validada pelo servidor contra `envelope.catalog_ids`.
      subcategory_id: subcategoryIdSchema(textOnly ? undefined : catalogIds, true),
      catalog_label: { type: 'string' },
      observation: { type: 'string', description: 'Nunca para "descontar/não somar/abater/estornar" (isso é card_credit) nem para pagar/cancelar.' },
      installments: { type: 'string' },
      installment_amount: { type: 'string' },
      direction: { type: 'string', enum: ['expense', 'income'], description: DIRECTION_REF },
      direction_quote: { type: 'string', description: DIRECTION_QUOTE_REF },
      ...compactCardIdentity(cardIdentityFields(cardIds)),
      // Move I.16 (Etapa A): "isso era na empresa" move o lançamento de espaço.
      ...(workspaceIds && workspaceIds.length
        ? {
          workspace: {
            type: 'string',
            enum: workspaceIds,
            description: 'Id de <ESPACOS> (mesmo contrato de register_entries).',
          },
          workspace_quote: { type: 'string' },
        }
        : {}),
    },
  }
}

/** Contratos independentes por ação enviados na única chamada cognitiva. */
export function buildTurnActionTools(
  envelope?: ContextEnvelope,
  /** Move I.21: `seq` das mídias REALMENTE enviadas neste turno (vazio em texto). */
  mediaSeqs?: number[],
  /** Só a bancada passa `lean`; produção e demais chamadores ficam em `current`. */
  variant: TurnToolsVariant = 'current',
  /** Move I.73: em texto puro (sem mídia), remove campos exclusivos de mídia/fatura
   *  e cópias extras de enum fora de `register_entries` (preserva I.1 e I.31). */
  opts?: { textOnly?: boolean },
): Record<string, unknown>[] {
  const lean = variant === 'lean'
  const textOnly = opts?.textOnly === true
  // Ids reais deste turno. Sem envelope (bancada, testes), o campo segue string
  // livre — o contrato nunca inventa identidade que o contexto não entregou.
  const catalogIds = Object.keys(envelope?.catalog_ids ?? {})
  const knownNameIds = Object.keys(envelope?.known_name_by_id ?? {})
  // Ids reais de <ESPACOS> deste turno. Sem espaços (1 membership), os campos
  // de workspace não existem no schema — custo zero pra quem tem um espaço só.
  const workspaceIds = (envelope?.workspaces ?? []).map((w) => w.id)
  // Move E.2: ids reais de <CARTOES>. Sem cartão cadastrado, o schema de
  // edição não oferece o campo — a IA não pode preencher o que não existe.
  const cardIds = (envelope?.cards ?? []).map((c) => c.id)

  const commonFull = textOnly
    ? { confidence, reasoning_quote: quote }
    : { confidence, reasoning_quote: quote, source_readings: sourceReadingsSchema(false) }
  const common = textOnly
    ? { confidence, reasoning_quote: quote }
    : { confidence, reasoning_quote: quote, source_readings: sourceReadingsSchema(true) }
  const targets = { type: 'array', minItems: 1, items: { type: 'number', minimum: 1 } }

  const buildQueryProps = (compact = false) => ({
    query: { type: 'string' },
    query_topic: {
      type: 'string',
      enum: [...QUERY_TOPICS],
      description: compact
        ? 'Mesmo contrato de query_finances.query_topic.'
        : 'Tópico da consulta. Para "quanto ainda tenho livre / quanto sobra pro resto do mês / projeção do mês", use "cashflow" (mostra realizado, pendente e saldo projetado). Para resumo geral sem pedir projeção, use "month_summary".',
    },
    focus_catalog_ids: {
      type: 'array',
      minItems: 1,
      maxItems: 6,
      items: (() => {
        if (textOnly) return { type: 'string' }
        const ids = [...catalogIds, ...Object.keys(envelope?.category_ids ?? {})]
        return ids.length ? { type: 'string', enum: ids } : { type: 'string' }
      })(),
      description: compact
        ? 'IDs do catálogo pedidos na consulta (c* = categoria inteira, s* = subcategoria).'
        : 'Recortes pedidos na fala, pelos IDs do catálogo da organização — um id por assunto citado ("gasolina e almoço" = dois ids). Pergunta sobre a categoria toda usa c*; sobre um tipo dentro dela, s*. Omita quando a pergunta for panorâmica.',
    },
    reply: {
      type: 'string',
      description: compact
        ? 'Fala curta que acompanha os números (sem anunciar espera).'
        : 'Sua fala que acompanha os números: acolhe a pergunta e apresenta a leitura. Os números já seguem na mesma mensagem — nunca anuncie espera ("vou buscar", "segura um segundinho"). Em consulta pura (query_finances), NUNCA diga que registrou ou gravou lançamentos.',
    },
    query_period: {
      type: 'string',
      enum: ['day', 'month', 'range', 'all'],
      description: compact
        ? 'Recorte temporal (day/month/range/all).'
        : lean
        ? 'Recorte de tempo pedido na fala (regra ALCANCE DA CONSULTA do sistema): `day`, `month`, `range` ou `all`.'
        : 'Recorte de tempo pedido na fala: `day` (hoje), `month` (um mês), `range` (janela com início e fim, ex.: "últimos 90 dias", "de junho a agosto") ou `all` (tudo desde o começo, "desde que comecei", "histórico completo").',
    },
    query_month: { type: 'string', description: compact ? 'AAAA-MM.' : 'AAAA-MM quando o recorte for um mês citado.' },
    query_from: { type: 'string', description: compact ? 'Início AAAA-MM-DD (range).' : 'Início da janela em AAAA-MM-DD. Obrigatório quando `query_period` for `range`.' },
    query_to: { type: 'string', description: compact ? 'Fim AAAA-MM-DD.' : 'Fim da janela em AAAA-MM-DD. Omita para ir até hoje.' },
    query_detailed: { type: 'boolean', description: compact ? 'true para listar item a item.' : 'true quando a pessoa pede os lançamentos um a um, e não só o total.' },
    declared_monthly_income: {
      type: 'number',
      minimum: 0,
      description: compact
        ? 'Renda mensal declarada (só em savings_insight; exige quote).'
        : 'Só em savings_insight quando a pessoa informa quanto entra/ganha por mês ("ganho 3500", "entra 4 mil") para calibrar onde economizar, sem estar registrando uma entrada recebida hoje. Exige declared_monthly_income_quote.',
    },
    declared_monthly_income_quote: {
      type: 'string',
      description: compact
        ? 'Recorte literal da renda declarada.'
        : 'Recorte LITERAL da fala com o valor da renda mensal declarada. Obrigatório quando declared_monthly_income vier preenchido.',
    },
  })

  // Move I.43 — um pedido de agenda. A IA decide o que e quando; o código só
  // confere data válida/futura, dono e espaço.
  const buildAgendaRequests = (compact = false) => ({
    type: 'array',
    minItems: 1,
    maxItems: 5,
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['create', 'reschedule', 'cancel'] },
        kind: {
          type: 'string',
          enum: ['meeting', 'reminder'],
          description: compact
            ? 'meeting ou reminder (mesmo contrato de schedule_agenda).'
            : 'meeting = encontro com alguém ou compromisso com duração (reunião, consulta, visita). reminder = algo que a pessoa precisa lembrar de fazer ("me lembra de ligar pro banco").',
        },
        title: {
          type: 'string',
          description: compact
            ? 'Nome curto sem data/hora.'
            : 'Nome curto do compromisso, como a pessoa diria ("Reunião com Dr. Roberto", "Ligar pro banco"). Sem data nem hora no título.',
        },
        start_local: {
          type: 'string',
          description: compact
            ? 'AAAA-MM-DDTHH:MM no fuso de <AGENDA> (obrigatório em create/reschedule).'
            : 'Início em AAAA-MM-DDTHH:MM no fuso de <AGENDA>, calculado a partir de `agora`. Obrigatório em create e reschedule. Sem hora dita, NÃO invente: use ask_clarification.',
        },
        duration_minutes: { type: 'number', minimum: 5, maximum: 720, description: 'Só quando a duração foi dita.' },
        target: { type: 'number', minimum: 1, description: compact ? 'Índice em <AGENDA>.' : 'Número do compromisso em <AGENDA>. Obrigatório em reschedule e cancel.' },
        time_quote: {
          type: 'string',
          description: compact
            ? 'Recorte literal da hora dita (obrigatório em create/reschedule).'
            : 'Recorte LITERAL da fala com a HORA dita ("às 14h", "pras 16h", "às dez"). Obrigatório em create e reschedule. Sem hora para copiar, não invente: use ask_clarification.',
        },
        user_quote: { type: 'string', description: compact ? 'Recorte literal do pedido.' : 'Recorte literal da fala que pediu este compromisso.' },
      },
      required: ['op', 'kind', 'user_quote'],
    },
  })

  return [
    tool('register_entries', 'Registra operações financeiras completas. Fontes visuais são evidência: devolva operações, nunca linhas ou produtos impressos.', {
      ...commonFull,
      operations: { type: 'array', minItems: 1, items: operationSchema(catalogIds, knownNameIds, workspaceIds, cardIds, mediaSeqs, lean, textOnly) },

      ...(textOnly
        ? {}
        : {
          screen_context: {
            type: 'string',
            description: 'Só em imagem: o que o cabeçalho, a arte ou o app da tela dizem sobre QUEM cobrou (emissor, bandeira, nome do cartão). Prova de emissor — nunca use isto para ancorar valor.',
          },
          source_kind: {
            type: 'string',
            enum: ['fatura', 'compra', 'incerto'],
            description: 'O que a fonte é, quando há parcelas. "fatura" = print/PDF de fatura de cartão: várias linhas "X/Y valor" ou "Parcela X de Y" (mesmo sem cabeçalho/mês, rolagem de fatura é fatura; tela de app com título "Faturas"/"Fatura" e lista de compras datadas é fatura INTEIRA, inclusive linhas à vista e negativas sem parcela), ou a conversa/rajada já disse que são fotos da fatura. "compra" = compra ditada ou cupom ("geladeira 3000 em 10x"): o valor é o TOTAL. "incerto" = só quando não dá para saber (1–2 linhas soltas tipo "5/12 R$ 72" sem contexto): o sistema pergunta antes de gravar. Na dúvida real, "incerto"; nunca chute.',
          },
          source_kind_quote: { type: 'string', description: 'Recorte literal que prova source_kind (cabeçalho, "Parcela 2 de 12", "vencimento", "em 10x").' },
          card_invoice: {
            type: 'object',
            additionalProperties: false,
            description: lean ? 'Só quando a fonte é uma FATURA DE CARTÃO (regra FATURA DE CARTÃO do sistema: prints ou PDF com várias compras do cartão, ou lista do app com "parcela X/Y" por linha mesmo sem cabeçalho). Liga o modo fatura: cada operação é UMA cobrança desta fatura. Omita em compra ditada, cupom ou comprovante.' : 'Só quando a fonte é uma FATURA DE CARTÃO (print(s) ou PDF com várias compras do cartão, cabeçalho de fatura, ou lista do app com "parcela X/Y" por linha mesmo sem cabeçalho). Liga o modo fatura: cada operação é UMA cobrança desta fatura — amount = valor impresso na linha (a parcela deste mês, nunca parcela × total), installments/installment_current vêm do "X/Y" da linha, date = data impressa da compra. Omita em compra ditada, cupom ou comprovante.',
            properties: {
              month: { type: 'string', description: 'Mês da fatura (AAAA-MM): o impresso no cabeçalho/vencimento, ou o mês que a pessoa disse nesta conversa ("considera dezembro"); sem nenhum dos dois, o mês atual (fatura aberta).' },
              month_quote: { type: 'string', description: 'Recorte literal com o NOME ou número do mês da fatura (ex.: "Fatura de dezembro", "vence 10/12/2026", "considera dezembro"). Data de compra de uma linha ("18/11/2026", "19 NOV") NUNCA é month_quote — só cabeçalho/rótulo da fatura, vencimento/fechamento ou a fala da pessoa. Sem esse recorte, o sistema usa o mês provado na rajada ou o mês atual — não deduza o mês pela data das compras.' },
              due_date: { type: 'string', description: 'Vencimento impresso da fatura (AAAA-MM-DD), quando aparecer.' },
            },
            required: ['month'],
          },
          printed_total: {
            type: 'number',
            minimum: 0,
            description: lean ? 'Só em imagem de lista/extrato com vários gastos e TOTAL impresso no cabeçalho ou rodapé (regra TOTAL DE DOCUMENTO do sistema): esse valor total, para o sistema avisar se faltou ler algum item. Omita em cupom de compra única.' : 'Só em imagem de lista/extrato com vários gastos que exibe um TOTAL impresso no cabeçalho ou rodapé: esse valor total, para o sistema avisar se faltou ler algum item cortado/escondido. Nunca crie operação com a diferença. Omita em cupom de compra única.',
          },
          printed_total_quote: {
            type: 'string',
            description: 'Recorte LITERAL da leitura onde o total impresso aparece (ex.: "R$ 2.417,20"). Obrigatório quando printed_total vier preenchido.',
          },
        }),
      follow_up_query: {
        type: 'object',
        additionalProperties: false,
        description: 'Só quando o MESMO turno também pergunta sobre números (ex.: "anota 90 de almoço e me manda o total do mês", "recebi 2.500 e gastei 640, quanto ainda tenho livre pro resto do mês?"). Todas as entradas e saídas ditas são registradas primeiro; esta consulta responde em seguida, já contando com elas.',
        properties: buildQueryProps(true),
        required: ['query_topic'],
      },
      follow_up_schedule: {
        ...buildAgendaRequests(true),
        description: 'Só quando o MESMO turno também pede um compromisso ou lembrete com dia e hora ("paguei 150 na consulta e marquei retorno dia 20 às 14h"). O pagamento é registrado primeiro; o compromisso entra em seguida, no mesmo recibo.',
      },
    }, ['operations', 'confidence']),
    tool('edit_entries', 'Altera campos de lançamentos existentes apontados pelo contexto. Fala sem valor novo sobre a NATUREZA do que foi registrado ("não são despesas e sim entradas", "foi dinheiro que entrou", "isso é receita", "era gasto", ou citando o recibo) é ESTA ferramenta: fields.direction com direction_quote da fala — nunca por conversa. Mensagem solta com valor próprio ("Recebido 225" após despesa 225) NÃO inverte em silêncio: siga DIRECTION_CONTRACT. Só preencha card_id/card_state se <CARTOES> existir; "crédito/débito" NÃO é cartão — sem cartão na org, acolha e direcione.', {
      ...common, targets, fields: editFieldsSchema(catalogIds, workspaceIds, cardIds, textOnly),
    }, ['targets', 'fields', 'confidence']),
    tool('cancel_entries', 'Cancela lançamentos existentes apontados pelo contexto (recibo citado ou item claro em <LANCAMENTOS_RECENTES>). Sem lançamento apontado — como "não quero mais" ou "cancela" após aviso do sistema — NÃO use esta ferramenta; use redirect_to_app (delete_my_account / pause_messages).', {
      ...common, targets,
    }, ['targets', 'confidence']),
    tool('query_finances', lean ? 'Só LÊ: nunca anuncia ajuste ("vou ajustar", "para a gente ajustar"). Consulta dados financeiros reais da organização quando a fala PEDE números, análise ou economia (total, saldo, lista, relatório, "onde posso economizar?", "como cortar gastos?"). Se a pessoa aponta erro num lançamento de <LANCAMENTOS_RECENTES>, use edit_entries (ou pergunte QUAL). Fronteiras: (1) se a mesma fala também RELATA entrada ou saída nova com valor (recebi, gastei, paguei, caiu, vendi), NÃO use esta ferramenta — use register_entries com follow_up_query; (2) contestar um valor já registrado ou apontar diferença/erro no total sem trazer o dado certo ("esse valor não tá certo", "tô com uma diferença de X") NÃO é consulta — use reply_conversation para acolher e pedir o dado. Economia/cortes e renda mensal declarada: regra ECONOMIA do sistema (query_topic "savings_insight"). Se a fala citar um gasto específico ("mercado", "farmácia", "uber"), devolva `focus_catalog_ids` com o id do catálogo de cada assunto citado.' : 'Só LÊ: nunca anuncia ajuste ("vou ajustar", "para a gente ajustar"). Se a pessoa aponta erro num lançamento de <LANCAMENTOS_RECENTES>, use edit_entries (ou pergunte QUAL). Consulta dados financeiros reais da organização quando a fala PEDE números, análise ou economia (total, saldo, lista, relatório, "onde posso economizar?", "como cortar gastos?"). Fronteiras: (1) se a mesma fala também RELATA entrada ou saída nova com valor (recebi, gastei, paguei, caiu, vendi), NÃO use esta ferramenta — use register_entries com follow_up_query; (2) contestar um valor já registrado ou apontar diferença/erro no total sem trazer o dado certo ("esse valor não tá certo", "tô com uma diferença de X") NÃO é consulta — use reply_conversation para acolher e pedir o dado. Para economia/cortes — ou quando a pessoa responde quanto entra por mês após você perguntar isso — use query_topic "savings_insight" (com declared_monthly_income + quote se ela disse a renda). Se a fala citar um gasto específico ("mercado", "farmácia", "uber"), devolva `focus_catalog_ids` com o id do catálogo de cada assunto citado. Em `reply`, responda com sua voz sem NUNCA afirmar que registrou ou gravou algo (consulta não grava): os números vão em seguida.', {
      ...common,
      ...buildQueryProps(false),
    }, ['query_topic', 'confidence']),

    tool('reply_conversation', 'Responde diretamente à fala atual com pertinência, continuidade e voz Axia, sem alterar dados — inclusive quando a pessoa contesta um valor ou aponta diferença no total sem trazer o lançamento certo (acolha e peça o dado). Nunca afirme em reply que parou mensagens, cancelou assinatura/conta ou excluiu algo; essas ações só existem no app (use redirect_to_app).', {
      ...common, reply: { type: 'string', minLength: 1 },
    }, ['reply', 'confidence']),
    tool('ask_clarification', 'Faz uma única pergunta quando uma ambiguidade real impede uma ação segura. Fato financeiro dito SEM valor e sem pendente que ele sirva ("recebi o salário") = pergunte só o valor; nunca registre item com valor 0.', {
      ...common, question: { type: 'string', minLength: 1 },
    }, ['question', 'confidence']),
    tool('choose_menu_option', 'Seleciona uma opção existente no menu pendente.', {
      ...common,
      menu_choice: {
        type: 'object',
        additionalProperties: false,
        properties: { option_id: quote, quote },
        required: ['option_id', 'quote'],
      },
    }, ['menu_choice', 'confidence']),
    tool('settle_entries', 'Muda o STATUS de lançamentos já registrados, de verdade: "paguei"/"já paguei" = mark_as_paid, "recebi" = mark_as_received, "não paguei"/"não foram pagos"/"só mandei as contas"/"ainda tá pendente" = mark_as_pending. Uma entrada por lançamento de <LANCAMENTOS_RECENTES> ("nenhuma"/"todas" = cada um do envio). "Recebi o salário" sem valor com um pendente que a fala serve = baixa nele; dois candidatos iguais = ask_clarification QUAL. Única forma de mudar status — nunca responda por conversa que mudou. Se traz VALOR novo para um existente ("gastei uns 50, paguei aquilo"), é edit_entries. Corrigir gasto apontado para entrada ("isso é receita", sem valor novo) é edit_entries direction, não baixa.', {
      ...common,
      app_only_requests: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            capability: { type: 'string', enum: ['mark_as_paid', 'mark_as_received', 'mark_as_pending'] },
            target: { type: 'number', minimum: 1 },
            user_quote: quote,
            requested_value: { type: 'string', description: 'Data dita do pagamento em AAAA-MM-DD ("paguei ontem"). Omita se não dita.' },
          },
          required: ['capability', 'target', 'user_quote'],
        },
      },
    }, ['app_only_requests', 'confidence']),
    tool('schedule_agenda', 'Cria, remarca ou cancela compromissos e lembretes com dia e hora ("reunião amanhã às 14h", "me lembra de ligar pro contador sexta às 10h", "muda a reunião do Roberto pras 16h", "desmarca a consulta"). Única forma de mexer na agenda — nunca diga por conversa que agendou. Sem dinheiro na fala, é esta ferramenta, não register_entries. Em `reply`, uma frase curta e acolhedora; o fato (dia, hora, Google) é escrito pelo sistema logo depois.', {
      ...common,
      reply: { type: 'string' },
      agenda_requests: buildAgendaRequests(false),
    }, ['agenda_requests', 'confidence']),
    tool('redirect_to_app', 'Acolhe um pedido compreendido que deve ser concluído no app (mudar vencimento, importar fatura, criar sonho/orçamento, meio de pagamento, excluir conta ou pausar mensagens). Use delete_my_account quando a pessoa não quiser mais usar a Axia ou pedir para excluir a conta; pause_messages quando se incomodar com as mensagens (a pausa do app mantém cobrança e avisos importantes); na dúvida entre sair da conta ou só pausar mensagens, inclua AMBAS em app_only_requests e responda na voz Axia em reply sem cancelar nenhum lançamento.', {
      ...common,
      reply: { type: 'string', description: 'Sua resposta acolhedora na voz Axia (para delete_my_account e/ou pause_messages; o sistema anexa os links exatos logo abaixo).' },
      app_only_requests: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            capability: { type: 'string', enum: [...TURN_APP_ONLY_CAPABILITIES] },
            target: { type: 'number', minimum: 1 },
            user_quote: quote,
            requested_value: { type: 'string' },
          },
          required: ['capability', 'user_quote'],
        },
      },
    }, ['app_only_requests', 'confidence']),
    // Move I.39 + I.50: desfazer só existe quando há alteração reversível na
    // memória do turno e fica no FIM da lista para não deslocar o prefixo das
    // demais ferramentas entre turnos consecutivos do mesmo usuário.
    // Move I.67 (17/12/2026, trace 85b849f1): com `source_readings`, esta 11ª
    // ferramenta fazia o provedor recusar o pedido INTEIRO (400) em qualquer
    // mensagem enviada logo depois de uma alteração. Desfazer usa só alvos e
    // memória do turno; a fala fica em `reasoning_quote`.
    ...(!envelope || findUndoCandidate(envelope.turn_memory ?? []) ? [tool('undo_change', 'Desfaz a última alteração registrada na memória do turno.', {
      confidence, reasoning_quote: quote, targets: { type: 'array', items: { type: 'number', minimum: 1 } },
    }, ['confidence'])] : []),
  ]
}

/**
 * Ferramentas permitidas com acesso pausado ou no plano Gratuito (Move I.52):
 * somente conversa ou redirect restrito a exclusão de conta e pausa de mensagens.
 * Nenhuma ferramenta de escrita, baixa (`mark_as_*`) ou consulta financeira existe aqui.
 */
export function buildBlockedAccessTools(envelope?: ContextEnvelope, mediaSeqs: number[] = []) {
  const full: any[] = buildTurnActionTools(envelope, mediaSeqs)
  const replyTool = full.find((entry: any) => entry.function?.name === 'reply_conversation')
  const restrictedRedirect = tool(
    'redirect_to_app',
    'Use APENAS quando a pessoa pedir para excluir a conta (delete_my_account), parar/pausar as mensagens da Axia (pause_messages), ou expressar que não quer mais usar/receber (na dúvida, inclua ambas). Escreva em reply uma resposta acolhedora na voz Axia; o sistema anexa os links exatos. Para qualquer outro assunto, use reply_conversation.',
    {
      confidence,
      reasoning_quote: quote,
      reply: { type: 'string', description: 'Sua resposta acolhedora na voz Axia; o sistema anexa os links exatos logo abaixo.' },
      app_only_requests: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            capability: { type: 'string', enum: [...ACCOUNT_EXIT_CAPABILITIES] },
            user_quote: quote,
          },
          required: ['capability', 'user_quote'],
        },
      },
    },
    ['app_only_requests', 'confidence'],
  )
  return [replyTool, restrictedRedirect].filter(Boolean)
}