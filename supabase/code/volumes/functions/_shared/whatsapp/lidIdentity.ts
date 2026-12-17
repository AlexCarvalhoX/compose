// I.60 — Identidade por @lid (identificador de privacidade do WhatsApp).
//
// Caso Raissa (11/12/2026): 3 fotos chegaram com `remoteJid = <n>@lid` em vez
// do número. A entrada tratava o `@lid` como telefone, a busca falhava e a
// cliente ativa recebeu "esse número não tá ligado a nenhuma conta" — e as
// fotos foram descartadas como robô.
//
// Regra: `@lid` NUNCA é telefone. O número real sai, nesta ordem, de
//   1) campos do próprio payload (remoteJidAlt / senderPn / participantAlt);
//   2) mapeamento durável `whatsapp_lid_map`.
// Sem resolução, a mensagem é GUARDADA em `whatsapp_lid_pending` e liberada
// para a fila assim que o mapeamento aparecer. Proibido virar lead, mandar
// "número não ligado" ou cair como robô.

export function isLidJid(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().toLowerCase().endsWith('@lid')
}

function digitsOfPhoneJid(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (!v || isLidJid(v) || v.includes('@g.us')) return null
  const digits = v.split('@')[0].split(':')[0].replace(/\D/g, '')
  return digits.length >= 8 ? digits : null
}

/** Número real presente no próprio payload, quando a Evolution/Baileys o envia. */
export function phoneFromLidPayload(body: any): string | null {
  const key = body?.key || body?.data?.key || {}
  const candidates = [
    key.remoteJidAlt, key.senderPn, key.participantAlt, key.participantPn,
    body?.data?.remoteJidAlt, body?.data?.senderPn, body?.senderPn, body?.remoteJidAlt,
  ]
  for (const c of candidates) {
    const d = digitsOfPhoneJid(c)
    if (d) return d
  }
  return null
}

export type LidResolution =
  | { phone: string; source: 'payload' | 'map' }
  | { phone: null; source: 'unresolved' }

export async function resolveLidPhone(supabase: any, body: any, lid: string, instance?: string | null): Promise<LidResolution> {
  const fromPayload = phoneFromLidPayload(body)
  if (fromPayload) {
    await rememberLid(supabase, lid, fromPayload, instance ?? null, 'payload')
    return { phone: fromPayload, source: 'payload' }
  }
  try {
    const { data } = await supabase.from('whatsapp_lid_map').select('phone').eq('lid', lid).maybeSingle()
    if (data?.phone) return { phone: String(data.phone), source: 'map' }
  } catch (e) {
    console.warn('[lid_map_lookup_failed]', String((e as Error)?.message ?? e))
  }
  return { phone: null, source: 'unresolved' }
}

export async function rememberLid(supabase: any, lid: string, phone: string, instance: string | null, source: string): Promise<void> {
  try {
    await supabase.from('whatsapp_lid_map').upsert(
      { lid, phone, instance, source, updated_at: new Date().toISOString() },
      { onConflict: 'lid' },
    )
    await releaseLidPending(supabase, lid, phone)
  } catch (e) {
    console.warn('[lid_map_upsert_failed]', String((e as Error)?.message ?? e))
  }
}

/** Guarda a mensagem que não pôde ser ligada a ninguém. Nunca responde. */
export async function holdLidMessage(supabase: any, args: {
  lid: string; instance: string | null; messageId: string | null; messageType: string | null
  apiKeyId: string | null; organizationId: string | null; body: any
}): Promise<void> {
  console.warn('[lid_unresolved]', JSON.stringify({ lid_tail: args.lid.slice(-8), type: args.messageType, message_id: args.messageId }))
  // Avisa a equipe uma vez por hora por identificador: alguém está sem resposta.
  try {
    const since = new Date(Date.now() - 60 * 60_000).toISOString()
    const { count } = await supabase.from('whatsapp_lid_pending').select('id', { count: 'exact', head: true })
      .eq('lid', args.lid).gte('created_at', since)
    if (!count) {
      await supabase.rpc('emit_admin_notification', {
        _event_type: 'whatsapp_lid_unresolved', _entity_id: null,
        _title: 'WhatsApp: mensagem guardada sem número',
        _body: `Chegou ${args.messageType ?? 'mensagem'} de um contato que o WhatsApp escondeu o número (${args.lid}). Ficou guardada sem resposta até descobrirmos quem é.`,
        _route: '/admin/whatsapp', _priority: 'high', _payload: { lid: args.lid, message_id: args.messageId },
      })
    }
  } catch { /* aviso nunca derruba a guarda */ }
  await supabase.from('whatsapp_lid_pending').insert({
    lid: args.lid, instance: args.instance, message_id: args.messageId, message_type: args.messageType,
    api_key_id: args.apiKeyId, organization_id: args.organizationId, raw_payload: args.body,
  })
}

/** Ao descobrir o número, devolve as mensagens guardadas para a fila normal. */
export async function releaseLidPending(supabase: any, lid: string, phone: string): Promise<number> {
  const { data: rows } = await supabase.from('whatsapp_lid_pending')
    .select('id, instance, message_id, message_type, api_key_id, organization_id, raw_payload')
    .eq('lid', lid).is('released_at', null).limit(50)
  if (!rows?.length) return 0
  for (const r of rows) {
    const payload = structuredClone(r.raw_payload ?? {})
    const key = payload?.data?.key ?? payload?.key
    if (key) key.remoteJidAlt = `${phone}@s.whatsapp.net`
    await supabase.from('message_queue').insert({
      phone, instance_name: r.instance, message_id: r.message_id, message_type: r.message_type,
      raw_payload: payload, api_key_id: r.api_key_id, organization_id: r.organization_id, status: 'pending',
    })
    await supabase.from('whatsapp_lid_pending').update({ released_at: new Date().toISOString(), released_phone: phone }).eq('id', r.id)
  }
  console.info('[lid_pending_released]', JSON.stringify({ lid_tail: lid.slice(-8), count: rows.length }))
  return rows.length
}
