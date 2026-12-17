/**
 * Apresentação da Axia — FONTE ÚNICA.
 * ────────────────────────────────────────────────────────────────────────────
 * Todas as superfícies de apresentação (primeiro contato pós-cadastro, demo de
 * descoberta "o que você faz?", boas-vindas de volta) usam ESTE bloco. Se as
 * duas versões divergirem de novo, o usuário recebe promessa diferente
 * dependendo da porta por onde entrou.
 *
 * Regras de copy (ver `_shared/PROMPT_STYLE.md`):
 *  - Sem crase/monoespaçado: no WhatsApp vira cara de terminal.
 *  - Exemplo entre aspas, nunca comando.
 *  - Uma promessa, quatro capacidades, uma frase do que eu faço sozinha,
 *    um convite. Nada de manual.
 */

/** Frase de valor — essência "eu organizo / você ganha tempo". */
export const AXIA_VALUE_LINE =
  'Sou a *Axia*, sua parceira financeira aqui no WhatsApp. Você manda do seu jeito — texto, áudio ou foto do cupom — e eu organizo categoria, cartão, parcela e vencimento. Você só vive. ✨'

/** Quatro capacidades, um exemplo real cada. */
export const AXIA_CAPABILITY_LINES: readonly string[] = [
  '📝 *Registrar*: _"gastei 80 no mercado"_ ou a foto do cupom',
  '🔍 *Consultar*: _"quanto gastei esse mês?"_',
  '🎯 *Planejar*: _"criar meta viagem 5000"_',
  '✏️ *Corrigir*: _"o último foi 45, não 35"_',
]

/** O que a Axia faz sozinha, sem ninguém pedir. */
export const AXIA_PROACTIVE_LINE =
  'E eu não fico só esperando: aviso quando um orçamento ou o limite do cartão aperta, mando seu resumo na segunda e na sexta, e no começo de cada mês leio suas contas e te entrego o *Score Axia* com o diagnóstico do mês.'

/** Convite único — pedido específico e fácil de obedecer. */
export const AXIA_WELCOME_CTA = 'Bora? Me manda agora o seu último gasto de hoje. 👇'

/**
 * Monta a apresentação inteira a partir de um cabeçalho já pronto
 * (saudação + estado da conta muda por contexto; o resto, nunca).
 */
export function buildAxiaIntro(headline: string): string {
  return [
    headline,
    '',
    AXIA_VALUE_LINE,
    '',
    ...AXIA_CAPABILITY_LINES,
    '',
    AXIA_PROACTIVE_LINE,
    '',
    AXIA_WELCOME_CTA,
  ].join('\n')
}
