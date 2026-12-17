// deno-lint-ignore-file no-explicit-any
/**
 * Move A.5 — Orçamento de rodapé do recibo: "um recibo, no máximo uma voz
 * extra".
 *
 * Antes deste módulo, o pipeline emendava blocos opcionais em onze pontos
 * independentes e cada um decidia sozinho se aparecia — o recibo de
 * 04/09/2026 acumulou quatro rodapés na mesma bolha, incluindo a dica de
 * status DUAS vezes (duas fontes, duas travas que não se enxergavam).
 *
 * Contrato:
 *   1. Pergunta viva (cartão, disputa) e bloco de avisos são FATO do turno:
 *      entram direto e chamam `markBusy()`. Avisos de ação (total impresso
 *      divergente e cobertura incompleta — Move I.46) também chamam
 *      `markBusy()`, mas saem em mensagem própria curta logo após o recibo
 *      para nunca sumirem atrás do "Ler mais".
 *   2. Bloco educativo/convite (status, "sem detalhe", cadastro de cartão ou
 *      de meio de pagamento) é CANDIDATO: entra no máximo UM, na ordem em
 *      que foi ofertado, e só quando nenhum fato acima falou.
 *   3. Candidato preguiçoso (função) só é avaliado se a vaga chegar até ele
 *      — assim a trava durável (`claimNotice`) não queima entrega à toa.
 *
 * Nenhuma decisão semântica aqui: é contabilidade de texto pós-commit.
 */
export type ReceiptFooterCandidate = string | (() => Promise<string>)

export interface ReceiptFooter {
  /** Um bloco de fato (pergunta/cobertura/avisos) ocupou o rodapé. */
  markBusy(): void
  /**
   * Já existe fato falando neste recibo? Quem quer ABRIR uma pergunta nova
   * pergunta isto antes: o turno admite UMA pergunta, e a primeira vence.
   */
  isBusy(): boolean
  /** Oferta um bloco educativo. Primeiro não vazio vence. */
  offerEducational(candidate: ReceiptFooterCandidate | null | undefined): void
  /** Resolve a única voz extra do recibo. '' quando ocupado ou sem candidato. */
  renderEducational(): Promise<string>
}

export function createReceiptFooter(): ReceiptFooter {
  let busy = false
  const candidates: ReceiptFooterCandidate[] = []

  return {
    markBusy() {
      busy = true
    },
    isBusy() {
      return busy
    },
    offerEducational(candidate) {
      if (candidate === null || candidate === undefined) return
      if (typeof candidate === 'string' && !candidate.trim()) return
      candidates.push(candidate)
    },
    async renderEducational() {
      if (busy) return ''
      for (const candidate of candidates) {
        const block = typeof candidate === 'function' ? await candidate() : candidate
        if (block && block.trim()) return block
      }
      return ''
    },
  }
}
