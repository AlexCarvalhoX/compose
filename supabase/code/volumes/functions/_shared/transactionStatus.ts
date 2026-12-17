/**
 * Edge-function mirror de `src/lib/transactionStatus.ts`.
 *
 * REGRA INVIOLÁVEL: `decideTransactionStatus` aqui deve produzir EXATAMENTE
 * o mesmo output que o homônimo no frontend para os mesmos inputs.
 * Parity test em `src/test/transactionStatus.parity.test.ts`.
 */

export type ApprovalMode = 'auto' | 'always_pending' | 'threshold'
export type MembershipRole = 'owner' | 'member'

export interface ApprovalPolicy {
  mode: ApprovalMode
  threshold_amount: number | null
}

export interface MembershipDecision {
  role: MembershipRole | null
  policy: ApprovalPolicy | null
}

export type TransactionStatus = 'approved' | 'pending'

export function decideTransactionStatus(
  decision: MembershipDecision,
  amount: number,
): TransactionStatus {
  if (decision.role === null) return 'pending'
  if (decision.role === 'owner') return 'approved'

  const policy = decision.policy
  if (!policy) return 'pending'

  switch (policy.mode) {
    case 'auto':
      return 'approved'
    case 'always_pending':
      return 'pending'
    case 'threshold': {
      const t = policy.threshold_amount
      if (t === null || t === undefined || t <= 0) return 'pending'
      return amount >= t ? 'pending' : 'approved'
    }
    default:
      return 'pending'
  }
}

/**
 * Carrega membership via service-role client.
 * `supabase` precisa ser um client com bypass de RLS (service role).
 */
export async function loadMembershipDecision(
  supabase: any,
  userId: string,
  organizationId: string,
): Promise<MembershipDecision> {
  const { data, error } = await supabase
    .from('organization_memberships')
    .select('role, approval_policy')
    .eq('user_id', userId)
    .eq('organization_id', organizationId)
    .eq('active', true)
    .maybeSingle()

  if (error || !data) {
    return { role: null, policy: null }
  }

  const policyRaw = (data.approval_policy ?? {}) as Record<string, unknown>
  const mode = (policyRaw.mode as ApprovalMode) || 'always_pending'
  const threshold = policyRaw.threshold_amount
  const policy: ApprovalPolicy = {
    mode,
    threshold_amount:
      typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : null,
  }

  return {
    role: (data.role as MembershipRole) ?? 'member',
    policy,
  }
}

export async function resolveTransactionStatus(
  supabase: any,
  userId: string,
  organizationId: string,
  amount: number,
): Promise<TransactionStatus> {
  const decision = await loadMembershipDecision(supabase, userId, organizationId)
  return decideTransactionStatus(decision, amount)
}
