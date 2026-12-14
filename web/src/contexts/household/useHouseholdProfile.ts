import { useCallback, useRef, useState, type RefObject } from 'react';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import {
  householdToResolutionView,
  mergeHouseholdMembers,
  sameHousehold,
} from '@/features/access-household/application/householdReadModel';
import {
  readSignedInMembershipCache,
  writeSignedInMembershipCache,
} from '@/features/access-household/application/signedInMembershipCache';
import type { Household, HouseholdMember } from '@/types/household';

// 조회 결과와 이름 변경 응답은 렌더보다 먼저 도착할 수 있어 최신 값도 함께 보관합니다.
export function useHouseholdProfile(activeUserRef: RefObject<{ uid: string } | null>) {
  const [household, setHousehold] = useState<Household | null>(null);
  const [householdKey, setHouseholdKey] = useState<string | null>(null);
  const [currentMember, setCurrentMember] = useState<HouseholdMember | null>(null);
  const householdRef = useRef<Household | null>(null);
  const currentMemberRef = useRef<HouseholdMember | null>(null);

  const replaceProfile = useCallback((value: Household | null, key: string | null) => {
    householdRef.current = value;
    currentMemberRef.current = null;
    setHousehold(value);
    setHouseholdKey(key);
    setCurrentMember(null);
  }, []);

  const updateProfile = useCallback((
    loadedHousehold: Household,
    resolvedSelf: HouseholdMember,
    householdId: string
  ) => {
    const { self, nextHousehold } = mergeHouseholdMembers(
      loadedHousehold, resolvedSelf, householdRef.current, currentMemberRef.current
    );
    const householdChanged = !sameHousehold(householdRef.current, nextHousehold);
    if (householdChanged) {
      householdRef.current = nextHousehold;
      setHousehold(nextHousehold);
    }
    setHouseholdKey(householdId);
    currentMemberRef.current = self;
    setCurrentMember((current) =>
      current?.id === self.id
      && current.name === self.name
      && current.aggregateVersion === self.aggregateVersion
        ? current
        : self
    );
    return { self, nextHousehold, householdChanged };
  }, []);

  const renameMember = useCallback(async (memberId: string, name: string) => {
    const trimmedName = name.trim();
    if (!household || !currentMember || memberId !== currentMember.id) {
      throw new Error('본인의 이름만 변경할 수 있습니다.');
    }
    if (!trimmedName) throw new Error('이름을 입력해 주세요.');
    if (trimmedName === currentMember.name) return;

    const scope = getClientSessionScope();
    const { renameHouseholdMember } = await import('@/lib/householdService');
    if (!scope || getClientSessionScope() !== scope) return;
    await renameHouseholdMember(
      household.id,
      trimmedName,
      currentMember.aggregateVersion
    );
    // 이 작업을 시작한 세션만 갱신합니다. 응답 대기 중 받은 가구 metadata와
    // 다른 멤버의 변경을 예전 render의 household로 되돌리지 않습니다.
    if (getClientSessionScope() !== scope) return;
    const latestHousehold = householdRef.current;
    const latestMember = currentMemberRef.current;
    if (latestHousehold?.id !== household.id || latestMember?.id !== currentMember.id) return;
    const updated = latestMember.aggregateVersion > currentMember.aggregateVersion + 1 ? latestMember : {
      ...currentMember,
      name: trimmedName,
      aggregateVersion: currentMember.aggregateVersion + 1,
    };
    currentMemberRef.current = updated;
    setCurrentMember(updated);
    const updatedHousehold = {
      ...latestHousehold,
      members: latestHousehold.members.map((member) => member.id === updated.id ? updated : member),
    };
    householdRef.current = updatedHousehold;
    setHousehold(updatedHousehold);

    const principalUid = activeUserRef.current?.uid;
    const cachedResolution = principalUid
      ? readSignedInMembershipCache(principalUid)
      : undefined;
    if (
      principalUid
      && cachedResolution?.kind === 'membership-found'
      && cachedResolution.membership.householdId === household.id
      && cachedResolution.membership.memberId === updated.id
    ) {
      writeSignedInMembershipCache(principalUid, {
        ...cachedResolution,
        membership: {
          ...cachedResolution.membership,
          displayName: updated.name,
          aggregateVersion: updated.aggregateVersion,
        },
        household: householdToResolutionView(updatedHousehold),
      });
    }
  }, [activeUserRef, currentMember, household]);

  return { household, householdKey, currentMember, householdRef, replaceProfile, updateProfile, renameMember };
}
