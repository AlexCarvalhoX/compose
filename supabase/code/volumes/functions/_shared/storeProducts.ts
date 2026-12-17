/**
 * Identificadores das assinaturas nas lojas — espelho do app.
 *
 * FONTE ÚNICA no servidor. Precisa resolver EXATAMENTE os mesmos IDs que
 * `src/lib/store/storeProducts.ts` pede à loja, senão a pessoa é cobrada e
 * o plano não é liberado (foi o caso do Empresarial Anual).
 */

export type StoreCycle = 'monthly' | 'annual';

export const STORE_PLAN_KEYS = [
  'pessoal',
  'pessoal_plus',
  'casal',
  'casal_plus',
  'empresarial',
  'empresarial_plus',
] as const;

export type StorePlanKey = (typeof STORE_PLAN_KEYS)[number];

/** Exceção real do App Store Connect: ID não editável depois de criado. */
export function storeProductId(planKey: StorePlanKey, cycle: StoreCycle): string {
  if (planKey === 'empresarial' && cycle === 'annual') return 'axia_empresarial_annual1';
  return `axia_${planKey}_${cycle === 'annual' ? 'annual' : 'monthly'}`;
}

export const ALL_STORE_PRODUCT_IDS: string[] = STORE_PLAN_KEYS.flatMap((plan) => [
  storeProductId(plan, 'monthly'),
  storeProductId(plan, 'annual'),
]);

export function parseStoreProductId(
  productId: string,
): { planKey: StorePlanKey; cycle: StoreCycle } | null {
  const trimmed = (productId ?? '').trim();
  if (trimmed === 'axia_empresarial_annual1') {
    return { planKey: 'empresarial', cycle: 'annual' };
  }
  const match = /^axia_(.+)_(monthly|annual)$/.exec(trimmed);
  if (!match) return null;
  const planKey = match[1] as StorePlanKey;
  if (!STORE_PLAN_KEYS.includes(planKey)) return null;
  return { planKey, cycle: match[2] as StoreCycle };
}

/** Pacotes extras de unidades (produtos consumíveis nas lojas). */
export type StoreAddonKey = 'pack_500' | 'pack_1000';

export const STORE_ADDON_KEYS: readonly StoreAddonKey[] = ['pack_500', 'pack_1000'] as const;

export function storeAddonProductId(packKey: StoreAddonKey): string {
  return packKey === 'pack_500' ? 'axia_addon_500' : 'axia_addon_1000';
}

export const ALL_STORE_ADDON_IDS: string[] = STORE_ADDON_KEYS.map(storeAddonProductId);

export function parseStoreAddonProductId(
  productId: string,
): { packKey: StoreAddonKey; units: number } | null {
  const trimmed = (productId ?? '').trim();
  if (trimmed === 'axia_addon_500') return { packKey: 'pack_500', units: 500 };
  if (trimmed === 'axia_addon_1000') return { packKey: 'pack_1000', units: 1000 };
  return null;
}
