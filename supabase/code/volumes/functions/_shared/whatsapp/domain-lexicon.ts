export interface LexiconEntry {
  canonical: string
  aliases: string[]
}

export const CARD_LEXICON: LexiconEntry[] = [
  { canonical: 'nubank', aliases: ['nubank', 'nubak', 'nobak', 'nobank', 'nu bank', 'nu banck', 'nubnk'] },
  { canonical: 'inter', aliases: ['inter', 'intel', 'inther', 'banco inter'] },
  { canonical: 'itaú', aliases: ['itau', 'itaú', 'itaucard', 'itaul', 'ital', 'itau card'] },
  { canonical: 'bradesco', aliases: ['bradesco', 'bradesc'] },
  { canonical: 'santander', aliases: ['santander', 'santader'] },
  { canonical: 'c6', aliases: ['c6', 'c 6', 'c seis'] },
  { canonical: 'caixa', aliases: ['caixa'] },
  { canonical: 'bb', aliases: ['bb', 'banco do brasil', 'banco brasil'] },
  { canonical: 'digio', aliases: ['digio'] },
]

export const FINANCE_TERM_LEXICON: LexiconEntry[] = [
  { canonical: 'total', aliases: ['total', 'tital', 'totau', 'total'] },
  { canonical: 'recebido', aliases: ['recebido', 'rebecido', 'recebdo', 'recebidoo'] },
  { canonical: 'recebi', aliases: ['recebi', 'receby', 'recebir'] },
  { canonical: 'salário', aliases: ['salario', 'salário', 'salaruo', 'salaruo', 'salaro'] },
  { canonical: 'parcelas', aliases: ['parcelas', 'parselas', 'parcela'] },
  { canonical: 'vezes', aliases: ['vezes', 'veses', 'vezez'] },
  { canonical: 'cartão', aliases: ['cartao', 'cartão', 'carta', 'card'] },
]

export const INCOME_ALIASES = [
  'recebi', 'recebido', 'pix recebido', 'pix caiu', 'caiu', 'entrou', 'ganhei', 'salário', 'salario', 'freela', 'comissão', 'comissao', 'vendi',
]

export const EXPENSE_ALIASES = [
  'gastei', 'comprei', 'paguei', 'lançar', 'lancar', 'lança', 'lanca', 'despesa', 'cartão', 'cartao', 'fatura',
]

export const NUMBER_WORDS: Record<string, number> = {
  um: 1,
  uma: 1,
  dois: 2,
  duas: 2,
  tres: 3,
  três: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
  dez: 10,
  onze: 11,
  doze: 12,
}

export const RAW_REPLACEMENTS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bnu\s+bank\b/gi, replacement: 'nubank' },
  { pattern: /\bpix\s+rebecido\b/gi, replacement: 'pix recebido' },
  { pattern: /\ben\s+(\d{1,2}|um|uma|dois|duas|tres|três|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)\s+vezes\b/gi, replacement: 'em $1 vezes' },
  { pattern: /\b(\d{1,2})\s*[x×]\b/gi, replacement: '$1x' },
]