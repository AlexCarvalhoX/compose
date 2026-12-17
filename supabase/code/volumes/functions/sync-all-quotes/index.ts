import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.95.3';
import { safeEqual } from '../_shared/safeEqual.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

interface BRAPIQuote {
  symbol: string;
  regularMarketPrice: number;
  regularMarketChange?: number;
  regularMarketChangePercent?: number;
  shortName?: string;
  longName?: string;
  logourl?: string;
  marketCap?: number;
  priceEarnings?: number;
  earningsPerShare?: number;
  dividendYield?: number;
  priceToBookRatio?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  sector?: string;
  industry?: string;
}

interface BRAPIResponse {
  results: BRAPIQuote[];
  error?: boolean;
  message?: string;
}

const TRADING_WINDOW_START_HOUR = 8;
const TRADING_WINDOW_END_HOUR = 20;
const TRADING_WINDOW_MINUTES = (TRADING_WINDOW_END_HOUR - TRADING_WINDOW_START_HOUR) * 60;

function getCurrentBRTHour(): number {
  const now = new Date();
  return (now.getUTCHours() - 3 + 24) % 24;
}

function isWithinTradingWindow(): boolean {
  const brtHour = getCurrentBRTHour();
  return brtHour >= TRADING_WINDOW_START_HOUR && brtHour < TRADING_WINDOW_END_HOUR;
}

function isWeekendBRT(): boolean {
  const now = new Date();
  const utcHours = now.getUTCHours();
  const utcDay = now.getUTCDay();
  let brtDay = utcDay;
  if (utcHours < 3) {
    brtDay = utcDay === 0 ? 6 : utcDay - 1;
  }
  return brtDay === 0 || brtDay === 6;
}

function calculateIntervalMinutes(quotesPerDay: number): number {
  if (quotesPerDay <= 0) return 180;
  return Math.floor(TRADING_WINDOW_MINUTES / quotesPerDay);
}

async function updateSyncLog(
  supabase: SupabaseClient,
  logId: string | undefined,
  status: string,
  tickersRequested: number,
  tickersFound: number,
  investmentsUpdated: number,
  errors: Record<string, unknown> | null
) {
  if (!logId) return;
  await supabase
    .from('quote_sync_logs')
    .update({
      status,
      finished_at: new Date().toISOString(),
      tickers_requested: tickersRequested,
      tickers_found: tickersFound,
      investments_updated: investmentsUpdated,
      errors: errors ? { ...errors, source: 'cron_adaptive' } : { source: 'cron_adaptive' },
    })
    .eq('id', logId);
}

async function fetchBatchQuotes(tickers: string[], apiKey: string): Promise<Map<string, BRAPIQuote>> {
  const quotesMap = new Map<string, BRAPIQuote>();
  if (tickers.length === 0) return quotesMap;

  const tickersParam = tickers.join(',');
  const brapiUrl = `https://brapi.dev/api/quote/${tickersParam}?fundamental=true&dividends=true&token=${apiKey}`;

  console.log(`[SYNC] BRAPI PRO: Fetching ${tickers.length} tickers with fundamental data`);

  try {
    const response = await fetch(brapiUrl);
    const data: BRAPIResponse = await response.json();

    if (data.error) {
      console.error(`[SYNC] BRAPI PRO batch error: ${data.message}`);
      return quotesMap;
    }

    if (data.results) {
      for (const quote of data.results) {
        quotesMap.set(quote.symbol.toUpperCase(), quote);
      }
      console.log(`[SYNC] BRAPI PRO: Received ${data.results.length} quotes with fundamentals`);
    }
  } catch (error) {
    console.error(`[SYNC] BRAPI PRO batch fetch error:`, error);
  }

  return quotesMap;
}

async function fetchSingleQuote(ticker: string, apiKey: string): Promise<BRAPIQuote | null> {
  try {
    const brapiUrl = `https://brapi.dev/api/quote/${ticker}?token=${apiKey}`;
    const response = await fetch(brapiUrl);
    const data: BRAPIResponse = await response.json();

    if (data.error || !data.results || data.results.length === 0) {
      console.log(`[SYNC] No quote found for ${ticker}: ${data.message || 'Not found'}`);
      return null;
    }
    return data.results[0];
  } catch (error) {
    console.error(`[SYNC] Error fetching quote for ${ticker}:`, error);
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase = createClient(supabaseUrl, supabaseKey);

  // Allow calls from authenticated users (via supabase.functions.invoke) or service role/cron
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized' }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const token = authHeader.replace(/^Bearer\s+/i, '');
  const cronSecret = Deno.env.get('CRON_SECRET') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const isServiceOrCron = safeEqual(token, cronSecret) || safeEqual(token, serviceKey);

  if (!isServiceOrCron) {
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) {
      return new Response(
        JSON.stringify({ error: 'Unauthorized' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    // Atualização de TODAS as carteiras: só agendador ou sys_admin.
    const { data: isAdmin } = await supabase.rpc('has_role', { _user_id: userData.user.id, _role: 'sys_admin' });
    if (isAdmin !== true) {
      return new Response(
        JSON.stringify({ error: 'forbidden' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
  }

  console.log('[SYNC] Authorized - ADAPTIVE MODE');

  // GUARD 1: WEEKEND
  if (isWeekendBRT()) {
    console.log('[SYNC] Weekend detected (BRT) - skipping');
    return new Response(
      JSON.stringify({ success: true, skipped: true, reason: 'weekend' }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // GUARD 2: TRADING WINDOW
  if (!isWithinTradingWindow()) {
    const brtHour = getCurrentBRTHour();
    console.log(`[SYNC] Outside trading window (${brtHour}:00 BRT) - skipping`);
    return new Response(
      JSON.stringify({ success: true, skipped: true, reason: 'outside_trading_window', current_hour_brt: brtHour }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // GUARD 3: ADAPTIVE INTERVAL
  const { data: syncConfig } = await supabase
    .from('sync_config')
    .select('quotes_per_day')
    .eq('id', 'global')
    .single();

  const quotesPerDay = syncConfig?.quotes_per_day || 4;
  const intervalMinutes = calculateIntervalMinutes(quotesPerDay);

  const { data: lastSync } = await supabase
    .from('quote_sync_logs')
    .select('finished_at')
    .eq('status', 'success')
    .order('finished_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (lastSync?.finished_at) {
    const minutesSinceLastSync = (Date.now() - new Date(lastSync.finished_at).getTime()) / 60000;
    if (minutesSinceLastSync < intervalMinutes) {
      return new Response(
        JSON.stringify({ success: true, skipped: true, reason: 'within_interval', minutes_since_last: Math.round(minutesSinceLastSync), interval_minutes: intervalMinutes }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
  }

  // GUARD 4: CONCURRENT SYNC
  const { data: runningSync } = await supabase
    .from('quote_sync_logs')
    .select('id, started_at')
    .eq('status', 'running')
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (runningSync) {
    const runningTime = Date.now() - new Date(runningSync.started_at).getTime();
    if (runningTime < 5 * 60 * 1000) {
      return new Response(
        JSON.stringify({ error: 'Sync already running' }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
  }

  // CREATE SYNC LOG
  const { data: logEntry } = await supabase
    .from('quote_sync_logs')
    .insert({ status: 'running', started_at: new Date().toISOString() })
    .select()
    .single();

  const logId = logEntry?.id;

  try {
    const BRAPI_API_KEY = Deno.env.get('BRAPI_API_KEY');
    if (!BRAPI_API_KEY) {
      await updateSyncLog(supabase, logId, 'error', 0, 0, 0, { message: 'BRAPI_API_KEY not configured' });
      return new Response(
        JSON.stringify({ error: 'BRAPI_API_KEY not configured' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Fetch unique tickers
    const { data: tickerRows, error: tickerError } = await supabase
      .from('investments')
      .select('ticker')
      .not('ticker', 'is', null)
      .in('type', ['renda_variavel', 'fii']);

    if (tickerError) {
      await updateSyncLog(supabase, logId, 'error', 0, 0, 0, { message: tickerError.message });
      return new Response(
        JSON.stringify({ error: 'Failed to fetch tickers' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const uniqueTickers = [...new Set(
      tickerRows
        ?.filter((row: { ticker: string | null }) => row.ticker && row.ticker.trim().length > 0)
        .map((row: { ticker: string }) => row.ticker.toUpperCase()) || []
    )];

    if (uniqueTickers.length === 0) {
      await updateSyncLog(supabase, logId, 'success', 0, 0, 0, null);
      return new Response(
        JSON.stringify({ success: true, message: 'No tickers to update', updated: 0 }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log(`[SYNC] Found ${uniqueTickers.length} unique tickers: ${uniqueTickers.join(', ')}`);

    // Batch fetch (20 per batch)
    // O teto de ativos por requisição é do PLANO da BRAPI, não do código.
    // O plano atual aceita 1 por chamada: pedir 20 fazia toda rodada falhar e
    // cair no caminho um-a-um. `BRAPI_BATCH_SIZE` acompanha o plano contratado.
    const BATCH_SIZE = Math.max(1, Number(Deno.env.get('BRAPI_BATCH_SIZE') ?? '1') || 1);
    const quotesMap = new Map<string, BRAPIQuote>();
    const failedTickers: string[] = [];

    for (let i = 0; i < uniqueTickers.length; i += BATCH_SIZE) {
      const batch = uniqueTickers.slice(i, i + BATCH_SIZE);
      const batchQuotes = await fetchBatchQuotes(batch, BRAPI_API_KEY);

      for (const [ticker, quote] of batchQuotes.entries()) {
        quotesMap.set(ticker, quote);
      }

      for (const ticker of batch) {
        if (!batchQuotes.has(ticker)) {
          const singleQuote = await fetchSingleQuote(ticker, BRAPI_API_KEY);
          if (singleQuote) {
            quotesMap.set(singleQuote.symbol.toUpperCase(), singleQuote);
          } else {
            failedTickers.push(ticker);
          }
        }
      }
    }

    console.log(`[SYNC] Fetched ${quotesMap.size} quotes, ${failedTickers.length} failed`);

    // Upsert quote_cache with PRO data
    const cacheUpdates = Array.from(quotesMap.values()).map(quote => ({
      ticker: quote.symbol.toUpperCase(),
      price: quote.regularMarketPrice,
      name: quote.longName || quote.shortName || null,
      logo_url: quote.logourl || null,
      change_amount: quote.regularMarketChange ?? null,
      change_percent: quote.regularMarketChangePercent ?? null,
      market_cap: quote.marketCap ?? null,
      pe_ratio: quote.priceEarnings ?? null,
      dividend_yield: quote.dividendYield ?? null,
      eps: quote.earningsPerShare ?? null,
      pvp: quote.priceToBookRatio ?? null,
      sector: quote.sector ?? null,
      industry: quote.industry ?? null,
      fifty_two_week_high: quote.fiftyTwoWeekHigh ?? null,
      fifty_two_week_low: quote.fiftyTwoWeekLow ?? null,
      updated_at: new Date().toISOString(),
    }));

    if (cacheUpdates.length > 0) {
      const { error: cacheError } = await supabase
        .from('quote_cache')
        .upsert(cacheUpdates, { onConflict: 'ticker' });

      if (cacheError) {
        console.error('[SYNC] Error updating quote cache:', cacheError);
      } else {
        console.log(`[SYNC] Updated quote_cache with ${cacheUpdates.length} entries`);
      }
    }

    // Update investments current_value
    const { data: investments, error: invError } = await supabase
      .from('investments')
      .select('id, ticker, quantity')
      .not('ticker', 'is', null)
      .in('type', ['renda_variavel', 'fii']);

    if (invError) {
      await updateSyncLog(supabase, logId, 'error', uniqueTickers.length, quotesMap.size, 0, { message: invError.message });
      return new Response(
        JSON.stringify({ error: 'Failed to fetch investments' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    let updatedCount = 0;
    const updateErrors: { id: string; ticker: string; error: string }[] = [];

    for (const inv of investments || []) {
      const ticker = (inv.ticker as string)?.toUpperCase();
      const quote = ticker ? quotesMap.get(ticker) : null;

      if (quote && quote.regularMarketPrice > 0) {
        const quantity = Number(inv.quantity) || 1;
        const newValue = quote.regularMarketPrice * quantity;

        const { error: updateError } = await supabase
          .from('investments')
          .update({ current_value: newValue, updated_at: new Date().toISOString() })
          .eq('id', inv.id);

        if (updateError) {
          updateErrors.push({ id: inv.id as string, ticker: ticker || '', error: updateError.message });
        } else {
          updatedCount++;
        }
      }
    }

    const status = (updateErrors.length > 0 || failedTickers.length > 0) && updatedCount > 0 ? 'partial' :
                   updateErrors.length > 0 ? 'error' : 'success';

    await updateSyncLog(supabase, logId, status, uniqueTickers.length, quotesMap.size, updatedCount,
      (updateErrors.length > 0 || failedTickers.length > 0) ? { updateErrors, failedTickers } : null
    );

    return new Response(
      JSON.stringify({
        success: true,
        mode: 'BRAPI_PRO_ADAPTIVE',
        tickers_requested: uniqueTickers.length,
        tickers_found: quotesMap.size,
        investments_updated: updatedCount,
        failed_tickers: failedTickers,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    await updateSyncLog(supabase, logId, 'error', 0, 0, 0, { message: errorMessage });
    return new Response(
      JSON.stringify({ error: 'Internal server error', details: errorMessage }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
