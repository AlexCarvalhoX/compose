// Fix 60 — Resolve "near-match" category names semantically.
//
// Quando o usuário digita uma categoria que NÃO existe no catálogo (nem nativa
// nem custom da org), em vez de cair em "outros" e despejar a lista inteira,
// mapeamos sinônimos óbvios pra slugs nativos. Atua como *fallback pós-IA*,
// nunca como roteador.
//
// Regra: só resolve em alta confiança (match exato no léxico). Se não tem
// entrada óbvia, retorna null e o caller cai no fluxo de fallback (que ainda
// existe, mas com copy mais curta).

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

function norm(s: string): string {
  return stripAccents(String(s || '').toLowerCase().trim())
}

// Mapa alias → slug nativo. Mantenha enxuto (só sinônimos óbvios).
// Não inclui palavras genéricas que poderiam ambíguas ("compra", "pagamento").
const ALIASES: Record<string, string> = {
  // Vestuário
  calcado: 'compras',
  calcados: 'compras',
  sapato: 'compras',
  sapatos: 'compras',
  tenis: 'compras',
  roupa: 'compras',
  roupas: 'compras',
  vestuario: 'compras',
  // Alimentação
  mercado: 'alimentacao',
  supermercado: 'alimentacao',
  comida: 'alimentacao',
  almoco: 'alimentacao',
  jantar: 'alimentacao',
  lanche: 'alimentacao',
  padaria: 'alimentacao',
  restaurante: 'alimentacao',
  ifood: 'alimentacao',
  delivery: 'alimentacao',
  // Transporte
  uber: 'transporte',
  taxi: 'transporte',
  onibus: 'transporte',
  metro: 'transporte',
  passagem: 'transporte',
  transporte: 'transporte',
  // Veículo / combustível
  gasolina: 'transporte',
  combustivel: 'transporte',
  alcool: 'transporte',
  etanol: 'transporte',
  diesel: 'transporte',
  oficina: 'transporte',
  // Saúde
  remedio: 'saude',
  remedios: 'saude',
  farmacia: 'saude',
  medico: 'saude',
  consulta: 'saude',
  exame: 'saude',
  dentista: 'saude',
  // Moradia
  aluguel: 'moradia',
  condominio: 'moradia',
  iptu: 'moradia',
  luz: 'moradia',
  energia: 'moradia',
  agua: 'moradia',
  internet: 'moradia',
  // Lazer
  cinema: 'lazer',
  netflix: 'lazer',
  spotify: 'lazer',
  show: 'lazer',
  viagem: 'lazer',
  // Educação
  curso: 'educacao',
  faculdade: 'educacao',
  escola: 'educacao',
  livro: 'educacao',
  livros: 'educacao',
  mensalidade: 'educacao',
  // Pessoal
  cabelo: 'pessoal',
  salao: 'pessoal',
  barbearia: 'pessoal',
  beleza: 'pessoal',
  // Seguros (L1 próprio — nunca a categoria do objeto segurado)
  seguro: 'seguros',
  seguros: 'seguros',
  apolice: 'seguros',
  'seguro residencial': 'seguros',
  'seguro de vida': 'seguros',
  'seguro auto': 'seguros',
  'seguro veicular': 'seguros',
}


export interface ResolveResult {
  slug: string
  matched_alias: string
}

/**
 * Resolve uma palavra/expressão de categoria pra um slug nativo via léxico.
 * Retorna null se não houver match óbvio (caller decide fallback).
 *
 * @param raw      Categoria que o usuário escreveu (ex.: "calçado", "sapato")
 * @param validSlugs Conjunto de slugs válidos (nativos + custom da org). Se
 *                   o alias mapeia pra slug que NÃO existe no catálogo da org,
 *                   retorna null (segurança).
 */
export function resolveCategoryAlias(
  raw: string | null | undefined,
  validSlugs: Set<string>,
): ResolveResult | null {
  if (!raw) return null
  const key = norm(raw)
  if (!key) return null
  // Match direto no slug já normalizado (defensivo — normalizeCategory já cobre)
  if (validSlugs.has(key)) return { slug: key, matched_alias: key }
  const aliased = ALIASES[key]
  if (aliased && validSlugs.has(aliased)) {
    return { slug: aliased, matched_alias: key }
  }
  return null
}

/**
 * PR-3c Fix F — Mapping canônico L2 → L1 (sem dependência do catálogo da org).
 *
 * Usado por `categoryAutoCreate` pra bloquear criação acidental de L1 com
 * nomes que SEMPRE devem ser subcategorias (ex.: "agua" virando categoria
 * de primeiro nível em vez de subcategoria de "moradia").
 *
 * Diferente de `resolveCategoryAlias`, este NÃO depende do conjunto de slugs
 * da org — funciona mesmo quando a org não tem "moradia" cadastrada (nesse
 * caso o caller deve criar "moradia" PRIMEIRO e depois "agua" como sub dela).
 *
 * Retorna `null` quando o termo não tem mapeamento canônico → caller pode
 * tratar como L1 legítima (ex.: "Pets", "Filhos", "Religião").
 */
export interface CanonicalL2Parent {
  parent_l1_slug: string
  /** Display name do L2 (capitalizado) — útil pra criar a sub. */
  l2_display_hint: string
}

export function getCanonicalL1ForL2Term(raw: string | null | undefined): CanonicalL2Parent | null {
  if (!raw) return null
  const key = norm(raw)
  if (!key) return null
  const parent = ALIASES[key]
  if (!parent) return null
  // Quando o termo cru É o próprio slug-pai (ex.: "moradia" → ALIASES não tem,
  // OK; "vestuario" → ALIASES["vestuario"]="vestuario"), NÃO é caso de L2.
  if (parent === key) return null
  const display = raw.trim().charAt(0).toUpperCase() + raw.trim().slice(1).toLowerCase()
  return { parent_l1_slug: parent, l2_display_hint: display }
}
