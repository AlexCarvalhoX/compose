/**
 * Lookup determinístico de regras de classificação.
 *
 * Princípio: regras do usuário NÃO pertencem ao prompt da IA — pertencem ao banco
 * e devem ser consultadas via índice. Escala para milhares de regras sem inflar
 * tokens nem perder precisão.
 *
 * Ordem de prioridade (resolvida no SQL):
 *   1. Keyword mais longa (mais específica) vence
 *   2. Maior correction_count (correção explícita > histórico)
 *   3. last_corrected_at mais recente
 *   4. created_at mais recente
 */

export interface ClassificationMatch {
  id: string;
  keyword: string;
  categoria: string;
  subcategoria: string | null;
  fornecedor: string | null;
  apelido: string | null;
  source: string;
  correction_count: number;
}

/**
 * Busca a melhor regra que casa com a descrição. Single-roundtrip via RPC.
 * Retorna null se nenhuma regra casar (caller deve cair para IA).
 */
export async function lookupClassificationRule(
  supabase: any,
  orgId: string,
  descricao: string,
  tipo: 'pagar' | 'receber',
): Promise<ClassificationMatch | null> {
  if (!supabase || !orgId || !descricao) return null;
  try {
    const { data, error } = await supabase.rpc('match_classification_rule', {
      p_org_id: orgId,
      p_descricao: descricao,
      p_tipo: tipo,
    });
    if (error) {
      console.warn('[classificationLookup] RPC error:', error.message);
      return null;
    }
    if (!data || data.length === 0) return null;
    const r = data[0];
    return {
      id: r.id,
      keyword: r.keyword,
      categoria: r.categoria,
      subcategoria: r.subcategoria ?? null,
      fornecedor: r.fornecedor ?? null,
      apelido: r.apelido ?? null,
      source: r.source ?? 'auto',
      correction_count: r.correction_count ?? 0,
    };
  } catch (e) {
    console.warn('[classificationLookup] threw:', (e as Error).message);
    return null;
  }
}
