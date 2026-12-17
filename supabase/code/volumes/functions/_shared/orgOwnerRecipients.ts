/**
 * Quem recebe um aviso operacional da organização são TODOS os donos com
 * telefone — nunca "o primeiro que apareceu".
 *
 * Pertencer é vínculo: a lista sai de `organization_memberships` (papel de
 * dono) complementada por `user_roles` (`org_owner`). PROIBIDO derivar a lista
 * de `profiles.organization_id` — essa coluna é só o espaço aberto na tela, e
 * um dono com o espaço pessoal aberto ficaria de fora do aviso.
 */
export interface OrgOwnerRecipient {
  userId: string
  phone: string
  source: 'membership_owner' | 'role_owner'
}

export type OrgOwnerRecipientsResult = {
  recipients: OrgOwnerRecipient[]
  reason: 'ok' | 'no_owner' | 'no_phone'
}

const cleanPhone = (phone: string | null | undefined) => String(phone || '').replace(/\D/g, '')

export async function resolveOrgOwnerRecipients(
  supabase: any,
  orgId: string,
): Promise<OrgOwnerRecipientsResult> {
  const sources = new Map<string, OrgOwnerRecipient['source']>()

  const { data: memberships, error: membershipError } = await supabase
    .from('organization_memberships')
    .select('user_id, role, active')
    .eq('organization_id', orgId)
    .eq('role', 'owner')
    .limit(50)

  if (membershipError) {
    console.error('[org-owners] membership lookup error', { orgId, error: membershipError })
  }

  for (const row of (memberships || [])) {
    if (row?.active === false) continue
    if (row?.user_id) sources.set(String(row.user_id), 'membership_owner')
  }

  // Complemento histórico: orgs criadas antes do vínculo explícito guardam o
  // dono só em `user_roles`.
  const { data: roleRows, error: roleError } = await supabase
    .from('user_roles')
    .select('user_id')
    .eq('role', 'org_owner')
    .limit(500)

  if (roleError) {
    console.error('[org-owners] role lookup error', { orgId, error: roleError })
  }

  const roleOwnerIds = new Set((roleRows || []).map((row: any) => String(row.user_id)).filter(Boolean))

  const { data: memberRows } = await supabase
    .from('organization_memberships')
    .select('user_id, active')
    .eq('organization_id', orgId)
    .limit(200)

  for (const row of (memberRows || [])) {
    if (row?.active === false) continue
    const uid = String(row?.user_id || '')
    if (uid && roleOwnerIds.has(uid) && !sources.has(uid)) sources.set(uid, 'role_owner')
  }

  const userIds = Array.from(sources.keys())
  if (userIds.length === 0) return { recipients: [], reason: 'no_owner' }

  const { data: profiles, error: profileError } = await supabase
    .from('profiles')
    .select('user_id, phone_normalized, phone')
    .in('user_id', userIds)

  if (profileError) {
    console.error('[org-owners] profile lookup error', { orgId, error: profileError })
  }

  const seenPhones = new Set<string>()
  const recipients: OrgOwnerRecipient[] = []

  for (const profile of (profiles || [])) {
    const uid = String(profile?.user_id || '')
    const phone = cleanPhone(profile?.phone_normalized || profile?.phone)
    if (!uid || phone.length < 10 || seenPhones.has(phone)) continue
    seenPhones.add(phone)
    recipients.push({ userId: uid, phone, source: sources.get(uid) || 'membership_owner' })
  }

  if (recipients.length === 0) return { recipients: [], reason: 'no_phone' }
  return { recipients, reason: 'ok' }
}
