import type {
  HouseholdMemberAdminActor,
  MemberLifecycleCommandResult,
  MemberLifecycleInputPort,
  RemoveHouseholdMemberCommand,
  RestoreRemovedHouseholdMemberCommand,
} from "./ports/in/memberLifecycleInputPort";
import type { MemberLifecycleUnitOfWorkPort } from "./ports/out/memberLifecycleUnitOfWorkPort";
import type { StoredMemberLifecycleResult } from "../domain/model/memberLifecycle";
import {
  hasLifecycleCapability,
  memberLifecycleEvent,
  memberLifecyclePayloadFingerprint,
} from "../domain/policies/memberLifecyclePolicy";

export interface MemberLifecycleApplicationDependencies {
  unitOfWork: MemberLifecycleUnitOfWorkPort;
}

export function createMemberLifecycleApplication({
  unitOfWork,
}: MemberLifecycleApplicationDependencies): MemberLifecycleInputPort {
  async function changeMembership(
    actor: HouseholdMemberAdminActor,
    operation: "remove" | "restore",
    input: RemoveHouseholdMemberCommand | RestoreRemovedHouseholdMemberCommand,
  ): Promise<MemberLifecycleCommandResult> {
    const removing = operation === "remove";
    if (!hasLifecycleCapability(actor.capabilities, operation)) {
      return {
        kind: "forbidden",
        code: removing ? "ADMIN_MEMBER_REMOVE_REQUIRED" : "ADMIN_MEMBER_RESTORE_REQUIRED",
      };
    }

    const { householdId, memberId, expectedMembershipVersion, idempotencyKey } = input;
    const payloadFingerprint = memberLifecyclePayloadFingerprint({
      operation, householdId, memberId, expectedMembershipVersion,
      reason: removing && "reason" in input ? input.reason : undefined,
    });
    const receipt = { idempotencyKey, payloadFingerprint };
    const status = removing ? "removed" : "active";

    return unitOfWork.transact<MemberLifecycleCommandResult>((state) => {
      if (state.household.householdId !== householdId) {
        return { state, value: { kind: "conflict", code: "HOUSEHOLD_SCOPE_MISMATCH" } };
      }
      const prior = state.receipts.find((item) => item.idempotencyKey === idempotencyKey);
      if (prior) {
        return {
          state,
          value: prior.payloadFingerprint === payloadFingerprint
            ? prior.result
            : { kind: "conflict", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" },
        };
      }

      const member = state.members.find((item) => item.memberId === memberId);
      const memberships = state.memberships.filter(
        (item) => item.householdId === householdId && item.memberId === memberId,
      );
      const [membership] = memberships;
      const profile = state.memberOwnerProfiles.find((item) => item.linkedMemberId === memberId);
      if (!member || !membership || !profile) {
        return { state, value: { kind: "conflict", code: "MEMBER_NOT_FOUND" } };
      }
      const { principalUid, version } = membership;
      if (memberships.length !== 1 || member.principalUid !== principalUid) {
        return { state, value: { kind: "conflict", code: "CLAIM_INVARIANT_BROKEN" } };
      }
      if (membership.status === status) {
        const result: StoredMemberLifecycleResult = {
          kind: "already-processed", memberId, membershipVersion: version,
        };
        return {
          state: { ...state, receipts: [...state.receipts, { ...receipt, result }] },
          value: result,
        };
      }
      if (version !== expectedMembershipVersion) {
        return { state, value: { kind: "conflict", code: "VERSION_MISMATCH" } };
      }

      const claim = state.principalClaims.find((item) => item.principalUid === principalUid);
      if (removing && (claim?.householdId !== householdId || claim.memberId !== memberId)) {
        return { state, value: { kind: "conflict", code: "CLAIM_INVARIANT_BROKEN" } };
      }
      if (!removing && claim) {
        return { state, value: { kind: "conflict", code: "PRINCIPAL_ALREADY_JOINED" } };
      }

      const membershipVersion = version + 1;
      const result: StoredMemberLifecycleResult = {
        kind: "success", memberId, membershipStatus: status, membershipVersion,
      };
      return {
        state: {
          ...state,
          members: state.members.map((item) =>
            item === member ? { ...member, status, version: member.version + 1 } : item,
          ),
          memberships: state.memberships.map((item) =>
            item === membership ? { ...membership, status, version: membershipVersion } : item,
          ),
          memberOwnerProfiles: state.memberOwnerProfiles.map((item) =>
            item.linkedMemberId === memberId
              ? { ...item, lifecycleState: removing ? "archived" : "active" }
              : item,
          ),
          principalClaims: removing
            ? state.principalClaims.filter((item) => item !== claim)
            : [...state.principalClaims, { principalUid, householdId, memberId }],
          receipts: [...state.receipts, { ...receipt, result }],
          events: [
            ...state.events,
            memberLifecycleEvent({ operation, householdId, memberId, membershipVersion }),
          ],
        },
        value: result,
      };
    });
  }

  return {
    removeHouseholdMember: (actor, input) => changeMembership(actor, "remove", input),
    restoreRemovedHouseholdMember: (actor, input) => changeMembership(actor, "restore", input),
  };
}
