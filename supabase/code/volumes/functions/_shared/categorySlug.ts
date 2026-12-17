/**
 * Helper compartilhado de normalização de slug de categoria.
 *
 * MOTIVO: a tabela `classification_rules` é gravada por dois caminhos
 *   1) frontend (este arquivo, browser)  →  `classificationLearning.ts`
 *   2) backend  (mirror Deno)            →  `_shared/learnClassificationRule.ts`
 * Sem normalização, "Alimentação" (label) e "alimentacao" (slug) viravam
 * regras conflitantes pra mesma keyword, fazendo o RuleUpdateConfirmDialog
 * pedir update "pra mesma coisa".
 *
 * MIRROR: `src/lib/categorySlug.ts`
 *
 * MIRROR-PARITY: keep this file byte-identical with the browser mirror.
 *   - normalizeCategoriaSlug
 *
 * Coberto pelo teste `src/test/categorySlug.parity.test.ts`.
 */

export function normalizeCategoriaSlug(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const slug = String(value)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || null;
}
