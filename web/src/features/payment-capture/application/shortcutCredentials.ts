import { getHouseholdCommandClient } from '@/composition/webCommandRuntime';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';

export function shortcutAuthorizationValue(rawCredential: string): string {
  return `Bearer ${rawCredential}`;
}

// 공용 단축어가 고정된 리전과 함수 이름으로 주소를 조립한다. 임의 URL은 넘기지 않는다.
export function isShortcutProject(projectId: string): boolean {
  return /^(?!demo-)[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId);
}

export function shortcutConnectionValue(rawCredential: string, projectId: string): string | null {
  if (!isShortcutProject(projectId) ||
      !/^hca-shortcut\.v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/.test(rawCredential)) {
    return null;
  }
  return `${projectId}|${rawCredential}`;
}

export const shortcutCredentials = {
  status() {
    return getHouseholdQueryClient().execute('shortcut.get-credential-status.v1', {});
  },

  issue() {
    return getHouseholdCommandClient().execute('shortcut.issue-credential.v1', {});
  },

  reissue(currentCredentialId: string, expectedVersion: number) {
    return getHouseholdCommandClient().execute('shortcut.reissue-credential.v1', {
      currentCredentialId,
      expectedVersion,
    });
  },

  revoke(credentialId: string, expectedVersion: number) {
    return getHouseholdCommandClient().execute('shortcut.revoke-credential.v1', {
      credentialId,
      expectedVersion,
    });
  },
};
