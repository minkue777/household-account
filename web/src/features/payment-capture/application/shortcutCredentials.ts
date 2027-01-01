import { getHouseholdCommandClient } from '@/composition/webCommandRuntime';
import { getHouseholdQueryClient } from '@/composition/webQueryRuntime';
import sharedShortcut from './sharedShortcut.json';

// 공용 단축어가 고정된 리전과 함수 이름으로 주소를 조립한다. 임의 URL은 넘기지 않는다.
export function isShortcutProject(projectId: string): boolean {
  return /^(?!demo-)[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId);
}

// 자동 연결용 공유본은 해당 프로젝트의 서버 주소를 고정한 뒤 별도로 배포합니다.
export function shortcutAutoInstallUrl(projectId: string): string | null {
  const url = process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL?.trim();
  if (!isShortcutProject(projectId) || !url || url.toLowerCase() === sharedShortcut.installUrl ||
      !/^https:\/\/www\.icloud\.com\/shortcuts\/[a-fA-F0-9]{32}$/.test(url)) return null;
  return url;
}

export function shortcutRunUrl(code: string): string | null {
  if (!/^hca-link\.v1\.[A-Za-z0-9_-]{43}$/.test(code)) return null;
  // Mac에서 공유한 iCloud 단축어 이름은 한글 자모가 분리된 형태로 저장됩니다.
  const name = sharedShortcut.name.normalize('NFD');
  return `shortcuts://run-shortcut?name=${encodeURIComponent(name)}&input=text&text=${encodeURIComponent(code)}`;
}

export function shortcutConnectionValue(rawCredential: string, projectId: string): string | null {
  if (!isShortcutProject(projectId) ||
      !/^hca-shortcut\.v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/.test(rawCredential)) {
    return null;
  }
  return `${projectId}|${rawCredential}`;
}

export const shortcutCredentials = {
  prepareConnection(active: { credentialId: string; credentialVersion: number } | null) {
    return getHouseholdCommandClient().execute('shortcut.prepare-connection.v1', active
      ? { currentCredentialId: active.credentialId, expectedVersion: active.credentialVersion }
      : {});
  },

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
