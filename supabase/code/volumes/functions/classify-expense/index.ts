import { assertNotFreeTier } from '../_shared/freeTierGate.ts'
// Uses built-in Deno.serve (std/http/server is deprecated)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { preflight, recordSuccess, recordFailure } from "../_shared/ai-guard.ts";
import { refundCredits, maybeAlertAiCreditThreshold } from "../_shared/ai-billing.ts";
import { fetchAiChat, getAiApiKey } from '../_shared/aiProvider.ts'
import { assertAiConsent } from '../_shared/aiConsent.ts'

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

// Fallback hardcoded map — used only when DB is unavailable
const FALLBACK_CATEGORIES_MAP = `
Categorias de despesa válidas (use exatamente esses nomes):
- Alimentação: Restaurante, Supermercado, Lanche, Delivery, Padaria
- Transporte: Uber/Taxi, Ônibus, Metrô, Passagem Aérea, Fretado
- Veículo: Combustível, Manutenção/Mecânica, Pedágio, Estacionamento, Lavagem, IPVA, Licenciamento, Multas, Seguro Veicular, Consórcio, Financiamento, Pneus, Acessórios
- Moradia: Aluguel, Condomínio, Energia, Água, Gás, Internet, IPTU
- Saúde: Farmácia, Consulta, Exame, Plano de Saúde, Academia
- Educação: Curso, Material Escolar, Livros, Mensalidade
- Lazer: Viagem, Cinema, Streaming, Jogos, Eventos, Presente
- Vestuário: Roupas, Calçados, Acessórios
- Serviços: Assinatura, Software, Manutenção, Limpeza
- Impostos: IRPF, IPVA, ICMS, ISS, Outros Impostos
- Seguros: Veicular, Residencial, Vida, Saúde
- Pessoal: Beleza, Pet, Presentes, Doações
- Material: Escritório, Construção, Limpeza, Outros
- Hospedagem: Hotel, Pousada, Airbnb
- Financeiro: Empréstimo, Financiamento, Consórcio, Juros, Amortização, Cartão de Crédito (fatura)
- Outros: Sem categoria específica
`;

function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

/**
 * Build the AI prompt's category map dynamically from DB data.
 * Includes both native and custom categories/subcategories for the org.
 */
async function buildCategoriesMap(
  supabase: any,
  organizationId: string | null
): Promise<{ prompt: string; labelToSlug: Record<string, string>; cats: any[]; subs: any[] }> {
  const labelToSlug: Record<string, string> = {};

  if (!organizationId) {
    return { prompt: FALLBACK_CATEGORIES_MAP, labelToSlug: {}, cats: [], subs: [] };
  }

  try {
    const [catsRes, subsRes] = await Promise.all([
      supabase.rpc('get_categories_for_org', { p_org_id: organizationId, p_tipo: 'pagar' }),
      supabase.rpc('get_subcategories_for_org', { p_org_id: organizationId }),
    ]);

    const cats = catsRes.data || [];
    const subs = subsRes.data || [];

    if (cats.length === 0) {
      return { prompt: FALLBACK_CATEGORIES_MAP, labelToSlug: {}, cats: [], subs: [] };
    }

    // Build slug→subcategories map (kept for backward compatibility / debug)
    const subsByCat: Record<string, string[]> = {};
    for (const s of subs) {
      if (!subsByCat[s.categoria]) subsByCat[s.categoria] = [];
      subsByCat[s.categoria].push(s.nome);
    }

    // Build label→slug map for normalization
    for (const c of cats) {
      const slug = c.slug || c.nome.toLowerCase();
      labelToSlug[c.nome.toLowerCase()] = slug;
      labelToSlug[stripAccents(c.nome.toLowerCase())] = slug;
      labelToSlug[slug] = slug;
    }

    // Phase 3.3: enxugar — só lista de categorias no prompt, subcategorias vão pro enum do tool
    let prompt = '\nCategorias válidas (use EXCLUSIVAMENTE uma delas):\n';
    prompt += cats.map((c: any) => `- ${c.nome}`).join('\n') + '\n';

    return { prompt, labelToSlug, cats, subs };
  } catch (e) {
    console.error('Failed to build categories map from DB:', e);
    return { prompt: FALLBACK_CATEGORIES_MAP, labelToSlug: {}, cats: [], subs: [] };
  }
}

function normalizeCategoryKey(cat: string, labelToSlug: Record<string, string> = {}): string {
  if (!cat) return 'outros';
  const lower = cat.toLowerCase().trim();

  // Check dynamic map first
  if (labelToSlug[lower]) return labelToSlug[lower];
  const stripped = stripAccents(lower);
  if (labelToSlug[stripped]) return labelToSlug[stripped];

  // Fallback static mapping
  const FALLBACK_LABEL_TO_KEY: Record<string, string> = {
    'alimentação': 'alimentacao', 'alimentacao': 'alimentacao',
    'transporte': 'transporte',
    'veículo': 'transporte', 'veiculo': 'transporte',
    'moradia': 'moradia',
    'saúde': 'saude', 'saude': 'saude',
    'educação': 'educacao', 'educacao': 'educacao',
    'lazer': 'lazer',
    'vestuário': 'compras', 'vestuario': 'compras',
    'serviços': 'servicos', 'servicos': 'servicos',
    'impostos': 'impostos', 'seguros': 'seguros',
    'pessoal': 'pessoal', 'material': 'material',
    'hospedagem': 'lazer', 'financeiro': 'financeiro',
    'outros': 'outros',
  };
  const key = FALLBACK_LABEL_TO_KEY[lower];
  if (key) return key;
  for (const [k, v] of Object.entries(FALLBACK_LABEL_TO_KEY)) {
    if (stripAccents(k) === stripped) return v;
  }
  return 'outros';
}

async function sha256(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    // Authenticate the request
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const authSupabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const token = authHeader.replace('Bearer ', '');
    const { data: claimsData, error: claimsError } = await authSupabase.auth.getClaims(token);
    if (claimsError || !claimsData?.claims) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { descricao } = await req.json();
    if (!descricao || descricao.trim().length < 3) {
      return new Response(JSON.stringify({ error: "Descrição muito curta" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Create service-role client once, reuse for rules + cache + tracking
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // A organização NUNCA vem do corpo da requisição: é derivada do perfil do
    // próprio chamador. Impede que um usuário leia regras ou queime a cota de
    // IA de outro tenant.
    const callerId = claimsData.claims.sub as string;
    const { data: callerProfile } = await supabase
      .from('profiles')
      .select('organization_id')
      .eq('user_id', callerId)
      .maybeSingle();
    const organization_id: string | null = callerProfile?.organization_id ?? null;
    if (!organization_id) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Permissão de IA: sem consentimento gravado, nada vai para o AI Gateway.
    const consentDenied = await assertAiConsent(supabase, callerId, corsHeaders);
    if (consentDenied) return consentDenied;
    const freeDenied = await assertNotFreeTier(supabase as any, callerId, corsHeaders, 'classify', { silent: true })
    if (freeDenied) return freeDenied



    // Build dynamic categories map from DB (includes custom categories)
    const { prompt: categoriesPrompt, labelToSlug, cats, subs } = await buildCategoriesMap(supabase, organization_id);
    // Build slugs lists for tool enum (Phase 3.3)
    const categorySlugs: string[] = (cats || []).map((c: any) => c.slug || c.nome.toLowerCase()).filter(Boolean);
    const subcategoryNames: string[] = Array.from(new Set((subs || []).map((s: any) => s.nome).filter(Boolean)));

    // Enforce classify usage limits per plan (limit check only, credits consumed AFTER cache/rule miss)
    let classifyLimit = 0;
    let planStatus = 'suspended';
    if (organization_id) {
      const { data: orgData } = await supabase.from('organizations').select('plan_status').eq('id', organization_id).single();
      planStatus = orgData?.plan_status || 'suspended';
      const { data: planLimits } = await supabase.from('plan_limits').select('classify_limit').eq('plan_key', planStatus).maybeSingle();
      classifyLimit = planLimits?.classify_limit ?? 0;

      if (classifyLimit === 0) {
        return new Response(JSON.stringify({ error: 'Plano suspenso. Classificação automática indisponível.' }), {
          status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    // Check classification rules before calling AI (RPC com tie-breaker determinístico:
    // keyword mais longa > maior correction_count > mais recente)
    const tipo = req.headers.get('x-classify-tipo') === 'receber' ? 'receber' : 'pagar';
    if (organization_id) {
      try {
        const { data: matchData } = await supabase.rpc('match_classification_rule', {
          p_org_id: organization_id,
          p_descricao: descricao,
          p_tipo: tipo,
        });
        const matched = matchData && matchData.length > 0 ? matchData[0] : null;
        if (matched) {
          return new Response(JSON.stringify({
            categoria: normalizeCategoryKey(matched.categoria, labelToSlug),
            subcategoria: matched.subcategoria || "",
            fornecedor: matched.fornecedor || "",
            apelido: matched.apelido || "",
            source: "rule",
          }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
      } catch (e) {
        console.error("Rules lookup error:", e);
      }
    }

    // Cache lookup
    const normalized = descricao.toLowerCase().trim();
    const descHash = await sha256(normalized);

    if (organization_id) {
      try {
        // Phase 2.5: extend cache TTL from 30d to 90d
        const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
        const { data: cached } = await supabase
          .from("classification_cache")
          .select("categoria, subcategoria, fornecedor")
          .eq("organization_id", organization_id)
          .eq("descricao_hash", descHash)
          .gte("created_at", ninetyDaysAgo)
          .maybeSingle();

        if (cached) {
          return new Response(JSON.stringify({
            categoria: normalizeCategoryKey(cached.categoria, labelToSlug),
            subcategoria: cached.subcategoria,
            fornecedor: cached.fornecedor,
            source: "cache",
          }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
      } catch (e) {
        console.error("Cache lookup error:", e);
      }
    }

    // Credit consumption AFTER cache/rule miss — only when AI is actually needed
    if (organization_id && classifyLimit > 0) {
      const { data: allowed } = await supabase.rpc('increment_usage', {
        p_org_id: organization_id,
        p_counter: 'classify_count',
        p_limit: classifyLimit,
      });

      if (allowed === false) {
        return new Response(JSON.stringify({
          error: 'plan_limit',
          message: 'Você atingiu o limite mensal de classificações automáticas. Você pode adicionar um pacote extra de unidades ou ajustar seu plano.',
          cta_url: '/upgrade',
        }), {
          status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const GEMINI_API_KEY = getAiApiKey();
    if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY not configured");

    // Enterprise guard: kill-switch / circuit / budget / rate-limit
    const guard = await preflight(supabase, { orgId: organization_id ?? null, service: 'classify-expense', estTokens: 500, corsHeaders });
    if (!guard.ok) return guard.fallbackResponse;
    const aiCtx = guard.ctx;

    async function fetchWithRetry(body: Record<string, unknown>, maxRetries = 3): Promise<Response> {
      for (let i = 0; i < maxRetries; i++) {
        const resp = await fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 30000 })
        if (resp.status !== 429) return resp
        const delay = Math.pow(2, i) * 1000
        console.log(`⏳ AI gateway 429, retry ${i + 1}/${maxRetries} after ${delay}ms`)
        await new Promise(r => setTimeout(r, delay))
      }
      return fetchAiChat(body, { apiKey: GEMINI_API_KEY, timeoutMs: 30000 })
    }

    const classifyModel = "google/gemini-2.5-flash-lite";
    const tCl0 = Date.now();
    const response = await fetchWithRetry({
      model: classifyModel,
      messages: [
        {
          role: "system",
          content: `Você é um classificador de despesas financeiras. Classifique a descrição escolhendo EXCLUSIVAMENTE uma das categorias listadas no enum do tool. Se identificar fornecedor, retorne-o; caso contrário, string vazia.${categoriesPrompt}`,
        },
        { role: "user", content: descricao },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "classify_expense",
            description: "Classifica uma despesa em categoria, subcategoria e fornecedor",
            parameters: {
              type: "object",
              properties: {
                categoria: categorySlugs.length > 0
                  ? { type: "string", enum: categorySlugs, description: "Slug da categoria (escolha do enum)" }
                  : { type: "string", description: "Nome exato da categoria (ex: Moradia, Transporte)" },
                subcategoria: subcategoryNames.length > 0
                  ? { type: "string", enum: ["", ...subcategoryNames], description: "Nome da subcategoria (escolha do enum) ou string vazia" }
                  : { type: "string", description: "Nome exato da subcategoria (ex: Aluguel, Combustível)" },
                fornecedor: { type: "string", description: "Nome do fornecedor identificado no texto, ou string vazia" },
              },
              required: ["categoria", "subcategoria", "fornecedor"],
              additionalProperties: false,
            },
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "classify_expense" } },
    });

    if (!response.ok) {
      const status = response.status;
      const text = await response.text();
      console.error("AI gateway error:", status, text);
      await recordFailure(supabase, { ...aiCtx, model: classifyModel, status, ms: Date.now()-tCl0 });
      // Silent refund on gateway failure (500+)
      if (status >= 500 && organization_id) {
        await refundCredits(supabase, { orgId: organization_id, counter: 'classify_count' });
      }
      if (status === 429) return new Response(JSON.stringify({
        error: "rate_technical",
        message: "Estou processando muitas classificações agora. Tenta novamente em alguns segundos.",
      }), { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      if (status === 402) return new Response(JSON.stringify({
        error: "credits_exhausted",
        message: "Suas unidades de IA deste mês chegaram ao limite. Você pode adicionar um pacote extra ou ajustar seu plano.",
        cta_url: "/upgrade",
      }), { status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      return new Response(JSON.stringify({
        error: "server_error",
        message: "Não consegui classificar agora. Tenta novamente em alguns segundos.",
      }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const data = await response.json();
    const totalTokens = data.usage?.total_tokens || 0;
    // Régua única: `recordSuccess` debita o custo real do pool de unidades (debit_units).
    // PROIBIDO cobrar créditos dinâmicos extras em `classify_count` — contagem dupla.
    await recordSuccess(supabase, {
      ...aiCtx, model: classifyModel,
      tokensIn: data.usage?.prompt_tokens || 0,
      tokensOut: data.usage?.completion_tokens || 0,
      ms: Date.now()-tCl0,
    });
    // Push alerta 80% de créditos IA (best-effort, nunca bloqueia)
    if (organization_id) {
      await maybeAlertAiCreditThreshold(supabase, {
        orgId: organization_id,
        userId: claimsData?.claims?.sub ?? undefined,
        counter: 'classify_count',
        limit: classifyLimit,
      });
    }
    console.log(`📊 classify-expense: ${totalTokens} tokens (cobrança única via pool)`);


    const toolCall = data.choices?.[0]?.message?.tool_calls?.[0];
    if (!toolCall) {
      return new Response(JSON.stringify({
        error: "empty_response",
        message: "Não consegui classificar essa despesa. Tenta novamente ou ajusta a descrição.",
      }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const result = JSON.parse(toolCall.function.arguments);
    // Normalize AI label to internal key using dynamic map
    result.categoria = normalizeCategoryKey(result.categoria, labelToSlug);

    // Save to cache (non-blocking)
    if (organization_id) {
      try {
        await supabase.from("classification_cache").upsert({
          organization_id,
          descricao_hash: descHash,
          categoria: result.categoria,
          subcategoria: result.subcategoria || "",
          fornecedor: result.fornecedor || "",
          created_at: new Date().toISOString(),
        }, { onConflict: "organization_id,descricao_hash" });
      } catch (e) {
        console.error("Cache upsert error:", e);
      }
    }

    return new Response(JSON.stringify({ ...result, source: "ai" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("classify-expense error:", e);
    return new Response(JSON.stringify({
      error: "server_error",
      message: "Não consegui processar agora. Tenta novamente em alguns segundos.",
    }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
