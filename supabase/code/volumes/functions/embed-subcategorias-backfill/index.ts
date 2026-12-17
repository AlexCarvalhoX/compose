// Backfill de embeddings de subcategorias.
//
// Modos:
//   1. ORG-TARGET:  { org_id, force? } — embeda todas subs visíveis à org.
//   2. SINGLE:      { subcategoria_id, org_id? } — embeda uma sub específica.
//   3. GLOBAL-LOOP: { only_missing: true } — varre TODAS as orgs ativas e
//      cobre subs sem embedding. Usado pelo cron diário (03:15 BRT).
//
// Idempotente: se já existe embedding pra (subcategoria, org, model), pula.
// Robustez: try/catch por org evita que uma org com erro derrube o loop global.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { embedText, buildSubcategoryEmbeddingText } from '../_shared/aiEmbedding.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const MODEL = 'gemini-embedding-001'

interface Sub {
  id: string
  nome: string
  categoria_slug: string
  categoria_nome: string
}

async function loadSubsForOrg(admin: any, orgId: string): Promise<Sub[]> {
  const { data: subsRaw, error: subsErr } = await admin.rpc('get_subcategories_for_org', { p_org_id: orgId })
  if (subsErr) throw new Error(subsErr.message)
  const { data: catsRaw } = await admin.rpc('get_categories_for_org', { p_org_id: orgId })
  const catByName = new Map<string, string>()
  for (const c of (catsRaw ?? []) as any[]) {
    const slug = c.slug ?? String(c.nome ?? '').toLowerCase()
    catByName.set(slug, c.nome ?? slug)
  }
  return ((subsRaw ?? []) as any[]).map((s) => ({
    id: s.id as string,
    nome: s.nome as string,
    categoria_slug: s.categoria as string,
    categoria_nome: catByName.get(s.categoria) ?? s.categoria,
  })).filter((s) => s.id && s.nome)
}

async function embedSubsForOrg(
  admin: any, orgId: string, subs: Sub[], force: boolean,
): Promise<{ processed: number; skipped: number; errors: number; total: number }> {
  if (subs.length === 0) return { processed: 0, skipped: 0, errors: 0, total: 0 }

  let existingIds = new Set<string>()
  if (!force) {
    const { data: existing } = await admin
      .from('subcategoria_embeddings')
      .select('subcategoria_id')
      .eq('organization_id', orgId)
      .eq('model', MODEL)
    existingIds = new Set(((existing ?? []) as any[]).map((r) => r.subcategoria_id as string))
  }

  let processed = 0, skipped = 0, errors = 0
  for (const sub of subs) {
    if (!force && existingIds.has(sub.id)) { skipped++; continue }
    const text = buildSubcategoryEmbeddingText({
      subcategoria_nome: sub.nome,
      categoria_nome: sub.categoria_nome,
    })
    const vec = await embedText(text, { logErrors: false })
    if (!vec) { errors++; continue }
    const { error: upErr } = await admin
      .from('subcategoria_embeddings')
      .upsert({
        subcategoria_id: sub.id,
        organization_id: orgId,
        embedding: vec as any,
        text_source: text,
        model: MODEL,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'subcategoria_id,organization_id,model' })
    if (upErr) { errors++; continue }
    processed++
  }
  return { processed, skipped, errors, total: subs.length }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  const unauthorized = await requireCronAuth(req, corsHeaders)
  if (unauthorized) return unauthorized


  try {
    const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
    const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const admin = createClient(SUPABASE_URL, SERVICE_KEY)

    const body = await req.json().catch(() => ({}))
    const orgId: string | undefined = body?.org_id
    const subId: string | undefined = body?.subcategoria_id
    const force: boolean = body?.force === true
    const onlyMissing: boolean = body?.only_missing === true || (!orgId && !subId)

    // ── Modo SINGLE: embeda uma subcategoria específica ────────────────────
    if (subId) {
      const { data: subRow, error } = await admin
        .from('subcategorias')
        .select('id, nome, categoria, organization_id')
        .eq('id', subId)
        .maybeSingle()
      if (error || !subRow) {
        return new Response(JSON.stringify({ ok: false, error: error?.message ?? 'subcategoria not found' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const targetOrg = orgId ?? subRow.organization_id
      if (!targetOrg) {
        return new Response(JSON.stringify({ ok: false, error: 'org_id required for native subcategoria' }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const { data: catRow } = await admin
        .from('categorias')
        .select('nome')
        .eq('slug', subRow.categoria)
        .maybeSingle()
      const sub: Sub = {
        id: subRow.id,
        nome: subRow.nome,
        categoria_slug: subRow.categoria,
        categoria_nome: (catRow?.nome ?? subRow.categoria) as string,
      }
      const result = await embedSubsForOrg(admin, targetOrg, [sub], force)
      return new Response(JSON.stringify({ ok: true, mode: 'single', org_id: targetOrg, ...result }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // ── Modo ORG-TARGET: embeda todas subs visíveis à org ──────────────────
    if (orgId) {
      const subs = await loadSubsForOrg(admin, orgId)
      const result = await embedSubsForOrg(admin, orgId, subs, force)
      return new Response(JSON.stringify({ ok: true, mode: 'org', org_id: orgId, ...result, model: MODEL }), {
        status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // ── Modo GLOBAL-LOOP: varre TODAS as orgs (catálogo é dado da org, não
    // decisão de acesso — nunca filtrar por plano/status aqui) ─────────────
    const orgs: { id: string }[] = []
    const PAGE = 500
    for (let from = 0; ; from += PAGE) {
      const { data, error: orgsErr } = await admin
        .from('organizations')
        .select('id')
        .order('id')
        .range(from, from + PAGE - 1)
      if (orgsErr) {
        console.error('[embed-backfill] orgs query failed:', orgsErr.message)
        return new Response(JSON.stringify({ ok: false, error: orgsErr.message }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      orgs.push(...((data ?? []) as { id: string }[]))
      if (!data || data.length < PAGE) break
    }

    const summary = {
      orgs_total: (orgs ?? []).length,
      orgs_ok: 0,
      orgs_failed: 0,
      processed_total: 0,
      skipped_total: 0,
      errors_total: 0,
      only_missing: onlyMissing,
    }
    for (const o of (orgs ?? []) as any[]) {
      try {
        const subs = await loadSubsForOrg(admin, o.id)
        // Em loop global: force=false sempre (cron diário não deve reembedar).
        const r = await embedSubsForOrg(admin, o.id, subs, false)
        summary.orgs_ok++
        summary.processed_total += r.processed
        summary.skipped_total += r.skipped
        summary.errors_total += r.errors
      } catch (e) {
        summary.orgs_failed++
        console.warn('[embed-backfill] org failed:', o.id, (e as Error).message)
      }
    }
    return new Response(JSON.stringify({ ok: true, mode: 'global_loop', ...summary, model: MODEL }), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: (e as Error).message }), {
      status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
