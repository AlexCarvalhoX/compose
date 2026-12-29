/**
 * Regras puras e fonte única para o momento `signup_no_org`
 * (usuário confirmou o WhatsApp no cadastro, mas parou antes de escolher o espaço).
 *
 * - Elegível com `organization_id == null`. Âncora: `phone_verified_at` (quem confirmou
 *   o WhatsApp) ou, sem telefone, `created_at` da conta — telefone é opcional no cadastro.
 * - Exige pelo menos 2h de inatividade desde a âncora (e janela máx. 72h).
 * - WhatsApp só vai a quem confirmou o número; push/e-mail vão a todos.
 * - Nunca dispara para identificadores bloqueados (`blocked_identifiers`) nem opt-out.
 * - `period_key` constante (`signup-no-org-once`) garante no máximo 1 envio na vida.
 * - Controlado pela flag `app_settings.signup_no_org_wa_enabled` (fail-closed: default false)
 *   para permitir envio de prévia antes de ligar para todos.
 */

export const SIGNUP_NO_ORG_SETTING_KEY = 'signup_no_org_wa_enabled'
export const SIGNUP_NO_ORG_PERIOD_KEY = 'signup-no-org-once'
export const SIGNUP_NO_ORG_MIN_IDLE_MS = 2 * 3600_000
export const SIGNUP_NO_ORG_MAX_AGE_MS = 72 * 3600_000

export interface SignupNoOrgCandidate {
  organization_id: string | null | undefined
  phone_verified_at: string | null | undefined
  created_at?: string | null
  email?: string | null
  email_confirmed_at?: string | null
  enable_onboarding?: boolean | null
  is_blocked?: boolean | null
}

const STORE_REVIEW_TEST_DOMAINS = ['@cloudtestlabaccounts.com']

/** Detecta contas automáticas de crawler/teste das lojas (ex.: Firebase Test Lab). */
export function isStoreReviewTestEmail(email: string | null | undefined): boolean {
  const normalized = String(email || '').trim().toLowerCase()
  if (!normalized) return false
  return STORE_REVIEW_TEST_DOMAINS.some((suffix) => normalized.endsWith(suffix))
}

export function isSignupNoOrgSettingEnabled(raw: unknown): boolean {
  if (raw === true || raw === 'true') return true
  if (raw && typeof raw === 'object' && (raw as { enabled?: unknown }).enabled === true) {
    return true
  }
  return false
}

export function isSignupNoOrgEligible(
  candidate: SignupNoOrgCandidate,
  nowMs: number = Date.now(),
): { eligible: boolean; reason: string } {
  if (candidate.organization_id) return { eligible: false, reason: 'has_org' }
  if (isStoreReviewTestEmail(candidate.email)) return { eligible: false, reason: 'store_test_bot' }
  if (candidate.email_confirmed_at === null) return { eligible: false, reason: 'email_unconfirmed' }
  const anchor = candidate.phone_verified_at || candidate.created_at
  if (!anchor) return { eligible: false, reason: 'no_anchor' }
  if (candidate.enable_onboarding === false) return { eligible: false, reason: 'opt_out' }
  if (candidate.is_blocked) return { eligible: false, reason: 'identifier_blocked' }

  const verifiedMs = Date.parse(anchor)
  if (!Number.isFinite(verifiedMs)) return { eligible: false, reason: 'invalid_anchor' }

  const idleMs = nowMs - verifiedMs
  if (idleMs < SIGNUP_NO_ORG_MIN_IDLE_MS) return { eligible: false, reason: 'too_recent' }
  if (idleMs > SIGNUP_NO_ORG_MAX_AGE_MS) return { eligible: false, reason: 'too_old' }

  return { eligible: true, reason: 'eligible' }
}

export function shouldDispatchSignupNoOrgChild(
  profile: { organization_id?: string | null; phone_verified_at?: string | null; is_blocked?: boolean | null } | null,
  channel: 'inapp' | 'whatsapp' | 'email' | 'push',
): { allowed: boolean; reason?: string } {
  if (!profile) return { allowed: false, reason: 'profile_not_found' }
  if (profile.organization_id) return { allowed: false, reason: 'org_already_created' }
  if (profile.is_blocked) return { allowed: false, reason: 'identifier_blocked' }
  if (channel === 'whatsapp' && !profile.phone_verified_at) {
    return { allowed: false, reason: 'phone_not_verified' }
  }
  return { allowed: true }
}