import { getHouseholdCommandClient } from '@/composition/webCommandRuntime';
import type { ClientStartupDiagnostics } from '@/platform/functions-api/clientStartupDiagnosticsContract';
import { decodeSignedInUserResolution } from './signedInUserResolution';

export const householdCommands = {
  async resolveSignedInUser() {
    const value = await getHouseholdCommandClient().execute('access.resolve-signed-in-user.v1', {});
    const resolution = decodeSignedInUserResolution(value);
    if (!resolution) throw new Error('서버가 완전한 본인 Membership을 반환하지 않았습니다.');
    return resolution;
  },

  recordAppVisit(input: {
    visitId: string;
    platform: 'android' | 'ios-pwa' | 'web';
    clientStartupDurationMs?: number;
    clientStartupDiagnostics?: ClientStartupDiagnostics;
  }) {
    return getHouseholdCommandClient().execute(
      'access.record-app-visit.v1',
      input,
      { commandId: input.visitId, idempotencyKey: input.visitId }
    );
  },

  claimLegacyMembership(candidate: {
    legacyHouseholdId: string;
    legacyMemberId: string;
    legacyMemberName?: string;
  }) {
    return getHouseholdCommandClient().execute('access.claim-legacy-membership.v1', candidate);
  },

  createWithSelf(householdName: string, memberName: string) {
    return getHouseholdCommandClient().execute(
      'access.create-household-with-self.v1',
      { householdName, memberName }
    );
  },

  retryInitialization(householdId: string) {
    return getHouseholdCommandClient().execute('access.retry-household-initialization.v1', {}, { householdId });
  },

  joinAsSelf(invitationCode: string, memberName: string) {
    return getHouseholdCommandClient().execute(
      'access.join-household-as-self.v1',
      { invitationCode, memberName }
    );
  },

  createInvitation(householdId: string) {
    return getHouseholdCommandClient().execute('access.create-invitation.v1', {}, { householdId });
  },

  async renameSelf(
    householdId: string,
    displayName: string,
    expectedVersion: number
  ): Promise<void> {
    await getHouseholdCommandClient().execute(
      'access.rename-self.v1',
      { displayName, expectedVersion },
      { householdId }
    );
  },

  createAssetOwnerProfile(householdId: string, displayName: string) {
    return getHouseholdCommandClient().execute(
      'access.create-asset-owner-profile.v1',
      { displayName },
      { householdId }
    );
  },

  renameAssetOwnerProfile(
    householdId: string,
    profileId: string,
    displayName: string,
    expectedVersion: number
  ) {
    return getHouseholdCommandClient().execute(
      'access.rename-asset-owner-profile.v1',
      { profileId, displayName, expectedVersion },
      { householdId }
    );
  },

  archiveAssetOwnerProfile(
    householdId: string,
    profileId: string,
    expectedVersion: number
  ) {
    return getHouseholdCommandClient().execute(
      'access.archive-asset-owner-profile.v1',
      { profileId, expectedVersion },
      { householdId }
    );
  },

};
