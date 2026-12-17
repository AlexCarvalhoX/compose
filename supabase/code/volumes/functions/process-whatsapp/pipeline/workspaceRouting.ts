/**
 * Move I.16 (Etapa B): workspace_id vira org REAL de gravação.
 *
 * Regra-mãe: o destino sem sinal é o espaço PESSOAL — nunca a empresa por
 * dedução ou por "org ativa da conversa". O envelope (index.ts) já ordena
 * os espaços pessoal-primeiro, então o pessoal é o primeiro com
 * type !== 'company'.
 *
 * Módulo puro (sem imports pesados) para ser testável em isolado e
 * importável pelo committer e por guards estruturais.
 */

export interface WorkspaceRef {
  id: string
  orgId: string
  name: string
  type: string
  /** Único espaço com acesso pago ativo quando o outro é Gratuito: vira o padrão. */
  isDefault?: boolean
}

/**
 * Espaço padrão (sem sinal na fala): o marcado `isDefault` (o único pago
 * quando o outro é Gratuito); senão o PESSOAL. Fonte única da regra.
 */
export function defaultWorkspace<T extends { type: string; isDefault?: boolean }>(workspaces: T[] | undefined): T | undefined {
  if (!workspaces?.length) return undefined
  return workspaces.find((w) => w.isDefault) ?? workspaces.find((w) => w.type.toLowerCase() !== 'company')
}

/**
 * Resolve a org de destino de um item do turno.
 * - Sem workspaces (espaço único): sempre a org da conversa.
 * - workspace_id citado e conhecido: a org daquele espaço.
 * - workspace_id desconhecido: NÃO vira recusa — cai pro padrão e retorna
 *   unknown=true (o caller loga [workspace_id_unknown] como sonda).
 * - Sem workspace_id: o espaço pessoal; se não houver pessoal (borda: usuário
 *   só tem empresas), cai na org da conversa.
 */
export function resolveWorkspaceOrgId(
  workspaces: WorkspaceRef[] | undefined,
  workspaceId: string | undefined | null,
  fallbackOrgId: string,
): { orgId: string; unknown: boolean } {
  if (!workspaces || workspaces.length < 2) return { orgId: fallbackOrgId, unknown: false }
  if (workspaceId) {
    const hit = workspaces.find((w) => w.id === workspaceId)
    if (hit) return { orgId: hit.orgId, unknown: false }
    return { orgId: defaultWorkspace(workspaces)?.orgId ?? fallbackOrgId, unknown: true }
  }
  return { orgId: defaultWorkspace(workspaces)?.orgId ?? fallbackOrgId, unknown: false }
}

/** Tipo do espaço dono da org (para o rótulo do recibo: "na empresa"). */
export function workspaceTypeOf(workspaces: WorkspaceRef[] | undefined, orgId: string): string {
  return workspaces?.find((w) => w.orgId === orgId)?.type ?? 'personal'
}

/** Nome do espaço dono da org (para a nota de movimentação). */
export function workspaceNameOf(workspaces: WorkspaceRef[] | undefined, orgId: string): string | null {
  return workspaces?.find((w) => w.orgId === orgId)?.name ?? null
}
