/**
 * PR-D / D.3 — Contexto do ÚLTIMO TURNO COORDENADO
 *
 * Bloco análogo a `contextLastEntry.ts` mas para turnos onde AXIA respondeu
 * com `coordinatedReply` (≥2 itens). Permite que o Gemini receba um mapa
 * compacto `#1 … · #2 … · #3 …` do que acabou de ser confirmado, abrindo
 * a porta pra correções naturais ("muda o #2 pra 50", "tira o do restaurante").
 *
 * Filosofia idêntica à do contextLastEntry.ts:
 *  - Read-only sobre `whatsapp_conversation_state.last_coordinated_turn(_at)`.
 *  - TTL 10min (mesma janela de paridade com correções single-entry).
 *  - Determinístico, nunca lança, sem chamada extra de IA.
 *
 * Kill switch: `whatsapp.coordinated_turn_edit` (default OFF) em
 *   `app_settings`. Env override `AXIA_COORDINATED_TURN_EDIT=off|on`.
 *
 * Custo: bloco adiciona ~30-80 tokens APENAS quando snapshot fresco existe.
 * Fora da janela, retorna null e nada é injetado.
 */

const CONTEXT_TTL_MS = 10 * 60 * 1000 // 10 min — paridade com contextLastEntry

export type CoordinatedTurnItemKind = 'expense' | 'income' | 'query' | 'media' | 'audio' | 'other'

export interface CoordinatedTurnItem {
  /** 1-based, na ordem em que apareceu no recibo numerado. */
  idx: number
  kind: CoordinatedTurnItemKind
  /** Para itens que viraram lançamento (expense|income). */
  table?: 'contas_pagar' | 'contas_receber' | null
  entry_id?: string | null
  /** Texto curto pra fuzzy match: "Pão de Açúcar", "Restaurante" */
  label?: string | null
  amount?: number | null
  categoria?: string | null
}

export interface CoordinatedTurnSnapshot {
  turn_id: string
  items: CoordinatedTurnItem[]
  /** ISO timestamp (informativo; o TTL real vem de `last_coordinated_turn_at`). */
  created_at?: string | null
}

export interface CoordinatedTurnStateLike {
  last_coordinated_turn?: CoordinatedTurnSnapshot | null
  last_coordinated_turn_at?: string | null
}

function fmtBRL(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(Number(n))) return '—'
  try {
    return Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  } catch {
    return `R$ ${Number(n).toFixed(2).replace('.', ',')}`
  }
}

/**
 * Devolve um bloco textual pronto pra concatenar no system prompt, ou `null`
 * se não houver snapshot dentro da janela TTL.
 */
export function buildLastCoordinatedTurnBlock(
  state: CoordinatedTurnStateLike | null | undefined,
): string | null {
  if (!state) return null
  const snap = state.last_coordinated_turn
  const at = state.last_coordinated_turn_at
  if (!snap || !Array.isArray(snap.items) || snap.items.length < 2) return null

  if (at) {
    const ageMs = Date.now() - new Date(at).getTime()
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > CONTEXT_TTL_MS) return null
  }

  const ageSec = at
    ? Math.max(0, Math.floor((Date.now() - new Date(at).getTime()) / 1000))
    : null

  const summary = snap.items
    .map((it) => {
      const label = (it.label || '').trim() || '(sem rótulo)'
      if (it.kind === 'query') return `#${it.idx} ${label} (consulta)`
      const amt = it.amount != null ? ` ${fmtBRL(it.amount)}` : ''
      const cat = it.categoria ? ` · ${it.categoria}` : ''
      return `#${it.idx} ${label}${amt}${cat}`
    })
    .join(' · ')

  const lines = [
    `<CONTEXTO_ULTIMO_TURNO turn_id="${snap.turn_id}" items="${snap.items.length}"${ageSec != null ? ` age_s="${ageSec}"` : ''}>`,
    summary,
    '</CONTEXTO_ULTIMO_TURNO>',
    '',
    'Esses são os itens que VOCÊ (Axia) acabou de confirmar nesse turno coordenado.',
    'Quando o usuário pedir uma CORREÇÃO/AJUSTE/CANCELAMENTO referente a um deles',
    '(ex: "muda o #2 pra 50", "o segundo era 57", "tira o do restaurante",',
    '"o do mercado é pessoal", "cancela o primeiro"), devolva:',
    '  • action="edit_coordinated_turn_item" com payload.target_idx (1-based) OU',
    '    payload.target_label_hint (nome parcial), payload.field e payload.value;',
    '  • action="cancel_coordinated_turn_item" com target_idx/target_label_hint',
    '    quando a intenção for remover o item.',
    'NÃO crie novo lançamento ao interpretar correções desses itens.',
    'Itens de tipo "query" não são editáveis — ignore-os pra correção.',
  ]
  return lines.join('\n')
}

/**
 * Faz fuzzy match simples (case-insensitive, normalizado) entre um label
 * pedido pelo usuário e os itens do snapshot. Devolve idx do melhor match
 * com score ≥ threshold, ou null. Usado pelo executor pra resolver
 * `target_label_hint`.
 */
export function matchCoordinatedItemByLabel(
  snap: CoordinatedTurnSnapshot | null | undefined,
  hint: string | null | undefined,
  threshold = 0.5,
): { idx: number; score: number } | null {
  if (!snap || !snap.items || !hint) return null
  const norm = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim()
  const h = norm(hint)
  if (!h) return null

  let best: { idx: number; score: number } | null = null
  for (const it of snap.items) {
    if (it.kind === 'query') continue
    const label = norm(String(it.label ?? ''))
    if (!label) continue
    let score = 0
    if (label === h) score = 1
    else if (label.includes(h) || h.includes(label)) {
      // proporção do menor dentro do maior
      const min = Math.min(label.length, h.length)
      const max = Math.max(label.length, h.length)
      score = min / max
    } else {
      // contagem de tokens em comum
      const tA = new Set(label.split(/\s+/).filter(Boolean))
      const tB = new Set(h.split(/\s+/).filter(Boolean))
      let common = 0
      for (const t of tA) if (tB.has(t)) common++
      score = common / Math.max(tA.size, tB.size, 1)
    }
    if (score >= threshold && (!best || score > best.score)) {
      best = { idx: it.idx, score }
    }
  }
  return best
}

/**
 * Lê o switch `whatsapp.coordinated_turn_edit`. Default OFF.
 * Env `AXIA_COORDINATED_TURN_EDIT=off` força desligar.
 */
export async function isCoordinatedTurnEditEnabled(): Promise<boolean> {
  const { getBooleanFlag } = await import('../featureFlags.ts')
  return getBooleanFlag('whatsapp.coordinated_turn_edit', {
    defaultValue: false,
    envOverride: 'AXIA_COORDINATED_TURN_EDIT',
  })
}
