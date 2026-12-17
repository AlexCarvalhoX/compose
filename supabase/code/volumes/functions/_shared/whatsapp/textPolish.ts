/**
 * Polimento tipográfico de texto do WhatsApp — NUNCA inventa conteúdo.
 *
 * Duas responsabilidades, ambas puramente de FORMA:
 *  - `humanizeTaxonomyLabel`: slug técnico ("manutencao_sistema_lovable_")
 *    vira rótulo humano ("Manutenção Sistema Lovable"). Nada de underscore
 *    vazando pro usuário.
 *  - `polishObservation`: observação crua ("venda que ele fez") ganha
 *    maiúscula inicial e espaçamento limpo. Proibido acrescentar sujeito,
 *    beneficiário ou qualquer palavra que não exista no original.
 */

const LOWERCASE_WORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'para', 'pra', 'com', 'no', 'na', 'nos', 'nas', 'a', 'o',
])

/** Acentuação de termos comuns que chegam sem acento no slug. */
const ACCENT_FIXES: Record<string, string> = {
  manutencao: 'Manutenção',
  alimentacao: 'Alimentação',
  educacao: 'Educação',
  saude: 'Saúde',
  servicos: 'Serviços',
  servico: 'Serviço',
  transporte: 'Transporte',
  moradia: 'Moradia',
  salario: 'Salário',
  comissao: 'Comissão',
  cartao: 'Cartão',
  credito: 'Crédito',
  investimentos: 'Investimentos',
  farmacia: 'Farmácia',
  acougue: 'Açougue',
  vestuario: 'Vestuário',
  telefonia: 'Telefonia',
  aluguel: 'Aluguel',
  seguros: 'Seguros',
  seguro: 'Seguro',
  veterinario: 'Veterinário',
  combustivel: 'Combustível',
  emprestimo: 'Empréstimo',
}

export function humanizeTaxonomyLabel(raw: string | null | undefined): string {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  // Já é rótulo humano (tem espaço/acento e nenhum separador técnico).
  if (!/[_-]/.test(value) && /\s/.test(value)) return value
  const words = value.split(/[\s_-]+/).filter(Boolean)
  if (words.length === 0) return value
  return words
    .map((word, index) => {
      const lower = word.toLocaleLowerCase('pt-BR')
      const fixed = ACCENT_FIXES[lower]
      if (fixed) return index > 0 && LOWERCASE_WORDS.has(lower) ? fixed.toLocaleLowerCase('pt-BR') : fixed
      if (index > 0 && LOWERCASE_WORDS.has(lower)) return lower
      return lower.charAt(0).toLocaleUpperCase('pt-BR') + lower.slice(1)
    })
    .join(' ')
}

/**
 * Deixa a observação apresentável sem alterar o que foi dito.
 * Permitido: colapsar espaços/quebras, remover ruído de pontuação repetida,
 * maiúscula inicial. Proibido: reescrever, completar ou inferir sujeito.
 */
export function polishObservation(raw: string | null | undefined): string {
  const value = String(raw ?? '')
    .replace(/\s*\n+\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([.,;:!?])\1+/g, '$1')
    .trim()
    .replace(/[.,;:\-·\s]+$/g, '')
  if (!value) return ''
  return value.charAt(0).toLocaleUpperCase('pt-BR') + value.slice(1)
}

/**
 * Encurta uma observação para caber no recibo SEM parecer erro.
 *
 * Regras:
 *  - Lista de itens (cupom fiscal, separada por " · "): corta em item INTEIRO
 *    e diz quantos ficaram de fora ("… · +7 itens"). Nunca corta no meio de um
 *    produto ou preço.
 *  - Texto corrido: corta em fronteira de palavra e fecha com "…".
 *
 * Proibido cortar no meio de um token (o famoso "Bala Gengibre 30g — R…"),
 * porque isso lê como falha do sistema, não como resumo.
 */
export function clipObservation(raw: string | null | undefined, maxChars = 240): string {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  if (value.length <= maxChars) return value

  const SEP = ' · '
  if (value.includes(SEP)) {
    const parts = value.split(SEP).map((p) => p.trim()).filter((p) => p.length > 0)
    const kept: string[] = []
    let used = 0
    for (const part of parts) {
      const cost = kept.length === 0 ? part.length : part.length + SEP.length
      // Reserva ~14 chars pro sufixo "+NN itens".
      if (kept.length > 0 && used + cost > maxChars - 14) break
      kept.push(part)
      used += cost
    }
    if (kept.length > 0) {
      const rest = parts.length - kept.length
      if (rest <= 0) return kept.join(SEP)
      return `${kept.join(SEP)}${SEP}+${rest} ${rest === 1 ? 'item' : 'itens'}`
    }
  }

  const slice = value.slice(0, Math.max(1, maxChars - 1))
  const lastSpace = slice.lastIndexOf(' ')
  const base = (lastSpace > maxChars * 0.5 ? slice.slice(0, lastSpace) : slice)
    .replace(/[\s,;:.\-—·]+$/g, '')
  return `${base}…`
}
