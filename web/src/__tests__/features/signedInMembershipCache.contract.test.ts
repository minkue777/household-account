import {
  clearSignedInMembershipCache,
  readSignedInMembershipCache,
  readStartupDeviceHint,
  subscribeSignedInMembershipCache,
  writeSignedInMembershipCache,
} from '@/features/access-household/application/signedInMembershipCache';
import { readStartupHouseholdName } from '@/features/access-household/application/startupHouseholdName';

const resolution = {
  kind: 'membership-found' as const,
  membership: {
    householdId: 'household-1',
    memberId: 'member-1',
    displayName: '가람',
    aggregateVersion: 3,
    status: 'active' as const,
    capabilities: ['household.read'],
  },
};

const resolutionWithHousehold: Parameters<typeof writeSignedInMembershipCache>[1] = {
  ...resolution,
  household: {
    id: 'household-1',
    name: '저장된 가계부',
    createdAt: '2026-07-20T00:00:00.000Z',
    defaultCategoryKey: '생활',
    categoryCatalogVersion: 5,
    homeSummaryConfigVersion: 7,
    selectedLocalCurrencyType: '서울페이',
    initializationStatus: 'completed',
    homeSummaryConfig: {
      leftCard: 'monthlyRemainingBudget',
      rightCard: 'monthlySpent',
    },
    members: [{ id: 'member-1', name: '가람', aggregateVersion: 3 }],
  },
};

describe('로그인 Membership cache 계약', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('보호 가구의 이전 미등록 표시와 새 적용 표시를 복원하되 키 정보는 넘기지 않는다', () => {
    for (const devicePilot of [true, { keyId: null }]) {
      const household = { ...resolutionWithHousehold.household!, protectedHome: true, devicePilot };
      window.localStorage.setItem('household-account.signed-in-membership.v1', JSON.stringify({
        version: 5, principalUid: 'uid-1', resolution: { ...resolution, household },
      }));
      expect(readSignedInMembershipCache('uid-1')?.household).toEqual({ ...household, devicePilot: true });
      expect(readStartupDeviceHint()).toEqual({ principalUid: 'uid-1', householdId: 'household-1', memberId: 'member-1' });
      expect(readSignedInMembershipCache('uid-2')).toBeUndefined();
    }
    writeSignedInMembershipCache('uid-1', {
      ...resolution, household: { ...resolutionWithHousehold.household!, protectedHome: false, devicePilot: true },
    });
    expect(readSignedInMembershipCache('uid-1')?.household?.devicePilot).toBeUndefined();
    expect(readStartupDeviceHint()).toBeUndefined();
  });

  it('저장과 삭제가 동시에 막혀도 폐기한 가구 힌트는 다음 복원에 재사용하지 않는다', () => {
    writeSignedInMembershipCache('uid-1', resolutionWithHousehold);
    const remove = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      clearSignedInMembershipCache();
      expect(readSignedInMembershipCache('uid-1')).toBeUndefined();
    } finally {
      remove.mockRestore();
      clearSignedInMembershipCache();
    }
    writeSignedInMembershipCache('uid-2', resolutionWithHousehold);
    expect(readSignedInMembershipCache('uid-2')).toEqual(resolutionWithHousehold);
  });

  it('구형 가구 metadata의 누락 version은 0으로 읽고 사용자 선택을 추정하지 않는다', () => {
    const { categoryCatalogVersion: _category, homeSummaryConfigVersion: _home, selectedLocalCurrencyType: _selection,
      ...legacyHousehold } = resolutionWithHousehold.household!;
    writeSignedInMembershipCache('uid-1', { ...resolution, household: legacyHousehold });
    expect(readSignedInMembershipCache('uid-1')?.household).toEqual({
      ...legacyHousehold, categoryCatalogVersion: 0, homeSummaryConfigVersion: 0,
    });
  });

  it('UID에 귀속된 Membership scope와 가구 표시 설정만 저장한다', () => {
    writeSignedInMembershipCache('uid-1', resolutionWithHousehold);

    expect(readSignedInMembershipCache('uid-1')).toEqual(resolutionWithHousehold);
    expect(readSignedInMembershipCache('uid-2')).toBeUndefined();
    expect(JSON.parse(
      window.localStorage.getItem('household-account.signed-in-membership.v1') ?? '{}'
    )).toEqual(expect.objectContaining({
      version: 5,
      principalUid: 'uid-1',
      resolution: resolutionWithHousehold,
    }));
  });

  it('기존 검증 시각과 화면 snapshot은 읽기 호환 후 다음 저장에서 제거한다', () => {
    window.localStorage.setItem(
      'household-account.signed-in-membership.v1',
      JSON.stringify({
        version: 3,
        principalUid: 'uid-1',
        resolution,
        verifiedAt: 9_000,
        household: {
          id: 'household-1',
          name: '이전 가계부',
          createdAt: '2026-07-20T00:00:00.000Z',
          members: [{ id: 'member-1', name: '가람', aggregateVersion: 3 }],
        },
      })
    );

    expect(readSignedInMembershipCache('uid-1')).toEqual(resolution);
    writeSignedInMembershipCache('uid-1', resolution);

    const stored = JSON.parse(
      window.localStorage.getItem('household-account.signed-in-membership.v1') ?? '{}'
    );
    expect(stored.version).toBe(5);
    expect(stored).not.toHaveProperty('verifiedAt');
    expect(stored).not.toHaveProperty('household');
  });

  it('로그아웃 시 Membership 연결 정보도 제거한다', () => {
    writeSignedInMembershipCache('uid-1', resolution);
    clearSignedInMembershipCache();
    expect(readSignedInMembershipCache('uid-1')).toBeUndefined();
  });

  it('표시용 이름만 읽으며 손상·가구 ID 불일치·구형 이름 누락은 빈 이름으로 처리한다', () => {
    expect(readStartupHouseholdName()).toBe('');
    writeSignedInMembershipCache('uid-1', resolutionWithHousehold);
    expect(readStartupHouseholdName()).toBe('저장된 가계부');
    expect(readSignedInMembershipCache('uid-2')).toBeUndefined();
    writeSignedInMembershipCache('uid-1', { ...resolutionWithHousehold, household: { ...resolutionWithHousehold.household!, id: 'other-household' } });
    expect(readStartupHouseholdName()).toBe('');
    writeSignedInMembershipCache('uid-1', resolution);
    expect(readStartupHouseholdName()).toBe('');
    window.localStorage.setItem('household-account.signed-in-membership.v1', '{broken');
    expect(readStartupHouseholdName()).toBe('');
    expect(readStartupDeviceHint()).toBeUndefined();
  });

  it('같은 문서와 다른 창의 저장·제거를 알리고 구독 해제 후에는 알리지 않는다', () => {
    const changed = jest.fn(() => readStartupHouseholdName());
    const unsubscribe = subscribeSignedInMembershipCache(changed);
    writeSignedInMembershipCache('uid-1', resolutionWithHousehold);
    expect(changed).toHaveLastReturnedWith('저장된 가계부');
    clearSignedInMembershipCache();
    expect(changed).toHaveLastReturnedWith('');
    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    expect(changed).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new StorageEvent('storage', { key: 'household-account.signed-in-membership.v1' }));
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(changed).toHaveBeenCalledTimes(4);
    unsubscribe();
    writeSignedInMembershipCache('uid-1', resolutionWithHousehold);
    expect(changed).toHaveBeenCalledTimes(4);
  });
});
