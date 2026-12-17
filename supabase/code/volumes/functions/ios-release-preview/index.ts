// Preview do próximo release iOS.
//
// Fluxo: descobre a última tag `ios-released-*` → usa a DATA do commit dessa
// tag como janela (`since`) → coleta TODOS os commits do ciclo → comprime
// (dedupe + remoção de ruído + mapeamento por área de produto) → gera em duas
// etapas (map/reduce) dois textos em pt-BR: o resumo curto da App Store e as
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
import { syncAppleStoreFloor } from "../_shared/appleStoreFloorCheck.ts";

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
  /^(src\/|supabase\/functions\/|supabase\/migrations\/|ios\/|public\/|capacitor\.config|package\.json|index\.html|vite\.config|scripts\/ios-)/;

const NOISE_MESSAGE_REGEX =
  /^(merge\b|merge branch|merge pull request|revert "|wip\b|chore\(deps\)|bump (version|lockfile)|update (bun\.lock|package-lock)|initial commit|\.$|)$/i;

const MAX_COMMIT_PAGES = 10;
const MAX_FILE_LOOKUPS = 40;
const FILE_LOOKUP_CONCURRENCY = 6;
const MAX_ITEMS_TO_AI = 240;
const MAP_CHUNK_SIZE = 80;
const MAX_MAP_CHUNKS = 3;
const AI_MODEL = "google/gemini-2.5-flash-lite";

const githubApi = (path: string, init: RequestInit = {}, attempts = 4) =>
  sharedGithubApi(path, init, { attempts, logPrefix: "[ios-release-preview]" });

const AREA_RULES: Array<[RegExp, string]> = [
  [/whatsapp|process-whatsapp|pipeline-v[23]|reception|_shared\/whatsapp/i, "WhatsApp / Axia"],
  [/push|fcm|device_token|notification|aps-environment/i, "Notificações"],
  [/cartao|credit_card|card|fatura|invoice/i, "Cartões e faturas"],
  [/onboarding|welcome|carrossel|carousel|tour/i, "Boas-vindas e onboarding"],
  [/auth|login|oauth|signup|session|applesignin|apple[-_]sign/i, "Login e conta"],
  [/plan|billing|stripe|pix|subscription|credit|checkout|refund/i, "Planos e pagamentos"],
  [/goal|sonho|budget|orcamento|investment|invest/i, "Metas, orçamento e investimentos"],
  [/dashboard|transaction|contas_(pagar|receber)|relatorio|report|pdf/i, "Lançamentos e relatórios"],
  [/admin/i, "Painel administrativo"],
  [/ios\/|capacitor|splash|update|scripts\/ios-/i, "Aplicativo iOS"],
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
          /* enriquecimento é best-effort */
        }
      }),
    );
  }
  return filesBySha;
}

const AI_RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);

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
        console.error(`[ios-release-preview] ai_failed [${res.status}] try=${i + 1}: ${body.slice(0, 400)}`);
        if (!AI_RETRYABLE.has(res.status)) break;
        continue;
      }
      const j = await res.json();
      meterAiCost({
        stage: "ios_release_notes",
        operation: "ios_release_notes",
        model: AI_MODEL,
        data: j,
        organization_id: null,
      });
      const text = (j.choices?.[0]?.message?.content || "").trim();
      if (!text) {
        lastStatus = 200;
        lastError = "resposta vazia do modelo";
        console.error(`[ios-release-preview] ai_empty try=${i + 1}`);
        continue;
      }
      return { ok: true as const, status: 200, text, error: null };
    } catch (e) {
      lastError = `rede: ${(e as Error).message}`;
      console.error(`[ios-release-preview] ai_network try=${i + 1}: ${lastError}`);
    }
  }
  return { ok: false as const, status: lastStatus, text: "", error: lastError };
}

const DENYLIST = [
  /login.*whatsapp/i,
  /whatsapp.*login/i,
  /liberado[!\s]*$/mi,
  /apple sign[- ]?in/i,
];

function sanitize(text: string): { text: string; removed: boolean } {
  const lines = text.split("\n");
  const filtered = lines.filter((line) => !DENYLIST.some((rx) => rx.test(line)));
  return { text: filtered.join("\n").trim(), removed: filtered.length < lines.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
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

    const { data: floorSetting } = await sbAuthed
      .from("app_settings")
      .select("value")
      .eq("key", STORE_FLOOR_SETTING_KEY.ios)
      .maybeSingle();
    const dbFloor = resolveStoreFloor(floorSetting?.value);
    const sbService = createClient(supabaseUrl, serviceKey);
    const appleFloorCheck = await syncAppleStoreFloor(sbService, dbFloor, {
      updatedBy: userData.user.id,
    });
    const storeFloor = appleFloorCheck.storeFloor;

    const tagsRes = await githubApi(`/repos/${repoSlug}/tags?per_page=100`);
    if (!tagsRes.ok) {
      const body = await tagsRes.text();
      const isPrivateRepoNotFound = tagsRes.status === 404 && body.includes("Not Found");
      const isUpstreamDown = RETRYABLE.has(tagsRes.status);
      return json({
        error: isPrivateRepoNotFound
          ? "O token do GitHub não conseguiu acessar o repositório privado."
          : isUpstreamDown
            ? "GitHub temporariamente indisponível. Tente novamente em alguns segundos."
            : "GitHub tags API falhou",
        status: tagsRes.status,
        details: body,
        repo_slug: repoSlug,
        hint: isPrivateRepoNotFound
          ? "Vá em GitHub Settings → Developer settings → Personal access tokens, edite o token usado pela conexão 'Alex's GitHub API' e garanta acesso de leitura ao repositório privado."
          : undefined,
      }, 502);
    }
    const tags: Array<{ name: string; commit: { sha: string } }> = await tagsRes.json();
    const lastReleaseTag = tags.find((t) => t.name.startsWith("ios-released-"));
    const base = lastReleaseTag ? lastReleaseTag.name : null;
    const baseSha = lastReleaseTag?.commit.sha ?? null;

    let sinceIso: string | null = null;
    if (baseSha) {
      try {
        const baseCommitRes = await githubApi(`/repos/${repoSlug}/commits/${baseSha}`, {}, 3);
        if (baseCommitRes.ok) {
          const baseCommit = await baseCommitRes.json();
          const d = baseCommit.commit?.committer?.date || baseCommit.commit?.author?.date;
          if (d) sinceIso = new Date(new Date(d).getTime() + 1000).toISOString();
        } else {
          await baseCommitRes.body?.cancel().catch(() => {});
        }
      } catch { /* sem data → paginação simples abaixo */ }
    }
    if (!sinceIso) {
      sinceIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    }

    const commits: RawCommit[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_COMMIT_PAGES; page++) {
      const commitsRes = await githubApi(
        `/repos/${repoSlug}/commits?sha=main&per_page=100&page=${page}&since=${encodeURIComponent(sinceIso)}`,
      );
      if (!commitsRes.ok) {
        const body = await commitsRes.text();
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

    if (base && commits.length === 0) {
      return json({
        empty: true,
        last_release_tag: base,
        commits_count: 0,
        store_floor: storeFloor,
        apple_floor_check: appleFloorCheck,
        message: "Nenhum commit novo desde a última publicação.",
      });
    }

    const filesBySha = await fetchFilesForCommits(
      repoSlug,
      commits.slice(0, MAX_FILE_LOOKUPS).map((c) => c.sha),
    );
    const { items, dropped } = compressCommits(commits, filesBySha);
    const itemsForAi = items.slice(0, MAX_ITEMS_TO_AI);

    let packageVersion = "0.0.0";
    try {
      const pkgRes = await githubApi(`/repos/${repoSlug}/contents/package.json?ref=main`);
      if (pkgRes.ok) {
        const pkg = await pkgRes.json();
        const decoded = atob(pkg.content.replace(/\n/g, ""));
        const j = JSON.parse(decoded);
        if (j.version) packageVersion = j.version;
      } else {
        await pkgRes.body?.cancel().catch(() => {});
      }
    } catch { /* ignore */ }

    const toParts = (v: string) => {
      const p = v.split(".").map((n) => parseInt(n, 10) || 0);
      while (p.length < 4) p.push(0);
      return p.slice(0, 4);
    };
    const cmp4 = (a: number[], b: number[]) => {
      for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    };

    let usedNames: string[] = [];
    let lastReleasedVersion: string | null = null;
    try {
      const { data: rels } = await sbAuthed
        .from("ios_releases")
        .select("version_name, status, created_at")
        .in("status", ["dispatched", "published"])
        .order("created_at", { ascending: false })
        .limit(100);
      if (rels && rels.length > 0) {
        usedNames = rels
          .map((r) => (r.version_name as string) ?? "")
          .filter(Boolean);
        lastReleasedVersion = usedNames.reduce((max, cur) =>
          cmp4(toParts(cur), toParts(max)) > 0 ? cur : max
        );
      }
    } catch { /* ignore */ }

    // Piso compartilhado com o Android: as duas lojas seguem a mesma régua
    // x.y.z[.build], então a sugestão iOS nunca fica atrás da última Android.
    let lastAndroidVersion: string | null = null;
    try {
      const { data: androidRels } = await sbAuthed
        .from("android_releases")
        .select("version_name")
        .in("status", ["dispatched", "published"])
        .order("created_at", { ascending: false })
        .limit(100);
      const androidNames = (androidRels ?? [])
        .map((r) => (r.version_name as string) ?? "")
        .filter(Boolean);
      if (androidNames.length > 0) {
        lastAndroidVersion = androidNames.reduce((max, cur) =>
          cmp4(toParts(cur), toParts(max)) > 0 ? cur : max
        );
      }
    } catch { /* ignore */ }

    const pkgParts = toParts(packageVersion);
    const dbParts = lastReleasedVersion ? toParts(lastReleasedVersion) : pkgParts;
    const androidParts = lastAndroidVersion ? toParts(lastAndroidVersion) : pkgParts;

    let basisParts = pkgParts;
    let basisSource = "package_json";
    if (cmp4(dbParts, basisParts) > 0) {
      basisParts = dbParts;
      basisSource = "last_release";
    }
    if (cmp4(androidParts, basisParts) > 0) {
      basisParts = androidParts;
      basisSource = "last_android_release";
    }

    // Piso da loja (app_settings.store_floor_ios): sobe quando a versão vai à revisão da Apple (Regra 42).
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

    const reduceInput = mapSummaries.length > 0
      ? mapSummaries.join("\n\n")
      : renderChunk(itemsForAi.slice(0, 60));

    const reduceSystem =
      "Você escreve as notas de versão do aplicativo Axia em pt-BR, a partir de um resumo de mudanças por área.\n" +
      "Devolva EXATAMENTE neste formato, sem nada antes ou depois:\n" +
      "===LOJA===\n<texto da App Store>\n===COMPLETO===\n<notas completas>\n[confiança: alta|média|baixa]\n\n" +
      "Regras do bloco LOJA:\n" +
      "- No máximo 4000 caracteres no total (limite da App Store).\n" +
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
      "- NUNCA mencione login por WhatsApp, SMS, OTP ou Apple Sign-In.\n" +
      "- A confiança reflete o quanto o resumo justifica o texto; se você omitiu algo por falta de evidência, use baixa.";

    let reduce = await callAi(
      [{ role: "system", content: reduceSystem }, { role: "user", content: reduceInput }],
      2200,
    );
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
        changelogMd = clean.replace(/===\s*LOJA\s*===/i, "").trim();
        fullNotes = changelogMd;
        confidenceTag = confidenceTag === "high" ? "medium" : confidenceTag;
      }
    } else {
      aiStatus = reduce.status === 200 ? "empty" : "failed";
      aiError = reduce.error || mapFailure || "a IA não respondeu";
    }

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

    if (changelogMd.length > 4000) changelogMd = changelogMd.slice(0, 3997) + "...";

    return json({
      empty: false,
      last_release_tag: base,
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
      current_version_name: lastReleasedVersion || packageVersion,
      package_version_name: packageVersion,
      last_released_version_name: lastReleasedVersion,
      version_basis: basisVersion,
      version_basis_source: basisSource,
      store_floor: storeFloor,
      apple_floor_check: appleFloorCheck,
      used_version_names: usedNames.slice(0, 20),
    });
  } catch (e) {
    console.error("[ios-release-preview] error", e);
    return json({ error: (e as Error).message }, 500);
  }
});
