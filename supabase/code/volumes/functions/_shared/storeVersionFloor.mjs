// Fonte única do piso de versão das lojas (Regra 42 / Regra 48).
// Usado pelas edge functions (Deno), scripts das esteiras (Node) e testes (Vitest).
// O valor real por loja mora em app_settings (`store_floor_ios` / `store_floor_android`);
// DEFAULT_STORE_FLOOR é apenas o piso mínimo conhecido caso o banco não informe nada maior.

export const DEFAULT_STORE_FLOOR = '1.0.2';

export const STORE_FLOOR_SETTING_KEY = {
  ios: 'store_floor_ios',
  android: 'store_floor_android',
};

// Regra 42: únicos estados na App Store Connect em que a versão AINDA aceita novas builds.
// Qualquer outro estado — inclusive ausente ou desconhecido — conta como fechado (opção segura contra 90186/90062).
export const APPLE_OPEN_VERSION_STATES = new Set([
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'REJECTED',
  'METADATA_REJECTED',
]);

const VERSION_3_RE = /^(\d+)\.(\d+)\.(\d+)(?:\.\d+)?$/;

export function parseVersion3(value) {
  const m = String(value ?? '').trim().match(VERSION_3_RE);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
}

export function shortVersion(value) {
  const p = parseVersion3(value);
  return p ? `${p[0]}.${p[1]}.${p[2]}` : null;
}

export function cmpVersion(a, b) {
  const pa = parseVersion3(a) ?? String(a ?? '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = parseVersion3(b) ?? String(b ?? '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

export function maxVersion(a, b) {
  const sa = shortVersion(a);
  const sb = shortVersion(b);
  if (!sa) return sb ?? DEFAULT_STORE_FLOOR;
  if (!sb) return sa;
  return cmpVersion(sa, sb) >= 0 ? sa : sb;
}

export function nextPatchVersion(value) {
  const p = parseVersion3(value);
  if (!p) return DEFAULT_STORE_FLOOR;
  return `${p[0]}.${p[1]}.${p[2] + 1}`;
}

// Retorna a próxima versão x.y.z após uma versão fechada pela loja, ou null se inválida.
export function nextFloorAfterClosed(version) {
  const s = shortVersion(version);
  if (!s) return null;
  return nextPatchVersion(s);
}

// A partir da lista de appStoreVersions da App Store Connect, encontra a maior versão
// cujo estado já fechou a trilha (fora de APPLE_OPEN_VERSION_STATES).
// Lê appVersionState e appStoreState; estado ausente ou desconhecido conta como fechado.
export function computeAppleClosedFloor(versions) {
  if (!Array.isArray(versions) || versions.length === 0) {
    return { closedVersion: null, nextFloor: null };
  }
  let highestClosed = null;
  for (const item of versions) {
    const attrs = item?.attributes ?? item ?? {};
    // O número que a Apple fecha é o da montagem anexada (trem do CFBundleShortVersionString),
    // não o nome da versão na loja: em 07/12/2026 a versão "1.0.1.69" aprovada levava a montagem 1.0.5 (73)
    // e a trava deixou passar 1.0.5 → recusa 90062. `buildTrainVersion` vem da montagem anexada.
    const nameStr = shortVersion(attrs.versionString ?? attrs.version ?? '');
    const trainStr = shortVersion(item?.buildTrainVersion ?? attrs.buildTrainVersion ?? '');
    const versionStr = nameStr && trainStr ? (cmpVersion(trainStr, nameStr) > 0 ? trainStr : nameStr) : (trainStr || nameStr);
    if (!versionStr) continue;
    const primaryState = String(attrs.appVersionState ?? '').trim().toUpperCase();
    const legacyState = String(attrs.appStoreState ?? '').trim().toUpperCase();
    const states = [primaryState, legacyState].filter(Boolean);
    const isOpen = states.length > 0 && states.every((st) => APPLE_OPEN_VERSION_STATES.has(st));
    if (isOpen) continue;
    if (!highestClosed || cmpVersion(versionStr, highestClosed) > 0) {
      highestClosed = versionStr;
    }
  }
  if (!highestClosed) return { closedVersion: null, nextFloor: null };
  return {
    closedVersion: highestClosed,
    nextFloor: nextFloorAfterClosed(highestClosed),
  };
}

// Espelho Android (Regra 42): a partir das tracks da Google Play Developer API,
// encontra a maior versão comercial já enviada (fora de rascunho) e os versionCodes em uso.
// Estado ausente ou desconhecido conta como fechado (opção segura).
export const PLAY_OPEN_RELEASE_STATES = new Set(['DRAFT']);

export function computePlayClosedFloor(tracks) {
  const usedVersionCodes = new Set();
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return { closedVersion: null, nextFloor: null, usedVersionCodes: [] };
  }
  let highestClosed = null;
  for (const track of tracks) {
    const releases = Array.isArray(track?.releases) ? track.releases : [];
    for (const rel of releases) {
      const status = String(rel?.status ?? '').trim().toUpperCase();
      const codes = Array.isArray(rel?.versionCodes) ? rel.versionCodes : [];
      for (const vc of codes) {
        const parsed = String(vc ?? '').trim();
        if (/^\d+$/.test(parsed)) usedVersionCodes.add(parsed);
      }
      if (status && PLAY_OPEN_RELEASE_STATES.has(status)) continue;
      if (codes.length === 0 && !rel?.name) continue;
      const nameStr = String(rel?.name ?? '');
      const match = nameStr.match(/(\d+\.\d+\.\d+)(?:\.\d+)?/);
      const versionStr = match ? shortVersion(match[1]) : null;
      if (!versionStr) continue;
      if (!highestClosed || cmpVersion(versionStr, highestClosed) > 0) {
        highestClosed = versionStr;
      }
    }
  }
  return {
    closedVersion: highestClosed,
    nextFloor: highestClosed ? nextFloorAfterClosed(highestClosed) : null,
    usedVersionCodes: [...usedVersionCodes],
  };
}

// Detecta nos logs de upload quando a loja recusou por versão já fechada/usada:
// - Apple (iOS): erros 90186 ("train version 'x.y.z' is closed") ou 90062 ("previously approved version [x.y.z]").
// - Google Play (Android): erro de versão/código já utilizado na Play Console.
export function detectClosedStoreVersionError(logText, platform = 'ios', fallbackVersion = '') {
  const text = String(logText ?? '');
  const fallbackShort = shortVersion(fallbackVersion);

  if (platform === 'ios') {
    const has90186 = /\b90186\b|train version ['"\[]?\d+\.\d+\.\d+['"\]]? is closed/i.test(text);
    const has90062 = /\b90062\b|CFBundleShortVersionString[\s\S]{0,120}higher version/i.test(text);
    if (!has90186 && !has90062) {
      return { closed: false, platform: 'ios', code: null, closedVersion: null, nextFloor: null };
    }
    const candidates = [];
    const patterns = [
      /train version ['"\[]?(\d+\.\d+\.\d+(?:\.\d+)?)['"\]]?/gi,
      /CFBundleShortVersionString\s*\[(\d+\.\d+\.\d+(?:\.\d+)?)\]/gi,
      /previously approved version\s*\[(\d+\.\d+\.\d+(?:\.\d+)?)\]/gi,
    ];
    for (const rx of patterns) {
      let m;
      while ((m = rx.exec(text)) !== null) {
        const s = shortVersion(m[1]);
        if (s) candidates.push(s);
      }
    }
    if (fallbackShort) candidates.push(fallbackShort);
    if (candidates.length === 0) {
      return { closed: false, platform: 'ios', code: null, closedVersion: null, nextFloor: null };
    }
    let closedVersion = candidates[0];
    for (const c of candidates.slice(1)) {
      if (cmpVersion(c, closedVersion) > 0) closedVersion = c;
    }
    return {
      closed: true,
      platform: 'ios',
      code: has90062 ? '90062' : '90186',
      closedVersion,
      nextFloor: nextFloorAfterClosed(closedVersion),
    };
  }

  // Espelho Android (Google Play): versão ou versionCode já utilizado.
  const hasPlayClosed =
    /version\s*code\s+\d+\s+has\s+already\s+been\s+used/i.test(text) ||
    /already\s+been\s+used/i.test(text) ||
    /versionCode\s+\d+\s+already\s+exists/i.test(text) ||
    /version_name_abaixo_do_piso/i.test(text);
  if (!hasPlayClosed) {
    return { closed: false, platform: 'android', code: null, closedVersion: null, nextFloor: null };
  }
  const versionMatch = text.match(/versionName['":\s]+(\d+\.\d+\.\d+(?:\.\d+)?)/i);
  const closedVersion = shortVersion(versionMatch?.[1]) ?? fallbackShort;
  if (!closedVersion) {
    return { closed: false, platform: 'android', code: null, closedVersion: null, nextFloor: null };
  }
  return {
    closed: true,
    platform: 'android',
    code: 'play_version_used',
    closedVersion,
    nextFloor: nextFloorAfterClosed(closedVersion),
  };
}

export function extractFloorSettingValue(raw) {
  if (typeof raw === 'string') return shortVersion(raw);
  if (raw && typeof raw === 'object') {
    const candidate = raw.min_version ?? raw.version ?? raw.floor;
    if (typeof candidate === 'string') return shortVersion(candidate);
  }
  return null;
}

export function resolveStoreFloor(dbOrEnvValue, fallback = DEFAULT_STORE_FLOOR) {
  const base = shortVersion(fallback) ?? DEFAULT_STORE_FLOOR;
  const candidate = extractFloorSettingValue(dbOrEnvValue);
  if (!candidate) return base;
  return maxVersion(candidate, base);
}

export function isBelowStoreFloor(version, floor = DEFAULT_STORE_FLOOR) {
  const effectiveFloor = resolveStoreFloor(floor);
  return cmpVersion(version, effectiveFloor) < 0;
}