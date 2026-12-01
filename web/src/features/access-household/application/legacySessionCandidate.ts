import { HouseholdStorage } from '@/lib/storage/householdStorage';
import { MemberStorage } from '@/lib/storage/memberStorage';

export interface LegacySessionCandidate {
  legacyHouseholdId: string;
  legacyMemberId: string;
  legacyMemberName?: string;
}

export function captureLegacySessionCandidate(): LegacySessionCandidate | undefined {
  try {
    const legacyHouseholdId = HouseholdStorage.get()?.trim();
    const legacyMemberId = MemberStorage.getMemberId()?.trim();
    if (!legacyHouseholdId || !legacyMemberId) return undefined;

    const legacyMemberName = MemberStorage.getMemberName()?.trim();
    return {
      legacyHouseholdId,
      legacyMemberId,
      ...(legacyMemberName ? { legacyMemberName } : {}),
    };
  } catch {
    return undefined;
  }
}

export function clearLegacySessionCandidate(): void {
  try {
    HouseholdStorage.clear();
    MemberStorage.remove();
  } catch {
    // A blocked local store cannot supply a legacy hint, or prevent an authoritative session.
  }
}
