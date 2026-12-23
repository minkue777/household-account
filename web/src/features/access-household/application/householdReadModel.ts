import type { Household, HouseholdMember } from '@/types/household';
import type { SignedInUserResolution } from './signedInUserResolution';
import { resolveHomeSummaryConfig } from '@/features/home-preferences/application/homeSummaryConfig';

export function householdFromResolution(
  resolution: Extract<SignedInUserResolution, { kind: 'membership-found' }>
): Household | undefined {
  const value = resolution.household;
  if (!value) return;
  return {
    id: value.id,
    name: value.name,
    createdAt: new Date(value.createdAt),
    protectedHome: value.protectedHome,
    ...(value.devicePilot ? { devicePilot: value.devicePilot } : {}),
    ...(value.androidBalanceViewerId ? { androidBalanceViewerId: value.androidBalanceViewerId } : {}),
    categoryCatalogVersion: value.categoryCatalogVersion ?? 0,
    homeSummaryConfigVersion: value.homeSummaryConfigVersion ?? 0,
    initializationStatus: value.initializationStatus,
    ...(value.defaultCategoryKey === undefined
      ? {}
      : { defaultCategoryKey: value.defaultCategoryKey }),
    homeSummaryConfig: resolveHomeSummaryConfig(value.homeSummaryConfig),
    members: value.members.map((member) => ({ ...member })),
  };
}

export function householdToResolutionView(
  household: Household
): NonNullable<
  Extract<SignedInUserResolution, { kind: 'membership-found' }>['household']
> {
  return {
    id: household.id,
    name: household.name,
    createdAt: household.createdAt.toISOString(),
    protectedHome: household.protectedHome,
    ...(household.devicePilot ? { devicePilot: household.devicePilot } : {}),
    ...(household.androidBalanceViewerId ? { androidBalanceViewerId: household.androidBalanceViewerId } : {}),
    categoryCatalogVersion: household.categoryCatalogVersion ?? 0,
    homeSummaryConfigVersion: household.homeSummaryConfigVersion ?? 0,
    initializationStatus: household.initializationStatus,
    ...(household.defaultCategoryKey === undefined
      ? {}
      : { defaultCategoryKey: household.defaultCategoryKey }),
    ...(household.homeSummaryConfig === undefined
      ? {}
      : { homeSummaryConfig: household.homeSummaryConfig }),
    members: household.members.map((member) => ({ ...member })),
  };
}

export function sameHousehold(left: Household | null, right: Household): boolean {
  if (
    left === null
    || left.id !== right.id
    || left.protectedHome !== right.protectedHome
    || left.devicePilot !== right.devicePilot
    || left.androidBalanceViewerId !== right.androidBalanceViewerId
    || left.name !== right.name
    || left.createdAt.getTime() !== right.createdAt.getTime()
    || left.defaultCategoryKey !== right.defaultCategoryKey
    || (left.categoryCatalogVersion ?? 0) !== (right.categoryCatalogVersion ?? 0)
    || (left.homeSummaryConfigVersion ?? 0) !== (right.homeSummaryConfigVersion ?? 0)
    || left.initializationStatus !== right.initializationStatus
    || left.homeSummaryConfig?.leftCard !== right.homeSummaryConfig?.leftCard
    || left.homeSummaryConfig?.rightCard !== right.homeSummaryConfig?.rightCard
    || left.members.length !== right.members.length
  ) {
    return false;
  }

  return left.members.every((member, index) => {
    const nextMember = right.members[index];
    return member.id === nextMember.id
      && member.name === nextMember.name
      && member.aggregateVersion === nextMember.aggregateVersion;
  });
}

/** 늦게 도착한 가구 조회가 이름 변경 등 더 높은 버전의 가구원 정보를 덮지 않게 합니다. */
export function mergeHouseholdMembers(
  loadedHousehold: Household,
  resolvedSelf: HouseholdMember,
  previous: Household | null,
  previousSelf: HouseholdMember | null,
) {
  const readModelSelf = loadedHousehold.members.find(
    (member) => member.id === resolvedSelf.id
  );
  const currentSelf =
    previousSelf?.id === resolvedSelf.id
      ? previousSelf
      : undefined;
  const self = [resolvedSelf, readModelSelf, currentSelf]
    .filter((member): member is HouseholdMember => member !== undefined)
    .reduce((latest, member) =>
      member.aggregateVersion >= latest.aggregateVersion ? member : latest
    );
  const currentHousehold =
    previous?.id === loadedHousehold.id
      ? previous
      : null;
  const currentMembersById = new Map(
    currentHousehold?.members.map((member) => [member.id, member]) ?? []
  );
  const members = loadedHousehold.members.map((member) => {
    const current = currentMembersById.get(member.id);
    if (member.id === self.id) return self;
    return current && current.aggregateVersion > member.aggregateVersion
      ? current
      : member;
  });
  if (!members.some((member) => member.id === self.id)) {
    members.push(self);
  }
  return { self, nextHousehold: { ...loadedHousehold, members } };
}
