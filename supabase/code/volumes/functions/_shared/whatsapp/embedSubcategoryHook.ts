/**
 * Fire-and-forget hook pra disparar embedding de uma subcategoria recém-criada
 * no edge `embed-subcategorias-backfill` (modo single-target).
 *
 * Usado tanto pelo auto-create do WhatsApp quanto pelo painel web.
 *
 * - Não bloqueia: erros são logados, nunca throw.
 * - Sem await: o caller segue normal.
 * - Idempotente: o edge skip se já existe embedding.
 */

export function enqueueSubcategoryEmbedding(args: {
  subcategoria_id: string
  organization_id?: string | null
  supabaseUrl?: string
  anonKey?: string
}): void {
  try {
    const subId = args.subcategoria_id
    if (!subId) return

    // Resolve URL/key — em edge runtime usa env vars, no painel web vem do client.
    const url = args.supabaseUrl ?? (typeof Deno !== 'undefined' ? Deno.env.get('SUPABASE_URL') : null)
    const key = args.anonKey ?? (typeof Deno !== 'undefined' ? Deno.env.get('SUPABASE_ANON_KEY') : null)
    if (!url || !key) return

    const body = JSON.stringify({
      subcategoria_id: subId,
      org_id: args.organization_id ?? undefined,
    })

    // Fire-and-forget: não awaita.
    fetch(`${url}/functions/v1/embed-subcategorias-backfill`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': key,
        'Authorization': `Bearer ${key}`,
      },
      body,
    })
      .then((r) => {
        if (!r.ok) {
          console.warn('[embed_hook] non-200', r.status, subId)
        }
      })
      .catch((e) => {
        console.warn('[embed_hook] failed:', (e as Error).message)
      })
  } catch (e) {
    console.warn('[embed_hook] threw:', (e as Error).message)
  }
}
