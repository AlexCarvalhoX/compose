/**
 * card-invoice-reminders — Edge Function de lembretes push para faturas de cartão de crédito.
 *
 * Roda diariamente de manhã (cron) e envia push para faturas que vencem hoje ou amanhã.
 * Respeita push_enabled, push_financial_alerts e quiet hours.
 *
 * Autenticação: service role, cron secret ou usuário autenticado.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3'
import { todayBRT, toDateStringBRT } from '../_shared/dateUtils.ts'
import { requireCronAuth } from '../_shared/cronAuth.ts'
import { cardInvoiceDue } from '../_shared/push/copy.ts'
import { fetchAllRows } from '../_shared/fetchAllRows.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

interface CardInvoiceReminder {
  organizationId: string
  userId: string
  cardId: string
  cardName: string
  dueDay: number
  billingMonth: string
  total: number
  count: number
  dueDate: string
}

/** Calcula a data de vencimento real da fatura (billing_month + due_day). */
function calculateInvoiceDueDate(billingMonth: string, dueDay: number): string {
  const [year, month] = billingMonth.split('-').map(Number)
  const lastDay = new Date(year, month, 0).getDate()
  const day = Math.min(dueDay, lastDay)
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Formata valor em BRL. */
function formatBRL(value: number): string {
  return Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

async function sendInvoiceReminders(supabase: any): Promise<{ processed: number; sent: number; skipped: number }> {
  const today = todayBRT()
  const tomorrowDate = new Date()
  tomorrowDate.setDate(tomorrowDate.getDate() + 1)
  const tomorrow = toDateStringBRT(tomorrowDate)

  // 1. Carrega cartões ativos com due_day e closing_day.
  const { data: cards, error: cardsError } = await fetchAllRows(() => supabase
    .from('credit_cards')
    .select('id, organization_id, name, due_day, closing_day')
    .eq('is_active', true)
    .order('id'))

  if (cardsError) {
    console.warn('[card-invoice-reminders] credit_cards fetch failed:', cardsError)
    throw new Error('credit_cards fetch failed')
  }
  if (!cards || cards.length === 0) {
    return { processed: 0, sent: 0, skipped: 0 }
  }

  // 2. Agrupa cartões por organização para buscar contas a pagar em batch.
  const cardsByOrg: Record<string, Array<{
    id: string
    name: string
    due_day: number
    closing_day: number
  }>> = {}
  for (const card of cards) {
    const orgId = card.organization_id
    if (!cardsByOrg[orgId]) cardsByOrg[orgId] = []
    cardsByOrg[orgId].push({
      id: card.id,
      name: card.name,
      due_day: card.due_day,
      closing_day: card.closing_day,
    })
  }

  const reminders: CardInvoiceReminder[] = []

  for (const [orgId, orgCards] of Object.entries(cardsByOrg)) {
    const cardIds = orgCards.map((c) => c.id)
    const cardMap = new Map(orgCards.map((c) => [c.id, c]))

    // 3. Busca despesas pendentes/vencidas vinculadas aos cartões dessa org.
    const { data: payables, error: payablesError } = await fetchAllRows(() => supabase
      .from('contas_pagar')
      .select('credit_card_id, billing_month, valor, status, user_id')
      .eq('organization_id', orgId)
      .in('credit_card_id', cardIds)
      .in('status', ['pendente', 'vencido'])
      .not('billing_month', 'is', null)
      .order('id'))

    if (payablesError) {
      console.warn('[card-invoice-reminders] contas_pagar fetch failed:', { orgId, error: payablesError })
      continue
    }

    // 4. Agrupa por cartão + billing_month.
    const groups = new Map<string, {
      cardId: string
      billingMonth: string
      total: number
      count: number
      userId: string
    }>()

    for (const row of payables || []) {
      const card = cardMap.get(row.credit_card_id)
      if (!card) continue
      const key = `${row.credit_card_id}:${row.billing_month}`
      const existing = groups.get(key)
      if (existing) {
        existing.total += Number(row.valor || 0)
        existing.count += 1
      } else {
        groups.set(key, {
          cardId: row.credit_card_id,
          billingMonth: row.billing_month,
          total: Number(row.valor || 0),
          count: 1,
          userId: row.user_id,
        })
      }
    }

    // 5. Filtra faturas que vencem hoje ou amanhã.
    for (const group of groups.values()) {
      const card = cardMap.get(group.cardId)
      if (!card) continue
      const dueDate = calculateInvoiceDueDate(group.billingMonth, card.due_day)
      if (dueDate === today || dueDate === tomorrow) {
        reminders.push({
          organizationId: orgId,
          userId: group.userId,
          cardId: group.cardId,
          cardName: card.name,
          dueDay: card.due_day,
          billingMonth: group.billingMonth,
          total: group.total,
          count: group.count,
          dueDate,
        })
      }
    }
  }

  // 6. Envia push para cada lembrete.
  let sent = 0
  let skipped = 0
  for (const r of reminders) {
    const daysToDue = r.dueDate === today ? 0 : 1
    const { title, body } = cardInvoiceDue(r.cardName, r.total, daysToDue)
    const dedupKey = `card-invoice:${r.cardId}:${r.billingMonth}:${r.dueDate}`

    try {
      const { data: pushResult, error: pushError } = await supabase.functions.invoke('send-push', {
        body: {
          user_id: r.userId,
          title,
          body,
          category: 'financial',
          dedup_key: dedupKey,
          data: { route: '/meus-cartoes' },
        },
      })

      if (pushError) {
        console.warn('[card-invoice-reminders] push invoke error:', pushError)
        skipped += 1
      } else if (pushResult?.ok) {
        sent += 1
      } else {
        console.log('[card-invoice-reminders] push skipped:', pushResult?.reason)
        skipped += 1
      }
    } catch (e) {
      console.warn('[card-invoice-reminders] push exception:', e instanceof Error ? e.message : e)
      skipped += 1
    }
  }

  return { processed: reminders.length, sent, skipped }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const denied = await requireCronAuth(req, corsHeaders)
  if (denied) return denied

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )

  try {
    const result = await sendInvoiceReminders(supabase)
    return new Response(JSON.stringify({ ok: true, ...result }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    console.error('[card-invoice-reminders] failed:', message)
    return new Response(JSON.stringify({ ok: false, error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
