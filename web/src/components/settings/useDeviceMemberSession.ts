import { getClientSessionScope, isClientSessionWriteBlocked } from '@/composition/clientSessionScope';
import { useHousehold } from '@/contexts/HouseholdContext';

export function useDeviceMemberSession() {
  const { household, currentMember, isAuthenticated, isSessionVerified, adminHouseholdView } = useHousehold();
  const session = getClientSessionScope();
  return household?.devicePilot && isAuthenticated && isSessionVerified && !adminHouseholdView
    && session?.accessMode === 'member' && !isClientSessionWriteBlocked(session)
    && session.householdId === household.id && session.memberId === currentMember?.id ? session : undefined;
}
