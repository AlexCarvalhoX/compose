/**
 * PDF ingest (WhatsApp) — roteamento de documento, e só isso.
 *
 * NLP-first: quem lê o documento é o modelo, na MESMA passada do turno. Aqui
 * não existe mais análise determinística de total, extração de emissor nem
 * "texto canônico" — esse pré-parser resumia um comprovante inteiro do Mercado
 * Pago em "Documento PDF 11,24" e o modelo, sem comerciante nem data, respondia
 * "não achei o valor" (P0 10/08/2026).
 *
 * O que sobrou é POLÍTICA DE PRODUTO, não interpretação: fatura de cartão vai
 * para o importador da web, que tem revisão item a item.
 */

export type PdfDocKind = 'bill' | 'card_invoice' | 'receipt' | 'unknown'

const CARD_MARKERS = [
  'fatura do cartao',
  'fatura de cartao',
  'limite total',
  'limite disponivel',
  'pagamento minimo',
  'compras parceladas',
  'melhor dia de compra',
  'cartao de credito',
]

const RECEIPT_MARKERS = [
  'cupom fiscal',
  'nfc-e',
  'nfce',
  'nota fiscal de consumidor',
  'danfe',
  'sat',
]

export function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

export function detectDocKind(text: string): PdfDocKind {
  const flat = stripAccents(text.toLowerCase())
  if (CARD_MARKERS.some((m) => flat.includes(m))) return 'card_invoice'
  if (RECEIPT_MARKERS.some((m) => flat.includes(m))) return 'receipt'
  if (/vencimento|codigo de barras|linha digitavel|beneficiario|cedente|sacado|conta de consumo/.test(flat)) return 'bill'
  return 'unknown'
}
