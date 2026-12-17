// Sincroniza o estado da release Android no banco a partir do CI do GitHub.
// Autenticação: x-ci-token. Não exige JWT de usuário — o CI é um executor confiável.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import {
  STORE_FLOOR_SETTING_KEY,
  maxVersion,
  nextFloorAfterClosed,
  nextPatchVersion,
  resolveStoreFloor,
  shortVersion,
} from "../_shared/storeVersionFloor.mjs";
import { constantTimeEqual, hashCallbackToken } from "../_shared/releaseCallbackToken.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ci-token, x-callback-token",
};

const CALLBACK_TTL_MS = 2 * 60 * 60 * 1000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  try {
    if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const expectedCiToken = (Deno.env.get("ANDROID_CI_TOKEN") || "").trim();

    const body = await req.json().catch(() => ({}));
    const action = (body.action || "").trim();
    const releaseIdInput = typeof body.release_id === "string" ? body.release_id.trim() : "";
    const callbackToken =
      (req.headers.get("x-callback-token") || (typeof body.callback_token === "string" ? body.callback_token : "")).trim();
    const ciToken = (req.headers.get("x-ci-token") || "").trim();
    const supabase = createClient(supabaseUrl, serviceKey);

    let authorizedVia: "callback" | "ci_token" | null = null;
    let callbackRelease: { id: string; version_name: string } | null = null;

    if (callbackToken && releaseIdInput) {
      const { data: rel } = await supabase
        .from("android_releases")
        .select("id, version_name, callback_token_hash, callback_used_at, created_at")
        .eq("id", releaseIdInput)
        .maybeSingle();
      if (rel?.callback_token_hash && !rel.callback_used_at) {
        const ageMs = Date.now() - Date.parse(rel.created_at);
        const hashed = await hashCallbackToken(callbackToken);
        if (ageMs <= CALLBACK_TTL_MS && constantTimeEqual(hashed, rel.callback_token_hash)) {
          authorizedVia = "callback";
          callbackRelease = { id: rel.id, version_name: rel.version_name };
        }
      }
    }

    if (!authorizedVia && expectedCiToken && ciToken && constantTimeEqual(ciToken, expectedCiToken)) {
      authorizedVia = "ci_token";
    }

    if (!authorizedVia) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }

    if (action === "preflight") {
      const { data, error } = await supabase
        .from("app_settings")
        .select("key,value")
        .eq("key", "android_min_version_code")
        .maybeSingle();
      if (error || !data) {
        return json({ ok: false, error: "preflight_falhou", detail: error?.message }, 500);
      }
      return json({ ok: true, android_min_version_code: data.value });
    }

    // Regra 42 (espelho Android): se o Google Play recusar por versão já usada, sobe o piso no banco.
    if (action === "version_closed") {
      const closedRaw = typeof body.closed_version === "string" ? body.closed_version.trim() : "";
      const closedShort = shortVersion(closedRaw) ?? shortVersion(callbackRelease?.version_name ?? "");
      const computedNext = closedShort ? nextFloorAfterClosed(closedShort) : null;
      if (!closedShort || !computedNext) {
        return json({ ok: false, error: "closed_version_invalido" }, 400);
      }
      const nowIso = new Date().toISOString();
      const { data: floorRow } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", STORE_FLOOR_SETTING_KEY.android)
        .maybeSingle();
      const currentFloor = resolveStoreFloor(floorRow?.value);
      const nextFloor = maxVersion(currentFloor, computedNext);
      if (nextFloor !== currentFloor) {
        await supabase.from("app_settings").upsert(
          {
            key: STORE_FLOOR_SETTING_KEY.android,
            value: nextFloor,
            description:
              "Menor versão x.y.z aceita para novas montagens do Android. Sobe automaticamente a cada versão enviada ao Google Play.",
            updated_at: nowIso,
          },
          { onConflict: "key" },
        );
      }
      const friendlyMessage = `A Google Play já usou a ${closedShort}; a próxima será ${nextFloor}.`;
      const targetId = callbackRelease?.id || releaseIdInput || null;
      if (targetId) {
        await supabase
          .from("android_releases")
          .update({
            status: "failed",
            error_message: friendlyMessage,
            finished_at: nowIso,
            ...(authorizedVia === "callback" ? { callback_used_at: nowIso } : {}),
          })
          .eq("id", targetId);
      }
      return json({
        ok: true,
        closed_version: closedShort,
        previous_floor: currentFloor,
        store_floor: nextFloor,
        message: friendlyMessage,
      });
    }

    if (action === "sync") {
      const versionName: string = (body.version_name || "").trim();
      const versionCode: string = (body.version_code || "").trim();
      const isMandatory: boolean = body.is_mandatory === true;

      if (!versionName || !/^\d+\.\d+\.\d+(\.\d+)?$/.test(versionName)) {
        return json({ ok: false, error: "version_name_invalido" }, 400);
      }
      if (!versionCode || !/^\d+$/.test(versionCode)) {
        return json({ ok: false, error: "version_code_invalido" }, 400);
      }

      const { data: releaseRows, error: findErr } = await supabase
        .from("android_releases")
        .select("id")
        .eq("version_name", versionName)
        .order("created_at", { ascending: false })
        .limit(1);
      if (findErr) {
        return json({ ok: false, error: "falha_ao_localizar_release", detail: findErr.message }, 500);
      }
      if (!releaseRows || releaseRows.length === 0) {
        return json({ ok: false, error: "release_nao_encontrado", version_name: versionName }, 404);
      }
      const releaseId = releaseRows[0].id;
      const finishedAt = new Date().toISOString();

      const { error: updateErr } = await supabase
        .from("android_releases")
        .update({
          version_code: versionCode,
          status: "published",
          finished_at: finishedAt,
          is_mandatory: isMandatory,
          ...(authorizedVia === "callback" ? { callback_used_at: finishedAt } : {}),
        })
        .eq("id", releaseId);
      if (updateErr) {
        return json({ ok: false, error: "falha_ao_atualizar_release", detail: updateErr.message }, 500);
      }

      // Regra 42: garante que o piso Android avance mesmo em disparos diretos pelo GitHub.
      const { data: floorRow } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", STORE_FLOOR_SETTING_KEY.android)
        .maybeSingle();
      const currentFloor = resolveStoreFloor(floorRow?.value);
      const nextFloor = maxVersion(currentFloor, nextPatchVersion(versionName));
      if (nextFloor !== currentFloor) {
        await supabase.from("app_settings").upsert(
          {
            key: STORE_FLOOR_SETTING_KEY.android,
            value: nextFloor,
            description: "Menor versão x.y.z aceita para novas montagens do Android. Sobe automaticamente a cada versão enviada ao Google Play.",
            updated_at: finishedAt,
          },
          { onConflict: "key" },
        );
      }

      // A versão mínima NÃO é elevada aqui. "published" é fim de upload, não
      // distribuição na loja. Quem eleva o mínimo é o gatilho do banco, e só
      // depois de `store_available_at` ser confirmado no painel admin.
      const { data: current } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", "android_min_version_code")
        .maybeSingle();
      const minVersionCode = current
        ? (typeof current.value === "number" ? current.value : Number(current.value))
        : null;

      return json({
        ok: true,
        release_id: releaseId,
        version_name: versionName,
        version_code: versionCode,
        is_mandatory: isMandatory,
        android_min_version_code: Number.isNaN(minVersionCode as number) ? null : minVersionCode,
        min_version_pending: isMandatory,
      });
    }

    return json({ ok: false, error: "acao_invalida", detail: "Use 'preflight', 'sync' ou 'version_closed'" }, 400);
  } catch (e) {
    console.error("[android-release-sync] error", e);
    return json({ ok: false, error: (e as Error).message }, 500);
  }
});
