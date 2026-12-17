/**
 * Identidade da build do pipeline do WhatsApp.
 *
 * Move A.6 — auditoria não deve depender de impressão digital de texto. O
 * boot loga essa tag e TODO trace grava ela em `whatsapp_traces.metadata`,
 * então "essa mensagem saiu de qual deploy?" vira uma consulta, não uma
 * comparação de copy.
 */
export const BUILD_TAG = 'unified-v1-single-pass'
