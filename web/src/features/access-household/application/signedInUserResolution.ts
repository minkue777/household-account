import type { HouseholdCommandResults } from '@/platform/functions-api/householdCommandContract';

export type SignedInUserResolution =
  HouseholdCommandResults['access.resolve-signed-in-user.v1'];
export type MembershipFoundResolution = Extract<
  SignedInUserResolution,
  { kind: 'membership-found' }
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeHousehold(
  value: unknown,
  householdId: string,
  memberId: string,
): MembershipFoundResolution['household'] {
  if (
    !isRecord(value)
    || value.id !== householdId
    || typeof value.name !== 'string'
    || value.name.trim() === ''
    || typeof value.createdAt !== 'string'
    || Number.isNaN(Date.parse(value.createdAt))
    || !Array.isArray(value.members)
  ) {
    return undefined;
  }

  const members = value.members.map((candidate) => {
    if (
      !isRecord(candidate)
      || typeof candidate.id !== 'string'
      || candidate.id.trim() === ''
      || typeof candidate.name !== 'string'
      || candidate.name.trim() === ''
      || !Number.isInteger(candidate.aggregateVersion)
      || Number(candidate.aggregateVersion) < 1
    ) {
      return undefined;
    }
    return {
      id: candidate.id,
      name: candidate.name,
      aggregateVersion: Number(candidate.aggregateVersion),
    };
  });
  if (members.some((member) => member === undefined)) return undefined;

  const rawSummary = value.homeSummaryConfig;
  const homeSummaryConfig =
    isRecord(rawSummary)
    && typeof rawSummary.leftCard === 'string'
    && typeof rawSummary.rightCard === 'string'
      ? {
          leftCard: rawSummary.leftCard,
          rightCard: rawSummary.rightCard,
        }
      : undefined;

  return {
    id: householdId,
    name: value.name,
    createdAt: value.createdAt,
    ...(typeof value.protectedHome === 'boolean' ? { protectedHome: value.protectedHome } : {}),
    // 이전 배포의 미등록 표시도 같은 가구로 복원해 첫 조회부터 기기에서 엽니다.
    ...(value.protectedHome === true && (value.devicePilot === true ||
      (isRecord(value.devicePilot) && value.devicePilot.keyId === null)) ? { devicePilot: true } : {}),
    ...(value.protectedHome === true && value.devicePilot === true && value.androidBalanceViewerId === memberId
      ? { androidBalanceViewerId: memberId } : {}),
    ...(typeof value.defaultCategoryKey === 'string'
      ? { defaultCategoryKey: value.defaultCategoryKey }
      : {}),
    ...(homeSummaryConfig ? { homeSummaryConfig } : {}),
    categoryCatalogVersion: Number.isInteger(value.categoryCatalogVersion) ? Number(value.categoryCatalogVersion) : 0,
    homeSummaryConfigVersion: Number.isInteger(value.homeSummaryConfigVersion) ? Number(value.homeSummaryConfigVersion) : 0,
    ...(value.initializationStatus === 'pending' || value.initializationStatus === 'failed' || value.initializationStatus === 'completed'
      ? { initializationStatus: value.initializationStatus } : {}),
    members: members as NonNullable<MembershipFoundResolution['household']>['members'],
  };
}

/** Web 응답, Android 인증 교환과 동일 UID cache에 같은 연결·표시 규칙을 적용합니다. */
export function decodeSignedInUserResolution(value: unknown): SignedInUserResolution | undefined {
  if (!isRecord(value)) return;
  if (value.kind === 'first-visit-required') {
    if (
      !Array.isArray(value.choices)
      || value.choices.length !== 2
      || !value.choices.includes('create')
      || !value.choices.includes('join')
      || (value.legacyClaimEnabled !== undefined && typeof value.legacyClaimEnabled !== 'boolean')
    ) return;
    return {
      kind: 'first-visit-required',
      choices: ['create', 'join'],
      ...(value.legacyClaimEnabled === undefined ? {} : { legacyClaimEnabled: value.legacyClaimEnabled }),
    };
  }
  if (value.kind !== 'membership-found') return;
  const membership = value.membership;
  if (
    !isRecord(membership)
    || typeof membership.householdId !== 'string'
    || membership.householdId.trim() === ''
    || typeof membership.memberId !== 'string'
    || membership.memberId.trim() === ''
    || typeof membership.displayName !== 'string'
    || membership.displayName.trim() === ''
    || !Number.isInteger(membership.aggregateVersion)
    || Number(membership.aggregateVersion) < 1
    || membership.status !== 'active'
    || !Array.isArray(membership.capabilities)
    || membership.capabilities.some((capability) => typeof capability !== 'string')
  ) {
    return undefined;
  }
  const household = decodeHousehold(value.household, membership.householdId, membership.memberId);
  return {
    kind: 'membership-found',
    membership: {
      householdId: membership.householdId,
      memberId: membership.memberId,
      displayName: membership.displayName,
      aggregateVersion: Number(membership.aggregateVersion),
      status: 'active',
      capabilities: [...membership.capabilities] as string[],
    },
    ...(household ? { household } : {}),
  };
}
