/**
 * Alvos do push-canary — invariante de segurança.
 *
 * O push de teste NUNCA pode chegar a um usuário comum. Nem no cron, nem no
 * disparo manual do painel, nem via `target_user_id`. Esta função é a única
 * porta que decide quem recebe, para que o invariante seja testável.
 */
export interface ResolveCanaryTargetsInput {
  /** Todos os user_id com papel sys_admin. */
  adminIds: string[]
  /** Admins que já têm aparelho ativo (alvo padrão). */
  targetIds: string[]
  /** user_id → nº de aparelhos ativos nos últimos 7 dias (qualquer usuário). */
  tokensByRecentUser: Map<string, number>
  /** Ordem de recência dos aparelhos ativos (qualquer usuário). */
  recentUserIdsByRecency: string[]
  manual: boolean
  requestedUserId: string | null
}

export interface ResolveCanaryTargetsResult {
  fallbackIds: string[]
  /** Motivo quando o manual não encontrou nenhum alvo admin elegível. */
  blockedReason: 'requested_user_not_admin' | 'no_admin_device' | null
}

export function resolveCanaryTargets(
  input: ResolveCanaryTargetsInput,
): ResolveCanaryTargetsResult {
  const { adminIds, targetIds, tokensByRecentUser, recentUserIdsByRecency } = input
  const adminSet = new Set(adminIds)

  if (!input.manual) return { fallbackIds: [], blockedReason: null }

  if (input.requestedUserId) {
    const uid = input.requestedUserId
    if (!adminSet.has(uid)) {
      // Aparelho de usuário comum jamais vira alvo de teste.
      return { fallbackIds: [], blockedReason: 'requested_user_not_admin' }
    }
    if (targetIds.includes(uid)) return { fallbackIds: [], blockedReason: null }
    if ((tokensByRecentUser.get(uid) ?? 0) > 0) {
      return { fallbackIds: [uid], blockedReason: null }
    }
    return { fallbackIds: [], blockedReason: 'no_admin_device' }
  }

  if (targetIds.length === 0) {
    // Só aparelhos de admin entram no fallback por recência.
    const firstAdminDevice = recentUserIdsByRecency.find((uid) => adminSet.has(uid))
    if (firstAdminDevice) return { fallbackIds: [firstAdminDevice], blockedReason: null }
    return { fallbackIds: [], blockedReason: 'no_admin_device' }
  }

  return { fallbackIds: [], blockedReason: null }
}
