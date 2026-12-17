// Regra 42: conferência prévia de versões fechadas na App Store Connect.
// Consulta /v1/apps/{id}/appStoreVersions com timeout curto antes de sugerir ou disparar build iOS.
// Se a Apple indicar versão fechada maior que o banco, sobe app_settings.store_floor_ios.
// Se sem chave ou sem resposta da Apple, mantém o banco e devolve aviso calmo (nunca inventa valor).
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import {
  STORE_FLOOR_SETTING_KEY,
  cmpVersion,
  computeAppleClosedFloor,
  maxVersion,
  resolveStoreFloor,
} from "./storeVersionFloor.mjs";

const ASC_API_ORIGIN = "https://api.appstoreconnect.apple.com/";
const MAX_ASC_PAGES = 10;

export interface AppleStoreFloorCheckResult {
  checked: boolean;
  raised: boolean;
  storeFloor: string;
  previousFloor: string;
  closedVersion: string | null;
  reason: string;
  warning: string | null;
}

function b64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToBytes(pem: string): ArrayBuffer {
  const normalized = pem.replace(/\\n/g, "\n");
  const body = normalized.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

async function signAscJwt(keyId: string, issuerId: string, privateKeyPem: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(privateKeyPem),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: issuerId, iat: now, exp: now + 300, aud: "appstoreconnect-v1" }));
  const data = `${header}.${payload}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(data)),
  );
  return `${data}.${b64url(sig)}`;
}

export async function syncAppleStoreFloor(
  sbService: SupabaseClient,
  currentDbFloor: string,
  opts: { updatedBy?: string | null; timeoutMs?: number } = {},
): Promise<AppleStoreFloorCheckResult> {
  const floor = resolveStoreFloor(currentDbFloor);
  const keyId = Deno.env.get("APPSTORE_KEY_ID")?.trim();
  const issuerId = Deno.env.get("APPSTORE_ISSUER_ID")?.trim();
  const privateKey = Deno.env.get("APPSTORE_PRIVATE_KEY")?.trim();
  const bundleId = (Deno.env.get("APPLE_BUNDLE_ID") || "br.com.app-axia").trim();
  const timeoutMs = opts.timeoutMs ?? 4500;

  if (!keyId || !issuerId || !privateKey) {
    return {
      checked: false,
      raised: false,
      storeFloor: floor,
      previousFloor: floor,
      closedVersion: null,
      reason: "asc_credentials_not_configured",
      warning:
        "Chave da App Store Connect não configurada no servidor; usando o piso salvo no banco (a esteira no GitHub também confere antes de montar).",
    };
  }

  try {
    const jwt = await signAscJwt(keyId, issuerId, privateKey);
    const headers = { Authorization: `Bearer ${jwt}` };

    const appRes = await fetch(
      `https://api.appstoreconnect.apple.com/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`,
      { headers, signal: AbortSignal.timeout(timeoutMs) },
    );
    if (!appRes.ok) {
      await appRes.body?.cancel().catch(() => {});
      return {
        checked: false,
        raised: false,
        storeFloor: floor,
        previousFloor: floor,
        closedVersion: null,
        reason: `asc_apps_http_${appRes.status}`,
        warning: "Não foi possível consultar a App Store Connect agora; mantendo o piso salvo no banco.",
      };
    }
    const apps = await appRes.json();
    const appId = apps?.data?.[0]?.id as string | undefined;
    if (!appId) {
      return {
        checked: false,
        raised: false,
        storeFloor: floor,
        previousFloor: floor,
        closedVersion: null,
        reason: "asc_app_not_found",
        warning: "App não encontrado na App Store Connect; mantendo o piso salvo no banco.",
      };
    }

    const allVersions: unknown[] = [];
    let nextUrl: string | null =
      `${ASC_API_ORIGIN}v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=50`;
    let pageCount = 0;
    while (nextUrl && pageCount < MAX_ASC_PAGES) {
      pageCount++;
      const verRes: Response = await fetch(nextUrl, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!verRes.ok) {
        await verRes.body?.cancel().catch(() => {});
        return {
          checked: false,
          raised: false,
          storeFloor: floor,
          previousFloor: floor,
          closedVersion: null,
          reason: `asc_versions_http_${verRes.status}`,
          warning: "Não foi possível ler as versões na App Store Connect agora; mantendo o piso salvo no banco.",
        };
      }
      const vers = (await verRes.json()) as { data?: unknown[]; links?: { next?: string } };
      if (Array.isArray(vers?.data)) {
        allVersions.push(...vers.data);
      }
      const candidateNext: string | null = typeof vers?.links?.next === "string" ? vers.links.next : null;
      nextUrl = candidateNext && candidateNext.startsWith(ASC_API_ORIGIN) ? candidateNext : null;
    }
    // Trem real da montagem anexada (o nome da versão na loja pode diferir do número fechado — recusa 90062 de 07/12/2026).
    for (const v of allVersions as Array<{ id?: string; buildTrainVersion?: string }>) {
      if (!v?.id) continue;
      const bRes: Response = await fetch(
        `${ASC_API_ORIGIN}v1/builds?filter[appStoreVersion]=${encodeURIComponent(v.id)}&include=preReleaseVersion&limit=1`,
        { headers, signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!bRes.ok) {
        await bRes.body?.cancel().catch(() => {});
        return {
          checked: false,
          raised: false,
          storeFloor: floor,
          previousFloor: floor,
          closedVersion: null,
          reason: `asc_version_build_http_${bRes.status}`,
          warning: "Não foi possível ler as montagens na App Store Connect agora; mantendo o piso salvo no banco.",
        };
      }
      const bJson = (await bRes.json()) as { included?: Array<{ type?: string; attributes?: { version?: string } }> };
      const train = (bJson?.included ?? []).find((i) => i?.type === "preReleaseVersions")?.attributes?.version;
      if (train) v.buildTrainVersion = train;
    }
    const { closedVersion, nextFloor } = computeAppleClosedFloor(allVersions);

    if (nextFloor && cmpVersion(nextFloor, floor) > 0) {
      const raisedFloor = maxVersion(floor, nextFloor);
      await sbService.from("app_settings").upsert(
        {
          key: STORE_FLOOR_SETTING_KEY.ios,
          value: raisedFloor,
          description:
            "Menor versão x.y.z aceita para novas montagens do iPhone/iPad. Sobe automaticamente quando a Apple fecha uma versão (90186/90062 ou conferência na App Store Connect).",
          updated_at: new Date().toISOString(),
          ...(opts.updatedBy ? { updated_by: opts.updatedBy } : {}),
        },
        { onConflict: "key" },
      );
      return {
        checked: true,
        raised: true,
        storeFloor: raisedFloor,
        previousFloor: floor,
        closedVersion,
        reason: "raised_from_apple",
        warning: null,
      };
    }

    return {
      checked: true,
      raised: false,
      storeFloor: floor,
      previousFloor: floor,
      closedVersion,
      reason: "ok",
      warning: null,
    };
  } catch (err) {
    console.warn("[appleStoreFloorCheck] falha ao consultar App Store Connect:", (err as Error)?.message);
    return {
      checked: false,
      raised: false,
      storeFloor: floor,
      previousFloor: floor,
      closedVersion: null,
      reason: "asc_unreachable",
      warning: "Não foi possível consultar a App Store Connect agora; mantendo o piso salvo no banco.",
    };
  }
}