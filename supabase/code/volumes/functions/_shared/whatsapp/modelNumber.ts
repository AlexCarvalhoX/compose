/**
 * Leitura de NÚMERO VINDO DO MODELO — porta única.
 *
 * Incidente 14/08/2026 (trace 0018c3ad): o usuário disse "Gastei uns 50 acho",
 * a IA devolveu corretamente `amount: "50.00"` e a gravação virou R$ 5.000,00 —
 * o conversor apagava TODO ponto como separador de milhar (regra pt-BR crua).
 *
 * Aqui o separador DECIMAL é decidido pelo que vem por último, o que atende as
 * duas convenções sem adivinhar locale:
 *   "50.00"     → 50        "50,00"     → 50
 *   "1.234,56"  → 1234.56   "1,234.56"  → 1234.56
 *   "5.000"     → 5000      "5,000"     → 5000   (3 dígitos = milhar)
 *
 * Só vale para número que SAIU DO MODELO (campo de edição, valor do item).
 * Parser de texto humano (OCR, extrato, importação, fala) não usa isto.
 */
export function parseModelNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (value === null || value === undefined) return NaN

  const raw = String(value).trim()
  if (!raw) return NaN

  const negative = /^-/.test(raw) || /-/.test(raw.replace(/[^\d.,-]/g, '').slice(0, 1))
  const cleaned = raw.replace(/[^\d.,]/g, '')
  if (!cleaned) return NaN

  const lastDot = cleaned.lastIndexOf('.')
  const lastComma = cleaned.lastIndexOf(',')

  let normalized: string
  if (lastDot >= 0 && lastComma >= 0) {
    // Os dois aparecem: o ÚLTIMO é o decimal, o outro é milhar.
    const decimalSep = lastDot > lastComma ? '.' : ','
    const thousandSep = decimalSep === '.' ? ',' : '.'
    normalized = cleaned.split(thousandSep).join('').replace(decimalSep, '.')
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ','
    const parts = cleaned.split(sep)
    const decimals = parts[parts.length - 1].length
    // Mais de uma ocorrência, ou exatamente 3 dígitos depois: é milhar.
    const isThousand = parts.length > 2 || decimals === 3
    normalized = isThousand
      ? parts.join('')
      : `${parts.slice(0, -1).join('')}.${parts[parts.length - 1]}`
  } else {
    normalized = cleaned
  }

  const n = Number(normalized)
  if (!Number.isFinite(n)) return NaN
  return negative ? -Math.abs(n) : n
}
