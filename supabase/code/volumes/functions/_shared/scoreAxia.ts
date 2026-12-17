/**
 * Score Axia — fórmula determinística, fonte única.
 *
 * A matemática do score mora AQUI (e no espelho
 * `supabase/functions/_shared/scoreAxia.ts`, byte a byte igual). O front usa
 * para a prévia do mês corrente; a leitura mensal (edge `score-axia-monthly`)
 * usa para o mês fechado. A IA NUNCA calcula o número: ela só pode deslocar
 * cada dimensão em ±10 pontos, com justificativa citando o fato.
 */

export const AI_MAX_DELTA = 10;

export interface ScoreFacts {
  receitas: number;
  despesas: number;
  contasEmAtraso?: number;
  contasEmAberto?: number;
  prevMonthReceitas?: number;
  prevMonthDespesas?: number;
  cartoes?: Array<{ limite: number; usado: number }>;
  orcamentos?: Array<{ planned: number; actual: number }>;
  saldo?: number;
  pendingReceitas?: number;
  pendingDespesas?: number;
}

export type DimensionStatus = 'excellent' | 'good' | 'warning' | 'critical';

export interface Dimension {
  key: string;
  label: string;
  description: string;
  /** 0-100, já com o ajuste da IA aplicado (quando houver). */
  score: number;
  /** 0-100 puro, antes de qualquer ajuste. */
  baseScore: number;
  weight: number;
  status: DimensionStatus;
  /** Justificativa da IA quando a dimensão foi ajustada. */
  aiReason?: string;
}

export function statusFromScore(s: number): DimensionStatus {
  if (s >= 80) return 'excellent';
  if (s >= 60) return 'good';
  if (s >= 40) return 'warning';
  return 'critical';
}

function money(v: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(v || 0);
}

export function scoreDimensions(facts: ScoreFacts): Dimension[] {
  const {
    receitas, despesas,
    contasEmAtraso = 0, contasEmAberto = 0,
    prevMonthReceitas = 0, prevMonthDespesas = 0,
    cartoes = [], orcamentos = [],
    saldo = 0, pendingReceitas = 0, pendingDespesas = 0,
  } = facts;

  const dims: Array<Omit<Dimension, 'baseScore' | 'status'>> = [];

  // 1. Comprometimento de renda (25%)
  if (receitas > 0) {
    const ratio = despesas / receitas;
    let s = 100;
    if (ratio >= 1.2) s = 0;
    else if (ratio >= 1) s = 15;
    else if (ratio >= 0.9) s = 35;
    else if (ratio >= 0.8) s = 55;
    else if (ratio >= 0.7) s = 75;
    else if (ratio >= 0.5) s = 90;
    dims.push({ key: 'ratio', label: 'Comprometimento', description: `${Math.round(ratio * 100)}% da receita comprometida`, score: s, weight: 0.25 });
  } else {
    const neutral = despesas === 0 ? 50 : 0;
    dims.push({ key: 'ratio', label: 'Comprometimento', description: despesas === 0 ? 'Sem movimentações' : 'Sem receitas registradas', score: neutral, weight: 0.25 });
  }

  // 2. Disciplina de pagamento (25%)
  if (contasEmAberto > 0) {
    const onTimeRate = 1 - (contasEmAtraso / contasEmAberto);
    const s = Math.round(onTimeRate * 100);
    dims.push({ key: 'discipline', label: 'Disciplina', description: `${Math.round(onTimeRate * 100)}% das contas sem atraso`, score: s, weight: 0.25 });
  } else {
    dims.push({ key: 'discipline', label: 'Disciplina', description: 'Sem contas em aberto', score: 80, weight: 0.25 });
  }

  // 3. Uso de cartão (15%)
  if (cartoes.length > 0) {
    const comLimite = cartoes.filter((c) => c.limite > 0);
    const avgUsage = comLimite.length > 0
      ? comLimite.reduce((sum, c) => sum + Math.min(1, c.usado / c.limite), 0) / comLimite.length
      : 0;
    let s = 100;
    if (avgUsage >= 1) s = 0;
    else if (avgUsage >= 0.9) s = 20;
    else if (avgUsage >= 0.8) s = 40;
    else if (avgUsage >= 0.6) s = 65;
    else if (avgUsage >= 0.3) s = 85;
    dims.push({ key: 'cards', label: 'Cartões', description: `${Math.round(avgUsage * 100)}% do limite médio usado`, score: s, weight: 0.15 });
  } else {
    dims.push({ key: 'cards', label: 'Cartões', description: 'Sem cartões cadastrados', score: 80, weight: 0.15 });
  }

  // 4. Aderência orçamentária (15%)
  if (orcamentos.length > 0) {
    const totalBudgets = orcamentos.filter((o) => o.planned > 0).length;
    const withinBudget = orcamentos.filter((o) => o.planned > 0 && o.actual <= o.planned).length;
    const rate = totalBudgets > 0 ? withinBudget / totalBudgets : 0.5;
    const s = Math.round(rate * 100);
    dims.push({ key: 'budget', label: 'Orçamento', description: `${withinBudget}/${totalBudgets} categorias dentro do limite`, score: s, weight: 0.15 });
  } else {
    dims.push({ key: 'budget', label: 'Orçamento', description: 'Sem orçamentos definidos', score: 40, weight: 0.15 });
  }

  // 5. Tendência mensal (10%)
  if (prevMonthReceitas > 0 && receitas > 0) {
    const improvement = (prevMonthDespesas / prevMonthReceitas) - (despesas / receitas);
    let s = 50;
    if (improvement > 0.15) s = 100;
    else if (improvement > 0.05) s = 80;
    else if (improvement > 0) s = 65;
    else if (improvement > -0.05) s = 45;
    else if (improvement > -0.15) s = 25;
    else s = 10;
    const direction = improvement > 0 ? 'Melhorando' : improvement < -0.02 ? 'Piorando' : 'Estável';
    dims.push({ key: 'trend', label: 'Tendência', description: `${direction} vs mês anterior`, score: s, weight: 0.10 });
  } else if (prevMonthDespesas > 0 && despesas > 0) {
    const change = (despesas - prevMonthDespesas) / prevMonthDespesas;
    let s = 50;
    if (change < -0.15) s = 100;
    else if (change < -0.05) s = 80;
    else if (change < 0) s = 65;
    else if (change < 0.05) s = 45;
    else if (change < 0.15) s = 25;
    else s = 10;
    const pct = Math.abs(Math.round(change * 100));
    const desc = change < -0.02 ? `Despesas caíram ${pct}%` : change > 0.02 ? `Despesas subiram ${pct}%` : 'Despesas estáveis';
    dims.push({ key: 'trend', label: 'Tendência', description: `${desc} vs mês anterior`, score: s, weight: 0.10 });
  } else {
    dims.push({ key: 'trend', label: 'Tendência', description: 'Primeiro mês de uso', score: 60, weight: 0.10 });
  }

  // 6. Projeção de caixa (10%)
  const projecao = saldo + pendingReceitas - pendingDespesas;
  if (pendingReceitas > 0 || pendingDespesas > 0) {
    let s = 50;
    if (projecao >= saldo * 0.5 && projecao > 0) s = 100;
    else if (projecao > 0) s = 80;
    else if (projecao >= -saldo * 0.2) s = 55;
    else if (projecao >= -saldo * 0.5) s = 35;
    else s = 15;
    dims.push({ key: 'cashflow', label: 'Projeção de Caixa', description: `Saldo projetado: ${money(projecao)}`, score: s, weight: 0.10 });
  } else {
    const s = saldo > 0 ? 80 : 40;
    dims.push({ key: 'cashflow', label: 'Projeção de Caixa', description: saldo > 0 ? `Saldo atual: ${money(saldo)}` : 'Sem saldo registrado', score: s, weight: 0.10 });
  }

  return dims.map((d) => ({ ...d, baseScore: d.score, status: statusFromScore(d.score) }));
}

/** Soma ponderada em escala 0-1000. */
export function computeScore(dimensions: Dimension[]): number {
  return Math.round(dimensions.reduce((sum, d) => sum + d.score * d.weight, 0) * 10);
}

/**
 * Aplica os ajustes da IA. Delta é limitado a ±AI_MAX_DELTA e só vale com
 * justificativa — sem `reason`, a matemática prevalece.
 */
export function applyAiAdjustments(
  dimensions: Dimension[],
  adjustments: Array<{ key: string; delta: number; reason?: string | null }> | null | undefined,
): Dimension[] {
  if (!adjustments || adjustments.length === 0) return dimensions;
  return dimensions.map((dim) => {
    const adj = adjustments.find((a) => a?.key === dim.key);
    const reason = typeof adj?.reason === 'string' ? adj.reason.trim() : '';
    if (!adj || !reason || !Number.isFinite(adj.delta) || adj.delta === 0) return dim;
    const delta = Math.max(-AI_MAX_DELTA, Math.min(AI_MAX_DELTA, Math.round(adj.delta)));
    const score = Math.max(0, Math.min(100, dim.baseScore + delta));
    return { ...dim, score, status: statusFromScore(score), aiReason: reason };
  });
}

export function scoreLabel(score: number): 'Excelente' | 'Bom' | 'Atenção' | 'Crítico' {
  if (score >= 800) return 'Excelente';
  if (score >= 600) return 'Bom';
  if (score >= 400) return 'Atenção';
  return 'Crítico';
}
