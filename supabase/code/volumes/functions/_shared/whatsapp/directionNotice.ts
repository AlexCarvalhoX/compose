/**
 * Aviso de direção — Acréscimo I.64 (15/12/2026, trace dd39ed0b).
 *
 * Quando a IA marca uma entrada e a fala não traz a prova literal, o item é
 * anotado como despesa (Move I.24: na dúvida é despesa). Isso é um FATO do
 * recibo e não pode ser mudo: a pessoa precisa saber e ter o caminho de
 * ajuste. A frase entre asteriscos é executável por `edit_entries`.
 *
 * Fonte única da copy; o pipeline só decide SE a vaga do rodapé está livre.
 */
export function incomeDowngradeNotice(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  return count === 1
    ? '📌 Anotei como *despesa*, porque não ficou claro se esse dinheiro entrou ou saiu. Se entrou, responda *foi entrada* e eu ajusto na hora.'
    : `📌 Anotei ${count} itens como *despesa*, porque não ficou claro se esse dinheiro entrou ou saiu. Se entrou, responda *foram entradas* e eu ajusto na hora.`
}
