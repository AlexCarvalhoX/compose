/**
 * Cost mode — UM caminho, sem tiers.
 * ============================================================================
 * Higienização 04/08/2026: `stable`, `lean` e `lean_max` deixaram de existir.
 * A refatoração NLP-first tem UMA chamada de IA por turno, com teto de tokens
 * e timeout dimensionados pelo tamanho real da mensagem/mídia — não existe
 * mais "perfil escolhido antes de saber o que o usuário mandou".
 *
 * Este módulo continua exportando a mesma API só pra não espalhar edição por
 * dezenas de callsites: `resolveCostPolicy()` devolve SEMPRE a mesma política.
 * Nenhum consumidor pode ramificar por tier — não há tier para ramificar.
 *
 * Consequência prática:
 *  - modelos lite sempre (piso de custo obrigatório do projeto);
 *  - nenhum passthrough entre orquestradores (`v3Isolated` sempre verdadeiro);
 *  - prompt único (sem variante slim).
 */

/** Compat de tipo: o modo é sempre `unified`; literais antigos ainda tipam. */
export type CostMode = string

/**
 * Política de custo — a única, imutável. Campos preservados por compatibilidade
 * de leitura; todos constantes.
 */
export interface CostPolicy {
  tier: CostMode
  lean: boolean
  liteModels: boolean
  intentCache: boolean
  slimPrompt: boolean
  v3Isolated: boolean
  diversifySecondary: boolean
}

const UNIFIED_POLICY: CostPolicy = Object.freeze({
  tier: 'unified' as CostMode,
  lean: true,
  liteModels: true,
  intentCache: true,
  slimPrompt: false,
  v3Isolated: true,
  diversifySecondary: true,
})

/** Sempre a mesma política. O argumento é ignorado (existe só por compat). */
export function resolveCostPolicy(_mode?: unknown): CostPolicy {
  return UNIFIED_POLICY
}

/** Compat: não há mais família de modos. */
export function isLeanFamily(_mode?: unknown): boolean {
  return true
}

/** Compat: o modo é sempre `unified` — sem leitura de app_settings, sem cache. */
export async function getCostMode(): Promise<CostMode> {
  return 'unified'
}

export async function getCostPolicy(): Promise<CostPolicy> {
  return UNIFIED_POLICY
}

export function invalidateCostModeCache(): void {
  /* no-op: não há mais cache de modo. */
}
