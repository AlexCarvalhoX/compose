// Central helper: mark org expired and reset the storage retention addon to the
// free tier. Idempotent — only sets expired_at when it is null.
// Fim de teste/assinatura leva QUALQUER espaço (Pessoal, Casal, Empresa) ao
// plano Gratuito: a conta segue ativa e NENHUM dado é agendado para exclusão
// por vencimento (23/11/2026). Exclusão só quando a própria pessoa pede.

export async function scheduleOrgExpiration(
  supabase: any,
  orgId: string,
  opts: { retentionDays?: number; source: string } = { source: "unknown" },
): Promise<void> {
  const now = new Date().toISOString();

  try {
    await supabase
      .from("organizations")
      .update({ expired_at: now })
      .eq("id", orgId)
      .is("expired_at", null);
  } catch (e) {
    console.warn(`[scheduleOrgExpiration] org update failed ${orgId} src=${opts.source}`, (e as Error).message);
  }

  try {
    await supabase
      .from("storage_retention_settings")
      .update({
        retention_months: 12,
        extended_retention: false,
        stripe_subscription_item_id: null,
      } as any)
      .eq("organization_id", orgId);
  } catch (e) {
    console.warn(`[scheduleOrgExpiration] retention reset failed ${orgId}`, (e as Error).message);
  }
}
