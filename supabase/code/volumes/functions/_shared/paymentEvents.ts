/**
 * Registro central e idempotente dos avisos de pagamento.
 *
 * Regra: o aviso é gravado ANTES de qualquer efeito. Se a chave
 * (provedor + id do evento) já existe, o aviso é repetição e o handler
 * sai cedo — nunca duplica renovação, extensão de vencimento ou estorno.
 *
 * PROIBIDO depender de efeito colateral de outra tabela (ex.: "o status de
 * pix_payments mudou?") para decidir se já processamos um evento.
 */

export type PaymentProvider = "stripe" | "mercadopago";
export type PaymentEventStatus = "received" | "processed" | "ignored" | "failed";

interface ClaimArgs {
  provider: PaymentProvider;
  eventId: string;
  eventType?: string | null;
  organizationId?: string | null;
  payload?: unknown;
}

export interface ClaimResult {
  /** `false` = este aviso já foi recebido antes; não processe de novo. */
  fresh: boolean;
  /** Id da linha em `payment_events`, quando disponível. */
  rowId: string | null;
}

/**
 * Reserva o evento. Retorna `fresh: false` quando a chave única colide,
 * isto é, quando o mesmo aviso já chegou.
 *
 * Falha de infraestrutura nunca bloqueia o pagamento: se a gravação der
 * erro, seguimos como `fresh` e o log registra o motivo.
 */
export async function claimPaymentEvent(
  supabase: any,
  { provider, eventId, eventType, organizationId, payload }: ClaimArgs,
): Promise<ClaimResult> {
  try {
    const { data, error } = await supabase
      .from("payment_events")
      .insert({
        provider,
        event_id: eventId,
        event_type: eventType ?? null,
        organization_id: organizationId ?? null,
        payload: payload ?? null,
      })
      .select("id")
      .maybeSingle();

    if (error) {
      // 23505 = unique_violation → o aviso já chegou antes.
      if ((error as { code?: string }).code === "23505") {
        // Exceção única: se a tentativa anterior FALHOU, a retentativa do
        // provedor deve poder rodar de novo. Reabrimos a mesma linha.
        const { data: existing } = await supabase
          .from("payment_events")
          .select("id, status")
          .eq("provider", provider)
          .eq("event_id", eventId)
          .maybeSingle();

        if (existing?.status === "failed") {
          await supabase
            .from("payment_events")
            .update({ status: "received", failure_reason: null, processed_at: null })
            .eq("id", existing.id);
          console.log(`[payment_events] retry of failed event`, { provider, eventId });
          return { fresh: true, rowId: existing.id };
        }

        console.log(`[payment_events] duplicate ignored`, { provider, eventId });
        return { fresh: false, rowId: null };
      }
      console.error(`[payment_events] claim failed`, { provider, eventId, error: error.message });
      return { fresh: true, rowId: null };
    }


    return { fresh: true, rowId: data?.id ?? null };
  } catch (e) {
    console.error(`[payment_events] claim threw`, { provider, eventId, error: (e as Error).message });
    return { fresh: true, rowId: null };
  }
}

/** Fecha o evento com o resultado real do processamento. */
export async function settlePaymentEvent(
  supabase: any,
  rowId: string | null,
  status: Exclude<PaymentEventStatus, "received">,
  extra?: { failureReason?: string | null; organizationId?: string | null },
): Promise<void> {
  if (!rowId) return;
  try {
    const patch: Record<string, unknown> = {
      status,
      processed_at: new Date().toISOString(),
    };
    if (extra?.failureReason !== undefined) {
      patch.failure_reason = extra.failureReason ? String(extra.failureReason).slice(0, 500) : null;
    }
    if (extra?.organizationId) patch.organization_id = extra.organizationId;

    await supabase.from("payment_events").update(patch).eq("id", rowId);
  } catch (e) {
    console.error(`[payment_events] settle failed`, { rowId, error: (e as Error).message });
  }
}
