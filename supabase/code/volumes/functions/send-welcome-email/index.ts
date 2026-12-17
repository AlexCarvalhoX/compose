import { createClient } from 'npm:@supabase/supabase-js@2.95.3'
import { sendAppEmail } from '../_shared/appEmail.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Envia o e-mail de boas-vindas para o PRÓPRIO usuário autenticado.
// O destinatário sai do JWT — nunca do corpo da requisição.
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

    let name: string | undefined
    try {
      const body = await req.json()
      if (typeof body?.name === 'string' && body.name.trim()) name = body.name.trim().slice(0, 120)
    } catch {
      // corpo opcional
    }

    const result = await sendAppEmail({
      templateName: 'welcome',
      recipientEmail: user.email,
      idempotencyKey: `welcome-${user.id}`,
      templateData: { name },
    })

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (error) {
    console.error('[send-welcome-email] failed', error instanceof Error ? error.message : error)
    return new Response(JSON.stringify({ sent: false, reason: 'send_failed' }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
