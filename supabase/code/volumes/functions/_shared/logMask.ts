// Dado pessoal em registro do servidor: só o final do telefone e e-mail mascarado.
export function maskPhone(phone: unknown): string {
  const d = String(phone ?? '').replace(/\D/g, '')
  return d ? `***${d.slice(-4)}` : ''
}
export function maskEmail(email: unknown): string {
  const s = String(email ?? '')
  const [u, dom] = s.split('@')
  if (!dom) return s ? '***' : ''
  return `${(u || '').slice(0, 1)}***@${dom}`
}
