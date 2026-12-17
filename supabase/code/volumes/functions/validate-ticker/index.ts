import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    // Validate auth
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ valid: false, error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return new Response(JSON.stringify({ valid: false, error: 'Unauthorized' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { ticker } = await req.json();
    if (!ticker || typeof ticker !== 'string' || ticker.trim().length < 4) {
      return new Response(JSON.stringify({ valid: false, error: 'Ticker inválido' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const normalizedTicker = ticker.toUpperCase().trim();

    // STEP 1: Check quote_cache
    const { data: cached } = await supabase
      .from('quote_cache')
      .select('ticker, price, name')
      .eq('ticker', normalizedTicker)
      .maybeSingle();

    if (cached) {
      console.log(`[VALIDATE] Cache hit: ${normalizedTicker}`);
      return new Response(JSON.stringify({
        valid: true,
        name: cached.name,
        price: cached.price,
        source: 'cache',
      }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // STEP 2: Call BRAPI API as fallback
    const BRAPI_API_KEY = Deno.env.get('BRAPI_API_KEY');
    if (!BRAPI_API_KEY) {
      console.error('[VALIDATE] BRAPI_API_KEY not configured');
      return new Response(JSON.stringify({ valid: false, error: 'API key not configured' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const brapiUrl = `https://brapi.dev/api/quote/${normalizedTicker}?token=${BRAPI_API_KEY}`;
    const brapiResponse = await fetch(brapiUrl);
    const brapiData = await brapiResponse.json();

    if (brapiData.error || !brapiData.results || brapiData.results.length === 0) {
      console.log(`[VALIDATE] BRAPI not found: ${normalizedTicker}`);
      return new Response(JSON.stringify({ valid: false }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const quote = brapiData.results[0];
    const name = quote.longName || quote.shortName || null;
    const price = quote.regularMarketPrice || null;

    // Auto-cache the result
    await supabase.from('quote_cache').upsert({
      ticker: normalizedTicker,
      price,
      name,
      logo_url: quote.logourl || null,
      change_amount: quote.regularMarketChange ?? null,
      change_percent: quote.regularMarketChangePercent ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'ticker' });

    console.log(`[VALIDATE] BRAPI hit + cached: ${normalizedTicker}`);
    return new Response(JSON.stringify({
      valid: true,
      name,
      price,
      source: 'brapi',
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error('[VALIDATE] Error:', error);
    return new Response(JSON.stringify({ valid: false, error: 'Internal error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
