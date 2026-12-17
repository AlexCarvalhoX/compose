/**
 * LEGACY — batch preview render (NEUTRALIZADO).
 *
 * V3 NÃO usa mais este render: lote forte de texto agora vai direto pra
 * `Stage 4.6` em `pipeline-v3.ts` (auto-register via `autoRegisterBatchAsExpenses`,
 * cada item passando pelo motor canônico de classificação — regra > sinônimo >
 * fuzzy > IA > Geral). NUNCA mais o frio "(categoria: Outros)" e NUNCA mais
 * menu numerado pedindo o usuário escolher entre "registrar pendente" ou
 * "abrir o app".
 *
 * Por que mantemos o arquivo: ainda há call sites em `pipeline-v2.ts` (rotas
 * legadas que rodam só em passthrough) e no fallback `tryBatchFallbackReply`
 * do `index.ts`. Em vez de quebrar esses imports, devolvemos uma copy honesta
 * e curta — sem menu, sem "Outros", sem instrução de pagamento — direcionando
 * pro app. Se o V3 falhar pra registrar, o usuário ainda recebe algo útil.
 */

import type { BatchItem } from './batchPatternDetector.ts'

const APP_BASE_URL = (Deno.env.get('APP_BASE_URL') ?? 'https://app-axia.com.br').replace(/\/$/, '')

export interface BatchPreviewArgs {
  items: BatchItem[]
  kind?: 'expense' | 'income'
}

function fmtBRL(value: number): string {
  return value.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

export function renderBatchPreview(args: BatchPreviewArgs): string {
  const items = args.items ?? []
  if (items.length === 0) return ''
  const total = items.reduce((s, it) => s + (Number(it.amount) || 0), 0)
  const kind = args.kind ?? 'expense'
  const verb = kind === 'income' ? 'entradas' : 'lançamentos'

  return [
    `📋 Vi ${items.length} ${verb} aí (total *R$ ${fmtBRL(total)}*) mas não consegui registrar agora.`,
    '',
    '_Tenta de novo em alguns segundos. Se precisar ajustar antes de salvar, abre aqui:_',
    `👉 ${APP_BASE_URL}/transacoes`,
  ].join('\n')
}
