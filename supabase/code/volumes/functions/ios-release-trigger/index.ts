// Dispara workflow_dispatch do ios-publish.yml no GitHub, registra em ios_releases.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import { githubApi as sharedGithubApi } from "../_shared/githubApi.ts";
import { checkReviewerBuyer } from "../_shared/reviewerReadiness.ts";
import {
  STORE_FLOOR_SETTING_KEY,
  isBelowStoreFloor,
  maxVersion,
  nextFloorAfterClosed,
  resolveStoreFloor,
} from "../_shared/storeVersionFloor.mjs";
import { syncAppleStoreFloor } from "../_shared/appleStoreFloorCheck.ts";
import { generateCallbackToken } from "../_shared/releaseCallbackToken.ts";
import {
  HISTORY_MATCH_WINDOW_MS,
  RUN_CLOCK_SKEW_MS,
  findLatestRun,
  mapGitHubRunToReleaseStatus,
  workflowRunsUrl,
} from "../_shared/githubReleaseRun.ts";

const WORKFLOW_FILE = "ios-publish.yml";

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
  sharedGithubApi(path, init, { logPrefix: "[ios-release-trigger]" });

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
        .eq("key", STORE_FLOOR_SETTING_KEY.ios)
        .maybeSingle();
      return resolveStoreFloor(data?.value);
    };

    // Regra 42: na Apple, a versão fecha ao ir à revisão (90186). O botão do histórico sobe o piso.
    if (action === "mark_in_review") {
      const versionToClose: string = (body.version_name || "").trim();
      if (!versionToClose || !/^\d+\.\d+\.\d+(\.\d+)?$/.test(versionToClose)) {
        return json({ error: "version_name_invalido" }, 400);
      }
      const currentFloor = await readFloor();
      const nextFloor = maxVersion(currentFloor, nextFloorAfterClosed(versionToClose));
      const { error: upErr } = await sbService.from("app_settings").upsert(
        {
          key: STORE_FLOOR_SETTING_KEY.ios,
          value: nextFloor,
          description: "Menor versão x.y.z aceita para novas montagens do iPhone/iPad. Sobe automaticamente quando uma versão vai à revisão da Apple (90186).",
          updated_at: new Date().toISOString(),
          updated_by: userData.user.id,
        },
        { onConflict: "key" },
      );
      if (upErr) return json({ error: "floor_update_failed", detail: upErr.message }, 500);
      return json({ ok: true, previous_floor: currentFloor, store_floor: nextFloor });
    }

    // Regra 13 / Regra 41: botão manual "Atualizar situação" — busca a montagem criada após o envio.
    if (action === "refresh_status") {
      const releaseId: string = (body.release_id || "").trim();
      if (!releaseId) return json({ error: "release_id_obrigatorio" }, 400);
      const { data: rel, error: relErr } = await sbService
        .from("ios_releases")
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
            // Só aceita o run gravado se ele realmente nasceu depois do envio (descarta links velhos do bug anterior).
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
          .from("ios_releases")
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
        // Se havia link velho inválido, limpa para a tela mostrar o link da lista de montagens.
        if (rel.github_run_id || rel.github_run_url) {
          await sbService.from("ios_releases").update({ github_run_id: null, github_run_url: null }).eq("id", releaseId);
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
      await sbService.from("ios_releases").update(patch).eq("id", releaseId);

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
    const confirmUnverifiedFloor: boolean = body.confirm_unverified_floor === true;

    if (!changelog) return json({ ok: false, error: "changelog_md_obrigatorio", detail: "Escreva as novidades desta versão antes de publicar." }, 200);
    if (changelog.length > 4000) return json({ ok: false, error: "changelog_excede_4000_chars", detail: "O resumo da App Store não pode passar de 4.000 caracteres." }, 200);
    if (releaseNotesFull.length > 20000) return json({ ok: false, error: "release_notes_full_excede_20000_chars", detail: "As notas completas excedem o limite de 20.000 caracteres." }, 200);
    if (!versionName || !/^\d+\.\d+\.\d+$/.test(versionName)) {
      return json({ ok: false, error: "version_name_invalido", detail: "Use exatamente 3 números no formato x.y.z (ex.: 1.0.9), sem 4º número de build." }, 200);
    }
    const dbFloor = await readFloor();
    const appleFloorCheck = await syncAppleStoreFloor(sbService, dbFloor, {
      updatedBy: userData.user.id,
    });
    const storeFloor = appleFloorCheck.storeFloor;
    const ascCheckFailedWithKey =
      !appleFloorCheck.checked && appleFloorCheck.reason !== "asc_credentials_not_configured";
    if (ascCheckFailedWithKey && !confirmUnverifiedFloor) {
      return json({
        ok: false,
        error: "apple_floor_unverified",
        store_floor: storeFloor,
        apple_floor_check: appleFloorCheck,
        detail:
          appleFloorCheck.warning ||
          "Não foi possível conferir o piso na App Store Connect agora. Confirme antes de disparar — a esteira no GitHub ainda vai travar se a versão estiver fechada.",
      }, 200);
    }
    if (isBelowStoreFloor(versionName, storeFloor)) {
      return json({
        ok: false,
        error: "version_name_abaixo_do_piso",
        store_floor: storeFloor,
        apple_floor_check: appleFloorCheck,
        detail: appleFloorCheck.raised && appleFloorCheck.closedVersion
          ? `A Apple fechou a ${appleFloorCheck.closedVersion}; a próxima será ${storeFloor}.`
          : `Use ${storeFloor} ou maior: versões anteriores já foram fechadas na App Store.`,
      }, 200);
    }

    const callback = await generateCallbackToken();
    const { data: releaseRow, error: insErr } = await sbService.from("ios_releases").insert({
      version_name: versionName,
      changelog_md: changelog,
      release_notes_full: releaseNotesFull || null,
      commits_json: commits,
      triggered_by: userData.user.id,
      status: "dispatching",
      callback_token_hash: callback.hash,
    }).select("id").single();
    if (insErr) return json({ error: "insert_failed", detail: insErr.message }, 500);

    // O revisor precisa VER o aviso de consentimento de IA a cada build
    // (recusa da build 56, 5.1.1(i)/5.1.2(i)). Zera aqui, antes do dispatch.
    // profiles não tem e-mail: contas fixas de revisão por user_id.
    const REVIEWER_USER_IDS = [
      "e3d70934-429d-4895-a25b-43ece5281fbd", // revisor.apple@app-axia.com.br
      "c2d8a538-a017-4265-bed2-0653371a0225", // revisor.google@app-axia.com.br
      "a7455958-3678-4f89-a34e-7cdb88931284", // revisor.expirado@app-axia.com.br (assinatura vencida, Apple 2.1)
    ];
    const { data: resetRows, error: resetErr } = await sbService
      .from("profiles")
      .update({ ai_consent_at: null, ai_consent_declined_at: null })
      .in("user_id", REVIEWER_USER_IDS)
      .select("user_id");
    if (resetErr || !resetRows || resetRows.length === 0) {
      const msg = `reviewer_consent_reset_failed: ${resetErr?.message ?? "nenhuma conta de revisão encontrada"}`;
      await sbService.from("ios_releases").update({
        status: "failed",
        error_message: msg,
        finished_at: new Date().toISOString(),
      }).eq("id", releaseRow.id);
      return json({ error: "reviewer_consent_reset_failed", details: "Não consegui zerar o aviso de IA das contas de revisão. A build não foi disparada." }, 500);
    }
    console.log(`[ios-release-trigger] consentimento de IA zerado em ${resetRows.length} conta(s) de revisão`);

    // Skill regra 14 (recusa 2.1 "valid and verified account"): a conta de
    // compra precisa estar confirmada, sem compra Apple vigente e sem plano
    // pago ativo. Se não estiver, a build NÃO é disparada.
    const buyerProblems = await checkReviewerBuyer(sbService);
    if (buyerProblems.length) {
      const msg = `reviewer_purchase_account_not_ready: ${buyerProblems.join(", ")}`;
      await sbService.from("ios_releases").update({
        status: "failed", error_message: msg, finished_at: new Date().toISOString(),
      }).eq("id", releaseRow.id);
      return json({ ok: false, error: "reviewer_purchase_account_not_ready", details: `A conta revisor.expirado não está pronta para a Apple: ${buyerProblems.join(", ")}. A build não foi disparada.` }, 200);
    }

    let defaultBranch = "main";
    try {
      const repoRes = await githubApi(`/repos/${repoSlug}`, { method: "GET" });
      if (repoRes.ok) {
        const repoInfo = await repoRes.json();
        if (repoInfo.default_branch) defaultBranch = repoInfo.default_branch;
      } else {
        console.warn("[ios-release-trigger] não conseguiu descobrir branch padrão, fallback para main", repoRes.status);
      }
    } catch (e) {
      console.warn("[ios-release-trigger] erro ao descobrir branch padrão, fallback para main", e);
    }

    const dispatchedAt = new Date().toISOString();
    const dispatchRes = await githubApi(`/repos/${repoSlug}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: defaultBranch,
        inputs: {
          version_name: versionName,
          min_store_version: storeFloor,
          release_notes: changelog,
          release_id: releaseRow.id,
          callback_token: callback.raw,
        },
      }),
    });

    if (!dispatchRes.ok) {
      const errBody = await dispatchRes.text();
      let detail = errBody;
      try {
        const errJson = JSON.parse(errBody);
        if (dispatchRes.status === 422 && errJson.message?.includes("workflow_dispatch")) {
          detail = `O workflow não foi encontrado na branch "${defaultBranch}". Verifique se o arquivo .github/workflows/ios-publish.yml está commitado e se o repositório usa essa branch como padrão.`;
        }
      } catch { /* mantém texto cru */ }
      await sbService.from("ios_releases").update({
        status: "failed",
        error_message: `dispatch_failed [${dispatchRes.status}]: ${detail.slice(0, 500)}`,
        finished_at: new Date().toISOString(),
      }).eq("id", releaseRow.id);
      return json({ error: "github_dispatch_failed", status: dispatchRes.status, branch: defaultBranch, details: detail }, 502);
    }

    await new Promise((r) => setTimeout(r, 3500));
    let runUrl: string | null = null;
    let runId: string | null = null;
    try {
      // Regra 41: só aceita montagem criada DEPOIS deste envio (nunca a anterior).
      const run = await findLatestRun(githubApi, repoSlug, WORKFLOW_FILE, dispatchedAt);
      if (run) { runUrl = run.html_url; runId = String(run.id); }
    } catch { /* ignore */ }

    await sbService.from("ios_releases").update({
      status: "dispatched",
      github_run_id: runId,
      github_run_url: runUrl,
    }).eq("id", releaseRow.id);

    return json({
      ok: true,
      release_id: releaseRow.id,
      github_run_url: runUrl,
      workflow_url: workflowRunsUrl(repoSlug, WORKFLOW_FILE),
      dispatched_at: dispatchedAt,
      version_name: versionName,
      store_floor: storeFloor,
      apple_floor_check: appleFloorCheck,
    });
  } catch (e) {
    console.error("[ios-release-trigger] error", e);
    return json({ error: (e as Error).message }, 500);
  }
});
