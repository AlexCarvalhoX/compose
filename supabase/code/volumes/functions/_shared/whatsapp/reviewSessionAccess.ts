// Quem pode abrir um link de revisão do WhatsApp (I.21 do plano mestre).
// Regra única, sem I/O, para ficar travada por teste:
//   1. precisa ser membro ATIVO da organização do rascunho (vínculo, nunca a tela aberta);
//   2. precisa ser quem gerou o link (dono do telefone) OU dono da organização.
export type ReviewAccessVerdict = 'ok' | 'not_member' | 'not_link_owner'

export function reviewSessionAccess(input: {
  userId: string
  linkOwnerId: string | null
  membership: { role: string | null; active: boolean | null } | null
}): ReviewAccessVerdict {
  const m = input.membership
  if (!m || m.active === false) return 'not_member'
  if (input.linkOwnerId && input.linkOwnerId === input.userId) return 'ok'
  if (m.role === 'owner') return 'ok'
  return 'not_link_owner'
}
