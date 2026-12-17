// Loader de regras de classificação aprendidas pra injeção no prompt da IA.
// Top-N por correction_count + recência. Usado pelo estágio Intent.

import { countDistinctClassifications, isHistoryAmbiguous } from './correctionHistory.ts';

export interface LearnedRule {
  keyword: string;
  categoria: string;
  subcategoria: string | null;
  tipo: string; // 'pagar' | 'receber'
  correction_count: number;
  fornecedor: string | null;
  /** Últimas até 5 correções: [{categoria, subcategoria, at, via}, ...] */
  correction_history?: Array<{ categoria: string; subcategoria: string | null; at: string; via: string }>;
}

export async function loadTopLearnedRules(
  supabase: any,
  orgId: string,
  limit = 30,
): Promise<LearnedRule[]> {
  if (!orgId) return [];
  try {
    const { data, error } = await supabase
      .from('classification_rules')
      .select('keyword, categoria, subcategoria, tipo, correction_count, fornecedor, last_corrected_at, correction_history')
      .eq('organization_id', orgId)
      .order('correction_count', { ascending: false })
      .order('last_corrected_at', { ascending: false, nullsFirst: false })
      .limit(limit);
    if (error) {
      console.warn('[learnedRules] load failed:', error.message);
      return [];
    }
    return (data ?? []).map((r: any) => ({
      keyword: r.keyword,
      categoria: r.categoria,
      subcategoria: r.subcategoria ?? null,
      tipo: r.tipo,
      correction_count: r.correction_count ?? 0,
      fornecedor: r.fornecedor ?? null,
      correction_history: Array.isArray(r.correction_history) ? r.correction_history : [],
    }));
  } catch (e) {
    console.warn('[learnedRules] threw:', (e as Error).message);
    return [];
  }
}

/**
 * Uma regra é "ambígua" quando o histórico tem `AMBIGUITY_THRESHOLD`+
 * classificações distintas (categoria+subcategoria) nas últimas `HISTORY_MAX`
 * correções — sinal de que o usuário oscila e a IA NÃO deve assumir a última.
 *
 * Wrapper fino sobre `isHistoryAmbiguous` (módulo canônico) — mantido pro caller
 * passar o objeto `LearnedRule` inteiro sem extrair o histórico na chamada.
 */
function isAmbiguous(rule: LearnedRule): boolean {
  return isHistoryAmbiguous(rule.correction_history);
}

export function formatLearnedRulesBlock(rules: LearnedRule[]): string {
  const corrected = rules.filter(r => r.correction_count >= 1);
  if (corrected.length === 0) return '';

  const lines = corrected.slice(0, 30).map(r => {
    const subPart = r.subcategoria ? ` / ${r.subcategoria}` : '';
    const countPart = r.correction_count > 1 ? ` (${r.correction_count}x)` : '';
    const tipoTag = r.tipo === 'receber' ? '💰' : '💸';
    if (isAmbiguous(r)) {
      // `isAmbiguous` só retorna true quando `correction_history` é well-formed,
      // então é seguro passar pra `countDistinctClassifications` aqui.
      const distintas = countDistinctClassifications(r.correction_history!);
      return `- ⚠️ "${r.keyword}" → AMBÍGUO (usuário já usou ${distintas} classificações diferentes — PERGUNTE antes de classificar)`;
    }
    return `- ${tipoTag} "${r.keyword}" → ${r.categoria}${subPart}${countPart}`;
  });

  return `\n<REGRAS_APRENDIDAS>\n(O usuário JÁ corrigiu estas classificações antes — RESPEITE-AS como prioridade máxima. Itens ⚠️ AMBÍGUO precisam de confirmação.)\n${lines.join('\n')}\n</REGRAS_APRENDIDAS>`;
}
