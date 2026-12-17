import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { sendAppEmail } from '../_shared/appEmail.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Avisa o próprio usuário que um sonho foi realizado.
// O destinatário sai do JWT e o conteúdo sai da meta lida no banco —
// nada de assunto, template ou e-mail vindo do navegador.
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization') ?? ''
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } }
    )

    const { data: userData } = await supabase.auth.getUser()
    const user = userData?.user
    if (!user?.email) {
      return new Response(JSON.stringify({ error: 'unauthenticated' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    let goalId: string | null = null
    try {
      const body = await req.json()
      if (typeof body?.goalId === 'string') goalId = body.goalId
    } catch {
      // sem corpo
    }

    if (!goalId) {
      return new Response(JSON.stringify({ error: 'goalId is required' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // RLS decide o acesso: se o usuário não enxerga a meta, não há e-mail.
    const { data: goal, error } = await supabase
      .from('goals')
      .select('id, title, target_amount, is_completed')
      .eq('id', goalId)
      .maybeSingle()

    if (error || !goal || !goal.is_completed) {
      return new Response(JSON.stringify({ sent: false, reason: 'goal_not_eligible' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const result = await sendAppEmail({
      templateName: 'goal-achieved',
      recipientEmail: user.email,
      idempotencyKey: `goal-achieved-${goal.id}`,
      templateData: { goalTitle: goal.title, targetAmount: Number(goal.target_amount) },
    })

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('[notify-goal-achieved] failed', error instanceof Error ? error.message : error)
    return new Response(JSON.stringify({ sent: false, reason: 'send_failed' }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
