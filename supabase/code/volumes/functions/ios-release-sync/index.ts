// Retorno da esteira iOS para o servidor (Regra 10 / Regra 42).
// Autenticação: código de uso único (`callback_token` gravado em `ios_releases.callback_token_hash`)
// ou `x-ci-token` para disparos diretos pelo GitHub.
// Trata:
// - `version_closed`: Apple recusou com 90186/90062 ou conferência prévia detectou versão fechada → sobe `store_floor_ios` automaticamente.
// - `sync`: envio ao TestFlight concluído → marca `ios_releases.status = 'published'`.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import {
  STORE_FLOOR_SETTING_KEY,
  maxVersion,
  nextFloorAfterClosed,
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
    const sb = createClient(supabaseUrl, serviceKey);

    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action.trim() : "";
    const releaseId = typeof body.release_id === "string" ? body.release_id.trim() : "";
    const callbackToken =
      (req.headers.get("x-callback-token") || (typeof body.callback_token === "string" ? body.callback_token : "")).trim();
    const ciToken = (req.headers.get("x-ci-token") || "").trim();
    const expectedCiTokens = [Deno.env.get("IOS_CI_TOKEN"), Deno.env.get("ANDROID_CI_TOKEN")]
      .map((v) => (v || "").trim())
      .filter(Boolean);

    let authorizedVia: "callback" | "ci_token" | null = null;
    let targetRelease: { id: string; version_name: string; callback_token_hash: string | null; callback_used_at: string | null; created_at: string } | null = null;

    if (callbackToken && releaseId) {
      const { data: rel } = await sb
        .from("ios_releases")
        .select("id, version_name, callback_token_hash, callback_used_at, created_at")
        .eq("id", releaseId)
        .maybeSingle();
      if (rel?.callback_token_hash && !rel.callback_used_at) {
        const ageMs = Date.now() - Date.parse(rel.created_at);
        const hashed = await hashCallbackToken(callbackToken);
        if (ageMs <= CALLBACK_TTL_MS && constantTimeEqual(hashed, rel.callback_token_hash)) {
          authorizedVia = "callback";
          targetRelease = rel;
        }
      }
    }

    if (!authorizedVia && ciToken && expectedCiTokens.some((exp) => constantTimeEqual(ciToken, exp))) {
      authorizedVia = "ci_token";
      if (releaseId) {
        const { data: rel } = await sb
          .from("ios_releases")
          .select("id, version_name, callback_token_hash, callback_used_at, created_at")
          .eq("id", releaseId)
          .maybeSingle();
        targetRelease = rel;
      }
    }

    if (!authorizedVia) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }

    const nowIso = new Date().toISOString();

    // Regra 42: Apple recusou 90186 ou 90062 (ou versão já fechada na ASC) → sobe o piso automaticamente.
    if (action === "version_closed") {
      const closedRaw = typeof body.closed_version === "string" ? body.closed_version.trim() : "";
      const errorCode = typeof body.error_code === "string" ? body.error_code.trim() : "90186";
      const closedShort = shortVersion(closedRaw) ?? shortVersion(targetRelease?.version_name ?? "");
      const computedNext = closedShort ? nextFloorAfterClosed(closedShort) : null;
      if (!closedShort || !computedNext) {
        return json({ ok: false, error: "closed_version_invalido" }, 400);
      }

      const { data: floorRow } = await sb
        .from("app_settings")
        .select("value")
        .eq("key", STORE_FLOOR_SETTING_KEY.ios)
        .maybeSingle();
      const currentFloor = resolveStoreFloor(floorRow?.value);
      const nextFloor = maxVersion(currentFloor, computedNext);

      if (nextFloor !== currentFloor) {
        await sb.from("app_settings").upsert(
          {
            key: STORE_FLOOR_SETTING_KEY.ios,
            value: nextFloor,
            description:
              "Menor versão x.y.z aceita para novas montagens do iPhone/iPad. Sobe automaticamente quando a Apple fecha uma versão (90186/90062 ou conferência na App Store Connect).",
            updated_at: nowIso,
          },
          { onConflict: "key" },
        );
      }

      const friendlyMessage = `A Apple fechou a ${closedShort}; a próxima será ${nextFloor} (código ${errorCode}).`;
      if (targetRelease) {
        await sb
          .from("ios_releases")
          .update({
            status: "failed",
            error_message: friendlyMessage,
            finished_at: nowIso,
            ...(authorizedVia === "callback" ? { callback_used_at: nowIso } : {}),
          })
          .eq("id", targetRelease.id);
      }

      return json({
        ok: true,
        closed_version: closedShort,
        previous_floor: currentFloor,
        store_floor: nextFloor,
        error_code: errorCode,
        message: friendlyMessage,
      });
    }

    if (action === "sync") {
      const buildNumber = typeof body.build_number === "string" ? body.build_number.trim() : null;
      if (targetRelease) {
        await sb
          .from("ios_releases")
          .update({
            status: "published",
            finished_at: nowIso,
            ...(buildNumber ? { build_number: buildNumber } : {}),
            ...(authorizedVia === "callback" ? { callback_used_at: nowIso } : {}),
          })
          .eq("id", targetRelease.id);
      }
      return json({ ok: true, release_id: targetRelease?.id ?? null, status: "published" });
    }

    return json({ ok: false, error: "acao_invalida", detail: "Use 'sync' ou 'version_closed'." }, 400);
  } catch (e) {
    console.error("[ios-release-sync] error", e);
    return json({ ok: false, error: (e as Error).message }, 500);
  }
});