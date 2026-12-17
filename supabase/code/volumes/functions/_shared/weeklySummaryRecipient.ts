export interface WeeklySummaryRecipient {
  userId: string
  phone: string
  source: 'org_owner' | 'fallback_profile'
}

export type WeeklySummaryRecipientResult =
  | { recipient: WeeklySummaryRecipient; reason: 'ok' }
  | { recipient: null; reason: 'no_owner' | 'no_phone' }

const cleanPhone = (phone: string | null | undefined) => String(phone || '').replace(/\D/g, '')

/**
 * Resolves the WhatsApp recipient for weekly summaries without relying on
 * embedded PostgREST joins. Historical regression: the implicit
 * user_roles → profiles join returned no rows for valid org owners, causing
 * weekly summaries to skip real eligible organizations as `no_owner`.
 */
export async function resolveWeeklySummaryRecipient(
  supabase: any,
  orgId: string,
): Promise<WeeklySummaryRecipientResult> {
  const { data: fallbackProfiles, error: fallbackError } = await supabase
    .from('profiles')
    .select('user_id, phone_normalized, phone, organization_id, last_active_at, created_at')
    .eq('organization_id', orgId)
    .limit(25)

  if (fallbackError) {
    console.error('[weekly-summary] fallback profile lookup error', { orgId, error: fallbackError })
  }

  const orgProfiles = fallbackProfiles || []
  const orgUserIds = Array.from(new Set(orgProfiles.map((profile: any) => profile.user_id).filter(Boolean)))
  let hasOwnerRole = false

  if (orgUserIds.length > 0) {
    const { data: ownerRows, error: ownerError } = await supabase
      .from('user_roles')
      .select('user_id')
      .eq('role', 'org_owner')
      .in('user_id', orgUserIds)

    if (ownerError) {
      console.error('[weekly-summary] owner role lookup error', { orgId, error: ownerError })
    }

    const ownerIds = new Set((ownerRows || []).map((row: any) => row.user_id).filter(Boolean))
    hasOwnerRole = ownerIds.size > 0

    const ownerProfile = orgProfiles.find((profile: any) => ownerIds.has(profile.user_id) && cleanPhone(profile.phone_normalized || profile.phone).length >= 10)
    if (ownerProfile) {
      return {
        recipient: {
          userId: ownerProfile.user_id,
          phone: cleanPhone(ownerProfile.phone_normalized || ownerProfile.phone),
          source: 'org_owner',
        },
        reason: 'ok',
      }
    }
  }

  const fallbackProfile = orgProfiles
    .sort((a: any, b: any) => String(b.last_active_at || b.created_at || '').localeCompare(String(a.last_active_at || a.created_at || '')))
    .find((profile: any) => cleanPhone(profile.phone_normalized || profile.phone).length >= 10)

  if (fallbackProfile) {
    return {
      recipient: {
        userId: fallbackProfile.user_id,
        phone: cleanPhone(fallbackProfile.phone_normalized || fallbackProfile.phone),
        source: 'fallback_profile',
      },
      reason: 'ok',
    }
  }

  return { recipient: null, reason: hasOwnerRole ? 'no_phone' : 'no_owner' }
}