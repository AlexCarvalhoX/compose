/**
 * Fix 56.31 — Execute Failed Recovery & Contextual Message
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Problema:
 *   Quando `executeIntent` falha (kind=error ou ok=false), o pipeline
 *   respondia "Tive um tropeço ao processar isso 😅 Pode mandar de novo do
 *   seu jeito?" — induzindo o usuário a reenviar a MESMA frase que acabou
 *   de quebrar (loop infinito de falha).
 *
 * Solução em 2 camadas:
 *
 *   1. `renderExecuteFailedContextual(args)` — substitui o texto genérico
 *      por uma mensagem que:
 *      • Mostra o que ela leu (eco do raw_text).
 *      • Dá 2 caminhos concretos baseados no contexto (active batch ou não).
 *      • Escalona se já houve tropeço recente no mesmo telefone (5min).
 *
 *   2. (no V3) `stageExecuteFailedRecovery` faz retry interno determinístico
 *      antes de chegar à mensagem — vive em `pipeline-v3.ts` porque precisa
 *      de `renderFinancialReceipt`.
 *
 * Telemetria emitida pelos callers:
 *   - [execute_failed_user_facing]  — mensagem chegou ao usuário (variante X)
 *   - [execute_failed_escalated]    — segundo tropeço em <5min, escalou
 *
 * Kill-switch: AXIA_EXECUTE_FAILED_CTX=0 → cai pro renderError('execute_failed')
 * legado (retro-compatível, sem mudança de comportamento).
 */

// ─── Anti-repetição: telefone → timestamp do último tropeço ────────────────
// Mapa em memória (per-isolate). Suficiente porque:
//   • Edge functions ficam vivas alguns minutos.
//   • Janela de escalonamento é 5 min — alinhada com TTL natural do isolate.
//   • Não precisa de durabilidade: se isolate reciclar, no pior caso o usuário
//     vê a variante "primeira vez" em vez da escalada (degradação aceitável).
const LAST_TROPECO = new Map<string, number>()
const ESCALATION_WINDOW_MS = 5 * 60 * 1000

export interface ExecuteFailedContextualArgs {
  phone: string
  raw_text?: string | null
  /** True se havia batch ativo (PRO LAR aberto, etc) — muda os caminhos sugeridos. */
  has_active_batch?: boolean
  /** True se havia last_entry ativo dentro de 2h. */
  has_last_entry?: boolean
  /** Fix 56.35 — snapshot do último lançamento (descrição + valor) pra microergunta cirúrgica. */
  last_entry_snapshot?: Record<string, any> | null
  /** Sub-cenário pra telemetria. */
  variant?: 'expense_route' | 'edit_route' | 'resolve_clarification' | 'unhandled' | 'generic' | 'persist_error'
}

/**
 * Substitui o texto genérico de tropeço por algo condutor (sem loop).
 *
 * Regras:
 *   • SEMPRE ecoa o que o usuário escreveu entre aspas (até 60 chars).
 *   • Quando há batch ativo: sugere "despesa nova" vs "editar item N".
 *   • Quando não há contexto: sugere o formato canônico `<descrição> <valor>`.
 *   • Segundo tropeço em 5min: escala — "tô travando nessa frase, divide em
 *     mensagens menores" (variante diferente, nunca repete o mesmo texto).
 */
export function renderExecuteFailedContextual(args: ExecuteFailedContextualArgs): string {
  // Higienização de flags: resposta contextual de falha é comportamento fixo.
  const killswitchOff = false

  // Sanitiza eco
  const rawEcho = (args.raw_text ?? '').replace(/^\[(audio|image)\]\s*/i, '').trim()
  const echo = rawEcho.length > 60 ? rawEcho.slice(0, 57) + '…' : rawEcho

  // Detecta escalonamento ANTES de qualquer return
  const now = Date.now()
  const lastTs = LAST_TROPECO.get(args.phone) ?? 0
  const isEscalation = lastTs > 0 && (now - lastTs) < ESCALATION_WINDOW_MS
  LAST_TROPECO.set(args.phone, now)

  // ── Falha de PERSISTÊNCIA: a IA entendeu, o banco recusou ───────────────
  // Nunca pede reformulação (a mesma frase falharia de novo) e assume o erro
  // como sendo do lado da Axia.
  if (args.variant === 'persist_error') {
    const lines = ['Entendi certinho o que você mandou 👇']
    if (echo) lines.push('', `_"${echo}"_`)
    lines.push(
      '',
      '…mas *não consegui salvar* agora — travou do meu lado, não é nada que você escreveu errado.',
      '',
      'Já registrei o problema aqui. Pode tentar de novo em alguns minutos, ou lançar direto em *app-axia.com.br/transacoes*.',
    )
    return lines.join('\n')
  }

  if (killswitchOff) {
    // Fallback retro-compatível (mesmo texto do renderError legado)
    return 'Tive um tropeço ao processar isso 😅\n\n_Pode mandar de novo do seu jeito? Pode ser texto, áudio ou foto — eu sigo daqui._'
  }


  // ── Escalada: segundo tropeço seguido ──────────────────────────────────
  if (isEscalation) {
    console.info('[execute_failed_escalated]', JSON.stringify({
      phone: args.phone,
      variant: args.variant ?? 'generic',
      gap_ms: now - lastTs,
    }))
    const lines = [
      'Tô travando especificamente nessa frase 🤔',
    ]
    if (echo) lines.push('', `Você mandou: _"${echo}"_`)
    lines.push(
      '',
      'Pode dividir em duas mensagens curtinhas? Por exemplo:',
      '• 1ª mensagem: o valor e a descrição (ex.: `mercado 21,48`)',
      '• 2ª mensagem: ajustes ou edições, se precisar',
      '',
      '_Se preferir, manda áudio ou foto do comprovante — funciona igual._',
    )
    return lines.join('\n')
  }

  // ── Primeira ocorrência: copy clara, copiável, sem adivinhação ─────────
  // Princípios (plano v2):
  //   • Abertura humana ("Recebi só X 👀") em vez de "fiquei na dúvida".
  //   • Bloco visual separado (━━━) por caminho.
  //   • Exemplo em backtick (vira monoespaçado no WhatsApp → parece comando).
  //   • Lista de campos editáveis com prefixo `campo:` — formato que a IA já
  //     entende via field-catalog (Fix 56.4).
  //   • Sem 1️⃣/2️⃣ obrigando responder número — o usuário manda direto no
  //     formato que ele preferir.
  //   • Fix 62 (27/06/2026): exemplos SEMPRE neutros. NUNCA espelhar o texto
  //     do usuário em `Exemplo:` (gera frases tipo `alterar para alimentação
  //     89,90`, que confunde). Quando o echo claramente é um VERBO DE EDIÇÃO,
  //     suprime o bloco "Pra registrar um gasto novo" — só atrapalha.
  const lines: string[] = []
  const sep = '━━━━━━━━━━━━━━━━━━━━'
  const echoToken = echo || 'isso'

  // Detecção determinística: echo começa com verbo de edição?
  const EDIT_VERBS = /^(alter[aá]r?|mud[aá]r?|troc[aá]r?|corrig[ie]r?|p[oõ]e|coloca|põe)\b/i
  const echoLooksLikeEditVerb = EDIT_VERBS.test(echoToken.trim())

  // Fix 63 — NUNCA afirmar "faltou o valor" quando o texto do usuário TEM
  // dígito. Caso real: "Dízimo $300" recebia "faltou o valor pra eu registrar"
  // com o valor escrito na frente. Mentir sobre o input é o pior tipo de erro:
  // o usuário conclui que o sistema não lê o que ele escreve.
  const echoHasDigit = /\d/.test(echoToken)

  const snap = args.last_entry_snapshot ?? null
  const lastDesc = snap ? String(snap.descricao ?? snap.description ?? '').trim() : ''
  const lastAmt = snap ? Number(snap.valor ?? snap.amount ?? NaN) : NaN
  const hasLastSummary = !!(lastDesc && Number.isFinite(lastAmt) && lastAmt > 0)

  // Telemetria pra auditar qual variante saiu (Fix 62)
  console.info('[clarification_template_variant]', JSON.stringify({
    phone: args.phone,
    echo_preview: echoToken.slice(0, 40),
    looks_like_edit_verb: echoLooksLikeEditVerb,
    has_active_batch: !!args.has_active_batch,
    has_last_entry: !!args.has_last_entry,
    has_last_summary: hasLastSummary,
    echo_has_digit: echoHasDigit,
  }))

  if (args.has_active_batch) {
    // Lote aberto — caminho preservado (Fix 56.35 já desacopla last_entry).
    lines.push(
      echo
        ? `Recebi só *${echo}* 👀 e tem um *lote aberto* aqui na conversa.`
        : 'Tem um *lote aberto* aqui na conversa e essa mensagem ficou ambígua 👀',
      '',
      'Me diz qual dos dois:',
      '',
      '• *Se for despesa nova:* manda `descrição valor` (ex.: `mercado 21,48`)',
      '• *Se for editar um item do lote:* diz qual item e o que muda (ex.: `item 2: 21,48`)',
    )
  } else if (args.has_last_entry && echoLooksLikeEditVerb) {
    // Fix 62: echo é verbo de edição + tem last_entry → caminho de CORREÇÃO
    // apenas, sem confundir com "registrar gasto novo".
    const fmtAmt = hasLastSummary ? ` (_${lastDesc} • R$ ${lastAmt.toFixed(2).replace('.', ',')}_)` : ''
    lines.push(
      `Entendi que você quer *corrigir o último lançamento*${fmtAmt} 👀`,
      '',
      'Só me diz qual campo e o novo valor — pode copiar e adaptar:',
      '',
      sep,
      '• `categoria: alimentação`',
      '• `subcategoria: lanche`',
      '• `valor: 50`',
      '• `cartão: nubank`',
      '• `vence: 25`',
      '• `descrição: almoço de domingo`',
      sep,
      '',
      'Ou manda em uma frase só, tipo: _muda categoria pra alimentação e cartão pro nubank_ 🧡',
    )
  } else if (args.has_last_entry && hasLastSummary) {
    // Caso A — existe lançamento recente (≤30min), echo NÃO é verbo de edição
    const fmtAmt = `R$ ${lastAmt.toFixed(2).replace('.', ',')}`
    lines.push(
      `Recebi só *${echoToken}* 👀 mas não sei o que fazer com isso ainda.`,
      '',
      'Me ajuda escolhendo um dos formatos abaixo — pode copiar e adaptar:',
      '',
      sep,
      '📝 *Pra registrar um gasto novo*',
      'Mande: *descrição valor*',
      'Exemplo: `café 12,50`',
      '',
      '✏️ *Pra corrigir o último lançamento*',
      `(_${lastDesc} • ${fmtAmt}_)`,
      '',
      'Escolha o campo e mande assim:',
      '• `categoria: alimentação`',
      '• `subcategoria: lanche`',
      '• `valor: 50`',
      '• `cartão: nubank`',
      '• `data: 12/06`',
      sep,
      '',
      'É só mandar no formato que eu já entendo na hora 🧡',
    )
  } else if (args.has_last_entry) {
    // Caso A sem snapshot — sem valor/descrição de referência
    lines.push(
      `Recebi só *${echoToken}* 👀 mas não sei se é gasto novo ou correção do último.`,
      '',
      sep,
      '📝 *Pra registrar um gasto novo*',
      'Mande: *descrição valor*',
      'Exemplo: `café 12,50`',
      '',
      '✏️ *Pra corrigir o último lançamento*',
      'Escolha o campo e mande assim:',
      '• `categoria: alimentação`',
      '• `subcategoria: lanche`',
      '• `valor: 50`',
      '• `cartão: nubank`',
      sep,
      '',
      'Tô pronta 🧡',
    )
  } else {
    // Caso B — sem lançamento recente, só registro novo é possível
    if (echoHasDigit) {
      lines.push(
        `Li sua mensagem — *${echoToken}* 👀 — mas travei pra montar o lançamento.`,
        '',
        'Me confirma no formato abaixo que eu registro na hora:',
        '',
        'Manda assim: *descrição valor*',
        'Exemplo: `dízimo 300`',
        '',
        'Se for receita, é só dizer: `recebi dízimo 300`',
        '',
        'Tô pronta 🧡',
      )
    } else {
      lines.push(
        `Recebi só *${echoToken}* 👀 mas faltou o valor pra eu registrar.`,
        '',
        'Manda assim: *descrição valor*',
        'Exemplo: `café 12,50`',
        '',
        'Se quiser, pode incluir mais detalhes:',
        '• `café 12,50 no crédito Nubank`',
        '• `café 12,50 ontem`',
        '',
        'Tô pronta 🧡',
      )
    }
  }

  return lines.join('\n')
}

/**
 * Helper só pra telemetria — chame logo antes de retornar a string da
 * `renderExecuteFailedContextual`. Mantém o emit fora do helper puro (que
 * é chamado em pontos de erro onde queremos zero efeito colateral além do
 * texto + tracking de escalonamento).
 */
export function logExecuteFailedUserFacing(meta: {
  trace_id?: string | null
  phone: string
  variant: string
  raw_preview?: string | null
  has_active_batch?: boolean
  has_last_entry?: boolean
}) {
  console.info('[execute_failed_user_facing]', JSON.stringify({
    trace_id: meta.trace_id ?? null,
    phone: meta.phone,
    variant: meta.variant,
    raw_preview: (meta.raw_preview ?? '').slice(0, 80),
    has_active_batch: !!meta.has_active_batch,
    has_last_entry: !!meta.has_last_entry,
  }))
}

// ─── Test-only helper (limpa o mapa de escalonamento) ──────────────────────
export function __resetExecuteFailedTracking() {
  LAST_TROPECO.clear()
}
