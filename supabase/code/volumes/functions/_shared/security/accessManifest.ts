/**
 * ESPELHO DO MANIFESTO DE PERMISSÕES (lado servidor)
 * ==================================================
 *
 * Cópia enxuta de `src/lib/security/accessManifest.ts` — só os nomes, sem os
 * campos de documentação. Edge function não importa de `src/`, por isso o
 * espelho existe. O mesmo padrão de `pricing.ts` ↔ `_shared/pricing.ts`.
 *
 * A paridade é obrigatória e travada por
 * `src/test/security/accessManifestParity.test.ts`. Mexeu num lado, mexa no
 * outro no MESMO PR — a fonte da decisão continua sendo o arquivo em `src/`.
 */

/** Tabelas em que o visitante pode INSERIR (e nada mais). */
export const ANON_INSERT_TABLE_NAMES: string[] = [
  'error_logs',
  'boot_error_logs',
  'diagnostic_responses',
  'enterprise_leads',
  'feedback_reports',
  'funnel_events',
];

/** Tabelas que o visitante pode LER. */
export const ANON_SELECT_TABLE_NAMES: string[] = [
  'blog_posts',
  'plan_limits',
  'plan_price_snapshots',
];

/** Auxiliares avaliados dentro das policies de RLS — revogar derruba o RLS. */
export const RLS_HELPER_FUNCTION_NAMES: string[] = [
  'has_role',
  'is_sys_admin',
  'is_org_member',
  'is_org_owner_of',
  'can_delete_org_entry',
  'is_same_org',
  'is_valid_consultor',
  'get_user_org_id',
  'get_org_from_storage_path',
  'assert_caller_org',
  'normalize_phone_br',
  'normalize_phone_intl',
  'normalize_to_slug',
  'normalize_categoria_slug',
  'has_active_membership',
];

/** Funções chamáveis sem sessão porque o fluxo acontece antes de existir sessão. */
export const ANON_FUNCTION_ONLY_NAMES: string[] = [
  'get_invite_by_code',
  'get_invite_org_type',
  'invite_event_is_valid',
  'mark_invite_opened',
  'is_phone_available',
  'get_android_update_policy',
  'get_ios_update_policy',
  'register_anon_device_token',
  'get_default_consultor',
  'log_push_register_event',
  'get_referral_invite',
  'get_partner_report',
  'report_login_unconfirmed',
  'signup_email_status',
];

/** Rede de segurança: prefixos de função de extensão, caso alguma seja
 *  reinstalada no schema público (hoje moram em `extensions`). */
export const EXTENSION_FUNCTION_PREFIXES: string[] = [
  'vector', 'halfvec', 'sparsevec', 'hnsw', 'ivfflat', 'gtrgm', 'gin_',
  'l1_', 'l2_', 'inner_product', 'cosine_distance', 'hamming_distance',
  'jaccard_distance', 'binary_quantize', 'array_to_', 'subvector',
  'similarity', 'word_similarity', 'strict_word_similarity',
  'show_trgm', 'show_limit', 'set_limit', 'unaccent',
];

export function isExtensionFunction(name: string): boolean {
  return EXTENSION_FUNCTION_PREFIXES.some((p) => name.startsWith(p));
}

export const ANON_INSERT_TABLES_SET = new Set(ANON_INSERT_TABLE_NAMES);
export const ANON_SELECT_TABLES_SET = new Set(ANON_SELECT_TABLE_NAMES);
export const ANON_FUNCTION_NAMES_SET = new Set([
  ...RLS_HELPER_FUNCTION_NAMES,
  ...ANON_FUNCTION_ONLY_NAMES,
]);

export interface AccessSnapshot {
  tables: { name: string; sel: boolean; ins: boolean; upd: boolean; del: boolean }[];
  functions: { name: string; anon: boolean }[];
  views: { name: string; invoker: boolean }[];
}

export interface AccessAuditResult {
  ok: boolean;
  problems: string[];
  notes: string[];
  counts: { tables: number; functions: number; views: number };
}

/**
 * Compara um retrato do banco com o manifesto. Função pura: a mesma
 * comparação de `scripts/security/audit-access.ts`, sem tocar em rede.
 */
export function auditAccess(snapshot: AccessSnapshot): AccessAuditResult {
  const problems: string[] = [];
  const notes: string[] = [];

  for (const t of snapshot.tables) {
    if (t.upd) problems.push(`tabela ${t.name}: visitante pode ALTERAR`);
    if (t.del) problems.push(`tabela ${t.name}: visitante pode APAGAR`);
    if (t.ins && !ANON_INSERT_TABLES_SET.has(t.name)) {
      problems.push(`tabela ${t.name}: visitante pode INSERIR sem estar no manifesto`);
    }
    if (t.sel && !ANON_SELECT_TABLES_SET.has(t.name)) {
      problems.push(`tabela ${t.name}: visitante pode LER sem estar no manifesto`);
    }
    if (!t.ins && ANON_INSERT_TABLES_SET.has(t.name)) {
      problems.push(`tabela ${t.name}: manifesto promete envio anônimo, banco nega (fluxo público quebrado)`);
    }
    if (!t.sel && ANON_SELECT_TABLES_SET.has(t.name)) {
      problems.push(`tabela ${t.name}: manifesto promete leitura anônima, banco nega (fluxo público quebrado)`);
    }
  }

  const anonOpen = new Set(snapshot.functions.filter((f) => f.anon).map((f) => f.name));
  for (const name of anonOpen) {
    if (isExtensionFunction(name)) continue;
    if (!ANON_FUNCTION_NAMES_SET.has(name)) {
      problems.push(`função ${name}: chamável sem login e não está no manifesto`);
    }
  }
  for (const name of ANON_FUNCTION_NAMES_SET) {
    if (!anonOpen.has(name)) {
      notes.push(`função ${name}: declarada pública no manifesto mas fechada no banco (verifique se o fluxo ainda existe)`);
    }
  }

  for (const v of snapshot.views) {
    if (!v.invoker) {
      problems.push(`view ${v.name}: roda com o poder do dono (falta security_invoker)`);
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    notes,
    counts: {
      tables: snapshot.tables.length,
      functions: snapshot.functions.length,
      views: snapshot.views.length,
    },
  };
}
