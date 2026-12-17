// Preview do próximo release Android.
//
// Fluxo: descobre a última tag `android-released-*` → usa a DATA do commit dessa
// tag como janela (`since`) → coleta TODOS os commits do ciclo → comprime
// (dedupe + remoção de ruído + mapeamento por área de produto) → gera em duas
// etapas (map/reduce) dois textos em pt-BR: o resumo curto da Play Store e as
// notas completas exibidas dentro do app.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { githubApi as sharedGithubApi } from "../_shared/githubApi.ts";
import { meterAiCost } from "../_shared/aiCostMeter.ts";
import { fetchAiChat, getAiApiKey } from "../_shared/aiProvider.ts";
import {
  STORE_FLOOR_SETTING_KEY,
  parseVersion3,
  resolveStoreFloor,
} from "../_shared/storeVersionFloor.mjs";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const RELEVANT_PATH_REGEX =
  /^(src\/|supabase\/functions\/|supabase\/migrations\/|android\/|resources\/|public\/|capacitor\.config|package\.json|index\.html|vite\.config|scripts\/android-)/;

// Commits que não representam mudança de produto.
const NOISE_MESSAGE_REGEX =
  /^(merge\b|merge branch|merge pull request|revert "|wip\b|chore\(deps\)|bump (version|lockfile)|update (bun\.lock|package-lock)|initial commit|\.$|)$/i;

const MAX_COMMIT_PAGES = 10; // teto real: 1000 commits
const MAX_FILE_LOOKUPS = 40; // commits que ganham enriquecimento por arquivo
const FILE_LOOKUP_CONCURRENCY = 6;
const MAX_ITEMS_TO_AI = 240;
const MAP_CHUNK_SIZE = 80;
const MAX_MAP_CHUNKS = 3;
const AI_MODEL = "google/gemini-2.5-flash-lite";

const githubApi = (path: string, init: RequestInit = {}, attempts = 4) =>
  sharedGithubApi(path, init, { attempts, logPrefix: "[android-release-preview]" });

// ---------------------------------------------------------------------------
// Mapeamento arquivo → área de produto (usa RELEVANT_PATH_REGEX pra descartar
// o que não afeta o app publicado).
// ---------------------------------------------------------------------------
const AREA_RULES: Array<[RegExp, string]> = [
  [/whatsapp|process-whatsapp|pipeline-v[23]|reception|_shared\/whatsapp/i, "WhatsApp / Axia"],
  [/push|fcm|device_token|notification/i, "Notificações"],
  [/cartao|credit_card|card|fatura|invoice/i, "Cartões e faturas"],
  [/onboarding|welcome|carrossel|carousel|tour/i, "Boas-vindas e onboarding"],
  [/auth|login|oauth|signup|session/i, "Login e conta"],
  [/plan|billing|stripe|pix|subscription|credit|checkout|refund/i, "Planos e pagamentos"],
  [/goal|sonho|budget|orcamento|investment|invest/i, "Metas, orçamento e investimentos"],
  [/dashboard|transaction|contas_(pagar|receber)|relatorio|report|pdf/i, "Lançamentos e relatórios"],
  [/admin/i, "Painel administrativo"],
  [/android\/|capacitor|splash|update|scripts\/android-/i, "Aplicativo Android"],
  [/email|lifecycle|outreach/i, "E-mails e comunicação"],
];

function areaForPaths(paths: string[]): string | null {
  for (const p of paths) {
    if (!RELEVANT_PATH_REGEX.test(p)) continue;
    for (const [rx, area] of AREA_RULES) {
      if (rx.test(p)) return area;
    }
  }
  return null;
}

function areaForMessage(message: string): string | null {
  for (const [rx, area] of AREA_RULES) {
    if (rx.test(message)) return area;
  }
  return null;
}

function normalizeMessage(raw: string): string {
  return raw
    .split("\n")[0]
    .replace(/^(feat|fix|chore|refactor|docs|style|test|perf|build|ci)(\([^)]*\))?:\s*/i, "")
    .replace(/\(#\d+\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface RawCommit {
  sha: string;
  message: string;
  date: string;
}

interface CompressedItem {
  message: string;
  area: string;
  count: number;
}

function compressCommits(
  commits: RawCommit[],
  filesBySha: Map<string, string[]>,
): { items: CompressedItem[]; dropped: number } {
  const byKey = new Map<string, CompressedItem>();
  let dropped = 0;

  for (const c of commits) {
    const msg = normalizeMessage(c.message);
    if (!msg || NOISE_MESSAGE_REGEX.test(msg)) {
      dropped++;
      continue;
    }
    const paths = filesBySha.get(c.sha) || [];
    // Commit cujos arquivos são TODOS irrelevantes (docs, .lovable, etc.) sai fora.
    if (paths.length > 0 && !paths.some((p) => RELEVANT_PATH_REGEX.test(p))) {
      dropped++;
      continue;
    }
    const area = areaForPaths(paths) || areaForMessage(msg) || "Geral";
    const key = `${area}::${msg.toLowerCase()}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count++;
    } else {
      byKey.set(key, { message: msg, area, count: 1 });
    }
  }

  // Ordena por área e depois por recorrência (o que foi mais mexido primeiro).
  const items = [...byKey.values()].sort(
    (a, b) => a.area.localeCompare(b.area) || b.count - a.count,
  );
  return { items, dropped };
}

async function fetchFilesForCommits(repoSlug: string, shas: string[]) {
  const filesBySha = new Map<string, string[]>();
  for (let i = 0; i < shas.length; i += FILE_LOOKUP_CONCURRENCY) {
    const batch = shas.slice(i, i + FILE_LOOKUP_CONCURRENCY);
    await Promise.all(
      batch.map(async (sha) => {
        try {
          const res = await githubApi(`/repos/${repoSlug}/commits/${sha}`, {}, 2);
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return;
          }
          const detail = await res.json();
          const paths = (detail.files || []).map((f: { filename: string }) => f.filename);
          filesBySha.set(sha, paths);
        } catch {
          /* enriquecimento é best-effort: sem arquivos caímos no mapeamento por mensagem */
        }
      }),
    );
  }
  return filesBySha;
}

const AI_RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

// Uma falha de rede/429 aqui derruba a geração inteira e o painel cai no rascunho
// determinístico. Por isso: tentativas com backoff antes de desistir.
async function callAi(
  messages: Array<{ role: string; content: string }>,
  maxTokens: number,
  attempts = 3,
) {
  const aiKey = getAiApiKey();
  if (!aiKey) return { ok: false as const, status: 500, text: "", error: "GEMINI_API_KEY ausente" };
  let lastStatus = 0;
  let lastError = "ai_unreachable";

  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 800 * 2 ** (i - 1)));
    try {
      const res = await fetchAiChat(
        { model: AI_MODEL, messages, temperature: 0.3, max_tokens: maxTokens },
        { apiKey: aiKey },
      );
      if (!res.ok) {
        const body = await res.text();
        lastStatus = res.status;
        lastError = `HTTP ${res.status}${res.status === 429 ? " (limite de uso)" : res.status === 402 ? " (créditos esgotados)" : ""}`;
        console.error(`[android-release-preview] ai_failed [${res.status}] try=${i + 1}: ${body.slice(0, 400)}`);
        if (!AI_RETRYABLE.has(res.status)) break;
        continue;
      }
      const j = await res.json();
      // Planos v9 / E3 — medição hermética. Uso interno (sys_admin), sem org:
      // não debita pool de cliente, mas o custo NUNCA fica invisível.
      meterAiCost({
        stage: "android_release_notes",
        operation: "android_release_notes",
        model: AI_MODEL,
        data: j,
        organization_id: null,
      });
      const text = (j.choices?.[0]?.message?.content || "").trim();
      if (!text) {
        lastStatus = 200;
        lastError = "resposta vazia do modelo";
        console.error(`[android-release-preview] ai_empty try=${i + 1}`);
        continue;
      }
      return { ok: true as const, status: 200, text, error: null };
    } catch (e) {
      lastError = `rede: ${(e as Error).message}`;
      console.error(`[android-release-preview] ai_network try=${i + 1}: ${lastError}`);
    }
  }
  return { ok: false as const, status: lastStatus, text: "", error: lastError };
}


// Afirmações que sabidamente não existem no produto.
const DENYLIST = [
  /login.*whatsapp/i,
  /whatsapp.*login/i,
  /login.*liberado/i,
  /liberado[!\s]*$/mi,
  /apple sign[- ]?in/i,
];

function sanitize(text: string): { text: string; removed: boolean } {
  const lines = text.split("\n");
  const filtered = lines.filter((line) => !DENYLIST.some((rx) => rx.test(line)));
  return { text: filtered.join("\n").trim(), removed: filtered.length < lines.length };
}

// ---------------------------------------------------------------------------
// Versão sugerida — vale nos DOIS caminhos (com e sem histórico de commits).
// Sem isso, quando o GitHub nega leitura do repositório o painel fica sem número
// de versão e não dá pra publicar.
// ---------------------------------------------------------------------------
const toParts = (v: string) => {
  const p = v.split(".").map((n) => parseInt(n, 10) || 0);
  while (p.length < 4) p.push(0);
  return p.slice(0, 4);
};
const cmp4 = (a: number[], b: number[]) => {
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

// deno-lint-ignore no-explicit-any
async function computeVersions(sbAuthed: any, repoSlug: string) {
  let gradleVersion = "0.0.0";
  try {
    const gradleRes = await githubApi(`/repos/${repoSlug}/contents/android/app/build.gradle?ref=main`);
    if (gradleRes.ok) {
      const gradle = await gradleRes.json();
      const decoded = atob(gradle.content.replace(/\n/g, ""));
      const m = decoded.match(/versionName\s+"([^"]+)"/);
      if (m) gradleVersion = m[1];
    } else {
      await gradleRes.body?.cancel().catch(() => {});
    }
  } catch { /* ignore */ }

  // Todos os releases que "ocupam" um número de versão — inclusive os
  // recém-disparados, que ainda não têm version_code (só chega no fim do build).
  let usedNames: string[] = [];
  let lastReleasedVersion: string | null = null;
  try {
    const { data: rels } = await sbAuthed
      .from("android_releases")
      .select("version_name, status, created_at")
      .in("status", ["dispatching", "dispatched", "published", "success", "completed"])
      .order("created_at", { ascending: false })
      .limit(100);
    if (rels && rels.length > 0) {
      usedNames = rels
        .map((r: { version_name?: string }) => r.version_name ?? "")
        .filter(Boolean);
      lastReleasedVersion = usedNames.reduce((max, cur) =>
        cmp4(toParts(cur), toParts(max)) > 0 ? cur : max
      );
    }
  } catch { /* ignore */ }

  const gradleParts = toParts(gradleVersion);
  const dbParts = lastReleasedVersion ? toParts(lastReleasedVersion) : gradleParts;
  let basisParts = cmp4(dbParts, gradleParts) > 0 ? dbParts : gradleParts;
  let basisSource = cmp4(dbParts, gradleParts) > 0 ? "last_release" : "build_gradle";
  // Piso da loja (app_settings.store_floor_android): no Android toda versão enviada fecha (Regra 42).
  let storeFloor = resolveStoreFloor(null);
  try {
    const { data: floorSetting } = await sbAuthed
      .from("app_settings")
      .select("value")
      .eq("key", STORE_FLOOR_SETTING_KEY.android)
      .maybeSingle();
    storeFloor = resolveStoreFloor(floorSetting?.value);
  } catch { /* mantém piso padrão */ }
  const maxBuildSeen = Math.max(0, ...usedNames.map((n) => toParts(n)[3]));
  const floor3 = parseVersion3(storeFloor) ?? [1, 0, 2];
  const floorParts = [...floor3, maxBuildSeen];
  if (cmp4(basisParts, floorParts) < 0) {
    basisParts = floorParts;
    basisSource = "store_floor";
  }
  const basisVersion = basisParts.join(".");

  const usedSet = new Set(usedNames);
  let nextParts = [...basisParts.slice(0, 3), basisParts[3] + 1];
  let versionNameSugerido = nextParts.join(".");
  let safety = 0;
  while (usedSet.has(versionNameSugerido) && safety++ < 50) {
    nextParts = [...nextParts.slice(0, 3), nextParts[3] + 1];
    versionNameSugerido = nextParts.join(".");
  }

  return { gradleVersion, usedNames, lastReleasedVersion, basisVersion, basisSource, versionNameSugerido, storeFloor };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) return json({ error: "unauthorized" }, 401);
    const sb = createClient(supabaseUrl, anonKey);
    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "unauthorized" }, 401);
    const sbAuthed = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: isAdmin } = await sbAuthed.rpc("has_role", {
      _user_id: userData.user.id,
      _role: "sys_admin",
    });
    if (!isAdmin) return json({ error: "forbidden" }, 403);

    const repoSlug = Deno.env.get("GITHUB_REPO_SLUG");
    if (!repoSlug || !repoSlug.includes("/")) {
      return json({ error: "GITHUB_REPO_SLUG não configurado (formato: owner/repo)" }, 500);
    }

    // ---------------------------------------------------------------------
    // 1) Última tag android-released-* (opcional).
    //    Token sem permissão de tags (403) NÃO derruba o preview: caímos para
    //    a data da última release registrada no banco.
    // ---------------------------------------------------------------------
    let base: string | null = null;
    let baseSha: string | null = null;
    let tagsUnavailable: string | null = null;

    const tagsRes = await githubApi(`/repos/${repoSlug}/tags?per_page=100`);
    if (!tagsRes.ok) {
      const body = await tagsRes.text();
      const isPrivateRepoNotFound = tagsRes.status === 404 && body.includes("Not Found");
      const isUpstreamDown = RETRYABLE.has(tagsRes.status);
      if (isUpstreamDown) {
        return json({
          error: "GitHub temporariamente indisponível. Tente novamente em alguns segundos.",
          status: tagsRes.status,
          details: body,
          repo_slug: repoSlug,
        }, 502);
      }
      tagsUnavailable = isPrivateRepoNotFound
        ? "O token do GitHub não enxerga este repositório privado — usando a data da última release publicada."
        : `Não consegui listar as tags do GitHub (HTTP ${tagsRes.status}) — usando a data da última release publicada.`;
      console.warn("[android-release-preview] tags indisponíveis", tagsRes.status, body.slice(0, 300));
    } else {
      const tags: Array<{ name: string; commit: { sha: string } }> = await tagsRes.json();
      const lastReleaseTag = tags.find((t) => t.name.startsWith("android-released-"));
      base = lastReleaseTag ? lastReleaseTag.name : null;
      baseSha = lastReleaseTag?.commit.sha ?? null;
    }

    // ---------------------------------------------------------------------
    // 2) Janela por DATA da tag (em vez de caçar o SHA às cegas).
    //    Sem tag: data da última release publicada; sem release: 30 dias.
    // ---------------------------------------------------------------------
    let sinceIso: string | null = null;
    if (baseSha) {
      try {
        const baseCommitRes = await githubApi(`/repos/${repoSlug}/commits/${baseSha}`, {}, 3);
        if (baseCommitRes.ok) {
          const baseCommit = await baseCommitRes.json();
          const d = baseCommit.commit?.committer?.date || baseCommit.commit?.author?.date;
          // +1s para não incluir o próprio commit da tag.
          if (d) sinceIso = new Date(new Date(d).getTime() + 1000).toISOString();
        } else {
          await baseCommitRes.body?.cancel().catch(() => {});
        }
      } catch { /* sem data → fallback abaixo */ }
    }
    if (!sinceIso) {
      try {
        // Janela = release de MAIOR versão que realmente saiu (published inclusive).
        // Filtrar só por 'dispatched' fazia o painel voltar a uma release antiga
        // que nunca reportou conclusão.
        const { data: rels } = await sbAuthed
          .from("android_releases")
          .select("created_at, version_name, status")
          .in("status", ["dispatched", "published", "success", "completed"])
          .order("created_at", { ascending: false })
          .limit(50);
        const lastRelease = (rels ?? [])
          .filter((r: { version_name?: string }) => !!r.version_name)
          .reduce(
            (
              max: { created_at: string; version_name: string } | null,
              cur: { created_at: string; version_name: string },
            ) => (!max || cmp4(toParts(cur.version_name), toParts(max.version_name)) > 0 ? cur : max),
            null,
          );
        if (lastRelease?.created_at) {
          sinceIso = new Date(new Date(lastRelease.created_at).getTime() + 1000).toISOString();
          base = base ?? `release ${lastRelease.version_name ?? ""}`.trim();
        }
      } catch { /* segue para a janela de 30 dias */ }
    }
    if (!sinceIso) {
      sinceIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    }


    const commits: RawCommit[] = [];
    let commitsUnavailable: string | null = null;
    let truncated = false;
    for (let page = 1; page <= MAX_COMMIT_PAGES; page++) {

      const commitsRes = await githubApi(
        `/repos/${repoSlug}/commits?sha=main&per_page=100&page=${page}&since=${encodeURIComponent(sinceIso)}`,
      );
      if (!commitsRes.ok) {
        const body = await commitsRes.text();
        console.warn("[android-release-preview] commits indisponíveis", commitsRes.status, body.slice(0, 300));
        if (commitsRes.status === 403 || commitsRes.status === 404) {
          commitsUnavailable =
            `Não consegui ler os commits do GitHub (HTTP ${commitsRes.status}) — o token não tem acesso ao conteúdo deste repositório.`;
          break;
        }
        return json({ error: "GitHub commits API falhou", status: commitsRes.status, details: body }, 502);
      }

      const list: Array<{ sha: string; commit: { message: string; committer?: { date: string } } }> =
        await commitsRes.json();
      if (list.length === 0) break;
      let hitBase = false;
      for (const c of list) {
        if (baseSha && c.sha === baseSha) { hitBase = true; break; }
        commits.push({
          sha: c.sha,
          message: c.commit?.message || "",
          date: c.commit?.committer?.date || "",
        });
      }
      if (hitBase || list.length < 100) break;
      if (page === MAX_COMMIT_PAGES) truncated = true;
    }

    if (commits.length === 0) {
      // Mesmo sem histórico, o painel precisa poder publicar: devolvemos a versão
      // sugerida e o motivo em português.
      const v = await computeVersions(sbAuthed, repoSlug);
      return json({
        empty: true,
        last_release_tag: base,
        commits_count: 0,
        warning: commitsUnavailable ?? tagsUnavailable,
        can_publish_manually: true,
        message: commitsUnavailable
          ? "Não consegui ler o histórico de commits — a conexão com o GitHub não tem permissão de leitura do conteúdo do repositório. Você pode publicar assim mesmo, escrevendo as novidades à mão."
          : "Nenhum commit novo desde a última publicação.",
        version_name_sugerido: v.versionNameSugerido,
        current_version_name: v.lastReleasedVersion,
        gradle_version_name: v.gradleVersion,
        last_released_version_name: v.lastReleasedVersion,
        version_basis: v.basisVersion,
        version_basis_source: v.basisSource,
        store_floor: v.storeFloor,
        used_version_names: v.usedNames,
      });
    }


    // ---------------------------------------------------------------------
    // 3) Compressão: arquivos (amostra) + dedupe + áreas
    // ---------------------------------------------------------------------
    const filesBySha = await fetchFilesForCommits(
      repoSlug,
      commits.slice(0, MAX_FILE_LOOKUPS).map((c) => c.sha),
    );
    const { items, dropped } = compressCommits(commits, filesBySha);
    const itemsForAi = items.slice(0, MAX_ITEMS_TO_AI);

    // ---------------------------------------------------------------------
    // 4) Versões
    // ---------------------------------------------------------------------
    const {
      gradleVersion,
      usedNames,
      lastReleasedVersion,
      basisVersion,
      basisSource,
      versionNameSugerido,
      storeFloor,
    } = await computeVersions(sbAuthed, repoSlug);


    // ---------------------------------------------------------------------
    // 5) Etapa MAP — bullets técnicos por área, cobrindo todo o ciclo
    // ---------------------------------------------------------------------
    const chunks: CompressedItem[][] = [];
    for (let i = 0; i < itemsForAi.length && chunks.length < MAX_MAP_CHUNKS; i += MAP_CHUNK_SIZE) {
      chunks.push(itemsForAi.slice(i, i + MAP_CHUNK_SIZE));
    }

    const renderChunk = (chunk: CompressedItem[]) =>
      chunk
        .map((it) => `[${it.area}] ${it.message}${it.count > 1 ? ` (×${it.count})` : ""}`)
        .join("\n");

    const mapSummaries: string[] = [];
    let mapFailure: string | null = null;
    for (const chunk of chunks) {
      const r = await callAi([
        {
          role: "system",
          content:
            "Você agrupa mudanças de software por ÁREA DE PRODUTO. Receba a lista de mudanças e devolva " +
            "bullets curtos em pt-BR, agrupados por área, descrevendo o efeito para o usuário final. " +
            "Regras: não invente nada que não esteja na lista; não cite arquivos, código, IDs ou nomes técnicos internos; " +
            "junte itens repetidos em um só bullet; máximo 12 bullets. " +
            "PROIBIDO bullet genérico: nenhum bullet pode ser só o nome da área ou frases como " +
            '"melhorias gerais", "diversas correções", "ajustes internos". Todo bullet diz O QUE mudou na prática.',
        },
        { role: "user", content: renderChunk(chunk) },
      ], 700);
      if (r.ok && r.text) mapSummaries.push(r.text);
      else mapFailure = r.error;
    }

    // ---------------------------------------------------------------------
    // 6) Etapa REDUCE — texto da loja + notas completas
    // ---------------------------------------------------------------------
    const reduceInput = mapSummaries.length > 0
      ? mapSummaries.join("\n\n")
      : renderChunk(itemsForAi.slice(0, 60));

    const reduceSystem =
      "Você escreve as notas de versão do aplicativo Axia em pt-BR, a partir de um resumo de mudanças por área.\n" +
      "Devolva EXATAMENTE neste formato, sem nada antes ou depois:\n" +
      "===LOJA===\n<texto da Play Store>\n===COMPLETO===\n<notas completas>\n[confiança: alta|média|baixa]\n\n" +
      "Regras do bloco LOJA:\n" +
      "- No máximo 460 caracteres no total.\n" +
      "- Seções ✨ Novidades / 🐛 Correções / 🔧 Melhorias; omita a que não tiver item.\n" +
      "- Priorize o que o usuário percebe no dia a dia.\n\n" +
      "Regras do bloco COMPLETO:\n" +
      "- Sem limite de tamanho; use as mesmas seções e agrupe por área quando fizer sentido.\n" +
      "- Liste TUDO que estiver no resumo recebido, com uma linha por melhoria real.\n" +
      "- Escreva para o usuário final, não para desenvolvedor.\n\n" +
      "Regras absolutas para os dois blocos:\n" +
      "- PROIBIDO bullet genérico. Nenhuma linha pode ser apenas o nome de uma área " +
      '(ex.: "- WhatsApp / Axia", "- Planos e pagamentos") nem frases vazias como "melhorias gerais", ' +
      '"correções diversas", "ajustes internos", "otimizações". Cada linha diz o que mudou e o que o usuário ganha com isso.\n' +
      "- NUNCA cite nomes de arquivo, código, IDs, PRs ou termos técnicos internos.\n" +
      "- NUNCA invente funcionalidade que não esteja no resumo recebido. Na dúvida, omita.\n" +
      "- NUNCA mencione login por WhatsApp, OTP, SMS ou Apple Sign-In.\n" +
      "- A confiança reflete o quanto o resumo justifica o texto; se você omitiu algo por falta de evidência, use baixa.";

    let reduce = await callAi(
      [{ role: "system", content: reduceSystem }, { role: "user", content: reduceInput }],
      2200,
    );
    // Segunda chance com entrada reduzida antes de desistir da IA.
    if (!reduce.ok) {
      reduce = await callAi(
        [
          { role: "system", content: reduceSystem },
          { role: "user", content: reduceInput.slice(0, 4000) },
        ],
        1600,
        2,
      );
    }

    let changelogMd = "";
    let fullNotes = "";
    let confidenceTag: "high" | "medium" | "low" = "high";
    let aiStatus: "ok" | "failed" | "empty" = "ok";
    let aiError: string | null = null;

    if (reduce.ok && reduce.text) {
      const raw = reduce.text;
      const confidenceMatch = raw.match(/\[confiança:\s*(alta|média|baixa)\]/i);
      if (confidenceMatch) {
        const level = confidenceMatch[1].toLowerCase();
        confidenceTag = level === "alta" ? "high" : level === "média" ? "medium" : "low";
      }
      const clean = raw.replace(/\[confiança:\s*(alta|média|baixa)\]/gi, "").trim();
      if (/===\s*COMPLETO\s*===/i.test(clean)) {
        const parts = clean.split(/===\s*COMPLETO\s*===/i);
        changelogMd = (parts[0] || "").replace(/===\s*LOJA\s*===/i, "").trim();
        fullNotes = (parts[1] || "").trim();
      } else {
        // Formato fora do contrato: o texto ainda é da IA — aproveita em vez de descartar.
        changelogMd = clean.replace(/===\s*LOJA\s*===/i, "").trim();
        fullNotes = changelogMd;
        confidenceTag = confidenceTag === "high" ? "medium" : confidenceTag;
      }
    } else {
      aiStatus = reduce.status === 200 ? "empty" : "failed";
      aiError = reduce.error || mapFailure || "a IA não respondeu";
    }

    // Rascunho determinístico: descreve MUDANÇAS reais (não nomes de área).
    const buildDraft = (limitPerArea: number, maxAreas: number) => {
      const byArea = new Map<string, CompressedItem[]>();
      for (const it of itemsForAi) {
        if (!byArea.has(it.area)) byArea.set(it.area, []);
        byArea.get(it.area)!.push(it);
      }
      const blocks: string[] = [];
      for (const [area, list] of [...byArea.entries()].slice(0, maxAreas)) {
        const lines = list
          .slice(0, limitPerArea)
          .map((it) => `- ${area}: ${it.message}`);
        blocks.push(lines.join("\n"));
      }
      return `🔧 Melhorias\n${blocks.join("\n")}`.trim();
    };

    if (!changelogMd) {
      changelogMd = buildDraft(1, 5);
      confidenceTag = "low";
      if (aiStatus === "ok") { aiStatus = "empty"; aiError = aiError || "a IA não respondeu"; }
    }
    if (!fullNotes) {
      fullNotes = buildDraft(6, 12);
      confidenceTag = "low";
      if (aiStatus === "ok") { aiStatus = "empty"; aiError = aiError || "a IA não respondeu"; }
    }


    const storeSan = sanitize(changelogMd);
    const fullSan = sanitize(fullNotes);
    changelogMd = storeSan.text;
    fullNotes = fullSan.text;
    if (storeSan.removed || fullSan.removed) confidenceTag = "low";

    if (changelogMd.length > 500) changelogMd = changelogMd.slice(0, 497) + "...";

    return json({
      empty: false,
      last_release_tag: base,
      warning: commitsUnavailable ?? tagsUnavailable,
      commits_count: commits.length,
      commits_truncated: truncated,

      commits_dropped_as_noise: dropped,
      items_count: items.length,
      items_sent_to_ai: itemsForAi.length,
      areas: [...new Set(items.map((i) => i.area))],
      commits_shown: Math.min(commits.length, 50),
      commits: commits.slice(0, 50).map((c) => ({
        sha: c.sha.slice(0, 7),
        message: normalizeMessage(c.message),
      })),
      changelog_md: changelogMd,
      release_notes_full: fullNotes,
      confidence_tag: confidenceTag,
      ai_status: aiStatus,
      ai_error: aiError,

      version_name_sugerido: versionNameSugerido,
      current_version_name: lastReleasedVersion || gradleVersion,
      gradle_version_name: gradleVersion,
      last_released_version_name: lastReleasedVersion,
      version_basis: basisVersion,
      version_basis_source: basisSource,
      store_floor: storeFloor,
      used_version_names: usedNames.slice(0, 20),
    });
  } catch (e) {
    console.error("[android-release-preview] error", e);
    return json({ error: (e as Error).message }, 500);
  }
});
