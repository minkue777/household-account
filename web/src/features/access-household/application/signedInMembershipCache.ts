import { decodeSignedInUserResolution, type MembershipFoundResolution } from './signedInUserResolution';

export const SIGNED_IN_MEMBERSHIP_STORAGE_KEY = 'household-account.signed-in-membership.v1';
const STORAGE_KEY = SIGNED_IN_MEMBERSHIP_STORAGE_KEY;
const CHANGED_EVENT = 'household-account:membership-cache-changed';

let storageInvalidated = false;

interface StoredMembership {
  version: 1 | 2 | 3 | 4 | 5;
  principalUid: string;
  resolution: MembershipFoundResolution;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decode(value: unknown): StoredMembership | undefined {
  if (
    !isRecord(value)
    || (
      value.version !== 1
      && value.version !== 2
      && value.version !== 3
      && value.version !== 4
      && value.version !== 5
    )
    || typeof value.principalUid !== 'string'
  ) {
    return undefined;
  }
  const resolution = decodeSignedInUserResolution(value.resolution);
  if (resolution?.kind !== 'membership-found') return;
  return { version: value.version, principalUid: value.principalUid, resolution };
}

function readStoredMembership(): StoredMembership | undefined {
  if (typeof window === 'undefined' || storageInvalidated) return undefined;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? decode(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Firebase Auth가 복원한 동일 principal의 마지막 검증 Membership을 읽습니다.
 * 이 값은 반복 인증 왕복을 줄이는 연결 hint일 뿐 화면 데이터가 아니며,
 * Firestore rules와 Functions가 모든 실제 read/write 권한을 다시 검증합니다.
 */
export function readSignedInMembershipCache(
  principalUid: string
): MembershipFoundResolution | undefined {
  if (typeof window === 'undefined' || principalUid.trim() === '') return undefined;
  const stored = readStoredMembership();
  return stored?.principalUid === principalUid ? stored.resolution : undefined;
}

/** 인증과 병행해 새 키를 준비할지 판단하는 용도입니다. 이 값으로 로그인하거나 조회하지 않습니다. */
export function readStartupDeviceHint() {
  const stored = readStoredMembership();
  if (!stored?.resolution.household?.devicePilot) return;
  const { householdId, memberId } = stored.resolution.membership;
  return { principalUid: stored.principalUid, householdId, memberId };
}

export function subscribeSignedInMembershipCache(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) onChange();
  };
  window.addEventListener(CHANGED_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGED_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** 금융 화면 데이터 없이 인증된 Membership scope와 가구 표시 설정만 보존합니다. */
export function writeSignedInMembershipCache(
  principalUid: string,
  resolution: MembershipFoundResolution
): void {
  if (typeof window === 'undefined' || principalUid.trim() === '') return;
  const stored: StoredMembership = {
    version: 5,
    principalUid,
    resolution,
  };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    storageInvalidated = false;
  } catch {
    clearSignedInMembershipCache();
    return;
  }
  window.dispatchEvent(new Event(CHANGED_EVENT));
}

export function clearSignedInMembershipCache(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    storageInvalidated = false;
  } catch {
    storageInvalidated = true;
  }
  window.dispatchEvent(new Event(CHANGED_EVENT));
}
