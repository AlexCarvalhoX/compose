/**
 * Tipos compartilhados entre estágios do pipeline WhatsApp v2.
 */

export type PipelineStage =
  | 'ingest'
  | 'normalize'
  | 'gate'
  | 'route'
  | 'intent'
  | 'execute'
  | 'render'
  | 'deliver'

export type StageStatus = 'success' | 'error' | 'skipped' | 'short_circuit'

export interface StageSpan {
  stage: PipelineStage
  started_at: string
  ended_at: string
  duration_ms: number
  status: StageStatus
  error?: string
  metadata?: Record<string, unknown>
}

export interface PipelineContext {
  trace_id: string
  organization_id?: string
  user_id?: string
  phone: string
  message_type?: 'text' | 'audio' | 'image'
  raw_message: string
  normalized_message?: string
  started_at: number
  spans: StageSpan[]
  metadata: Record<string, unknown>
}

export interface AccessGateResult {
  allowed: boolean
  reason?:
    | 'expired_trial'
    | 'expired_paid'
    | 'suspended'
    | 'past_due'
    | 'canceled'
    | 'unpaid'
    | 'no_organization'
    | 'inactive_plan'
  plan_status?: string
  trial_expires_at?: string | null
}

export interface RouteDecision {
  short_circuit: boolean
  template?:
    | 'greeting'
    | 'help'
    | 'thanks'
    | 'goodbye'
    | 'cancel'
    | 'menu_numeric'
    | 'menu_numeric_multi'
  payload?: Record<string, unknown>
}
