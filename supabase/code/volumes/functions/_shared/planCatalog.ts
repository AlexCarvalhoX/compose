/**
 * Catálogo único de planos — NOME, família e situação de venda.
 * Espelho exato em supabase/functions/_shared/planCatalog.ts (guard de paridade).
 * Benefícios e limites NÃO moram aqui: saem do banco (`plan_limits` +
 * `plan_price_snapshots`). Preço: `pricing.ts`. PROIBIDO criar outra lista de
 * nomes de plano — guard `planCatalogSingleSource.contract.test.ts`.
 */
export type PlanFamily = 'personal' | 'couple' | 'company';

export interface PlanCatalogEntry {
  name: string;
  family: PlanFamily;
  /** Vendido hoje (grade V8). Antigos só reconhecem quem ainda não migrou. */
  sold: boolean;
  /** Plano vendido equivalente, para chave antiga. */
  successor?: string;
}

export const PLAN_CATALOG: Record<string, PlanCatalogEntry> = {
  pessoal: { name: 'Pessoal', family: 'personal', sold: true },
  pessoal_plus: { name: 'Pessoal+', family: 'personal', sold: true },
  casal: { name: 'Casal', family: 'couple', sold: true },
  casal_plus: { name: 'Casal+', family: 'couple', sold: true },
  empresarial: { name: 'Empresarial', family: 'company', sold: true },
  empresarial_plus: { name: 'Empresarial+', family: 'company', sold: true },
  pf_essencial: { name: 'Essencial', family: 'personal', sold: false, successor: 'pessoal' },
  pf_avancado: { name: 'Avançado', family: 'personal', sold: false, successor: 'pessoal_plus' },
  pf_casal: { name: 'Casal', family: 'couple', sold: false, successor: 'casal' },
  pf_ilimitado: { name: 'Ilimitado', family: 'couple', sold: false, successor: 'casal_plus' },
  pj_starter: { name: 'Starter', family: 'company', sold: false, successor: 'empresarial' },
  pj_business: { name: 'Business', family: 'company', sold: false, successor: 'empresarial_plus' },
  pj_enterprise: { name: 'Enterprise', family: 'company', sold: false, successor: 'empresarial_plus' },
};

/** Situações de acesso que não são plano. */
export const ACCESS_STATUS_NAMES: Record<string, string> = {
  trial: 'Teste grátis',
  expired_trial: 'Teste grátis vencido',
  suspended: 'Suspensa',
  gratuito: 'Gratuito',
};

export const FAMILY_NAMES: Record<PlanFamily, string> = {
  personal: 'Pessoal',
  couple: 'Casal',
  company: 'Empresa',
};

/** Nome oficial. Antigo vira "Pessoal+ (antigo: Avançado)". */
export function planName(key: string | null | undefined): string {
  if (!key) return '—';
  const entry = PLAN_CATALOG[key];
  if (entry) {
    if (entry.sold || !entry.successor) return entry.name;
    return `${PLAN_CATALOG[entry.successor].name} (antigo: ${entry.name})`;
  }
  return ACCESS_STATUS_NAMES[key] ?? key;
}

/** Planos vendidos hoje, na ordem oficial. */
export function soldPlans(family?: PlanFamily): string[] {
  return Object.entries(PLAN_CATALOG)
    .filter(([, e]) => e.sold && (!family || e.family === family))
    .map(([k]) => k);
}

/** Mapa chave→nome para quem precisa de Record (plano e situação). */
export const PLAN_DISPLAY_NAMES: Record<string, string> = Object.fromEntries(
  [...Object.keys(PLAN_CATALOG), ...Object.keys(ACCESS_STATUS_NAMES)].map((k) => [k, planName(k)]),
);
