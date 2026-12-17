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

  // A tabela não tem coluna `id` (PK composta user_id + organization_id):
  // selecionar `id` faz o PostgREST errar e todo dono ≠ created_by era barrado.
  const { data: membership, error: membershipError } = await serviceClient
    .from("organization_memberships")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("user_id", userId)
    .eq("role", "owner")
    .eq("active", true)
    .maybeSingle();

  if (membershipError) {
    console.warn("[orgBillingOwner] membership lookup failed:", membershipError.message);
  }
  if (membership?.user_id) return true;

  // Compatibilidade com organização legada sem linha owner populada, mas
  // somente se o usuário ainda for membro ativo ou o criador original sem outro dono.
  const { data: anyOwner, error: anyOwnerError } = await serviceClient
    .from("organization_memberships")
    .select("user_id")
    .eq("organization_id", organizationId)
    .eq("role", "owner")
    .eq("active", true)
    .limit(1)
    .maybeSingle();

  if (anyOwnerError) {
    console.warn("[orgBillingOwner] any-owner lookup failed:", anyOwnerError.message);
  }
  if (anyOwner?.user_id) return false;

  const { data: org } = await serviceClient
    .from("organizations")
    .select("created_by")
    .eq("id", organizationId)
    .maybeSingle();

  return org?.created_by === userId;
}