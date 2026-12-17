// Public landing metrics — aggregates only, no PII, no auth required.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';

type MetricsPayload = {
  transactions: number;
  organizations: number;
  people: number;
  responseTimeSeconds: number;
  updatedAt: string;
};

const FALLBACK: MetricsPayload = {
  transactions: 4000,
  organizations: 80,
  people: 80,
  responseTimeSeconds: 6,
  updatedAt: new Date(0).toISOString(),
};

// Uma vez por dia: número de vitrine não justifica consulta a cada visita.
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let cache: { payload: MetricsPayload; expiresAt: number } | null = null;

async function computeMetrics(): Promise<MetricsPayload> {
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  );

  const [payRes, recRes, peopleRes, orgsRes, pipelineRes] = await Promise.all([
    supabase.from('contas_pagar').select('id', { count: 'exact', head: true }).neq('status', 'cancelado'),
    supabase.from('contas_receber').select('id', { count: 'exact', head: true }).neq('status', 'cancelado'),
    supabase.from('profiles').select('id', { count: 'exact', head: true }),
    supabase
      .from('organizations')
      .select('*', { count: 'exact', head: true }),
    supabase
      .from('whatsapp_pipeline_metrics')
      .select('bucket,p50_ms')
      .gte('created_at', new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()),
  ]);

  if (payRes.error) throw payRes.error;
  if (recRes.error) throw recRes.error;
  if (peopleRes.error) throw peopleRes.error;
  if (orgsRes.error) throw orgsRes.error;
  if (pipelineRes.error) throw pipelineRes.error;

  const transactions = (payRes.count ?? 0) + (recRes.count ?? 0);
  const people = peopleRes.count ?? 0;
  const organizations = orgsRes.count ?? 0;

  const bucketTotals = new Map<string, number>();
  for (const row of pipelineRes.data ?? []) {
    const key = String(row.bucket);
    bucketTotals.set(key, (bucketTotals.get(key) ?? 0) + Number(row.p50_ms ?? 0));
  }
  let responseTimeSeconds = FALLBACK.responseTimeSeconds;
  if (bucketTotals.size > 0) {
    const avgMs = [...bucketTotals.values()].reduce((a, b) => a + b, 0) / bucketTotals.size;
    responseTimeSeconds = Math.max(1, Math.ceil(avgMs / 1000));
  }

  return {
    transactions,
    organizations,
    people,
    responseTimeSeconds,
    updatedAt: new Date().toISOString(),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const now = Date.now();
  if (cache && cache.expiresAt > now) {
    return new Response(JSON.stringify(cache.payload), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' },
    });
  }

  try {
    const payload = await computeMetrics();
    cache = { payload, expiresAt: now + CACHE_TTL_MS };
    return new Response(JSON.stringify(payload), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' },
    });
  } catch (err) {
    console.error('[public-landing-metrics] failed', err);
    const payload = cache?.payload ?? FALLBACK;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
