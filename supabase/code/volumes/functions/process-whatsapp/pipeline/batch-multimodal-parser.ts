import type { BatchDraftItem, BatchDraftSource } from '../contracts/batch-draft.ts'
import { getCanonicalCardName, normalizeFinancialText } from '../../_shared/whatsapp/semantic-normalizer.ts'
import { collapseBatchSelfDuplicates } from '../../_shared/whatsapp/batchSelfDedup.ts'


const CARD_NAMES = ['nubank', 'inter', 'itau', 'itaú', 'bradesco', 'santander', 'c6', 'caixa', 'bb', 'digio']
const INCOME_HINTS = /\b(recebi|recebido|sal[aá]rio|freela|comiss[aã]o|pix recebido|entrada|ganhei|vendi)\b/i
const EXPENSE_HINTS = /\b(gastei|comprei|paguei|lan[çc]ar|despesa|cart[aã]o|fatura)\b/i

/**
 * Fix 52 — Linhas que são INSTRUÇÕES DE EDIÇÃO de lote (ex.: "item 2 é alimentação",
 * "#3 farmacia", "o 1 é moradia") nunca devem virar lançamentos novos.
 * Sem esse guard, o ordinal "2" / "3" / "1" era extraído como valor monetário
 * (R$ 2,00 / R$ 3,00 / R$ 1,00) — bug exato reportado pelo usuário 2026-04-29.
 *
 * Aceita batch só para frases com sinal monetário REAL (R$, decimais com 2 casas,
 * sufixo k/mil/reais), nunca para ordinais soltos seguidos de palavra.
 */
const BATCH_EDIT_INSTRUCTION_RE = /^\s*(?:(?:muda(?:r|nça)?|mude|troca(?:r)?|altera(?:r)?|corrig[ei]|edita(?:r)?)\s+)?(?:item\s+\d{1,2}\b|#\d{1,2}(?=\s|$)|o\s+\d{1,2}\s+(?:é|eh|tá|ta|esta|=|:))/i

export function looksLikeBatchEditInstruction(line: string): boolean {
  return BATCH_EDIT_INSTRUCTION_RE.test(line.trim())
}

/**
 * Fix 52 — Sinal monetário forte: R$, decimais ".dd"/",dd", sufixo k/mil/milhão/reais,
 * ou notação de milhar com vírgula (1.500,00 / 1,500.00). Inteiros soltos NÃO contam.
 */
const STRONG_MONEY_SIGNAL_RE = /(?:r\$\s*\d|\d+[.,]\d{2}\b|\b\d+(?:[.,]\d+)?\s*(?:k|mil|milh[aã]o|milh[oõ]es|reais)\b|\b\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?\b|\b\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?\b)/i

export function hasStrongMoneySignal(line: string): boolean {
  return STRONG_MONEY_SIGNAL_RE.test(line)
}

export interface BatchParseResult {
  ok: boolean
  items: BatchDraftItem[]
  source: BatchDraftSource
}

interface ParsedAmountResult {
  amount: number | null
  assumption?: string
}

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function formatAmountAssumption(value: number): string {
  const formatted = value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `Assumi R$ ${formatted} como valor em reais`
}

function parseNumericToken(token: string): number | null {
  const normalized = token.trim()
  if (!normalized) return null

  if (normalized.includes(',')) {
    const parsed = Number(normalized.replace(/\./g, '').replace(',', '.'))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }

  if (/^\d{1,3}(?:\.\d{3})+$/.test(normalized)) {
    const parsed = Number(normalized.replace(/\./g, ''))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }

  if (/^\d+\.\d{1,2}$/.test(normalized)) {
    const parsed = Number(normalized)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }

  if (/^\d+$/.test(normalized)) {
    const parsed = Number(normalized)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }

  return null
}

function parseAmount(raw: string): ParsedAmountResult {
  const text = raw.toLowerCase().replace(/r\$/g, '').trim()
  const compact = text.match(/(\d{1,3}(?:\.\d{3})+|\d+(?:[.,]\d+)?|\d+)\s*(k|milh[aã]o|milh[oõ]es|mil)?\b/i)
  if (!compact) return { amount: null }
  const token = compact[1]
  const base = parseNumericToken(token)
  if (!base) return { amount: null }
  const suffix = compact[2]?.toLowerCase()
  const amount = !suffix ? base : suffix === 'k' || suffix === 'mil' ? base * 1000 : base * 1000000
  if (!Number.isFinite(amount) || amount <= 0) return { amount: null }

  const isPlainInteger = /^\d{4,}$/.test(token)
  const assumption = isPlainInteger && !suffix ? formatAmountAssumption(amount) : undefined
  return { amount, assumption }
}

function detectInstallments(text: string): number {
  const match = text.match(/\b(?:em\s*)?(\d{1,2})\s*(?:x|vezes|parcelas?)\b/i)
  if (!match) return 1
  const value = Number(match[1])
  return Number.isFinite(value) && value > 1 ? value : 1
}

function detectCard(text: string): string | null {
  const canonical = getCanonicalCardName(text)
  if (canonical.card) {
    if (canonical.card === 'itaú') return 'Itaú'
    return canonical.card.charAt(0).toUpperCase() + canonical.card.slice(1)
  }
  const lower = text.toLowerCase()
  const found = CARD_NAMES.find((name) => lower.includes(name))
  if (!found) return null
  return found === 'itaú' ? 'Itaú' : found.charAt(0).toUpperCase() + found.slice(1)
}

function inferType(text: string): 'expense' | 'income' {
  if (INCOME_HINTS.test(text) && !EXPENSE_HINTS.test(text)) return 'income'
  if (INCOME_HINTS.test(text) && /\b(recebido|recebi|entrada|ganhei)\b/i.test(text)) return 'income'
  return 'expense'
}

function inferDescription(text: string, type: 'expense' | 'income', cardName: string | null): string {
  let out = text
    .replace(/\b(?:lan[çc]ar|adiciona[rr]?|registrar?)\b/gi, ' ')
    .replace(/\b(?:recebi|recebido|entrada|ganhei)\b/gi, type === 'income' ? 'Recebimento' : ' ')
    .replace(/\b(?:em\s*)?\d{1,2}\s*(?:x|vezes|parcelas?)\b/gi, ' ')
    .replace(/r\$\s*/gi, ' ')
    .replace(/\d+(?:[.,]\d+)?\s*(?:k|mil|milh[aã]o|milh[oõ]es)?/gi, ' ')
  if (cardName) {
    out = out.replace(new RegExp(cardName, 'ig'), ' ')
  }
  out = normalizeSpaces(out)
  if (!out || /^recebimento$/i.test(out)) return type === 'income' ? 'Recebimento' : 'Despesa'
  return out.charAt(0).toUpperCase() + out.slice(1)
}

function buildItem(text: string, source: BatchDraftSource): BatchDraftItem | null {
  // Fix 52 — bloqueio absoluto: instruções de edição de lote nunca viram item.
  if (looksLikeBatchEditInstruction(text)) {
    return null
  }
  const semantic = normalizeFinancialText(text)
  const parsedText = semantic.text
  const amountResult = parseAmount(parsedText)
  const amount = amountResult.amount
  if (!amount) return null
  // Fix 52 — guarda anti-ordinal: se o único "valor" do texto é um inteiro pequeno
  // (≤ 12) sem nenhum sinal monetário forte E a frase parece referência de item
  // ("é alimentação", "é moradia"), recusa o item. Evita "item 2 é alimentação"
  // virar R$ 2,00 mesmo que o split de cima já tenha quebrado a linha.
  if (
    amount <= 12
    && !hasStrongMoneySignal(parsedText)
    && /\b(é|eh|tá|ta|esta|=|:)\b/i.test(parsedText)
    && !/\b(?:r\$|reais|k|mil)\b/i.test(parsedText)
  ) {
    return null
  }
  const installments = detectInstallments(parsedText)
  const type = inferType(parsedText)
  const cardName = detectCard(parsedText)
  const perInstallment = installments > 1 ? Number((amount / installments).toFixed(2)) : amount
  const correctionPenalty = semantic.corrections.reduce((acc, item) => acc + (item.confidence < 0.8 ? 0.08 : 0.03), 0)
  const confidenceBase = source === 'text' ? 0.94 : 0.86
  const confidence = Math.max(0.55, Number((confidenceBase - correctionPenalty).toFixed(2)))
  const warnings = semantic.corrections
    .filter((item) => item.from !== item.to)
    .map((item) => `${item.from} → ${item.to}`)
  if (amountResult.assumption) warnings.push(amountResult.assumption)
  return {
    item_id: crypto.randomUUID(),
    type,
    amount_total: amount,
    amount_per_installment: perInstallment,
    installments,
    installment_current: installments > 1 ? 1 : 1,
    description: inferDescription(parsedText, type, cardName),
    card_name: type === 'expense' ? cardName : null,
    confidence,
    source_excerpt: text.slice(0, 180),
    assumptions: warnings.length > 0 ? warnings : undefined,
  }
}

const INLINE_ITEM_HINTS = /\b(nubank|inter|ita[uú]|bradesco|santander|c6|caixa|bb|digio|recebi|recebido|pix|entrada|ganhei|vendi|sal[aá]rio|freela|comprei|paguei|gastei|mercado|uber|ifood|aluguel|honor[áa]rio)\b/i
const AMOUNT_START_PATTERN = /\b\d+(?:[.,]\d+)?\s*(?:k|milh[aã]o|milh[oõ]es|mil)?\b/gi

function splitInlineBatchSegment(input: string): string[] {
  const text = normalizeSpaces(input)
  const matches = Array.from(text.matchAll(AMOUNT_START_PATTERN))
  if (matches.length <= 1) return [text]

  const boundaries = [0]
  for (let index = 1; index < matches.length; index++) {
    const start = matches[index].index ?? 0
    const lookahead = text.slice(start, start + 48)
    if (INLINE_ITEM_HINTS.test(lookahead)) boundaries.push(start)
  }
  boundaries.push(text.length)

  const parts: string[] = []
  for (let index = 0; index < boundaries.length - 1; index++) {
    const chunk = normalizeSpaces(text.slice(boundaries[index], boundaries[index + 1]))
    if (chunk) parts.push(chunk)
  }
  return parts.length > 0 ? parts : [text]
}

export function splitBatchText(input: string): string[] {
  return input
    .split(/\n+/)
    .flatMap((line) => splitInlineBatchSegment(line))
    .map((line) => normalizeSpaces(line))
    .filter((line) => line.length > 0)
}

export function parseBatchMultimodal(args: {
  text: string
  source: BatchDraftSource
}): BatchParseResult {
  // Fix 52 — guarda macro: se TODAS as linhas parecem instrução de edição de lote
  // ("item N é X" / "#N X" / "o N é Y"), nem entra em buildItem. Sem isso, mensagens
  // multilinhas como "item 1 é Farmacia\nitem 2 é alimentação\nitem 3 é Moradia"
  // viravam um lote falso de R$ 1,00 / R$ 2,00 / R$ 3,00.
  const rawLines = args.text.split(/\n+/).map(normalizeSpaces).filter((l) => l.length > 0)
  if (rawLines.length > 0 && rawLines.every(looksLikeBatchEditInstruction)) {
    return { ok: false, items: [], source: args.source }
  }
  const lines = splitBatchText(args.text)
  const parsed = lines.map((line) => buildItem(line, args.source)).filter(Boolean) as BatchDraftItem[]
  // Rede de segurança offline: cupom fiscal repete o mesmo valor em várias
  // linhas — colapsa duplicata idêntica quando a origem é mídia.
  const { items } = collapseBatchSelfDuplicates(parsed, args.source)
  return { ok: items.length > 1, items, source: args.source }
}
