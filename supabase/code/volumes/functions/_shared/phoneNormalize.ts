/**
 * Normalização de telefone espelhando `normalize_phone_br` do banco e a
 * normalização usada no perfil (src/pages/Configuracoes.tsx).
 *
 * Formato canônico: só dígitos, com DDI, e o 9 na frente do celular BR.
 * Ex.: +55 (51) 99780-4800 → 5551997804800
 */
export function normalizePhone(raw: string, countryCode = '+55'): string | null {
  let digits = (raw || '').replace(/\D/g, '')
  if (!digits) return null

  const dc = countryCode.replace(/\D/g, '') || '55'
  if (digits.startsWith(dc)) digits = digits.slice(dc.length)

  if (dc === '55') {
    if (digits.length < 10 || digits.length > 11) return null
    const ddd = digits.slice(0, 2)
    let rest = digits.slice(2)
    if (rest.length === 8) rest = `9${rest}`
    return `55${ddd}${rest}`
  }

  if (digits.length < 6 || digits.length > 15) return null
  return `${dc}${digits}`
}

/**
 * Variantes de busca de identidade por telefone — fonte ÚNICA.
 *
 * Regra: a chave canônica (`profiles.phone_normalized`, gerada por
 * `normalize_phone_intl`) vem SEMPRE primeiro e funciona para qualquer DDI.
 * As variantes de compatibilidade existem só para perfis BR legados que
 * gravaram `profiles.phone` em formatos antigos (sem 9º dígito, sem DDI, com `+`).
 *
 * Nunca adicione regra por país aqui: número não-BR é DDI + dígitos, ponto.
 */
export function phoneVariantsForLookup(raw: string): {
  canonical: string
  legacy: string[]
} {
  const digits = (raw || '').replace(/\D/g, '')
  if (!digits) return { canonical: '', legacy: [] }

  const legacy = new Set<string>()
  legacy.add(digits)
  legacy.add(`+${digits}`)

  const isBr = digits.startsWith('55') && digits.length >= 12
  if (isBr) {
    const local = digits.slice(2)
    legacy.add(local)
    legacy.add(`+55${local}`)
    if (local.length === 10) {
      const with9 = local.slice(0, 2) + '9' + local.slice(2)
      legacy.add(with9)
      legacy.add(`55${with9}`)
      legacy.add(`+55${with9}`)
    }
    if (local.length === 11 && local[2] === '9') {
      const without9 = local.slice(0, 2) + local.slice(3)
      legacy.add(without9)
      legacy.add(`55${without9}`)
      legacy.add(`+55${without9}`)
    }
  }

  // Canônico: BR passa pelo normalizador (9º dígito); demais DDIs são os
  // próprios dígitos com DDI, exatamente como `normalize_phone_intl` grava.
  const canonical = (isBr ? normalizePhone(digits, '+55') : null) ?? digits

  return { canonical, legacy: Array.from(legacy) }
}
