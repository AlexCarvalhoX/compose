/**
 * Tipos canônicos compartilhados entre as 3 frentes (reception/edit/interaction).
 *
 * Fonte ÚNICA — todo handler de execute consome `ExecuteInput`/`ExecuteOutput`
 * desta pasta. Drift quebra `front_isolation_test.ts`.
 *
 * @see docs/whatsapp-taxonomy.md
 */

import type { Intent } from '../../../contracts/intent.ts'

export interface ExecuteInput {
  supabase: any
  organization_id: string
  user_id: string
  intent: Intent
  needs_review?: boolean
  /** Telefone do usuário — usado pra registrar last_entry e habilitar menu [1][2][3][4]. */
  phone?: string
  /** Mensagem original — gravada em transactions.raw_message pra auditoria. */
  raw_message?: string
  /** Mesma mensagem do turno após normalização interna (símbolo de moeda, transcrição). */
  canonical_message?: string | null
  /** Tipo da org — define se transaction nasce 'approved' (PF) ou 'pending' (PJ não-owner). */
  organization_type?: string | null
  /** Owner flag — orgs PJ permitem auto-aprovação se for owner. */
  is_org_owner?: boolean
  /** Tipo da mídia original — grava em image_url ou audio_url no insert de auditoria. */
  media_type?: 'image' | 'audio' | 'text' | null
  /** URL pública da mídia — comprovante visível no ActionSheet de Transações. */
  media_url?: string | null
  /** Contexto real de edição do último lançamento ativo neste turno. */
  has_active_last_entry?: boolean
  /** Contexto do turno (trace_id p/ atrelar custos AI ao mesmo bucket via meterAiCost). */
  ctx?: { trace_id?: string | null } | null
  /**
   * ID da mensagem WhatsApp que originou o turno (Evolution `key.id`).
   * Gravado em `contas_pagar/contas_receber.source_message_id` — âncora
   * durável pra aplicar EDIÇÃO DE MENSAGEM (protocolMessage) no lançamento
   * certo, mesmo fora da janela de last_entry.
   */
  inbound_message_id?: string | null
  /**
   * Rajada de mídia: identidade de CADA entrada da janela (`seq` → `message_id`).
   * O lançamento nasce com o ID da mídia que o provou (`source_seq`), não com o
   * ID do "vencedor" da coalescência — é isso que faz citar/editar o segundo
   * áudio apontar para o lançamento certo.
   */
  media_inputs?: Array<{ seq: number; message_id: string }> | null
}

export interface ExecuteOutput {
  ok: boolean
  kind:
    | 'expense_recorded' | 'income_recorded' | 'batch_recorded' | 'income_batch_recorded'
    | 'query_result' | 'action_done' | 'unsupported' | 'error'
    // Cancelamento rastreável
    | 'awaiting_confirmation' | 'awaiting_choice' | 'awaiting_batch_confirmation'
    // Magic link handoff
    | 'cancel_complex_handoff'
    | 'multi_recategorize_done' | 'recategorize_complex_handoff'
    | 'awaiting_category_resolution'
    // Recategorize NLP-first (Fix 43.5+) — pergunta livre ao usuário
    | 'clarification'
    // Metas e orçamentos
    | 'goal_created' | 'goal_contribution_added' | 'goal_disambiguation' | 'goal_list'
    | 'goal_completed' | 'goal_target_updated'
    | 'budget_created' | 'budget_updated' | 'budget_deleted' | 'budget_list'
    // PR-3b — consolidate_batch: cancela N do lote anterior + grava 1 substituto.
    // Renderiza usando o mesmo pipeline de expense_recorded/income_recorded
    // (data herda os campos do replacement + ganha `data.consolidated_from`).
  data?: Record<string, unknown>
  error?: string
  /** Anomalia detectada na data devolvida pela IA (não sobrescreve, só sinaliza p/ auditoria). */
  date_anomaly?: { kind: string; monthsDiff?: number; original: string | null }
}

/**
 * Versão do bundle do estágio Execute.
 * Propagada para `whatsapp_traces.metadata.build_version` para detectar
 * "deploy fantasma" (runtime servindo bundle antigo).
 * BUMP MANUAL toda vez que mexer em qualquer frente ou helper.
 */
export const BUILD_VERSION = '2026-08-04-unified-v1'
