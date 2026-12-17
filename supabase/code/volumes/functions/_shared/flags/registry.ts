/**
 * Registry único de flags operacionais (Axia)
 * ─────────────────────────────────────────────────────────────────────────
 *
 * REGRA: nenhuma outra parte do código pode chamar `Deno.env.get('AXIA_*')`.
 * Toda alavanca operacional nasce AQUI, com dono, tipo e (quando rollout)
 * data de validade. Guard de CI (`_shared/__tests__/flags-registry.test.ts`)
 * quebra o build se alguém ler env AXIA_ fora deste arquivo, se o painel
 * admin tiver flag sem leitor, ou se um rollout vencer sem decisão.
 *
 * Tipos:
 *   • panic  — desligar salva o sistema em incidente (custo, envio, fila, cota)
 *   • rollout— estreia com volta atrás em minutos; EXIGE `expiresAt`
 *   • tuning — número operacional ajustável sem deploy (não é kill switch)
 *
 * Se não é nenhum dos três, vira código fixo. Switch sem dono é dívida.
 */

export type FlagKind = 'panic' | 'rollout' | 'tuning'

export interface FlagSpec {
  /** Env var (sempre `AXIA_*`) — override absoluto / leitura direta. */
  env: string
  /** Chave em `app_settings` quando a flag também é togglável pelo painel. */
  dbKey?: string
  kind: FlagKind
  /** Valor padrão quando nada está setado. */
  default: boolean | number
  /** Onde é lida (para auditoria humana e para o painel). */
  readers: readonly string[]
  owner: string
  /** ISO date — obrigatório para `rollout`. */
  expiresAt?: string
  description: string
  /** Faixa válida (apenas `tuning`). */
  range?: { min: number; max: number }
}

export const FLAG_REGISTRY = {
  // ── PANIC: kill switches de verdade ────────────────────────────────────
  AXIA_FREE_CHAT: {
    env: 'AXIA_FREE_CHAT',
    dbKey: 'axia_free_chat',
    kind: 'panic',
    default: true,
    readers: ['_shared/whatsapp/freeChatRenderer.ts'],
    owner: 'whatsapp',
    description: 'Chat social livre da Axia. Off → sempre template.',
  },
  AXIA_QUOTA: {
    env: 'AXIA_QUOTA',
    dbKey: 'axia_quota',
    kind: 'panic',
    default: true,
    readers: ['_shared/whatsapp/freeChatQuota.ts'],
    owner: 'whatsapp',
    description: 'Contagem de cota de free-chat por telefone.',
  },
  AXIA_PROTECTION: {
    env: 'AXIA_PROTECTION',
    dbKey: 'axia_protection',
    kind: 'panic',
    default: true,
    readers: ['_shared/whatsapp/freeChatQuota.ts'],
    owner: 'whatsapp',
    description: 'Ativação de proteção escalonada após estouro de cota.',
  },
  AXIA_QUIET_WINDOW: {
    env: 'AXIA_QUIET_WINDOW',
    dbKey: 'whatsapp.quiet_window',
    kind: 'panic',
    default: false,
    readers: ['_shared/whatsapp/quietWindow.ts', 'queue-worker/index.ts'],
    owner: 'whatsapp',
    description: 'Agrupa mensagens em rajada num único turno.',
  },
  AXIA_REACTIONS: {
    env: 'AXIA_REACTIONS',
    dbKey: 'whatsapp.reactions',
    kind: 'panic',
    default: false,
    readers: ['_shared/whatsapp/sendReaction.ts'],
    owner: 'whatsapp',
    description: 'Reações 👀/✅ via Evolution.',
  },
  AXIA_TURN_LOCK: {
    env: 'AXIA_TURN_LOCK',
    dbKey: 'whatsapp.turn_lock',
    kind: 'panic',
    default: false,
    readers: ['_shared/whatsapp/turnLock.ts'],
    owner: 'whatsapp',
    description: 'Serializa turnos do mesmo telefone durante o processamento.',
  },
  AXIA_COORDINATED_TURN_EDIT: {
    env: 'AXIA_COORDINATED_TURN_EDIT',
    dbKey: 'whatsapp.coordinated_turn_edit',
    kind: 'panic',
    default: false,
    readers: ['_shared/whatsapp/contextLastTurn.ts'],
    owner: 'whatsapp',
    description: 'Edição de item do último turno usando o snapshot do lote.',
  },
  AXIA_PUSH_ENABLED: {
    env: 'AXIA_PUSH_ENABLED',
    dbKey: 'push_enabled',
    kind: 'panic',
    default: true,
    readers: ['send-push/index.ts'],
    owner: 'notificacoes',
    description: 'Envio de push. Off → nenhuma notificação sai.',
  },
  AXIA_ANONYMOUS_PUSH_REACTIVATION: {
    env: 'AXIA_ANONYMOUS_PUSH_REACTIVATION',
    dbKey: 'anonymous_push_reactivation',
    kind: 'panic',
    default: true,
    readers: ['send-anonymous-reactivation/index.ts'],
    owner: 'notificacoes',
    description: 'Push de reativação para visitantes anônimos.',
  },
  AXIA_POOL_ENFORCEMENT: {
    env: 'AXIA_POOL_ENFORCEMENT',
    kind: 'panic',
    default: true,
    readers: ['_shared/pool/checkPool.ts', '_shared/ai-guard.ts'],
    owner: 'custo-ia',
    description: 'Bloqueio por esgotamento do pool de unidades de IA.',
  },
  AXIA_WHATSAPP_PDF_INGEST: {
    env: 'AXIA_WHATSAPP_PDF_INGEST',
    kind: 'panic',
    default: true,
    readers: ['process-whatsapp/index.ts'],
    owner: 'whatsapp',
    description: 'Ingestão de PDF pelo WhatsApp (fatura/comprovante).',
  },
  AXIA_WAIT_MESSAGE_ENABLED: {
    env: 'AXIA_WAIT_MESSAGE_ENABLED',
    dbKey: 'whatsapp.wait_message',
    kind: 'panic',
    default: true,
    readers: ['_shared/whatsapp/waitSwitch.ts'],
    owner: 'whatsapp',
    description: 'Aviso de espera em mídia longa.',
  },
  AXIA_TYPING_PRESENCE: {
    env: 'AXIA_TYPING_PRESENCE',
    kind: 'panic',
    default: true,
    readers: ['process-whatsapp/index.ts'],
    owner: 'whatsapp',
    description: 'Indicador de "digitando..." no WhatsApp durante o turno.',
  },

  // ── ROLLOUT: estreias com data de validade ─────────────────────────────
  AXIA_INTL_DISPATCH_ENABLED: {
    env: 'AXIA_INTL_DISPATCH_ENABLED',
    kind: 'rollout',
    default: false,
    readers: ['_shared/locale/dispatch.ts', 'process-whatsapp/pipeline/execute/reception.ts'],
    owner: 'intl',
    expiresAt: '2027-01-01',
    description: 'Trilha INTL paralela à BR. Default off.',
  },
  AXIA_INTERRUPT_GATE: {
    env: 'AXIA_INTERRUPT_GATE',
    kind: 'rollout',
    default: false,
    readers: ['process-whatsapp/index.ts'],
    owner: 'whatsapp',
    expiresAt: '2026-12-31',
    description: 'Gate que segura mensagem nova durante turno em voo.',
  },
  AXIA_INTERIM_THROTTLE_OFF: {
    env: 'AXIA_INTERIM_THROTTLE_OFF',
    kind: 'rollout',
    default: false,
    readers: ['process-whatsapp/index.ts'],
    owner: 'whatsapp',
    expiresAt: '2026-12-31',
    description: 'Desliga o throttle do aviso interino (diagnóstico).',
  },

  // ── TUNING: números operacionais ───────────────────────────────────────
  AXIA_INTERRUPT_GATE_WINDOW_MS: {
    env: 'AXIA_INTERRUPT_GATE_WINDOW_MS',
    kind: 'tuning',
    default: 2500,
    range: { min: 0, max: 15_000 },
    readers: ['process-whatsapp/index.ts'],
    owner: 'whatsapp',
    description: 'Janela do interrupt gate.',
  },
  AXIA_INTERIM_AUDIO_DELAY_MS: {
    env: 'AXIA_INTERIM_AUDIO_DELAY_MS',
    kind: 'tuning',
    default: 4000,
    range: { min: 0, max: 30_000 },
    readers: ['process-whatsapp/index.ts'],
    owner: 'whatsapp',
    description: 'Atraso antes do aviso interino em áudio.',
  },
  AXIA_QUIET_WINDOW_MS: {
    env: 'AXIA_QUIET_WINDOW_MS',
    kind: 'tuning',
    default: 800,
    range: { min: 0, max: 10_000 },
    readers: ['_shared/whatsapp/quietWindow.ts'],
    owner: 'whatsapp',
    description: 'Silêncio necessário para fechar o turno.',
  },
  AXIA_QUIET_WINDOW_MAX_WAIT_MS: {
    env: 'AXIA_QUIET_WINDOW_MAX_WAIT_MS',
    kind: 'tuning',
    default: 2500,
    range: { min: 0, max: 30_000 },
    readers: ['_shared/whatsapp/quietWindow.ts'],
    owner: 'whatsapp',
    description: 'Espera máxima do agrupamento.',
  },
  AXIA_QUIET_WINDOW_MAX_SIZE: {
    env: 'AXIA_QUIET_WINDOW_MAX_SIZE',
    kind: 'tuning',
    default: 6,
    range: { min: 1, max: 20 },
    readers: ['_shared/whatsapp/quietWindow.ts'],
    owner: 'whatsapp',
    description: 'Máximo de mensagens agrupadas por turno.',
  },
  AXIA_WAIT_MESSAGE_MAX_SLOT: {
    env: 'AXIA_WAIT_MESSAGE_MAX_SLOT',
    kind: 'tuning',
    default: 2,
    range: { min: 0, max: 10 },
    readers: ['_shared/whatsapp/waitSwitch.ts'],
    owner: 'whatsapp',
    description: 'Slot máximo que ainda dispara aviso de espera.',
  },
  AXIA_SYNONYM_SUB_THRESHOLD: {
    env: 'AXIA_SYNONYM_SUB_THRESHOLD',
    kind: 'tuning',
    default: 0.65,
    range: { min: 0, max: 1 },
    readers: ['_shared/categoryFuzzyMatch.ts'],
    owner: 'catalogo',
    description: 'Piso de similaridade para aceitar subcategoria por sinônimo.',
  },
  AXIA_BATCH_CONCURRENCY: {
    env: 'AXIA_BATCH_CONCURRENCY',
    kind: 'tuning',
    default: 6,
    range: { min: 1, max: 10 },
    readers: ['_shared/whatsapp/batchAutoRegister.ts'],
    owner: 'whatsapp',
    description: 'Concorrência do auto-registro em lote.',
  },
} as const satisfies Record<string, FlagSpec>

export type FlagName = keyof typeof FLAG_REGISTRY

// ── Leitura (único ponto do código que toca env AXIA_*) ───────────────────

function rawEnv(name: string): string | undefined {
  try {
    return (globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } })
      .Deno?.env?.get?.(name)
  } catch {
    return undefined
  }
}

const OFF = new Set(['0', 'off', 'false', 'no'])
const ON = new Set(['1', 'on', 'true', 'yes'])

/**
 * Lê uma flag booleana do registry.
 * Env vence sempre; sem env, usa o default declarado.
 */
export function flagEnabled(name: FlagName): boolean {
  const spec = FLAG_REGISTRY[name] as FlagSpec
  const v = rawEnv(spec.env)?.trim().toLowerCase()
  if (v !== undefined && v !== '') {
    if (OFF.has(v)) return false
    if (ON.has(v)) return true
  }
  return Boolean(spec.default)
}

/** Lê um parâmetro numérico do registry, respeitando a faixa declarada. */
export function flagNumber(name: FlagName): number {
  const spec = FLAG_REGISTRY[name] as FlagSpec
  const fallback = Number(spec.default)
  const raw = rawEnv(spec.env)
  const parsed = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  if (spec.range && (parsed < spec.range.min || parsed > spec.range.max)) return fallback
  return parsed
}

/** Nome da env de override (para `getBooleanFlag({ envOverride })`). */
export function flagEnv(name: FlagName): string {
  return (FLAG_REGISTRY[name] as FlagSpec).env
}

/** Chave de `app_settings` (quando a flag é togglável pelo painel). */
export function flagDbKey(name: FlagName): string | undefined {
  return (FLAG_REGISTRY[name] as FlagSpec).dbKey
}
