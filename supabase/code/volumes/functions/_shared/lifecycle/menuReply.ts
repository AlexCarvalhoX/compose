/** These choices open supported app paths; they never move or promise to save money. */
export function lifecycleMenuReply(optionId: string): string | null {
  switch (optionId) {
    case 'lifecycle_open_new_dream':
      return 'Seu objetivo pode começar em Meus Sonhos. 🧡 No app, toque em Novo sonho e escolha o nome, o valor e o prazo. Não criei um sonho por aqui.\n\nAbrir Meus Sonhos:\napp-axia.com.br/meus-sonhos'
    case 'lifecycle_savor':
      return 'Tudo bem, fica para outra hora. 🧡 Quando quiser, seus planos têm espaço em Meus Sonhos.'
    case 'lifecycle_save_to_dream':
      return 'Você escolhe quanto pode guardar. 🧡 Em Meus Sonhos, abra seu objetivo para registrar uma contribuição. Não movi nem guardei dinheiro por aqui.\n\nAbrir Meus Sonhos:\napp-axia.com.br/meus-sonhos'
    case 'lifecycle_pay_next_debt':
      return 'Você pode conferir os próximos compromissos em Contas a pagar. 🧡 Nenhuma conta foi paga por aqui.\n\nAbrir Contas a pagar:\napp-axia.com.br/contas-pagar'
    default:
      return null
  }
}

/** Numeric answers are indexes of the offered menu, never an AI guess. */
export function lifecycleChoiceByNumber(menu: { source: string; options: Array<{ option_id: string; index?: number }> } | null, text: string): string | null {
  if (!menu?.source.startsWith('lifecycle_') || !/^\s*\d+\s*$/.test(text)) return null
  const number = Number(text.trim())
  const option = menu.options.find((o, i) => (o.index ?? i + 1) === number)
  return option && lifecycleMenuReply(option.option_id) ? option.option_id : null
}

/** Consume only this exact menu in the destination organization, keeping other slots. */
export async function consumeLifecycleMenu(client: any, phone: string, organizationId: string, createdAt: string, optionId: string): Promise<string | null> {
  const reply = lifecycleMenuReply(optionId)
  if (!reply) return null
  const { data: state, error } = await client.from('whatsapp_conversation_state').select('menu_payload')
    .eq('phone', phone).eq('organization_id', organizationId).maybeSingle()
  const menu = state?.menu_payload?.last_menu
  if (error || menu?.created_at !== createdAt || !menu?.source?.startsWith('lifecycle_')
    || !menu.options?.some((o: any) => o.action === optionId)) return null
  const { last_menu, ...rest } = state.menu_payload
  const { data: changed, error: updateError } = await client.from('whatsapp_conversation_state').update({ menu_payload: rest })
    .eq('phone', phone).eq('organization_id', organizationId)
    .eq('menu_payload->last_menu->>created_at', last_menu.created_at).select('phone')
  return !updateError && changed?.length ? reply : null
}