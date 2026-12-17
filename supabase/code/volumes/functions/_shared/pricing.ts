import { PLAN_DISPLAY_NAMES } from './planCatalog.ts'
/**
 * Espelho backend de `src/lib/pricing.ts`.
 *
 * MANTENHA em paridade estrita com o front. O teste
 * `tests/pricing-source-parity.test.ts` compara os dois arquivos
 * e quebra o CI em drift.
 */

/**
 * Preço mensal (BRL) — SOMENTE chaves canônicas da grade atual.
 *
 * Nome antigo (`pf_*`/`pj_*`) NÃO tem preço próprio: é resolvido por
 * `canonicalPlanKey`.
 */
export const PLAN_PRICES: Record<string, number> = {
  pessoal: 29.90,
  pessoal_plus: 49.90,
  casal: 49.90,
  casal_plus: 79.90,
  empresarial: 129.90,
  empresarial_plus: 199.90,
  trial: 0,
  suspended: 0,
};

/**
 * Preço TOTAL do ciclo anual (cobrança única por ano, BRL).
 *
 * Padrão das lojas: todo valor termina em 9,90 (~20% de economia sobre
 * 12× o mensal). Espelho de `src/lib/pricing.ts` — paridade vigiada em CI.
 */
export const PLAN_ANNUAL_PRICES: Record<string, number> = {
  pessoal: 289.90,
  pessoal_plus: 479.90,
  casal: 479.90,
  casal_plus: 769.90,
  empresarial: 1249.90,
  empresarial_plus: 1919.90,
};

/** Preço mensal de qualquer chave (legada ou canônica). */
export function planMonthlyPrice(planKey: string): number {
  return PLAN_PRICES[canonicalPlanKey(planKey)] ?? 0;
}

/** Preço TOTAL anual de qualquer chave (legada ou canônica). */
export function planAnnualPrice(planKey: string): number {
  return PLAN_ANNUAL_PRICES[canonicalPlanKey(planKey)] ?? 0;
}

/** Equivalente mensal de exibição do ciclo anual (total ÷ 12). */
export function annualMonthlyEquivalent(planKey: string): number {
  const total = planAnnualPrice(planKey);
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.round((total / 12) * 100) / 100;
}

/** Preço em centavos por ciclo. Fonte única para checkouts (Stripe/PIX). */
export function planPriceCents(planKey: string, cycle: 'monthly' | 'annual' = 'monthly'): number | null {
  const brl = cycle === 'annual' ? planAnnualPrice(planKey) : planMonthlyPrice(planKey);
  if (!Number.isFinite(brl) || (brl ?? 0) <= 0) return null;
  return Math.round((brl as number) * 100);
}

/**
 * Add-on de créditos avulsos (PIX).
 *
 * Régua única: o add-on compra UNIDADES do mesmo pool medido por `debit_units`,
 * válido por 30 dias corridos a partir da compra. PROIBIDO manter uma tabela
 * de "créditos" paralela.
 */
/**
 * Grade V8 → chaves canônicas de plano. As chaves antigas (`pf_*`/`pj_*`)
 * continuam válidas como ALIAS enquanto houver organização não migrada.
 */
export const PLAN_KEY_ALIASES: Record<string, string> = {
  pf_essencial: 'pessoal',
  pf_casal: 'casal',
  pf_avancado: 'pessoal_plus',
  pf_ilimitado: 'casal_plus',
  pj_starter: 'empresarial',
  pj_business: 'empresarial_plus',
  pj_enterprise: 'empresarial_plus',
};

/** Normaliza qualquer chave (legada ou nova) para a chave canônica da grade V8. */
export function canonicalPlanKey(planKey: string): string {
  return PLAN_KEY_ALIASES[planKey] ?? planKey;
}

export type CreditAddonKey = 'pack_500' | 'pack_1000';

export interface CreditAddonPack {
  readonly key: CreditAddonKey;
  readonly units: number;
  /** Nome oficial do pacote (espelhado na App Store e Google Play). */
  readonly label: string;
  readonly priceCents: number;
  readonly priceBrl: number;
  /** Destaque na vitrine (melhor custo por unidade). */
  readonly featured?: boolean;
}

/**
 * Pacotes de unidades extras (PIX, válidos por 30 dias corridos).
 * Espelho de `src/lib/pricing.ts` — paridade vigiada em CI.
 */
export const CREDIT_ADDON_PACKS: readonly CreditAddonPack[] = [
  { key: 'pack_500', units: 500, label: '+500 Unidades Axia', priceCents: 990, priceBrl: 9.90 },
  { key: 'pack_1000', units: 1000, label: '+1.000 Unidades Axia', priceCents: 1490, priceBrl: 14.90, featured: true },
] as const;

/** Resolve um pacote pela chave (null se a chave não existir). */
export function findCreditAddonPack(key: string): CreditAddonPack | null {
  return CREDIT_ADDON_PACKS.find((p) => p.key === key) ?? null;
}

/** Menor pacote de unidades extras (ex.: "a partir de R$ 9,90"). */
export const CREDIT_ADDON_MIN_PACK: CreditAddonPack = CREDIT_ADDON_PACKS[0];

/** Pacote principal de unidades extras (1.000 unid / R$ 14,90). */
export const CREDIT_ADDON = {
  units: 1000,
  priceCents: 1490,
} as const;

/** Validade do add-on em dias corridos a partir da compra. */
export const CREDIT_ADDON_VALIDITY_DAYS = 30;

/** Preço do pacote principal em BRL (número), derivado da fonte única. */
export const CREDIT_ADDON_PRICE_BRL: number = CREDIT_ADDON.priceCents / 100;

/** Menor preço de pacote extra em BRL (número), derivado da fonte única. */
export const CREDIT_ADDON_MIN_PRICE_BRL: number = CREDIT_ADDON_MIN_PACK.priceCents / 100;

/** Instante de vencimento de um add-on comprado em `from` (30 dias corridos). */
export function addonExpiresAt(from: Date = new Date()): Date {
  return new Date(from.getTime() + CREDIT_ADDON_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Add-on de guarda de comprovantes (meses extras de armazenamento).
 * Espelho de `src/lib/pricing.ts` — MESMO preço em Stripe e PIX.
 */
export const RETENTION_ADDON_PRICE_CENTS: Record<number, number> = {
  24: 490,
  36: 990,
};

export const RETENTION_MONTHS_OPTIONS: readonly number[] = [12, 24, 36];

export function retentionAddonPriceBRL(months: number): number {
  return (RETENTION_ADDON_PRICE_CENTS[months] ?? 0) / 100;
}

export const PF_PLAN_ORDER: readonly string[] = [
  'pessoal',
  'pessoal_plus',
  'casal',
  'casal_plus',
];

export const PLAN_SHORT_LABELS: Record<string, string> = PLAN_DISPLAY_NAMES;

export const PLAN_MIN_PRICE: number = PF_PLAN_ORDER
  .map((k) => PLAN_PRICES[k])
  .filter((v): v is number => Number.isFinite(v) && v > 0)
  .reduce((min, v) => Math.min(min, v), Infinity);

export function formatBRLNumber(v: number): string {
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatBRL(v: number): string {
  return `R$ ${formatBRLNumber(v)}`;
}

export function formatMinPriceCopy(): string {
  return `${formatBRL(PLAN_MIN_PRICE)}/mês`;
}

export function formatPlanPriceCopy(planKey: string): string {
  // Nome antigo (`pf_*`/`pj_*`) não tem preço próprio: resolve pelo alias.
  const price = planMonthlyPrice(planKey);
  return `${formatBRL(price)}/mês`;
}

// =========================================================
// PR-A2 — Dynamic snapshot readers (Planos v8) — backend
// =========================================================
// Espelho do frontend. Usa service_role pra ler snapshots + app_settings.
// Cache em memória por instância (5min). Reset via `_invalidatePricingCache()`.

import { createClient } from 'npm:@supabase/supabase-js@2.95.3';

export type PlanSnapshot = {
  plan_key: string;
  display_name: string;
  price_cents: number;
  price_brl: number;
  currency: string;
  seats: number;
  units_pool: number;
  stripe_price_id: string | null;
};

export const DEFAULT_USD_PER_UNIT = 0.0006;

const SNAPSHOT_TTL_MS = 5 * 60 * 1000;
let _snapshotCache: { at: number; data: Map<string, PlanSnapshot> } | null = null;
let _usdPerUnitCache: { at: number; value: number } | null = null;
let _sbClient: ReturnType<typeof createClient> | null = null;

function _client() {
  if (_sbClient) return _sbClient;
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  _sbClient = createClient(url, key, { auth: { persistSession: false } });
  return _sbClient;
}

async function _loadSnapshots(): Promise<Map<string, PlanSnapshot>> {
  const map = new Map<string, PlanSnapshot>();
  try {
    const { data, error } = await _client()
      .from('plan_price_snapshots')
      .select('plan_key, display_name, price_cents, currency, seats, units_pool, stripe_price_id')
      .eq('is_current', true)
      .eq('billing_period', 'monthly');
    if (error || !data) return map;
    for (const row of data as Array<{
      plan_key: string;
      display_name: string;
      price_cents: number;
      currency: string;
      seats: number;
      units_pool: number;
      stripe_price_id: string | null;
    }>) {
      map.set(row.plan_key, {
        plan_key: row.plan_key,
        display_name: row.display_name,
        price_cents: row.price_cents,
        price_brl: row.price_cents / 100,
        currency: row.currency,
        seats: row.seats,
        units_pool: row.units_pool,
        stripe_price_id: row.stripe_price_id,
      });
    }
  } catch {
    /* fallback: mapa vazio; caller deve cair em PLAN_PRICES estático */
  }
  return map;
}

export async function getPlanSnapshots(force = false): Promise<Map<string, PlanSnapshot>> {
  const now = Date.now();
  if (!force && _snapshotCache && now - _snapshotCache.at < SNAPSHOT_TTL_MS) {
    return _snapshotCache.data;
  }
  const data = await _loadSnapshots();
  _snapshotCache = { at: Date.now(), data };
  return data;
}

export async function getPlanSnapshot(planKey: string): Promise<PlanSnapshot | null> {
  const all = await getPlanSnapshots();
  return all.get(planKey) ?? null;
}

export async function getUsdPerUnit(force = false): Promise<number> {
  const now = Date.now();
  if (!force && _usdPerUnitCache && now - _usdPerUnitCache.at < SNAPSHOT_TTL_MS) {
    return _usdPerUnitCache.value;
  }
  try {
    const { data } = await _client()
      .from('app_settings')
      .select('value')
      .eq('key', 'pricing.usd_per_unit')
      .maybeSingle();
    // deno-lint-ignore no-explicit-any
    const raw = (data as any)?.value?.value;
    const parsed = typeof raw === 'number' ? raw : Number(raw);
    const value = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_USD_PER_UNIT;
    _usdPerUnitCache = { at: Date.now(), value };
    return value;
  } catch {
    return DEFAULT_USD_PER_UNIT;
  }
}

/**
 * Converte custo bruto USD → unidades a debitar do pool.
 * Regra: `ceil(usd / usdPerUnit)`, mínimo 1 quando `usd > 0`.
 */
export function unitsFromUsd(usdCost: number, usdPerUnit: number = DEFAULT_USD_PER_UNIT): number {
  if (!Number.isFinite(usdCost) || usdCost <= 0) return 0;
  const per = Number.isFinite(usdPerUnit) && usdPerUnit > 0 ? usdPerUnit : DEFAULT_USD_PER_UNIT;
  return Math.max(1, Math.ceil(usdCost / per));
}

export function _invalidatePricingCache(): void {
  _snapshotCache = null;
  _usdPerUnitCache = null;
}

// =========================================================
// Composição estratégica do preço (base + assentos + pool)
// =========================================================
// Regra única: o preço de um espaço NUNCA é um número solto. Ele é composto
// por base (o que o espaço é) + assentos além do incluso + pool de unidades
// (já embutido na base do plano). Descontos incidem SÓ sobre a base — assento
// e pool são custo real e não recebem desconto.
//
// ESPELHO ESTRITO entre `src/lib/pricing.ts` e
// `supabase/functions/_shared/pricing.ts` — guard `tests/pricing-composition.test.ts`.

/** Família do espaço, usada para decidir o desconto de combo. */
export type SpaceFamily = 'personal' | 'couple' | 'company';

export function spaceFamily(planKey: string): SpaceFamily {
  const key = canonicalPlanKey(planKey);
  if (key.startsWith('empresarial')) return 'company';
  if (key.startsWith('casal')) return 'couple';
  return 'personal';
}

/** Preço mensal do assento extra (além dos inclusos no plano), em BRL. */
export const SEAT_PRICE_BRL: Record<SpaceFamily, number> = {
  personal: 14.90,
  couple: 14.90,
  company: 19.90,
};

/** Teto de desconto total sobre a base, somando combo + anual. */
export const MAX_BASE_DISCOUNT_PCT = 0.50;

/** Desconto de combo sobre a BASE do espaço adicional. */
export const COMBO_DISCOUNT_PCT: Record<string, number> = {
  'couple+company': 0.40,
  'company+couple': 0.40,
  'personal+company': 0.30,
  'company+personal': 0.30,
  'personal+couple': 0.20,
  'couple+personal': 0.20,
  'personal+personal': 0.20,
  'couple+couple': 0.20,
  'company+company': 0.20,
};

/**
 * Desconto do combo: `planKey` é o espaço ADICIONAL, `comboWith` é o espaço
 * já ativo do mesmo titular. Sem combo, zero.
 */
export function comboDiscountPct(planKey: string, comboWith?: string | null): number {
  if (!comboWith) return 0;
  const a = spaceFamily(planKey);
  const b = spaceFamily(comboWith);
  const basePrice = PLAN_PRICES[canonicalPlanKey(planKey)] ?? 0;
  const otherPrice = PLAN_PRICES[canonicalPlanKey(comboWith)] ?? 0;
  // O espaço mais caro paga cheio; só o adicional recebe desconto.
  if (basePrice > otherPrice) return 0;
  return COMBO_DISCOUNT_PCT[`${a}+${b}`] ?? 0;
}

/** Desconto do ciclo anual, derivado da própria grade (nunca escrito à mão). */
export function annualDiscountPct(planKey: string): number {
  const key = canonicalPlanKey(planKey);
  const monthly = PLAN_PRICES[key] ?? 0;
  const annualTotal = PLAN_ANNUAL_PRICES[key] ?? 0;
  if (monthly <= 0 || annualTotal <= 0 || annualTotal >= monthly * 12) return 0;
  return (monthly - annualTotal / 12) / monthly;
}

export interface ComposePriceInput {
  planKey: string;
  cycle?: 'monthly' | 'annual';
  /** Assentos além dos inclusos no plano. */
  extraSeats?: number;
  /** Plano do outro espaço ativo do MESMO titular, se houver. */
  comboWith?: string | null;
}

export interface ComposedPrice {
  planKey: string;
  cycle: 'monthly' | 'annual';
  /** Base cheia do plano (mensal). */
  baseBrl: number;
  comboPct: number;
  annualPct: number;
  /** Desconto efetivo aplicado à base, já com teto. */
  effectiveDiscountPct: number;
  discountedBaseBrl: number;
  extraSeats: number;
  seatUnitBrl: number;
  seatsBrl: number;
  /** Total mensal a cobrar. */
  totalBrl: number;
  totalCents: number;
}

/** Fonte única de preço praticado. Todo checkout (Stripe/PIX) passa por aqui. */
export function composePlanPrice(input: ComposePriceInput): ComposedPrice {
  const key = canonicalPlanKey(input.planKey);
  const cycle = input.cycle ?? 'monthly';
  const baseBrl = PLAN_PRICES[key] ?? 0;
  const comboPct = comboDiscountPct(key, input.comboWith);
  const annualPct = cycle === 'annual' ? annualDiscountPct(key) : 0;
  // Descontos compõem multiplicativamente e respeitam o teto da base.
  const combined = 1 - (1 - comboPct) * (1 - annualPct);
  const effectiveDiscountPct = Math.min(MAX_BASE_DISCOUNT_PCT, combined);
  const discountedBaseBrl = round2(baseBrl * (1 - effectiveDiscountPct));
  const extraSeats = Math.max(0, Math.trunc(input.extraSeats ?? 0));
  const seatUnitBrl = SEAT_PRICE_BRL[spaceFamily(key)];
  const seatsBrl = round2(extraSeats * seatUnitBrl);
  const totalBrl = round2(discountedBaseBrl + seatsBrl);
  return {
    planKey: key,
    cycle,
    baseBrl,
    comboPct,
    annualPct,
    effectiveDiscountPct,
    discountedBaseBrl,
    extraSeats,
    seatUnitBrl,
    seatsBrl,
    totalBrl,
    totalCents: Math.round(totalBrl * 100),
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
