/**
 * Pool de frases para slot único de reasseguramento.
 *
 * Cadência (auditoria 2026-06-24 — Onda Zero):
 *   Mensagem inicial — 3s   → `createInterimTimer` (texto fixo "estou analisando…")
 *   Slot 1            — 30s → contextual (lote/áudio/imagem/texto)
 *   Slots 2/3/4       — desativados por padrão para não bombardear usuário em
 *                       turnos longos. Reativáveis via `app_settings` se
 *                       precisarmos voltar à cadência antiga.
 *
 * Hard cap = 1 por padrão. Anti-bordão: cache por telefone evita repetir a
 * última frase usada no slot dentro de 24h.
 *
 * NUNCA mude o emoji 🧡 sem alinhar com voz Axia (mem://style).
 */

export type WaitSlot = 1 | 2 | 3 | 4
export type WaitPayloadKind = 'text' | 'audio' | 'image' | 'batch'

interface PickContext {
  phone: string
  slot: WaitSlot
  payloadKind: WaitPayloadKind
  itemCount?: number
}

// ─── Pools ─────────────────────────────────────────────────────────────────

const SLOT1_BATCH = (n: number) => [
  `🧡 _Tô organizando os ${n} lançamentos — já já te respondo._`,
  `🧡 _Separando os ${n} pra não trocar categoria — só um instantinho._`,
  `🧡 _${n} itens chegando — tô conferindo cada um._`,
  `🧡 _Quase lá com os ${n} lançamentos — segura aí 🙏._`,
]

const SLOT1_AUDIO = [
  '🧡 _Áudio comprido desse jeito eu escuto inteiro pra não perder lançamento — só mais um instante._',
  '🧡 _Tô ouvindo do começo ao fim pra não deixar nenhum item de fora — já volto._',
  '🧡 _Escutando com calma cada trecho do seu áudio — já já te respondo._',
  '🧡 _Áudio longo eu leio inteiro antes de registrar — segura aí._',
]

const SLOT1_IMAGE = [
  '🧡 _Tô lendo o comprovante — só mais um instante._',
  '🧡 _Olhando a imagem com atenção — já volto._',
  '🧡 _Lendo os dados da foto — já já te respondo._',
  '🧡 _Analisando o comprovante — segura aí._',
]

const SLOT1_TEXT = [
  '🧡 _Tô organizando aqui — já já te respondo._',
  '🧡 _Só um instantinho que tô conferindo._',
  '🧡 _Tô analisando direitinho — segura aí._',
  '🧡 _Mais um pouquinho que tô finalizando._',
]

const SLOT2 = [
  '🧡 _Quase lá, só conferindo cada detalhe pra sair certo._',
  '🧡 _Tô revisando categoria e valores — mais um instantinho._',
  '🧡 _Conferindo direitinho pra não passar nada batido._',
  '🧡 _Mais alguns segundinhos que tô validando aqui._',
]

const SLOT3 = [
  '🧡 _Ainda tô aqui — vale a pena esperar pra sair certo._',
  '🧡 _Tô finalizando com cuidado — não te abandonei, prometo._',
  '🧡 _Mais um pouquinho — tô garantindo que vai sair bonito._',
  '🧡 _Segura aí, tô na reta final._',
]

const SLOT4 = [
  '🧡 _Tá demorando mais que o normal, mas tô finalizando. Se travar eu te aviso._',
  '🧡 _Mais lento que o de costume hoje — mas tô aqui, juro que vou responder._',
  '🧡 _Tá puxado o turno, mas não desisti. Já já sai._',
]

function poolFor(slot: WaitSlot, payloadKind: WaitPayloadKind, itemCount?: number): string[] {
  if (slot === 1) {
    if (payloadKind === 'batch' && itemCount && itemCount >= 2) return SLOT1_BATCH(itemCount)
    if (payloadKind === 'audio') return SLOT1_AUDIO
    if (payloadKind === 'image') return SLOT1_IMAGE
    return SLOT1_TEXT
  }
  if (slot === 2) return SLOT2
  if (slot === 3) return SLOT3
  return SLOT4
}

// ─── Anti-bordão: cache in-memory por (phone, slot) ────────────────────────
//
// Module-level Map vive por isolate (~24h). Cobre repetição imediata; turnos
// muito espaçados podem repetir, mas isso é desejável (variação reseta).

interface CacheEntry { lastPhrase: string; expiresAt: number }
const CACHE_TTL_MS = 24 * 60 * 60_000
const _lastPhraseByKey = new Map<string, CacheEntry>()

function cacheKey(phone: string, slot: WaitSlot): string {
  return `${phone.replace('@s.whatsapp.net', '')}::slot${slot}`
}

function readLast(phone: string, slot: WaitSlot): string | null {
  const k = cacheKey(phone, slot)
  const e = _lastPhraseByKey.get(k)
  if (!e) return null
  if (e.expiresAt < Date.now()) {
    _lastPhraseByKey.delete(k)
    return null
  }
  return e.lastPhrase
}

function writeLast(phone: string, slot: WaitSlot, phrase: string): void {
  _lastPhraseByKey.set(cacheKey(phone, slot), {
    lastPhrase: phrase,
    expiresAt: Date.now() + CACHE_TTL_MS,
  })
}

export function pickWaitPhrase(ctx: PickContext): string {
  const pool = poolFor(ctx.slot, ctx.payloadKind, ctx.itemCount)
  if (pool.length === 0) return '🧡 _Só mais um instantinho._'
  if (pool.length === 1) return pool[0]
  const last = readLast(ctx.phone, ctx.slot)
  const candidates = last ? pool.filter(p => p !== last) : pool
  const picked = candidates[Math.floor(Math.random() * candidates.length)] ?? pool[0]
  writeLast(ctx.phone, ctx.slot, picked)
  return picked
}

// Test seam
export function _resetWaitPhraseCacheForTest(): void {
  _lastPhraseByKey.clear()
}
