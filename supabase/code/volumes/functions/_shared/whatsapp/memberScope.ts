/**
 * Escopo do colaborador no WhatsApp — fonte ÚNICA.
 *
 * O WhatsApp roda com service_role (sem RLS), então o que o colaborador de uma
 * EMPRESA pode ver ou mexer é decidido aqui, pelas permissões da membership
 * dele NAQUELA organização (nunca por `profiles.organization_id` nem por papel
 * global em `user_roles`). Pessoal/Casal e dono da empresa: sem restrição.
 * Falha ao ler = fechado (restrito), porque vazar número da empresa é pior
 * do que negar uma consulta.
 */

export interface MemberScope {
  restricted: boolean
  canViewOrgFinance: boolean
  canViewOthers: boolean
  canViewCards: boolean
  canDelete: boolean
}

export const OPEN_SCOPE: MemberScope = {
  restricted: false,
  canViewOrgFinance: true,
  canViewOthers: true,
  canViewCards: true,
  canDelete: true,
}

const CLOSED_SCOPE: MemberScope = {
  restricted: true,
  canViewOrgFinance: false,
  canViewOthers: false,
  canViewCards: false,
  canDelete: false,
}

export const MEMBER_SCOPE_QUERY_NOTICE =
  'Consigo te mostrar só os seus lançamentos. Os números gerais da empresa ficam com os administradores.'

export const MEMBER_SCOPE_DELETE_NOTICE =
  'Excluir lançamentos da empresa é com um administrador. Se precisar, peça para quem cuida do financeiro.'

/** Decisão pura (testável): tipo do espaço + papel + permissões. */
export function decideMemberScope(input: {
  orgType: string | null | undefined
  role: string | null | undefined
  permissions: Record<string, unknown> | null | undefined
  found: boolean
}): MemberScope {
  const type = String(input.orgType ?? '').toLowerCase()
  if (type && type !== 'company') return OPEN_SCOPE
  if (!input.found) return CLOSED_SCOPE
  if (input.role === 'owner') return OPEN_SCOPE
  const p = input.permissions ?? {}
  const on = (k: string) => p[k] === true
  return {
    restricted: true,
    canViewOrgFinance: on('can_view_org_finance'),
    canViewOthers: on('can_view_others_entries'),
    canViewCards: on('can_view_categories_cards'),
    canDelete: on('can_delete_entries'),
  }
}

export async function loadMemberScope(
  supabase: any,
  userId: string | null | undefined,
  organizationId: string | null | undefined,
): Promise<MemberScope> {
  if (!supabase || !userId || !organizationId) return CLOSED_SCOPE
  try {
    const [orgRes, memRes] = await Promise.all([
      supabase.from('organizations').select('type').eq('id', organizationId).maybeSingle(),
      supabase
        .from('organization_memberships')
        .select('role, permissions')
        .eq('user_id', userId)
        .eq('organization_id', organizationId)
        .eq('active', true)
        .maybeSingle(),
    ])
    if (orgRes.error || memRes.error) return CLOSED_SCOPE
    return decideMemberScope({
      orgType: orgRes.data?.type ?? 'company',
      role: memRes.data?.role ?? null,
      permissions: (memRes.data?.permissions ?? null) as Record<string, unknown> | null,
      found: !!memRes.data,
    })
  } catch {
    return CLOSED_SCOPE
  }
}
