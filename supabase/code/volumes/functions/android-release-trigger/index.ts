// Dispara workflow_dispatch do android-publish.yml no GitHub, registra em android_releases.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { githubApi as sharedGithubApi } from "../_shared/githubApi.ts";
import { checkReviewerBuyer } from "../_shared/reviewerReadiness.ts";
import {
  STORE_FLOOR_SETTING_KEY,
  isBelowStoreFloor,
  maxVersion,
  nextPatchVersion,
  resolveStoreFloor,
} from "../_shared/storeVersionFloor.mjs";
import { generateCallbackToken } from "../_shared/releaseCallbackToken.ts";
import {
  HISTORY_MATCH_WINDOW_MS,
  RUN_CLOCK_SKEW_MS,
  findLatestRun,
  mapGitHubRunToReleaseStatus,
  workflowRunsUrl,
} from "../_shared/githubReleaseRun.ts";

const WORKFLOW_FILE = "android-publish.yml";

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

const githubApi = (path: string, init: RequestInit = {}) =>
  sharedGithubApi(path, init, { logPrefix: "[android-release-trigger]" });


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) return json({ error: "unauthorized" }, 401);

    const sb = createClient(supabaseUrl, anonKey);
    const { data: userData, error: userErr } = await sb.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "unauthorized" }, 401);

    const sbAuthed = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: `Bearer ${token}` } } });
    const { data: isAdmin } = await sbAuthed.rpc("has_role", { _user_id: userData.user.id, _role: "sys_admin" });
    if (!isAdmin) return json({ error: "forbidden" }, 403);

    const body = await req.json().catch(() => ({}));
    const action: string = typeof body.action === "string" ? body.action.trim() : "dispatch";
    const repoSlug = Deno.env.get("GITHUB_REPO_SLUG");
    if (!repoSlug || !repoSlug.includes("/")) return json({ error: "GITHUB_REPO_SLUG não configurado" }, 500);

    const sbService = createClient(supabaseUrl, serviceKey);
    const readFloor = async () => {
      const { data } = await sbService
        .from("app_settings")
        .select("value")
        .eq("key", STORE_FLOOR_SETTING_KEY.android)
        .maybeSingle();
      return resolveStoreFloor(data?.value);
    };

    // Regra 13 / Regra 41: botão manual "Atualizar situação" — busca a montagem criada após o envio.
    if (action === "refresh_status") {
      const releaseId: string = (body.release_id || "").trim();
      if (!releaseId) return json({ error: "release_id_obrigatorio" }, 400);
      const { data: rel, error: relErr } = await sbService
        .from("android_releases")
        .select("id, version_name, status, github_run_id, github_run_url, created_at")
        .eq("id", releaseId)
        .maybeSingle();
      if (relErr || !rel) return json({ error: "release_nao_encontrado" }, 404);

      const dispatchedAt = rel.created_at as string;
      const dispatchMs = Date.parse(dispatchedAt);
      let matchedRun: { id: number | string; html_url: string; created_at: string; status?: string | null; conclusion?: string | null } | null = null;

      if (rel.github_run_id) {
        try {
          const r = await githubApi(`/repos/${repoSlug}/actions/runs/${rel.github_run_id}`);
          if (r.ok) {
            const candidate = await r.json();
            const runMs = Date.parse(candidate?.created_at || "");
            if (!Number.isNaN(runMs) && runMs >= dispatchMs - RUN_CLOCK_SKEW_MS) {
              matchedRun = candidate;
            }
          } else {
            await r.body?.cancel().catch(() => {});
          }
        } catch { /* fallback para busca temporal abaixo */ }
      }

      if (!matchedRun) {
        const { data: siblings } = await sbService
          .from("android_releases")
          .select("id, github_run_id")
          .neq("id", releaseId)
          .not("github_run_id", "is", null)
          .order("created_at", { ascending: false })
          .limit(20);
        const excludeRunIds = new Set(
          (siblings || []).map((s: { github_run_id?: string | null }) => String(s.github_run_id || "")).filter(Boolean),
        );
        matchedRun = await findLatestRun(githubApi, repoSlug, WORKFLOW_FILE, dispatchedAt, {
          maxAgeAfterMs: HISTORY_MATCH_WINDOW_MS,
          excludeRunIds,
        });
      }

      const workflowUrl = workflowRunsUrl(repoSlug, WORKFLOW_FILE);
      if (!matchedRun) {
        if (rel.github_run_id || rel.github_run_url) {
          await sbService.from("android_releases").update({ github_run_id: null, github_run_url: null }).eq("id", releaseId);
        }
        return json({
          ok: true,
          found: false,
          release_id: releaseId,
          status: rel.status,
          github_run_id: null,
          github_run_url: null,
          workflow_url: workflowUrl,
        });
      }

      const nextStatus = mapGitHubRunToReleaseStatus(matchedRun);
      const patch: Record<string, unknown> = {
        github_run_id: String(matchedRun.id),
        github_run_url: matchedRun.html_url,
        status: nextStatus,
      };
      if (nextStatus !== "dispatched") {
        patch.finished_at = new Date().toISOString();
      }
      await sbService.from("android_releases").update(patch).eq("id", releaseId);

      return json({
        ok: true,
        found: true,
        release_id: releaseId,
        status: nextStatus,
        github_run_id: String(matchedRun.id),
        github_run_url: matchedRun.html_url,
        workflow_url: workflowUrl,
        github_status: matchedRun.status ?? null,
        github_conclusion: matchedRun.conclusion ?? null,
      });
    }

    const changelog: string = (body.changelog_md || "").trim();
    const releaseNotesFull: string = (body.release_notes_full || "").trim();
    const versionName: string = (body.version_name || "").trim();
    const commits = body.commits || [];
    const isMandatory: boolean = body.is_mandatory === true;
    const mandatoryReason: string = (body.mandatory_reason || "").trim();

    if (!changelog) return json({ ok: false, error: "changelog_md_obrigatorio", detail: "Escreva as novidades desta versão antes de publicar." }, 200);
    if (changelog.length > 500) return json({ ok: false, error: "changelog_excede_500_chars", detail: "O resumo da Play Store não pode passar de 500 caracteres." }, 200);
    if (releaseNotesFull.length > 20000) return json({ ok: false, error: "release_notes_full_excede_20000_chars", detail: "As notas completas excedem o limite de 20.000 caracteres." }, 200);
    if (!versionName || !/^\d+\.\d+\.\d+$/.test(versionName)) {
      return json({ ok: false, error: "version_name_invalido", detail: "Use exatamente 3 números no formato x.y.z (ex.: 1.0.7), sem 4º número de build." }, 200);
    }
    const storeFloor = await readFloor();
    if (isBelowStoreFloor(versionName, storeFloor)) {
      return json({
        ok: false,
        error: "version_name_abaixo_do_piso",
        store_floor: storeFloor,
        detail: `Use ${storeFloor} ou maior: versões anteriores já foram fechadas na Play Store.`,
      }, 200);
    }
    if (isMandatory && mandatoryReason.length > 200) {
      return json({ ok: false, error: "mandatory_reason_excede_200_chars", detail: "O motivo da atualização obrigatória não pode passar de 200 caracteres." }, 200);
    }

    // 1) Insere registro em android_releases (service_role)
    const callback = await generateCallbackToken();
    const { data: releaseRow, error: insErr } = await sbService.from("android_releases").insert({
      version_name: versionName,
      changelog_md: changelog,
      // Notas completas ficam no app; a loja recebe só o resumo curto.
      release_notes_full: releaseNotesFull || null,
      commits_json: commits,
      triggered_by: userData.user.id,
      status: "dispatching",
      is_mandatory: isMandatory,
      mandatory_reason: isMandatory ? (mandatoryReason || "Correção crítica.") : null,
      callback_token_hash: callback.hash,
    }).select("id").single();
    if (insErr) return json({ error: "insert_failed", detail: insErr.message }, 500);

    // Skill regras 14/18: conta de revisor de compra (Gratuito) pronta, igual ao iPhone.
    const buyerProblems = await checkReviewerBuyer(sbService);
    if (buyerProblems.length) {
      await sbService.from("android_releases").update({
        status: "failed",
        error_message: `reviewer_purchase_account_not_ready: ${buyerProblems.join(", ")}`,
        finished_at: new Date().toISOString(),
      }).eq("id", releaseRow.id);
      return json({ error: "reviewer_purchase_account_not_ready", details: `A conta revisor.expirado não está pronta para o Google: ${buyerProblems.join(", ")}. A montagem não foi disparada.` }, 200);
    }

    // 2) Dispara workflow_dispatch
    // Quando is_mandatory=true, envia priority=5 pra Play → tela nativa bloqueante (Immediate Update).
    const inAppUpdatePriority = isMandatory ? "5" : "0";
    const dispatchedAt = new Date().toISOString();
    const dispatchRes = await githubApi(`/repos/${repoSlug}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          track: "production",
          release_status: "completed",
          bump_version: "true",
          release_notes: changelog,
          version_name: versionName,
          min_store_version: storeFloor,
          in_app_update_priority: inAppUpdatePriority,
          release_id: releaseRow.id,
          callback_token: callback.raw,
        },
      }),
    });

    if (!dispatchRes.ok) {
      const errBody = await dispatchRes.text();
      await sbService.from("android_releases").update({
        status: "failed",
        error_message: `dispatch_failed [${dispatchRes.status}]: ${errBody.slice(0, 500)}`,
        finished_at: new Date().toISOString(),
      }).eq("id", releaseRow.id);
      return json({ error: "github_dispatch_failed", status: dispatchRes.status, details: errBody }, 502);
    }

    // 3) Buscar run_id mais recente (aguarda 3s pro GitHub registrar)
    await new Promise((r) => setTimeout(r, 3500));
    let runUrl: string | null = null;
    let runId: string | null = null;
    try {
      // Regra 41: só aceita montagem criada DEPOIS deste envio (nunca a anterior).
      const run = await findLatestRun(githubApi, repoSlug, WORKFLOW_FILE, dispatchedAt);
      if (run) { runUrl = run.html_url; runId = String(run.id); }
    } catch { /* ignore */ }

    await sbService.from("android_releases").update({
      status: "dispatched",
      github_run_id: runId,
      github_run_url: runUrl,
    }).eq("id", releaseRow.id);

    // Regra 42: no Android toda versão enviada fecha a versão; sobe o piso no banco.
    const nextFloor = maxVersion(storeFloor, nextPatchVersion(versionName));
    if (nextFloor !== storeFloor) {
      await sbService.from("app_settings").upsert(
        {
          key: STORE_FLOOR_SETTING_KEY.android,
          value: nextFloor,
          description: "Menor versão x.y.z aceita para novas montagens do Android. Sobe automaticamente a cada versão enviada ao Google Play.",
          updated_at: new Date().toISOString(),
          updated_by: userData.user.id,
        },
        { onConflict: "key" },
      );
    }

    return json({
      ok: true,
      release_id: releaseRow.id,
      github_run_url: runUrl,
      workflow_url: workflowRunsUrl(repoSlug, WORKFLOW_FILE),
      dispatched_at: dispatchedAt,
      version_name: versionName,
      store_floor: nextFloor,
    });
  } catch (e) {
    console.error("[android-release-trigger] error", e);
    return json({ error: (e as Error).message }, 500);
  }
});
