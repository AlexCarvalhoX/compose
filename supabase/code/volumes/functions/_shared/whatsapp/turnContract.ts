/**
 * turnContract — a ÚNICA declaração do contrato de saída do turno.
 *
 * Incidente 05/08/2026 (trace c73d19ee): a imagem do Sicoob foi lida
 * perfeitamente (R$ 509,92, card_quote "Sicoob", confidence 0.99) e o turno
 * terminou em "não gravei nada" porque o modelo escreveu `"action": "register"`.
 *
 * A causa não foi o modelo: o vocabulário do contrato existia SÓ dentro do
 * JSON-schema da tool `resolve_turn`. Quando o provedor derruba a function
 * call (MALFORMED_FUNCTION_CALL, frequente em imagem), o retry vai em JSON
 * puro SEM tools — o schema some inteiro e o modelo precisa adivinhar o
 * formato. O mesmo buraco existia na continuação por `seq` do áudio longo.
 *
 * NLP-first não é ausência de contrato: é o modelo interpretando o mundo com
 * o contrato SEMPRE na mão. Por isso este módulo é a fonte única de:
 *   1. o enum do schema da tool (`prompts/turn-prompt.ts`);
 *   2. o bloco <CONTRATO_DE_RESPOSTA> renderizado DENTRO do prompt — vai em
 *      toda chamada (tool, JSON, truncamento, continuação, segmento de áudio);
 *   3. a validação em `pipeline/turnResolver.ts`.
 *
 * PROIBIDO declarar lista de action/content_kind fora daqui (guard de CI).
 */

export const TURN_ACTIONS = [
  'registrar',
  'cancelar',
  'editar',
  'desfazer',
  'consultar',
  'conversar',
  'perguntar',
  'menu',
] as const

export type TurnContractAction = typeof TURN_ACTIONS[number]

export const TURN_CONTENT_KINDS = [
  'transactions',
  'purchase_document',
  'statement',
  'non_financial',
] as const

export type TurnContractContentKind = typeof TURN_CONTENT_KINDS[number]

export const TURN_APP_ONLY_CAPABILITIES = [
  'change_due_or_payment_date',
  'mark_as_paid',
  'mark_as_received',
  // "não paguei / volta pra pendente": desfaz a baixa. mark_as_paid,
  // mark_as_received e mark_as_pending são EXECUTADOS (Move I.36,
  // pipeline/settleEntry.ts); continuam neste canal porque a direção e a
  // citação literal já são conferidas aqui.
  'mark_as_pending',
  // O usuário só está CONFIRMANDO que pagou/recebeu (não pediu baixa). A Axia
  // informa o status real conforme a configuração da org — e só direciona
  // quando esse status não bate com o que ele disse.
  'status_ack',
  // Meio de pagamento / conta bancária não existem no produto: a Axia acolhe
  // o que foi dito e direciona, nunca inventa campo pra guardar isso.
  'payment_method_not_tracked',
  // Fatura de cartão inteira (PDF/imagem com múltiplas movimentações) não vira
  // lançamentos avulsos no WhatsApp — o importador de faturas do app revisa
  // linha a linha antes de salvar. A IA direciona em vez de inventar dezenas
  // de itens.
  'import_card_invoice',
  // Sonho/meta e orçamento nascem no app (wizard com data, valor e simulação).
  // Sem contrato, a IA improvisava link genérico ou prometia criar por aqui.
  'create_goal',
  'create_budget',
  // Pedido de saída da Axia / exclusão da conta (Move I.52): resolvido no app,
  // nunca executado por WhatsApp (IA nunca muta dado sensível).
  'delete_my_account',
  // Incômodo com mensagens proativas da Axia (Move I.52): direciona para a
  // pausa em Configurações › Mensagens da Axia (mantém cobrança e avisos críticos).
  'pause_messages',
] as const

/**
 * Subconjunto de capacidades de saída/pausa permitidas mesmo com acesso pausado
 * ou plano Gratuito (Move I.52). Nunca executam mutação financeira.
 */
export const ACCOUNT_EXIT_CAPABILITIES = [
  'delete_my_account',
  'pause_messages',
] as const

export type AccountExitCapability = typeof ACCOUNT_EXIT_CAPABILITIES[number]

export function isAccountExitCapability(v: unknown): v is AccountExitCapability {
  return typeof v === 'string' && (ACCOUNT_EXIT_CAPABILITIES as readonly string[]).includes(v)
}


export type TurnAppOnlyCapability = typeof TURN_APP_ONLY_CAPABILITIES[number]

/**
 * Estado da L2 declarado PELO MODELO — categorizar é tão sensível quanto editar,
 * então o sistema para de adivinhar o que "Geral" significa.
 *
 *  - `catalogo`: reconheceu uma L2 do catálogo e tem prova.
 *  - `generica_por_ausencia`: olhou o L1 inteiro e nenhuma L2 serve — Geral é decisão.
 *  - `incerta`: hesitou entre candidatas — o sistema resgata por embeddings.
 *
 * Ausência de estado NUNCA derruba turno: vale `incerta`.
 */
export const TURN_SUBCATEGORY_STATES = [
  'catalogo',
  'generica_por_ausencia',
  'incerta',
] as const

export type TurnSubcategoryState = typeof TURN_SUBCATEGORY_STATES[number]

/**
 * CITAÇÃO DE VALOR — definição ÚNICA, usada sem variação em três lugares:
 *   1. schema da tool (`prompts/turn-action-tools.ts`);
 *   2. instrução do prompt (`prompts/turn-prompt.ts`);
 *   3. verificação de fato (`pipeline/turnResolver.ts::isAmountAnchored`).
 *
 * 20/08/2026, trace do áudio "doze reais café da manhã": o prompt pedia a fala,
 * o contrato aceitava qualquer texto e o código exigia DÍGITOS na leitura. A IA
 * acertou, mandou `amount: 12` com `amount_quote: "12,00"` e o item foi
 * descartado depois da decisão (`dropped_not_anchored: 1`). Não havia erro de
 * escuta: havia três definições concorrentes da mesma coisa.
 *
 * PROIBIDO escrever outra definição de citação de valor em qualquer arquivo
 * (guard `tests/deno/process-whatsapp/amount-quote-single-definition.test.ts`).
 */
export const AMOUNT_QUOTE_CONTRACT =
  'amount_quote é o recorte LITERAL da fonte de onde o valor saiu, copiado na forma exata em que apareceu ' +
  '("doze reais", "55 reais", "113 com 22", "R$ 172,03"). Valor por extenso e valor em dígitos valem igual: ' +
  'o que importa é ser o trecho real da fala ou da leitura. O número interpretado vive só em amount ' +
  '(total) e installment_amount (parcela) — nunca normalize a citação para "12,00". Uma citação, um valor: ' +
  'sem esse trecho literal, não registre o valor.'


/**
 * CITAÇÃO DE ESPAÇO — definição ÚNICA (Move I.16, Etapa A), usada sem
 * variação em três lugares:
 *   1. schema da tool (`prompts/turn-action-tools.ts`);
 *   2. instrução do prompt (`prompts/turn-prompt.ts`);
 *   3. verificação de fato (`pipeline/turnResolver.ts::isWorkspaceQuoteAnchored`).
 *
 * Usuário com 2+ espaços (pessoal + empresa) escolhe o destino pela FALA, e a
 * escolha precisa ser auditável como a do valor. Fala sem sinal de espaço não
 * leva `workspace_id`: o destino padrão resolve, sem pergunta.
 *
 * PROIBIDO escrever outra definição de citação de espaço em qualquer arquivo
 * (guard `tests/deno/process-whatsapp/workspace-contract.test.ts`).
 */
/**
 * DIREÇÃO DO LANÇAMENTO — definição ÚNICA (Move I.24, Etapa A), usada sem
 * variação no schema da tool, no prompt e na sonda
 * `pipeline/turnResolver.ts::isIncomeDirectionAnchored`.
 *
 * Incidente 04/10/2026 (traces 6ad99c04, 36ddcd10): "1.031,00 Erli" e
 * "1.000,00 Sergio Ovo" viraram receita sem nenhuma menção de entrada.
 * Quem entende a menção é o modelo; o código só confere a citação literal.
 * PROIBIDO lista de palavras de receita em código ou SQL (Regra 8).
 * Guard `tests/deno/whatsapp/direction-contract-single-source.test.ts`.
 */
export const DIRECTION_CONTRACT =
  'direction padrão é expense. income só quando a fonte MENCIONA entrada de dinheiro para a pessoa, ' +
  'ou quando um lote de entradas foi anunciado e confirmado em <CONVERSA_RECENTE>; ' +
  'nesse caso direction_quote é OBRIGATÓRIO: o recorte LITERAL da fala (atual ou do anúncio de lote) que menciona a entrada. ' +
  'O recorte precisa, sozinho, indicar dinheiro que ENTRA para a pessoa: um verbo de entrada ou o próprio nome de uma entrada dito por ela ("13º", "salário", "pró-labore"). Copie só o que foi dito, nunca acrescente verbo ausente da fala; palavra presente na fala que não indica entrada não prova. ' +
  'Pagar a outra pessoa algo com nome de entrada ("paguei o 13º do funcionário") é expense. ' +
  'Valor com nome de pessoa, lugar ou objeto, sem menção de entrada, é SEMPRE expense — registre expense direto, nunca use ask_clarification para perguntar se entrou ou saiu. ' +
  'Esta regra decide só a direção de um lançamento novo; ela não decide se a mensagem é um lançamento novo. ' +
  'Quando a mensagem traz o mesmo valor de um item de <LANCAMENTOS_RECENTES> gravado há poucos instantes (sem <LANCAMENTO_APONTADO>) e fica ambíguo se é lançamento novo (entrada ou saída) ou complemento/troca de direção daquele item, escolha ask_clarification com UMA pergunta curta; se o item é mais antigo ou traz obs de comprovante na direção oposta ("Pix enviado"), mensagem com valor próprio é lançamento novo.'


export const WORKSPACE_QUOTE_CONTRACT =
  'workspace_id é o id copiado de <ESPACOS> para o espaço de destino DESTE lançamento. ' +
  'Só existe quando a fala nomeia explicitamente o espaço ("na empresa", "do escritório", o nome da organização) ' +
  'e OBRIGA workspace_quote: o recorte LITERAL da fala que nomeia o espaço, copiado sem alteração. ' +
  'Palavra que compõe o nome de um cartão citado em <CARTOES> pertence a card_quote, não a workspace_quote (deixe workspace_id vazio para seguir o espaço dono do cartão). ' +
  'Só há conflito para ask_clarification quando a fala nomeia separadamente um espaço diferente do espaço dono do cartão citado. ' +
  'Fala sem sinal de espaço não leva workspace_id — o destino padrão resolve. ' +
  'Categoria ou valor NUNCA deduzem espaço.'


/**
 * CLASSIFICAÇÃO SEGUE O OBJETO — definição ÚNICA (Move I.19), usada sem
 * variação em três lugares:
 *   1. instrução do prompt (`prompts/turn-prompt.ts`);
 *   2. schema da tool (`prompts/turn-action-tools.ts`);
 *   3. contrato em texto (`renderResponseContract`, caminho legado).
 *
 * 26/08/2026, trace `f5e195dd` ("gastei três reais em uma água na academia"):
 * título e observação certos, mas a categoria seguiu o LUGAR (`saude`) em vez
 * do OBJETO (`alimentacao`). No caminho V3 o modelo só conhece os campos de
 * classificação pelo schema — e o schema não dizia o que eles significam.
 *
 * PROIBIDO escrever outra definição do eixo de classificação em qualquer
 * arquivo.
 */
export const CLASSIFICATION_AXIS_CONTRACT =
  'A classificação descreve o OBJETO do lançamento, nunca o lugar nem a ocasião: "água na academia" é Alimentação, não Saúde.'

export const SUBCATEGORY_STATE_CONTRACT =
  '"catalogo": você reconheceu uma L2 do catálogo daquele L1 com prova — "subcategory_quote" traz o recorte LITERAL da fonte que nomeia o objeto (a palavra "água", não o lugar "academia"). ' +
  '"generica_por_ausencia": você leu TODAS as L2 daquele L1 e nenhuma serve — só aí "Geral"/"Outros" é resposta certa, e preencha "subcategory_suggestion". ' +
  '"incerta": você hesitou entre duas ou mais candidatas, inclusive de L1s diferentes (Alimentação × Saúde) — mande a mais próxima e OBRIGATORIAMENTE "classification_dispute" com os ids de <CATALOGO_CATEGORIAS> que você comparou. O recibo sai marcado como estimada e convida a conferir. Nunca finja certeza.'


const SUBCATEGORY_STATE_EQUIVALENTS: Record<string, TurnSubcategoryState> = {
  catalogo: 'catalogo',
  catalog: 'catalogo',
  exact: 'catalogo',
  exato: 'catalogo',
  match: 'catalogo',
  generica_por_ausencia: 'generica_por_ausencia',
  generica: 'generica_por_ausencia',
  generic: 'generica_por_ausencia',
  none_fits: 'generica_por_ausencia',
  no_match: 'generica_por_ausencia',
  ausencia: 'generica_por_ausencia',
  incerta: 'incerta',
  incerto: 'incerta',
  uncertain: 'incerta',
  unsure: 'incerta',
  duvida: 'incerta',
}

export function normalizeSubcategoryState(raw: unknown): TurnSubcategoryState {
  const key = normKey(raw)
  if (!key) return 'incerta'
  if ((TURN_SUBCATEGORY_STATES as readonly string[]).includes(key)) return key as TurnSubcategoryState
  return SUBCATEGORY_STATE_EQUIVALENTS[key] ?? 'incerta'
}


/**
 * Equivalências aceitas na RECONCILIAÇÃO — rede de segurança, não contrato.
 *
 * O contrato correto é o bloco renderizado no prompt. Isto existe só para que
 * uma divergência de vocabulário no campo de PROTOCOLO nunca apague dinheiro
 * do usuário. Toda vez que atua, emite `[contract_drift]` — se a métrica
 * subir, o problema é a comunicação do contrato, não o modelo.
 */
const ACTION_EQUIVALENTS: Record<string, TurnContractAction> = {
  register: 'registrar',
  registrar: 'registrar',
  record: 'registrar',
  save: 'registrar',
  create: 'registrar',
  add: 'registrar',
  lancar: 'registrar',
  'lançar': 'registrar',
  lancamento: 'registrar',
  'lançamento': 'registrar',
  cancel: 'cancelar',
  cancelar: 'cancelar',
  delete: 'cancelar',
  remove: 'cancelar',
  excluir: 'cancelar',
  apagar: 'cancelar',
  edit: 'editar',
  editar: 'editar',
  update: 'editar',
  atualizar: 'editar',
  alterar: 'editar',
  modify: 'editar',
  undo: 'desfazer',
  desfazer: 'desfazer',
  revert: 'desfazer',
  reverter: 'desfazer',
  query: 'consultar',
  consultar: 'consultar',
  consulta: 'consultar',
  search: 'consultar',
  chat: 'conversar',
  conversar: 'conversar',
  talk: 'conversar',
  reply: 'conversar',
  responder: 'conversar',
  ask: 'perguntar',
  perguntar: 'perguntar',
  question: 'perguntar',
  clarify: 'perguntar',
  clarification: 'perguntar',
  menu: 'menu',
  menu_choice: 'menu',
  choice: 'menu',
  escolha: 'menu',
}

const CONTENT_KIND_EQUIVALENTS: Record<string, TurnContractContentKind> = {
  transactions: 'transactions',
  transaction: 'transactions',
  lancamentos: 'transactions',
  'lançamentos': 'transactions',
  purchase_document: 'purchase_document',
  purchase: 'purchase_document',
  receipt: 'purchase_document',
  cupom: 'purchase_document',
  nota: 'purchase_document',
  nfce: 'purchase_document',
  statement: 'statement',
  extrato: 'statement',
  fatura: 'statement',
  non_financial: 'non_financial',
  nonfinancial: 'non_financial',
  none: 'non_financial',
  nenhum: 'non_financial',
  other: 'non_financial',
}

function normKey(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
}

export interface ContractDrift {
  field: 'action' | 'content_kind'
  received: string
  resolved: string
}

/**
 * Reconcilia o campo de protocolo contra o contrato canônico.
 * Devolve `null` quando nada reconhecível chegou — aí sim é rejeição legítima.
 */
export function normalizeContractAction(
  raw: unknown,
): { value: TurnContractAction | null; drift: ContractDrift | null } {
  const received = String(raw ?? '').trim()
  const key = normKey(received)
  if (!key) return { value: null, drift: null }
  if ((TURN_ACTIONS as readonly string[]).includes(key)) {
    return { value: key as TurnContractAction, drift: null }
  }
  const resolved = ACTION_EQUIVALENTS[key]
  if (!resolved) return { value: null, drift: null }
  return { value: resolved, drift: { field: 'action', received, resolved } }
}

export function normalizeContractContentKind(
  raw: unknown,
): { value: TurnContractContentKind | null; drift: ContractDrift | null } {
  const received = String(raw ?? '').trim()
  const key = normKey(received)
  if (!key) return { value: null, drift: null }
  if ((TURN_CONTENT_KINDS as readonly string[]).includes(key)) {
    return { value: key as TurnContractContentKind, drift: null }
  }
  const resolved = CONTENT_KIND_EQUIVALENTS[key]
  if (!resolved) return { value: null, drift: null }
  return { value: resolved, drift: { field: 'content_kind', received, resolved } }
}

export function reportContractDrift(drift: ContractDrift | null, trace_id?: string | null): void {
  if (!drift) return
  console.warn('[contract_drift]', JSON.stringify({ trace_id: trace_id ?? null, ...drift }))
}

/**
 * O contrato em texto — vai DENTRO do prompt, em toda chamada.
 *
 * Não substitui o schema da tool: é o mesmo contrato dito de novo, para que
 * perder a tool custe só a validação do provedor, nunca o conhecimento do
 * formato. Texto, imagem e áudio veem exatamente esta instrução.
 */
export function renderResponseContract(): string {
  return [
    '<CONTRATO_DE_RESPOSTA>',
    'Sua resposta é SEMPRE um único objeto JSON com os argumentos de resolve_turn — mesmo quando você não recebeu a definição da função.',
    'Nunca escreva texto fora do JSON e nunca use cercas de código.',
    '',
    'Campos obrigatórios no nível raiz: "action", "content_kind", "confidence".',
    '',
    `"action" só pode ser um destes valores, exatamente assim, em português: ${TURN_ACTIONS.map((a) => `"${a}"`).join(', ')}.`,
    'É PROIBIDO traduzir, abreviar ou inventar outro valor de "action" ("register", "save", "update" são inválidos).',
    '',
    `"content_kind" só pode ser: ${TURN_CONTENT_KINDS.map((k) => `"${k}"`).join(', ')}.`,
    '',
    'Regras de preenchimento por ação:',
    '- "registrar": "items" com todo lançamento lido, cada um com "amount_quote" (trecho literal). "document" é obrigatório com "kind" + "payments_rationale" explicando por que o turno gera N operações. Cupom/nota/boleto = 1 item pelo total; extrato = 1 item por movimentação; fatura de cartão (prints/PDF) = 1 item por linha impressa com "card_invoice" preenchido (modo fatura: valor da linha, parcela X/Y, mês da fatura).',
    '- "cancelar": "targets" com os índices de <LANCAMENTOS_RECENTES>.',
    '- "editar": "targets" e pelo menos UMA mudança executável em "fields". Classificação usa SOMENTE "subcategory_id" + "catalog_label" da mesma linha de <CATALOGO_CATEGORIAS>; nunca category/subcategory em texto livre. Frases "como gastos para X", "coloca em X" ou "muda a categoria" já declaram classificação: é proibido usar edit_term ou fields vazio. OMITA "items", "purchase" e campos de consulta: não reconstrua o lançamento atual. Para baixa (pago/recebido/pendente) e data, use "app_only_requests" sem fingir mutação vazia. Fala sobre a NATUREZA do que acabou de ser registrado ("não são despesas e sim entradas", "foi dinheiro que entrou", "isso é receita") corrige os lançamentos existentes: "editar" com fields.direction em cada target do envio — nunca "conversar" prometendo o futuro.',
    '- "desfazer": nenhuma lista; reverte a última alteração de <MEMORIA_DO_TURNO>.',
    '- "consultar": "query_topic" obrigatório. Só para consulta pura — se a mesma fala também relata entrada ou saída nova com valor, use "registrar" com "follow_up_query". Nunca afirme em "reply" que registrou ou gravou algo.',
    '- "conversar": "reply" com a resposta FINAL ao usuário, nunca vazia, e "content_kind": "non_financial". É a ação de qualquer fala humana que não mexe em dado financeiro — cumprimento, agradecimento, despedida, elogio, crítica, insulto, provocação, cantada, piada, desabafo, pergunta sobre você, pergunta sobre o mundo, ou combinações que ninguém previu. Você interpreta a fala; não existe lista de gatilhos. "reply" tem que responder a ESTA fala e ao que foi dito imediatamente antes: saudação genérica que serviria para qualquer mensagem ("Olá! Como posso te ajudar hoje?") viola o contrato. Fechamento social não reabre atendimento, não oferece cardápio e não força CTA financeiro. Pergunta real recebe resposta real; provocação recebe humor; agressão recebe limite elegante; desabafo recebe acolhimento sem diagnóstico; o que você não sabe você admite com graça. Nunca invente número, saldo ou lançamento.',
    '- "perguntar": "question" com UMA pergunta consolidada.',
    '- "menu": "menu_choice" com "option_id" existente em <MENU_PENDENTE> e a citação literal.',
    `- "app_only_requests": lista do que você entendeu mas deve direcionar ao app. "capability" só pode ser: ${TURN_APP_ONLY_CAPABILITIES.map((c) => `"${c}"`).join(', ')}. Inclua o mesmo "target" de <LANCAMENTOS_RECENTES> e uma "user_quote" literal. Exceções que dispensam "target": "import_card_invoice", "create_goal", "create_budget", "delete_my_account" e "pause_messages".`,
    '- Baixa É FEITA aqui: "mark_as_paid" (pessoa disse que pagou), "mark_as_received" (recebeu), "mark_as_pending" (disse que NÃO pagou/recebeu, ou que ainda está a pagar). A direção vem do que a pessoa disse; negação ("não paguei", "não foram pagos", "ainda não", "só mandei as contas") é SEMPRE "mark_as_pending", mesmo que pareça já pendente — o sistema confere. "editar" com fields vazio e sem app_only_requests é inválido; "conversar" NUNCA afirma que deixou, gravou ou mudou status. Data dita ("paguei ontem") vai em "requested_value" como AAAA-MM-DD. Uma entrada por lançamento citado. Mudar vencimento continua "change_due_or_payment_date".',
    '',
    `Todo item de "registrar" leva "subcategory_state", que só pode ser: ${TURN_SUBCATEGORY_STATES.map((s) => `"${s}"`).join(', ')}.`,
    `- ${CLASSIFICATION_AXIS_CONTRACT}`,
    `- ${SUBCATEGORY_STATE_CONTRACT}`,
    'Quando a L2 escolhida existir no <CATALOGO_CATEGORIAS>, devolva "subcategory_id" com o id da opção e "catalog_label" copiado da MESMA linha. O par vale em items e em fields de edição. O id é a identidade da opção: com ele sua escolha entra exatamente como está no catálogo, sem depender da grafia.',
    '',
    'Em áudio e imagem, "reading" é obrigatório: a leitura fiel e completa da mensagem. É dele que saem as citações.',

    '</CONTRATO_DE_RESPOSTA>',
  ].join('\n')
}
