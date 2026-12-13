export interface ClientSessionScope {
  sessionGeneration: number;
  principalUid: string;
  householdId: string;
  memberId: string;
  accessMode?: 'member' | 'administrator-readonly';
}

let activeScope: ClientSessionScope | undefined;
let writesBlocked = false;

export function setClientSessionScope(scope: ClientSessionScope): void {
  activeScope = Object.freeze({ ...scope });
  writesBlocked = false;
}

export function clearClientSessionScope(): void {
  activeScope = undefined;
  writesBlocked = false;
}

/** 권한 재확인·초기화 동안 기존 화면의 읽기 세션은 유지합니다. */
export function setClientSessionWriteBlocked(scope: ClientSessionScope, blocked: boolean): void {
  if (scope === activeScope) writesBlocked = blocked;
}

export function isClientSessionWriteBlocked(scope: ClientSessionScope | undefined): boolean {
  return scope === activeScope && writesBlocked;
}

export function getClientSessionScope(): ClientSessionScope | undefined {
  return activeScope;
}

export function requireClientSessionScope(): ClientSessionScope {
  if (!activeScope) {
    throw new Error('인증된 가구 세션이 필요합니다.');
  }
  return activeScope;
}
