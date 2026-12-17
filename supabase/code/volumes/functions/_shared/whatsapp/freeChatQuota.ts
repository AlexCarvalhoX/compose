/**
 * Fix 44 — Free-Chat Quota & Protection Mode
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Helpers de cota e proteção escalonada para conversas casuais (não-financeiras)
 * no WhatsApp da Axia.
 *
 * Política:
 *   - Cota: 3 free-chats por janela rolante de 24h, por telefone (não por org).
 *   - Estouro da cota → ativa modo proteção.
 *   - Duração escalonada por reincidência:
 *       1ª vez: 12h | 2ª vez: 24h | 3ª+: 48h
 *   - Reincidência reseta após 30 dias sem novas ativações.
 *
 * Durante proteção, só permanecem liberados (whitelist em pipeline-v2):
 *   - Registrar receita/despesa (texto/áudio/imagem/comprovante)
 *   - Cancelar/editar último lançamento
 *   - Magic Link pro app
 *
 * Toda outra mensagem recebe template fixo: "Estou em modo concentrado…"
 *
 * Kill switches:
 *   - AXIA_QUOTA=off       → desativa contagem (consume sempre retorna ok)
 *   - AXIA_PROTECTION=off  → desativa ativação de proteção
 */

import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { getBooleanFlag } from '../featureFlags.ts'

// Fix 49 — Reduzido de 3 para 2 free-chats / 24h. Concierge focada: papo
// social tem espaço, mas não vira chat aberto.
const QUOTA_LIMIT = 2
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000 // 24h rolantes
const REINCIDENCE_RESET_MS = 30 * 24 * 60 * 60 * 1000 // 30 dias

const PROTECTION_DURATIONS_HOURS = [12, 24, 48] as const

export type FreeChatQuotaStatus =
  | { kind: 'ok'; remaining: number }
  | { kind: 'protected'; until: Date; hoursLeft: number; reincidence: number }
  | { kind: 'disabled' } // kill switch ativo

export interface QuotaContext {
  organization_id: string
  phone: string
}

function getServiceClient() {
  const url = Deno.env.get('SUPABASE_URL')!
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  return createClient(url, key, { auth: { persistSession: false } })
}

/**
 * Quota disabled? Verifica DB flag `axia_quota` (default true).
 * Override absoluto: env AXIA_QUOTA=off vence a flag do banco (botão de pânico).
 */
async function isQuotaDisabled(): Promise<boolean> {
  const enabled = await getBooleanFlag('axia_quota', {
    defaultValue: true,
    envOverride: 'AXIA_QUOTA',
  })
  return !enabled
}

/**
 * Protection disabled? Verifica DB flag `axia_protection` (default true).
 * Override absoluto: env AXIA_PROTECTION=off vence a flag do banco.
 */
async function isProtectionDisabled(): Promise<boolean> {
  const enabled = await getBooleanFlag('axia_protection', {
    defaultValue: true,
    envOverride: 'AXIA_PROTECTION',
  })
  return !enabled
}

/** Resolve duração da próxima proteção dado o contador de reincidência. */
function resolveProtectionHours(reincidence: number): number {
  const idx = Math.min(reincidence, PROTECTION_DURATIONS_HOURS.length - 1)
  return PROTECTION_DURATIONS_HOURS[idx]
}

/** Filtra timestamps fora da janela de 24h. */
function pruneWindow(timestamps: string[] | null | undefined): Date[] {
  if (!timestamps || !timestamps.length) return []
  const cutoff = Date.now() - QUOTA_WINDOW_MS
  return timestamps
    .map((t) => new Date(t))
    .filter((d) => d.getTime() > cutoff)
}

/**
 * Lê estado atual da cota e proteção. NÃO consome — apenas observa.
 *
 * Use ANTES de decidir rotear pra free-chat. Se kind='protected', o pipeline
 * deve aplicar a whitelist de proteção (só financeiro+cancel+edit+magic link).
 */
export async function checkQuotaAndProtection(
  ctx: QuotaContext,
): Promise<FreeChatQuotaStatus> {
  if (await isQuotaDisabled()) return { kind: 'disabled' }

  const sb = getServiceClient()
  const { data, error } = await sb
    .from('whatsapp_free_chat_quota')
    .select('recent_free_chats, protection_active_until, protection_count')
    .eq('organization_id', ctx.organization_id)
    .eq('phone', ctx.phone)
    .maybeSingle()

  if (error) {
    console.error('[freeChatQuota] check error:', error.message)
    // Fail-open: em erro, não bloqueia o usuário.
    return { kind: 'ok', remaining: QUOTA_LIMIT }
  }

  // Proteção ativa?
  if (data?.protection_active_until) {
    const until = new Date(data.protection_active_until)
    if (until.getTime() > Date.now()) {
      const hoursLeft = Math.ceil((until.getTime() - Date.now()) / (60 * 60 * 1000))
      return {
        kind: 'protected',
        until,
        hoursLeft,
        reincidence: data.protection_count ?? 0,
      }
    }
  }

  const recent = pruneWindow(data?.recent_free_chats as string[] | null)
  const remaining = Math.max(0, QUOTA_LIMIT - recent.length)
  return { kind: 'ok', remaining }
}

/**
 * Consome 1 free-chat. Se a cota estourar (4ª tentativa), ativa proteção
 * com duração escalonada e devolve o novo estado 'protected'.
 *
 * Idempotência fraca: chamar duas vezes na mesma mensagem CONTA duas vezes.
 * O caller deve garantir que só consume 1x por mensagem do usuário.
 */
export async function consumeFreeChat(
  ctx: QuotaContext,
): Promise<FreeChatQuotaStatus> {
  if (await isQuotaDisabled()) return { kind: 'disabled' }

  const sb = getServiceClient()
  const now = new Date()

  // Read-modify-write em transação otimista.
  const { data: existing } = await sb
    .from('whatsapp_free_chat_quota')
    .select('recent_free_chats, protection_active_until, protection_count, last_protection_at')
    .eq('organization_id', ctx.organization_id)
    .eq('phone', ctx.phone)
    .maybeSingle()

  // Se proteção ainda válida, devolve sem incrementar.
  if (existing?.protection_active_until) {
    const until = new Date(existing.protection_active_until)
    if (until.getTime() > now.getTime()) {
      const hoursLeft = Math.ceil((until.getTime() - now.getTime()) / (60 * 60 * 1000))
      return { kind: 'protected', until, hoursLeft, reincidence: existing.protection_count ?? 0 }
    }
  }

  const recent = pruneWindow(existing?.recent_free_chats as string[] | null)
  recent.push(now)

  // Cota ainda dentro do limite? Apenas atualiza array.
  if (recent.length <= QUOTA_LIMIT) {
    const upsertPayload = {
      organization_id: ctx.organization_id,
      phone: ctx.phone,
      recent_free_chats: recent.map((d) => d.toISOString()),
      // Mantém protection_count para escalonamento; reseta se passou >30d sem proteção.
      protection_count: shouldResetReincidence(existing?.last_protection_at)
        ? 0
        : existing?.protection_count ?? 0,
    }
    const { error } = await sb
      .from('whatsapp_free_chat_quota')
      .upsert(upsertPayload, { onConflict: 'organization_id,phone' })
    if (error) console.error('[freeChatQuota] consume upsert error:', error.message)
    return { kind: 'ok', remaining: QUOTA_LIMIT - recent.length }
  }

  // Estourou a cota → ativar proteção.
  if (await isProtectionDisabled()) {
    // Kill switch: não bloqueia, só loga.
    console.warn('[freeChatQuota] AXIA_PROTECTION=off — quota stourou mas proteção desabilitada')
    return { kind: 'ok', remaining: 0 }
  }

  const reincidenceBase = shouldResetReincidence(existing?.last_protection_at)
    ? 0
    : existing?.protection_count ?? 0
  const newReincidence = reincidenceBase + 1
  const durationHours = resolveProtectionHours(reincidenceBase) // base 0 → 12h, 1 → 24h, 2+ → 48h
  const until = new Date(now.getTime() + durationHours * 60 * 60 * 1000)

  const { error: protErr } = await sb
    .from('whatsapp_free_chat_quota')
    .upsert(
      {
        organization_id: ctx.organization_id,
        phone: ctx.phone,
        recent_free_chats: recent.map((d) => d.toISOString()),
        protection_active_until: until.toISOString(),
        protection_count: newReincidence,
        last_protection_at: now.toISOString(),
      },
      { onConflict: 'organization_id,phone' },
    )
  if (protErr) console.error('[freeChatQuota] activate protection error:', protErr.message)

  // Audit log (best-effort, não bloqueia).
  sb.from('whatsapp_free_chat_protection_log')
    .insert({
      organization_id: ctx.organization_id,
      phone: ctx.phone,
      duration_hours: durationHours,
      protection_count: newReincidence,
      trigger_reason: 'quota_exceeded',
    })
    .then(({ error }) => {
      if (error) console.error('[freeChatQuota] audit log error:', error.message)
    })

  return { kind: 'protected', until, hoursLeft: durationHours, reincidence: newReincidence }
}

function shouldResetReincidence(lastProtectionAt: string | null | undefined): boolean {
  if (!lastProtectionAt) return false
  const last = new Date(lastProtectionAt).getTime()
  return Date.now() - last > REINCIDENCE_RESET_MS
}

/**
 * Verifica se a intent que o pipeline acabou de classificar é permitida
 * durante o modo proteção. Usado em pipeline-v2 ANTES de rotear.
 */
export function isAllowedDuringProtection(intent: {
  type?: string
  action?: string
} | null | undefined): boolean {
  if (!intent?.type) return false
  // Lançamentos financeiros sempre passam.
  if (intent.type === 'expense' || intent.type === 'income' || intent.type === 'batch') return true
  // Ações específicas de cancelamento/edição do último lançamento + magic link.
  if (intent.type === 'action') {
    const allowedActions = new Set([
      'cancel_last',
      'cancel.last_single',
      'edit_last',
      'edit_last_field',
      'change_category',
      'change_card',
      'undo',
      'magic_link',
      'open_app',
    ])
    return allowedActions.has(intent.action ?? '')
  }
  return false
}

/** Mensagem canônica enviada quando o usuário tenta tópico bloqueado em proteção. */
export function renderProtectionMessage(status: Extract<FreeChatQuotaStatus, { kind: 'protected' }>): string {
  const hours = status.hoursLeft
  const reincidenceLabel = status.reincidence >= 3 ? '' : status.reincidence === 2 ? ' (reincidência)' : ''
  return [
    `Estou em modo concentrado por mais ${hours}h${reincidenceLabel}.`,
    '',
    'Nesse período só registro receitas/despesas, cancelo ou edito o último lançamento e te mando o link do app.',
    '',
    'Quando voltar, conversamos com calma. 🧡',
  ].join('\n')
}

// Exports auxiliares pra testes
export const __test__ = {
  QUOTA_LIMIT,
  QUOTA_WINDOW_MS,
  PROTECTION_DURATIONS_HOURS,
  REINCIDENCE_RESET_MS,
  resolveProtectionHours,
  pruneWindow,
}
