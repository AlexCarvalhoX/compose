/**
 * Prova de titularidade da cobrança de um espaço.
 *
 * Regra do projeto: permissão de gestão/cobrança sai de `organization_memberships`
 * (`role = 'owner' AND active = true`), nunca apenas de `profiles.organization_id`.
 */
export const BILLING_OWNER_ONLY_MESSAGE =
  "Só quem assina este espaço pode gerenciar a cobrança.";

export async function isOrgBillingOwner(
  serviceClient: any,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  if (!userId || !organizationId) return false;

  // `organization_memberships` não tem coluna `id` (chave é user_id + organization_id).
  // Falha de leitura nega: a compatibilidade com espaço antigo só vale quando a
  // consulta CONFIRMA que não existe dono ativo.
  const { data: membership, error: membershipError } = await serviceClient
    .from("organization_memberships")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("user_id", userId)
    .eq("role", "owner")
    .eq("active", true)
    .maybeSingle();

  if (membershipError) {
    console.error("[org_billing_owner_lookup_failed]", { step: "membership", code: membershipError.code });
    return false;
  }
  if (membership) return true;
  const { data: anyOwner, error: anyOwnerError } = await serviceClient
    .from("organization_memberships")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("role", "owner")
    .eq("active", true)
    .limit(1)
    .maybeSingle();

  if (anyOwnerError) {
    console.error("[org_billing_owner_lookup_failed]", { step: "any_owner", code: anyOwnerError.code });
    return false;
  }
  if (anyOwner) return false;

  const { data: org, error: orgError } = await serviceClient
    .from("organizations")
    .select("created_by")
    .eq("id", organizationId)
    .maybeSingle();

  if (orgError) {
    console.error("[org_billing_owner_lookup_failed]", { step: "organization", code: orgError.code });
    return false;
  }
  return !!org?.created_by && org.created_by === userId;
}
