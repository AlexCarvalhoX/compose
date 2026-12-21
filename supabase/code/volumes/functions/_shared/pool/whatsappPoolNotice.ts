// deno-lint-ignore-file no-explicit-any
/**
 * Move I.49 — Portão e avisos de consumo de unidades no WhatsApp.
 *
 * Regras:
 *   - Cota esgotada (`pool_exhausted`) responde SEM chamar a IA (padrão I.20b
 *     e skill `economia-de-tokens`), nunca via `blockedAccessReply`/`resolveTurn`.
 *   - Toda cadência em horas/dias mora em `claimNotice` (`whatsapp_user_facts`).
 *   - Toda copy mora em `_shared/whatsapp/copy/poolExhausted.ts` (zero copy no
 *     `unified-pipeline.ts`).
 */
import { currentMonthBRT } from '../dateUtils.ts'
import { claimNotice } from '../whatsapp/noticeMemory.ts'
import {
  poolAddonUsageNoticeMessage,
  poolExhaustedMessage,
  poolExhaustedShortMessage,
  poolUsageNoticeMessage,
} from '../whatsapp/copy/poolExhausted.ts'
import { parseUnitsPerMessage } from '../unitsEstimate.ts'
import {
  poolEnforcementEnabled,
  readPoolUsageSnapshot,
  type PoolCheckBlock,
} from './checkPool.ts'

export const POOL_EXHAUSTED_NOTICE_TTL_SECONDS = 24 * 60 * 60
export const POOL_USAGE_BAND_TTL_SECONDS = 35 * 24 * 60 * 60
/** Avisos de 80%/100% só valem a partir da virada de dezembro (novembro teve régua antiga). */
export const POOL_USAGE_NOTICE_START_PERIOD = '2026-12'

/**
 * Mediana real de unidades por mensagem (banco). Qualquer falha devolve null:
 * o aviso sai sem estimativa, nunca com número chutado.
 */
export async function readUnitsPerMessage(supabase: any, organizationId: string): Promise<number | null> {
  try {
    if (typeof supabase?.rpc !== 'function') return null
    const { data, error } = await supabase.rpc('units_per_message_estimate', { p_organization_id: organizationId })
    if (error) return null
    return parseUnitsPerMessage(data).median
  } catch {
    return null
  }
}

/**
 * Devolve a fala fixa de cota esgotada sem gastar nenhuma inferência.
 * Aviso completo no máximo 1× por dia (`claimNotice`); nas demais mensagens
 * do mesmo dia devolve 1 linha honesta (nenhum usuário fica em silêncio).
 */
export async function resolvePoolExhaustedReply(
  supabase: any,
  args: {
    organizationId: string
    phone: string
    gate: PoolCheckBlock
    period?: string
    quote?: string | null
    messageType?: 'text' | 'audio' | 'image' | null
    receivedAt?: Date | string | number | null
  },
): Promise<string> {
  const period = args.period ?? currentMonthBRT()
  const claimed = await claimNotice(supabase, {
    organization_id: args.organizationId,
    phone: args.phone,
    key: `pool_exhausted:${period}`,
    ttlSeconds: POOL_EXHAUSTED_NOTICE_TTL_SECONDS,
    scope: 'org',
  })
  const ctx = {
    quote: args.quote,
    messageType: args.messageType,
    receivedAt: args.receivedAt,
    addonExhaustedOn: args.gate.addonExhaustedOn ?? null,
  }
  if (!claimed) return poolExhaustedShortMessage(ctx)
  return poolExhaustedMessage({
    ...ctx,
    unitsPerMessage: await readUnitsPerMessage(supabase, args.organizationId),
  })
}

/**
 * Avalia se a organização cruzou 80% ou 100% do pool efetivo no mês e, se
 * ainda não foi avisada nessa faixa (`claimNotice`), devolve o texto factual
 * para sair como aviso separado após o recibo.
 */
export async function maybeBuildPoolUsageNotice(
  supabase: any,
  args: {
    organizationId: string
    phone: string
    period?: string
  },
): Promise<{ band: 80 | 100; text: string; addonId?: string } | null> {
  const period = args.period ?? currentMonthBRT()
  if (period < POOL_USAGE_NOTICE_START_PERIOD) return null

  const snap = await readPoolUsageSnapshot(supabase, args.organizationId, { period })
  if (!snap || snap.unlimited) return null

  // Saldo do plano já acabou e a pessoa está gastando um pacote extra: o aviso
  // é do próprio pacote, 1× por pacote (a chave mensal já foi usada antes da compra).
  if (snap.addonInUse) {
    if (snap.addonBand !== 80) return null
    const claimedAddon = await claimNotice(supabase, {
      organization_id: args.organizationId,
      phone: args.phone,
      key: `pool_addon_usage_80:${snap.addonInUse.id}`,
      ttlSeconds: POOL_USAGE_BAND_TTL_SECONDS,
      scope: 'org',
    })
    if (!claimedAddon) return null
    return {
      band: 80,
      addonId: snap.addonInUse.id,
      text: poolAddonUsageNoticeMessage({
        purchased: snap.addonInUse.purchased,
        remaining: snap.addonInUse.remaining,
        purchasedAt: snap.addonInUse.purchasedAt,
        unitsPerMessage: await readUnitsPerMessage(supabase, args.organizationId),
      }),
    }
  }

  if (!snap.band) return null

  const claimed = await claimNotice(supabase, {
    organization_id: args.organizationId,
    phone: args.phone,
    key: `pool_usage_${snap.band}:${snap.period}`,
    ttlSeconds: POOL_USAGE_BAND_TTL_SECONDS,
    scope: 'org',
  })
  if (!claimed) return null

  return {
    band: snap.band,
    text: poolUsageNoticeMessage({
      band: snap.band,
      used: snap.used,
      pool: snap.pool,
      addonUnits: snap.addonUnits,
      enforced: poolEnforcementEnabled(),
      // Lida só aqui, depois do `claimNotice`: sem aviso, nenhuma consulta.
      unitsPerMessage: await readUnitsPerMessage(supabase, args.organizationId),
    }),
  }
}