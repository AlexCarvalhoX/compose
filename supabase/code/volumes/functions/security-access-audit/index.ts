import { requireCronAuth } from '../_shared/cronAuth.ts';
// SENTINELA DE PERMISSÕES
// =======================
//
// Compara o banco real com o manifesto (`_shared/security/accessManifest.ts`)
// e avisa quando alguém abriu acesso por fora dele.
//
// Silêncio é o estado normal: batendo com o manifesto, não grava nada além do
// carimbo da última verificação. Divergiu, cria aviso de administrador.
//
// Chamadas:
//   • cron (segunda, 07h BRT) → body { source: 'cron' }
//   • botão do painel        → ?force=1 com sessão de sys_admin
//
// Não usa inteligência artificial: é leitura da tabela de privilégios.

// deno-lint-ignore-file
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { auditAccess, type AccessSnapshot } from '../_shared/security/accessManifest.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const SETTINGS_KEY = 'security_access_audit_last_run';

/** Janela do cron: 10h–11h UTC (07h BRT). Fora disso, só com `force`. */
function insideWindow(): boolean {
  const h = new Date().getUTCHours();
  return h >= 10 && h < 11;
}

/** Assinatura estável do conjunto de problemas — dedup do aviso semanal. */
async function signature(problems: string[]): Promise<string> {
  const text = [...problems].sort().join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  // uuid v4-ish determinístico, porque emit_admin_notification dedupa por
  // (event_type, entity_id).
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    '8' + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const admin = createClient(supabaseUrl, serviceKey);

  try {
    const url = new URL(req.url);
    let body: Record<string, unknown> = {};
    if (req.method === 'POST') {
      body = await req.json().catch(() => ({}));
    }

    // "source: cron" só vale com a prova do servidor; o corpo nunca autentica.
    const fromCron = body.source === 'cron' && (await requireCronAuth(req)) === null;
    const force = url.searchParams.get('force') === '1' || body.force === true;

    // Chamada humana precisa de sys_admin. Cron entra pela chave de serviço.
    if (!fromCron) {
      const authHeader = req.headers.get('Authorization');
      if (!authHeader) return json({ error: 'unauthorized' }, 401);
      const userClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: userData } = await userClient.auth.getUser();
      if (!userData?.user) return json({ error: 'unauthorized' }, 401);
      const { data: isAdmin } = await admin.rpc('has_role', {
        _user_id: userData.user.id,
        _role: 'sys_admin',
      });
      if (!isAdmin) return json({ error: 'forbidden' }, 403);
    } else if (!insideWindow() && !force) {
      // Guarda de janela: cron disparado fora do horário não trabalha à toa.
      return json({ skipped: 'fora da janela 10h-11h UTC' });
    }

    const { data: snapshot, error } = await admin.rpc('security_access_snapshot');
    if (error) {
      return json({ error: 'snapshot_failed', detail: error.message }, 200);
    }

    const result = auditAccess(snapshot as unknown as AccessSnapshot);
    const checkedAt = new Date().toISOString();

    await admin.from('app_settings').upsert(
      {
        key: SETTINGS_KEY,
        value: {
          checked_at: checkedAt,
          ok: result.ok,
          problems: result.problems,
          notes: result.notes,
          counts: result.counts,
          trigger: fromCron ? 'cron' : 'manual',
        },
        description: 'Última comparação entre o banco e src/lib/security/accessManifest.ts.',
      },
      { onConflict: 'key' },
    );

    if (!result.ok) {
      await admin.rpc('emit_admin_notification', {
        _event_type: 'security_access_drift',
        _entity_id: await signature(result.problems),
        _title: `Permissões do banco fora do manifesto (${result.problems.length})`,
        _body: result.problems.slice(0, 8).join('\n'),
        _route: '/admin/db-health',
        _priority: 'high',
        _payload: { problems: result.problems, checked_at: checkedAt },
      });
    }

    return json({ ...result, checked_at: checkedAt });
  } catch (e) {
    return json({ error: 'unexpected', detail: String(e) }, 200);
  }
});
