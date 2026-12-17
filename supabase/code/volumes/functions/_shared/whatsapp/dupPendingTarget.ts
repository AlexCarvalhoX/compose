/**
 * dupPendingTarget — helper compartilhado de "alvo pendente de cancelamento"
 * (Fix 32 Parte B).
 *
 * Quando `postRegistrationAlerts` detecta uma duplicidade soft e devolve
 * `dup_hint`, o pipeline-v2 grava esse alvo em
 * `whatsapp_conversation_state.menu_payload.dup_pending_target` com TTL de
 * 5 minutos. A partir daí, frases curtas como "cancela esse lançamento" /
 * "era engano" / "foi duplicado" — sugeridas pelo próprio bot no dup-alert —
 * resolvem direto pra esse ID, sem ambiguidade nem discovery.
 *
 * Por que existir isolado:
 *   - O `cancel_last` em edit.ts precisa ler/limpar
 *   - O pipeline-v2 precisa gravar
 *   - O TTL e a forma do payload são contrato compartilhado: drift entre os
 *     dois lados é a classe de bug que esse helper previne
 *
 * @see docs/whatsapp-system-map.md (Changelog v15)
 * @see docs/whatsapp-ux-standard.md (Changelog v15 — "cancela esse")
 */

import type { PostRegAlertOutput } from '../postRegistrationAlerts.ts'
import { readState, writeState } from '../whatsappInterceptor.ts'

/** TTL em ms — 5 minutos. Curto pra não vazar contexto entre conversas. */
export const DUP_PENDING_TTL_MS = 5 * 60 * 1000

/** Forma persistida em `menu_payload.dup_pending_target`. */
export interface DupPendingTarget {
  id: string
  table: 'contas_pagar' | 'contas_receber'
  valor: number
  descricao: string | null
  /** ISO timestamp. Comparado com Date.now() na leitura. */
  expires_at: string
}

/**
 * Grava o pending target preservando outros campos do menu_payload.
 * Chamado pelo pipeline-v2 após buildPostRegistrationAlerts.
 *
 * No-op se `dupHint` for null/undefined (caminho feliz: sem duplicidade).
 */
export async function persistDupPendingTarget(
  supabase: any,
  phone: string,
  organizationId: string,
  dupHint: PostRegAlertOutput['dup_hint'],
): Promise<void> {
  if (!dupHint) return
  try {
    const { data: stateRow } = await supabase
      .from('whatsapp_conversation_state')
      .select('menu_payload')
      .eq('phone', phone)
      .maybeSingle()
    const mp = (stateRow?.menu_payload && typeof stateRow.menu_payload === 'object')
      ? stateRow.menu_payload
      : {}
    const target: DupPendingTarget = {
      id: dupHint.id,
      table: dupHint.table,
      valor: Number(dupHint.valor),
      descricao: dupHint.descricao ?? null,
      expires_at: new Date(Date.now() + DUP_PENDING_TTL_MS).toISOString(),
    }
    await writeState(supabase, phone, organizationId, {
      menu_payload: { ...mp, dup_pending_target: target },
    })
    console.info('[dup_pending_target_set]', JSON.stringify({
      id: target.id, table: target.table, ttl_ms: DUP_PENDING_TTL_MS,
    }))
  } catch (e) {
    // Não-fatal — sem pending o usuário cai no fluxo normal de discovery.
    console.warn('[dup_pending_target_set_failed]', (e as Error).message)
  }
}

/**
 * Lê o pending target e VALIDA o TTL. Devolve null se ausente, malformado
 * ou expirado. Não toca o state — só lê.
 *
 * Chamado pelo `cancel_last` em edit.ts no caminho `use_pending_target`.
 */
export async function readDupPendingTarget(
  supabase: any,
  phone: string,
): Promise<DupPendingTarget | null> {
  try {
    const state = await readState(supabase, phone)
    const target = (state?.menu_payload as any)?.dup_pending_target as DupPendingTarget | undefined
    if (!target || typeof target !== 'object') return null
    if (!target.id || (target.table !== 'contas_pagar' && target.table !== 'contas_receber')) return null
    if (!target.expires_at) return null
    const exp = new Date(target.expires_at).getTime()
    if (!Number.isFinite(exp) || exp < Date.now()) {
      console.info('[dup_pending_target_expired]', JSON.stringify({ id: target.id }))
      return null
    }
    return target
  } catch (e) {
    console.warn('[dup_pending_target_read_failed]', (e as Error).message)
    return null
  }
}

/**
 * Remove o pending target após uso (cancelado com sucesso) ou explícita
 * limpeza. Preserva outros campos do menu_payload.
 */
export async function clearDupPendingTarget(
  supabase: any,
  phone: string,
  organizationId: string,
): Promise<void> {
  try {
    const { data: stateRow } = await supabase
      .from('whatsapp_conversation_state')
      .select('menu_payload')
      .eq('phone', phone)
      .maybeSingle()
    const mp = (stateRow?.menu_payload && typeof stateRow.menu_payload === 'object')
      ? { ...stateRow.menu_payload }
      : {}
    if (!('dup_pending_target' in mp)) return
    delete (mp as any).dup_pending_target
    await writeState(supabase, phone, organizationId, { menu_payload: mp })
  } catch (e) {
    console.warn('[dup_pending_target_clear_failed]', (e as Error).message)
  }
}
