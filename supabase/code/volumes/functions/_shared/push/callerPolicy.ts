export type PushCallerType = 'sys_admin' | 'service_role' | 'self_user'

export interface PushCallerPolicy {
  callerType: PushCallerType
  capBypassed: boolean
}

/**
 * A isenção é derivada exclusivamente da identidade validada no backend.
 * O booleano recebido do cliente é deliberadamente ignorado.
 */
export function pushCallerPolicy(callerType: PushCallerType): PushCallerPolicy {
  return {
    callerType,
    capBypassed: callerType === 'sys_admin',
  }
}

export function canSelfSendPush(
  callerId: string,
  targetUserId: string,
  category: string,
): boolean {
  return callerId === targetUserId && category === 'system'
}