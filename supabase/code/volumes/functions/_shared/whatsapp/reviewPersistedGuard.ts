// Link de revisão: lançamento já gravado só pode ser tocado se estava no
// rascunho que a própria Axia salvou. Aceita os dois formatos do mesmo item
// (persisted_id/persisted_table ou id/table).
const keyOf = (it: any, preferPersisted: boolean): string | null => {
  const id = preferPersisted ? it?.persisted_id : (it?.persisted_id || it?.id)
  const table = it?.persisted_table || it?.table
  if (!id || !table) return null
  return `${table}:${String(id)}`
}

export function hasForgedPersistedItem(storedItems: unknown, sentItems: unknown): boolean {
  const allowed = new Set<string>(
    (Array.isArray(storedItems) ? storedItems : [])
      .map((it: any) => keyOf(it, false))
      .filter((k): k is string => !!k),
  )
  return (Array.isArray(sentItems) ? sentItems : []).some((it: any) => {
    if (!it?.persisted_id) return false
    const k = keyOf(it, true)
    return !k || !allowed.has(k)
  })
}
