/**
 * Dica educativa de "lançamento sem detalhe".
 *
 * "Gastei 57" é comportamento legítimo e comum: o usuário não quis dizer o
 * objeto. O sistema tem uma casa pra isso ("Outros › Sem detalhe informado") e
 * NÃO fica cobrando o detalhe a cada mensagem. A dica aparece no máximo uma vez
 * a cada 30 dias por organização — é ensino, não pedágio.
 */

import { claimNotice } from './noticeMemory.ts'

const NOTICE_KEY = 'no_detail_tip'
const COOLDOWN_SECONDS = 30 * 24 * 60 * 60

export const NO_DETAIL_TIP =
  '💡 _Quando quiser, me diga o que foi ("gastei 57 no mercado") que eu já '
  + 'organizo na categoria certa. Sem isso, guardo em *Outros › Sem detalhe informado* — '
  + 'e você pode ajustar no app depois._'

/**
 * Devolve a dica se a org ainda não a viu na janela de cooldown; senão, null.
 * Cadência de 30 dias é fato durável (Move A.1): sai da memória única.
 */
export async function maybeNoDetailTip(
  supabase: any,
  args: { organization_id: string; phone: string },
): Promise<string | null> {
  const allowed = await claimNotice(supabase, {
    organization_id: args.organization_id,
    phone: args.phone,
    key: NOTICE_KEY,
    ttlSeconds: COOLDOWN_SECONDS,
  })
  return allowed ? NO_DETAIL_TIP : null
}
