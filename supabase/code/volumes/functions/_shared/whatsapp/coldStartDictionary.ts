/**
 * Cold-start dictionary — termos PT-BR ambíguos mapeados pra categoria canônica.
 *
 * Usado apenas pra orgs novas (sem histórico suficiente pra `classification_rules`
 * e `top_subcategories` populados). Injetado como bloco `<DICIONARIO_COLDSTART>`
 * no prompt do classifier de intent.
 *
 * Princípio: Gemini ≥0.80 ganha; abaixo disso o dicionário tem precedência.
 *
 * @see mem://features/whatsapp-ai-first-classifier
 */

export interface ColdStartEntry {
  /** Termos (já normalizados sem acento, lowercase) que disparam o mapeamento. */
  terms: string[]
  /** Slug L1 canônico. */
  categoria: string
  /** Nome L2 canônico (humano, será re-slugified em runtime). */
  subcategoria: string
}

export const COLD_START_DICTIONARY: ColdStartEntry[] = [
  // Transporte
  { terms: ['gasolina', 'etanol', 'alcool', 'combustivel', 'diesel', 'abasteci', 'posto'], categoria: 'transporte', subcategoria: 'Combustível' },
  { terms: ['uber', '99', 'cabify', 'taxi', 'taxi 99'], categoria: 'transporte', subcategoria: 'App de transporte' },
  { terms: ['estacionamento', 'zona azul'], categoria: 'transporte', subcategoria: 'Estacionamento' },
  { terms: ['pedagio'], categoria: 'transporte', subcategoria: 'Pedágio' },
  { terms: ['onibus', 'metro', 'trem', 'passagem'], categoria: 'transporte', subcategoria: 'Transporte público' },

  // Alimentação
  { terms: ['mercado', 'supermercado', 'hortifruti', 'feira', 'sacolao'], categoria: 'alimentacao', subcategoria: 'Supermercado' },
  { terms: ['ifood', 'rappi', 'uber eats', 'delivery'], categoria: 'alimentacao', subcategoria: 'Delivery' },
  { terms: ['padaria'], categoria: 'alimentacao', subcategoria: 'Padaria' },
  { terms: ['almoco', 'jantar', 'lanche', 'restaurante'], categoria: 'alimentacao', subcategoria: 'Restaurante' },
  { terms: ['cafe'], categoria: 'alimentacao', subcategoria: 'Cafeteria' },

  // Saúde
  { terms: ['farmacia', 'drogaria', 'remedio', 'medicamento'], categoria: 'saude', subcategoria: 'Farmácia' },
  { terms: ['consulta', 'medico', 'dentista'], categoria: 'saude', subcategoria: 'Consultas' },
  { terms: ['exame', 'laboratorio'], categoria: 'saude', subcategoria: 'Exames' },
  { terms: ['plano de saude', 'unimed', 'amil', 'bradesco saude'], categoria: 'saude', subcategoria: 'Plano de saúde' },

  // Moradia
  { terms: ['aluguel'], categoria: 'moradia', subcategoria: 'Aluguel' },
  { terms: ['condominio'], categoria: 'moradia', subcategoria: 'Condomínio' },
  { terms: ['luz', 'energia', 'cemig', 'cpfl', 'enel'], categoria: 'moradia', subcategoria: 'Energia elétrica' },
  { terms: ['agua', 'saneamento', 'sabesp', 'copasa'], categoria: 'moradia', subcategoria: 'Água' },
  { terms: ['gas', 'botijao', 'p13', 'p45'], categoria: 'moradia', subcategoria: 'Gás' },
  { terms: ['internet', 'wifi', 'vivo fibra', 'claro net', 'oi fibra'], categoria: 'moradia', subcategoria: 'Internet' },
  { terms: ['iptu'], categoria: 'moradia', subcategoria: 'IPTU' },

  // Seguros — L1 é SEMPRE `seguros`, nunca a categoria do objeto segurado.
  { terms: ['seguro residencial', 'seguro da casa', 'seguro casa', 'seguro do imovel', 'seguro imovel'], categoria: 'seguros', subcategoria: 'Residencial' },
  { terms: ['seguro auto', 'seguro do carro', 'seguro carro', 'seguro veicular', 'seguro da moto'], categoria: 'seguros', subcategoria: 'Veicular' },
  { terms: ['seguro de vida', 'seguro vida'], categoria: 'seguros', subcategoria: 'Vida' },


  // Lazer
  { terms: ['netflix', 'spotify', 'prime', 'disney', 'globoplay', 'hbo', 'youtube premium'], categoria: 'lazer', subcategoria: 'Streaming' },
  { terms: ['cinema'], categoria: 'lazer', subcategoria: 'Cinema' },
  { terms: ['show', 'ingresso'], categoria: 'lazer', subcategoria: 'Eventos' },
  { terms: ['viagem', 'hotel', 'airbnb', 'passagem aerea'], categoria: 'lazer', subcategoria: 'Viagem' },

  // Educação
  { terms: ['curso', 'faculdade', 'mensalidade', 'escola'], categoria: 'educacao', subcategoria: 'Mensalidade' },
  { terms: ['livro', 'material escolar'], categoria: 'educacao', subcategoria: 'Material' },

  // Pessoal
  { terms: ['cabelereiro', 'cabeleireiro', 'barbeiro', 'salao'], categoria: 'pessoal', subcategoria: 'Beleza' },
  { terms: ['academia', 'gym', 'crossfit'], categoria: 'pessoal', subcategoria: 'Academia' },
  { terms: ['roupa', 'vestuario', 'sapato'], categoria: 'compras', subcategoria: 'Roupas' },

  // Receita
  { terms: ['salario', 'holerite', 'pagamento mensal'], categoria: 'receita', subcategoria: 'Salário' },
  { terms: ['freelance', 'freela', 'servico prestado'], categoria: 'receita', subcategoria: 'Serviço' },
  { terms: ['pix recebido', 'transferencia recebida'], categoria: 'receita', subcategoria: 'Transferência' },
]

/**
 * Formata o dicionário como bloco compacto pra injeção no prompt.
 * Vazio se a lista estiver vazia (defesa contra remoção acidental).
 */
export function formatColdStartDictionaryBlock(): string {
  if (COLD_START_DICTIONARY.length === 0) return ''
  const lines: string[] = []
  for (const e of COLD_START_DICTIONARY) {
    lines.push(`  ${e.terms.slice(0, 4).join('|')} → ${e.categoria} › ${e.subcategoria}`)
  }
  return (
    '\n<DICIONARIO_COLDSTART>\n' +
    '# Org sem histórico — use estes mapeamentos canônicos PT-BR quando o termo aparecer no texto:\n' +
    lines.join('\n') +
    '\n# IMPORTANTE: se sua confiança for ≥ 0.80, mantenha sua escolha. Abaixo disso, use o dicionário.\n' +
    '</DICIONARIO_COLDSTART>'
  )
}

/**
 * Heurística simples: org é "cold start" quando tem <50 transações.
 * Cache em memória do edge runtime (TTL 30min por org).
 */
const _coldStartCache = new Map<string, { at: number; cold: boolean; txCount: number }>()
const COLD_START_TTL_MS = 30 * 60 * 1000
const COLD_START_THRESHOLD = 50

export async function isColdStartOrg(
  supabase: any,
  orgId: string,
): Promise<{ cold: boolean; txCount: number }> {
  if (!orgId) return { cold: true, txCount: 0 }
  const hit = _coldStartCache.get(orgId)
  if (hit && Date.now() - hit.at < COLD_START_TTL_MS) {
    return { cold: hit.cold, txCount: hit.txCount }
  }
  try {
    // Cap em 51 pra acelerar — só precisamos saber se passou de 50.
    const { count } = await supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .limit(COLD_START_THRESHOLD + 1)
    const txCount = typeof count === 'number' ? count : 0
    const cold = txCount < COLD_START_THRESHOLD
    _coldStartCache.set(orgId, { at: Date.now(), cold, txCount })
    return { cold, txCount }
  } catch {
    return { cold: false, txCount: 0 } // defensivo: assume "aprendido" pra não vazar dict pra todo mundo
  }
}

export function bucketTxCount(n: number): '<50' | '50-500' | '>500' {
  if (n < 50) return '<50'
  if (n <= 500) return '50-500'
  return '>500'
}
