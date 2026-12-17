import { applyFreeMonth } from './freeMonth.ts'
/**
 * apply-gift — Entrega real de presentes do Axia Lovecycle.
 *
 * Chamada server-to-server (via SERVICE_ROLE_KEY no header Authorization).
 * Idempotente por (user_id, moment_type, gift_type, applied_year).
 *
 * Tipos de presente suportados (ver lifecycle_gifts.gift_type):
 *   - free_month       : { days: number }       → estende organizations.trial_expires_at
 *   - bonus_credits    : { credits: number }    → cria credit_addons ativo (amount_paid=0)
 *   - addon_discount   : { discount_brl: number}→ cria credit_addons (50 créditos grátis)
 *   - badge            : { badge_slug, label }  → adiciona em profiles.badges
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { isBearerEqual } from '../_shared/safeEqual.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface ApplyGiftBody {
  user_id: string
  moment_type: string
  gift_type: 'free_month' | 'bonus_credits' | 'addon_discount' | 'badge'
  gift_value: Record<string, any>
  notes?: string
}

function endOfMonthPlusDays(extraDays = 90): string {
  const now = new Date()
  const eom = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59)
  eom.setDate(eom.getDate() + extraDays)
  return eom.toISOString()
}

async function applyBonusCredits(supabase: any, userId: string, giftId: string, value: any): Promise<Record<string, any>> {
  const credits = Math.max(1, Math.min(10000, Number(value?.credits ?? 100)))
  const { data: profile } = await supabase
    .from('profiles')
    .select('organization_id')
    .eq('user_id', userId)
    .maybeSingle()

  const orgId = profile?.organization_id
  if (!orgId) return { ok: false, reason: 'no_organization' }

  const { data, error } = await supabase
    .from('credit_addons')
    .insert({
      organization_id: orgId,
      user_id: userId,
      credits_purchased: credits,
      credits_remaining: credits,
      amount_paid: 0,
      status: 'active',
      payment_id: `gift:${giftId}`,
      expires_at: endOfMonthPlusDays(90),
    })
    .select('id')
    .single()

  if (error) return { ok: false, reason: `addon_insert_failed: ${error.message}` }

  return { ok: true, credit_addon_id: data.id, credits }
}

async function applyAddonDiscount(supabase: any, userId: string, giftId: string, value: any): Promise<Record<string, any>> {
  const credits = 50 // mesmo pacote do add-on pago
  const discountBrl = Number(value?.discount_brl ?? 9.9)
  const { data: profile } = await supabase
    .from('profiles')
    .select('organization_id')
    .eq('user_id', userId)
    .maybeSingle()

  const orgId = profile?.organization_id
  if (!orgId) return { ok: false, reason: 'no_organization' }

  const { data, error } = await supabase
    .from('credit_addons')
    .insert({
      organization_id: orgId,
      user_id: userId,
      credits_purchased: credits,
      credits_remaining: credits,
      amount_paid: 0,
      status: 'active',
      payment_id: `gift_discount:${giftId}`,
      expires_at: endOfMonthPlusDays(60),
    })
    .select('id')
    .single()

  if (error) return { ok: false, reason: `addon_insert_failed: ${error.message}` }

  return { ok: true, credit_addon_id: data.id, credits, discount_brl: discountBrl }
}

async function applyBadge(supabase: any, userId: string, value: any): Promise<Record<string, any>> {
  const slug = String(value?.badge_slug || '').trim()
  const label = String(value?.label || slug).trim()
  if (!slug) return { ok: false, reason: 'missing_badge_slug' }

  const { data: profile } = await supabase
    .from('profiles')
    .select('badges')
    .eq('user_id', userId)
    .maybeSingle()

  const current: Array<{ slug: string; label: string; awarded_at: string }> =
    Array.isArray(profile?.badges) ? profile.badges : []

  if (current.some((b) => b?.slug === slug)) {
    return { ok: true, already_owned: true, slug }
  }

  const next = [...current, { slug, label, awarded_at: new Date().toISOString() }]
  const { error } = await supabase
    .from('profiles')
    .update({ badges: next, updated_at: new Date().toISOString() })
    .eq('user_id', userId)

  if (error) return { ok: false, reason: `badge_update_failed: ${error.message}` }
  return { ok: true, slug, label, total_badges: next.length }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  // Auth: requer SERVICE_ROLE_KEY (server-to-server). Fail-closed.
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  if (!isBearerEqual(req, serviceKey)) {
    return new Response(JSON.stringify({ ok: false, reason: 'unauthorized' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let body: ApplyGiftBody
  try {
    body = await req.json()
  } catch {
    return new Response(JSON.stringify({ ok: false, reason: 'invalid_json' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  if (!body?.user_id || !body?.moment_type || !body?.gift_type) {
    return new Response(JSON.stringify({ ok: false, reason: 'missing_fields' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey)

  // 1. Idempotência: tenta inserir o gift; se conflitar (mesmo user+moment+gift_type+ano), pula efeitos.
  const { data: inserted, error: insErr } = await supabase
    .from('lifecycle_gifts')
    .insert({
      user_id: body.user_id,
      moment_type: body.moment_type,
      gift_type: body.gift_type,
      gift_value: body.gift_value || {},
      notes: body.notes || null,
    })
    .select('id, applied_year')
    .single()

  if (insErr) {
    // Conflito de unique = já entregue este ano
    if (String(insErr.code) === '23505' || /duplicate|unique/i.test(insErr.message)) {
      return new Response(
        JSON.stringify({ ok: true, already_applied: true, reason: 'already_granted_this_year' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({ ok: false, reason: `gift_insert_failed: ${insErr.message}` }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    )
  }

  // 2. Aplica efeito real
  let effects: Record<string, any> = { ok: false, reason: 'unknown_gift_type' }
  try {
    if (body.gift_type === 'free_month') {
      effects = await applyFreeMonth(supabase, body.user_id, body.gift_value)
    } else if (body.gift_type === 'bonus_credits') {
      effects = await applyBonusCredits(supabase, body.user_id, inserted.id, body.gift_value)
    } else if (body.gift_type === 'addon_discount') {
      effects = await applyAddonDiscount(supabase, body.user_id, inserted.id, body.gift_value)
    } else if (body.gift_type === 'badge') {
      effects = await applyBadge(supabase, body.user_id, body.gift_value)
    }
  } catch (e) {
    effects = { ok: false, reason: `effect_error: ${e instanceof Error ? e.message : String(e)}` }
  }

  // Se o efeito falhou, marca notes mas mantém a linha (admin investiga)
  if (!effects.ok) {
    await supabase
      .from('lifecycle_gifts')
      .update({ notes: `EFFECT_FAILED: ${effects.reason || 'unknown'}` })
      .eq('id', inserted.id)
  }

  return new Response(
    JSON.stringify({
      ok: true,
      already_applied: false,
      gift_id: inserted.id,
      applied_year: inserted.applied_year,
      applied_effects: effects,
    }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  )
})
