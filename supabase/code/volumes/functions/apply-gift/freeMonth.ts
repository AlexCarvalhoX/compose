/** Confirm the affected organization before reporting a free-month effect. */
export async function applyFreeMonth(supabase: any, userId: string, value: any): Promise<Record<string, any>> {
  const days = Math.max(1, Math.min(365, Number(value?.days ?? 30)))
  const { data: profile } = await supabase
    .from('profiles')
    .select('organization_id')
    .eq('user_id', userId)
    .maybeSingle()

  const orgId = profile?.organization_id
  if (!orgId) return { ok: false, reason: 'no_organization' }

  const { data: org, error: orgError } = await supabase
    .from('organizations')
    .select('trial_expires_at, plan_status')
    .eq('id', orgId)
    .maybeSingle()

  if (orgError || !org) return { ok: false, reason: 'organization_unavailable' }

  const now = new Date()
  const current = org?.trial_expires_at ? new Date(org.trial_expires_at) : null
  const base = current && current > now ? current : now
  const newExpires = new Date(base.getTime() + days * 86400_000)

  const { data: updated, error: updateError } = await supabase
    .from('organizations')
    .update({
      trial_expires_at: newExpires.toISOString(),
      plan_status: org?.plan_status === 'active' ? org.plan_status : 'trial',
      updated_at: now.toISOString(),
    })
    .eq('id', orgId)
    .select('id')
    .single()

  if (updateError || !updated?.id) return { ok: false, reason: 'free_month_not_applied' }

  return {
    ok: true,
    days_added: days,
    new_trial_expires_at: newExpires.toISOString(),
    organization_id: orgId,
  }
}

