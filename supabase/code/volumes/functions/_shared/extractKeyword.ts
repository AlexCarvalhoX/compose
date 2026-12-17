// Versão Deno-safe de extractKeyword (paridade com src/lib/classificationLearning.ts).
// Usado no execute.ts para aprendizado via WhatsApp ter mesma qualidade que web UI.

const GENERIC_TERMS = new Set([
  'outros', 'despesa', 'receita', 'pagamento', 'conta', 'valor', 'gasto',
  'compra', 'venda', 'serviço', 'servico', 'taxa', 'tarifa', 'parcela',
  'lancamento', 'lançamento', 'registro', 'recebimento',
]);

/**
 * Extrai keyword significativa de fornecedor/descrição.
 * Remove acentos, stop-words, palavras curtas. Pega até 3 tokens significativos.
 */
export function extractKeyword(
  fornecedor?: string | null,
  description?: string | null,
): string | null {
  const raw = (fornecedor || description || '').trim();
  if (raw.length < 3) return null;

  const normalized = raw
    .toLowerCase()
    .replace(/[^a-záàâãéèêíïóôõöúçñ0-9\s]/gi, '')
    .trim();
  if (normalized.length < 3) return null;

  const words = normalized
    .split(/\s+/)
    .filter(w => w.length >= 3 && !GENERIC_TERMS.has(w));
  if (words.length === 0) return null;

  return words
    .slice(0, 3)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}
