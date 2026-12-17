/**
 * Aprendizado resiliente de regras de classificação (servidor / Deno).
 *
 * Substitui o antigo padrão `upsert` cego que:
 *   1) Resetava `correction_count` pra 1 a cada correção (perdendo histórico);
 *   2) Sobrescrevia regras existentes silenciosamente (sem perguntar ao usuário);
 *   3) Não mantinha histórico das últimas categorias usadas (impossível detectar
 *      ambiguidade recorrente).
 *
 * Agora:
 *   - SELECT prévio → INSERT ou UPDATE com `correction_count + 1`;
 *   - Se houver regra existente com categoria/subcategoria diferente, NÃO sobrescreve
 *     automaticamente — devolve `{ conflict: true, existing }` pro caller decidir
 *     (perguntar ao usuário S/N antes de mudar a regra "pra sempre");
 *   - Mantém últimas 5 entradas em `correction_history` (jsonb), inclusive na
 *     atualização, pra IA detectar regras "ambíguas".
 *
 * Usado em:
 *   - whatsappInterceptor.ts (fluxo `[3]/[4]` Categoria/Subcategoria)
 *   - process-whatsapp/index.ts (learnTypeCorrectionSql, sanity-flips)
 */

import { extractKeyword } from './extractKeyword.ts'
import { appendHistory, buildHistoryEntry, normalizeSubcategoria, type HistoryEntry } from './correctionHistory.ts'
import { normalizeCategoriaSlug } from './categorySlug.ts'

export interface LearnRuleParams {
  supabase: any
  orgId: string
  userId: string
  fornecedor?: string | null
  description?: string | null
  categoria: string
  subcategoria?: string | null
  apelido?: string | null
  tipo: 'pagar' | 'receber'
  /** 'whatsapp' | 'sanity_flip' | 'web' | 'import' | etc — origem da correção (audit). */
  via?: string
  /** Se true, força sobrescrever a regra mesmo havendo conflito (usuário confirmou). */
  force?: boolean
}

export interface ExistingRuleSnapshot {
  id: string
  keyword: string
  categoria: string
  subcategoria: string | null
  correction_count: number
  source: string
}

export interface LearnRuleResult {
  /** Operação aplicada ao banco. `none` = nada (sem keyword extraível ou conflito não resolvido). */
  outcome: 'inserted' | 'incremented' | 'updated' | 'conflict' | 'noop' | 'error'
  keyword: string | null
  /** Quando `outcome === 'conflict'`, regra existente (caller deve perguntar S/N). */
  existing?: ExistingRuleSnapshot
  /** Categoria/sub propostos (pra montar mensagem de confirmação). */
  proposed?: { categoria: string; subcategoria: string | null }
}

// HistoryEntry e helpers vivem em ./correctionHistory.ts (mirror do browser).

/**
 * Aprende/atualiza uma regra. Retorna `outcome` granular pro caller decidir UX.
 *
 * Regra de conflito:
 *   - Existe regra com mesma keyword+tipo+org;
 *   - E (categoria difere) OU (subcategoria difere quando ambas são definidas);
 *   - E `force === false`;
 *   - → devolve `outcome: 'conflict'` SEM tocar na regra. Caller deve perguntar
 *     ao usuário se quer atualizar pra sempre. Se sim → chamar de novo com force.
 */
export async function learnClassificationRule(
  params: LearnRuleParams,
): Promise<LearnRuleResult> {
  const {
    supabase, orgId, userId, fornecedor, description,
    categoria: rawCategoria, subcategoria, apelido, tipo, via = 'unknown', force = false,
  } = params

  if (!supabase || !orgId || !userId || !rawCategoria || !tipo) {
    return { outcome: 'noop', keyword: null }
  }

  // Normaliza categoria pra slug ANTES de gravar — fonte única com o frontend.
  const categoria = normalizeCategoriaSlug(rawCategoria) ?? rawCategoria

  const keyword = extractKeyword(fornecedor, description)
  if (!keyword) {
    return { outcome: 'noop', keyword: null }
  }

  const newSub = normalizeSubcategoria(subcategoria)

  try {
    const { data: existing, error: selErr } = await supabase
      .from('classification_rules')
      .select('id, keyword, categoria, subcategoria, correction_count, source, correction_history')
      .eq('organization_id', orgId)
      .eq('keyword', keyword)
      .eq('tipo', tipo)
      .maybeSingle()

    if (selErr) {
      console.warn('[learnClassificationRule] select failed:', selErr.message)
      return { outcome: 'error', keyword }
    }

    const now = new Date().toISOString()
    const historyEntry = buildHistoryEntry(categoria, newSub, via, now)

    if (!existing) {
      const { error: insErr } = await supabase.from('classification_rules').insert({
        organization_id: orgId,
        user_id: userId,
        keyword,
        categoria,
        subcategoria: newSub,
        fornecedor: fornecedor ?? null,
        apelido: apelido ?? null,
        tipo,
        source: 'manual',
        correction_count: 1,
        last_corrected_at: now,
        correction_history: [historyEntry],
      } as any)

      if (insErr && insErr.code !== '23505') {
        console.warn('[learnClassificationRule] insert failed:', insErr.message)
        return { outcome: 'error', keyword }
      }
      return { outcome: 'inserted', keyword }
    }

    const ex = existing as any
    // Comparação tolerante a slug vs label legados gravados antes da normalização.
    const sameCategoria = normalizeCategoriaSlug(ex.categoria) === normalizeCategoriaSlug(categoria)
    const sameSub = normalizeCategoriaSlug(ex.subcategoria ?? null) === normalizeCategoriaSlug(newSub)
    const isConflict = !sameCategoria || (newSub !== null && !sameSub)

    if (isConflict && !force) {
      // NÃO toca na regra. Caller decide perguntar ao usuário.
      return {
        outcome: 'conflict',
        keyword,
        existing: {
          id: ex.id,
          keyword: ex.keyword,
          categoria: ex.categoria,
          subcategoria: ex.subcategoria ?? null,
          correction_count: ex.correction_count ?? 0,
          source: ex.source ?? 'auto',
        },
        proposed: { categoria, subcategoria: newSub },
      }
    }

    // Sem conflito (mesma categoria) → só incrementa.
    // Com conflito + force → atualiza categoria + incrementa.
    const newHistory = appendHistory(ex.correction_history, historyEntry)
    const { error: updErr } = await supabase
      .from('classification_rules')
      .update({
        categoria,
        subcategoria: newSub,
        ...(fornecedor !== undefined ? { fornecedor: fornecedor ?? null } : {}),
        ...(apelido !== undefined ? { apelido: apelido ?? null } : {}),
        source: 'manual',
        correction_count: (ex.correction_count ?? 0) + 1,
        last_corrected_at: now,
        correction_history: newHistory,
      } as any)
      .eq('id', ex.id)

    if (updErr) {
      console.warn('[learnClassificationRule] update failed:', updErr.message)
      return { outcome: 'error', keyword }
    }

    return { outcome: isConflict ? 'updated' : 'incremented', keyword }
  } catch (e) {
    console.warn('[learnClassificationRule] threw:', (e as Error).message)
    return { outcome: 'error', keyword }
  }
}

/**
 * Variante específica pro fluxo de tipo (despesa↔receita) que vive em paralelo.
 * Mantém `tipo_aprendido`. Sem detecção de conflito (corrigir tipo é sempre intencional).
 */
export async function learnTypeCorrection(
  supabase: any,
  fornecedor: string | null | undefined,
  description: string | null | undefined,
  newTipo: 'pagar' | 'receber',
  orgId: string,
  userId: string,
  categoria?: string | null,
  subcategoria?: string | null,
  via = 'whatsapp_type_flip',
): Promise<{ ok: boolean; keyword: string | null }> {
  if (!orgId || !userId) return { ok: false, keyword: null }
  const keyword = extractKeyword(fornecedor, description)
  if (!keyword) return { ok: false, keyword: null }

  try {
    const { data: existing } = await supabase
      .from('classification_rules')
      .select('id, correction_count, correction_history')
      .eq('organization_id', orgId)
      .eq('keyword', keyword)
      .eq('tipo', newTipo)
      .maybeSingle()

    const now = new Date().toISOString()
    const effectiveCategoria = categoria || (newTipo === 'receber' ? 'outros_receita' : 'outros')
    const historyEntry = buildHistoryEntry(effectiveCategoria, subcategoria, via, now)

    if (existing) {
      const ex = existing as any
      const newHistory = appendHistory(ex.correction_history, historyEntry)
      await supabase
        .from('classification_rules')
        .update({
          tipo_aprendido: newTipo,
          correction_count: (ex.correction_count ?? 0) + 1,
          last_corrected_at: now,
          correction_history: newHistory,
          ...(categoria ? { categoria } : {}),
          ...(subcategoria !== undefined ? { subcategoria: subcategoria || null } : {}),
          source: 'manual',
        } as any)
        .eq('id', ex.id)
    } else {
      await supabase.from('classification_rules').insert({
        keyword,
        categoria: categoria || (newTipo === 'receber' ? 'outros_receita' : 'outros'),
        subcategoria: subcategoria || null,
        fornecedor: fornecedor || null,
        organization_id: orgId,
        user_id: userId,
        tipo: newTipo,
        tipo_aprendido: newTipo,
        correction_count: 1,
        last_corrected_at: now,
        source: 'manual',
        correction_history: [historyEntry],
      } as any)
    }
    return { ok: true, keyword }
  } catch (e) {
    console.warn('[learnTypeCorrection] threw:', (e as Error).message)
    return { ok: false, keyword }
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Reforço pós-write — fecha o loop de aprendizado adaptativo (NLP-first).
// ════════════════════════════════════════════════════════════════════════════
//
// Hoje `classification_rules` aprende apenas quando o usuário CORRIGE algo.
// Resultado: "gasolina" classificado errado uma vez → corrige uma vez → certo;
// classificado certo na primeira → nunca vira regra → erra de novo em outra org.
//
// `reinforceFromSuccessfulWrite` é chamado APÓS uma gravação bem-sucedida
// quando a IA classificou com alta confiança (≥0.85). Diferente de
// `learnClassificationRule`:
//   - Source = 'auto_reinforce' (audit transparente).
//   - NUNCA sobrescreve regra existente com categoria/sub diferente
//     (sem flag `force`); apenas incrementa quando bate.
//   - Insere com `correction_count: 1` quando inexistente — após 2 reforços
//     do mesmo termo, `lookupClassificationRule` passa a vencer a IA.
//   - Fire-and-forget no caller (best-effort).

export interface ReinforceParams {
  supabase: any
  orgId: string
  userId: string
  fornecedor?: string | null
  description?: string | null
  categoria: string
  subcategoria?: string | null
  tipo: 'pagar' | 'receber'
  /** Confiança da classificação da IA. Reforço só ocorre se ≥0.85. */
  confidence: number
}

export async function reinforceFromSuccessfulWrite(
  params: ReinforceParams,
): Promise<{ outcome: 'inserted' | 'incremented' | 'skipped' | 'conflict' | 'error' }> {
  const {
    supabase, orgId, userId, fornecedor, description,
    categoria: rawCategoria, subcategoria, tipo, confidence,
  } = params

  if (!supabase || !orgId || !userId || !rawCategoria || !tipo) {
    return { outcome: 'skipped' }
  }
  if (typeof confidence !== 'number' || confidence < 0.85) {
    return { outcome: 'skipped' }
  }

  const categoria = normalizeCategoriaSlug(rawCategoria) ?? rawCategoria
  const keyword = extractKeyword(fornecedor, description)
  if (!keyword) return { outcome: 'skipped' }

  const newSub = normalizeSubcategoria(subcategoria)
  const now = new Date().toISOString()
  const historyEntry = buildHistoryEntry(categoria, newSub, 'auto_reinforce', now)

  try {
    const { data: existing, error: selErr } = await supabase
      .from('classification_rules')
      .select('id, categoria, subcategoria, correction_count, correction_history, source')
      .eq('organization_id', orgId)
      .eq('keyword', keyword)
      .eq('tipo', tipo)
      .maybeSingle()
    if (selErr) return { outcome: 'error' }

    if (!existing) {
      const { error: insErr } = await supabase.from('classification_rules').insert({
        organization_id: orgId,
        user_id: userId,
        keyword,
        categoria,
        subcategoria: newSub,
        fornecedor: fornecedor ?? null,
        tipo,
        source: 'auto_reinforce',
        correction_count: 1,
        last_corrected_at: now,
        correction_history: [historyEntry],
      } as any)
      if (insErr && insErr.code !== '23505') return { outcome: 'error' }
      return { outcome: 'inserted' }
    }

    const ex = existing as any
    const sameCategoria = normalizeCategoriaSlug(ex.categoria) === normalizeCategoriaSlug(categoria)
    const sameSub = normalizeCategoriaSlug(ex.subcategoria ?? null) === normalizeCategoriaSlug(newSub)
    // Conflito com regra manual → NÃO toca. Usuário é soberano.
    if ((!sameCategoria || (newSub !== null && !sameSub))) {
      if (ex.source === 'manual') return { outcome: 'conflict' }
      // Se a regra existente também é auto/auto_reinforce e diverge, não promove.
      return { outcome: 'conflict' }
    }

    const newHistory = appendHistory(ex.correction_history, historyEntry)
    const { error: updErr } = await supabase
      .from('classification_rules')
      .update({
        correction_count: (ex.correction_count ?? 0) + 1,
        last_corrected_at: now,
        correction_history: newHistory,
      } as any)
      .eq('id', ex.id)
    if (updErr) return { outcome: 'error' }
    return { outcome: 'incremented' }
  } catch {
    return { outcome: 'error' }
  }
}
