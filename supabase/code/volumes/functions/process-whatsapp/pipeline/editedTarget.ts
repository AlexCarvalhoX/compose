import { currentRenderCurrency } from './render.ts'
/**
 * editedTarget — a edição que o WhatsApp não deixa ler.
 *
 * Quando o usuário edita uma mensagem, clientes novos do WhatsApp mandam o
 * corpo dentro de `secretEncryptedMessage`. A Evolution 2.3.7 não abre esse
 * envelope, então o texto novo simplesmente NÃO existe do nosso lado — não é
 * bug nosso e não se resolve com prompt.
 *
 * O que ainda existe é o `keyId`: ele aponta a mensagem ORIGINAL. E se aquela
 * mensagem virou lançamento, temos o alvo exato. É esse fato que este módulo
 * entrega — nunca uma interpretação do que o usuário quis mudar.
 *
 * Com o alvo em mãos, a Axia responde apontando o lançamento pelo nome e deixa
 * ele marcado como alvo do próximo turno. A réplica curta do usuário ("TV")
 * cai direto na edição NLP-first, sem ele repetir nada.
 */

export interface EditedTarget {
  entry_id: string
  table: 'contas_pagar' | 'contas_receber'
  description: string
  amount: number
}

function toAmount(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * Acha o lançamento que nasceu da mensagem editada. Escopo de tenant é
 * obrigatório: sem `organization_id` não consultamos nada.
 */
export async function resolveEditedTarget(args: {
  supabase: any
  organizationId: string | null
  originalMessageId: string | null
}): Promise<EditedTarget | null> {
  const msgId = String(args.originalMessageId ?? '').trim()
  const orgId = String(args.organizationId ?? '').trim()
  if (!msgId || !orgId || !args.supabase) return null

  const tables: Array<'contas_pagar' | 'contas_receber'> = ['contas_pagar', 'contas_receber']
  for (const table of tables) {
    try {
      const { data, error } = await args.supabase
        .from(table)
        .select('id, descricao, valor, created_at')
        .eq('organization_id', orgId)
        .eq('source_message_id', msgId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (error || !data) continue
      return {
        entry_id: String(data.id),
        table,
        description: String(data.descricao ?? '').trim() || 'lançamento',
        amount: toAmount(data.valor),
      }
    } catch {
      // Tabela indisponível não pode derrubar a resposta honesta.
    }
  }
  return null
}

function money(v: number): string {
  return v.toFixed(2).replace('.', ',')
}

/**
 * Resposta honesta da edição ilegível. Com alvo, aponta o lançamento pelo nome
 * (o usuário não precisa repetir o contexto); sem alvo, pede o texto novo.
 */
export function renderEncryptedEditReply(target: EditedTarget | null): string {
  if (target) {
    return [
      `Vi que você editou a mensagem do *${target.description}* · *${new Intl.NumberFormat('pt-BR', { style: 'currency', currency: currentRenderCurrency(), minimumFractionDigits: 2 }).format(target.amount).replace(/\u00a0/g, ' ')}*, `,
      'mas o WhatsApp mandou essa edição fechada e eu não consegui ler. 🙈',
      '\n\nMe diz aqui o que mudou que eu ajusto nesse lançamento.',
    ].join('')
  }
  return [
    'Vi que você editou a mensagem, mas o WhatsApp mandou essa edição fechada e eu não consegui ler. 🙈',
    '\n\nMe manda o texto corrigido numa mensagem nova que eu resolvo na hora.',
  ].join('')
}
