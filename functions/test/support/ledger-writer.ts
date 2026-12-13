import { principalClaimId } from "../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import type { InMemoryFirestore } from "./in-memory-firestore";

export function seedLedgerWriter(database: InMemoryFirestore, householdId: string, memberId = "member", principalUid = "uid") {
  const capabilities = ["household.read", "household.write"];
  database.seed(`principalMembershipClaims/${principalClaimId(principalUid)}`, {
    householdId, principalUid, memberId, lifecycleState: "active", capabilities,
  });
  return { householdId, principalUid, actingMemberId: memberId, capabilities };
}
