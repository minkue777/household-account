import type * as firestore from "firebase-admin/firestore";

import { CaptureMembershipLost, type CaptureApprovalActor } from "../../../contexts/payment-capture/android-payment-ingestion/application/ports/in/captureAuthorizationInputPort";
import { memberCapabilities, membershipGeneration, principalClaimId, receiptMatchesMembership } from "../access/firebaseAccessPersistence";

export type CaptureMembershipResolution =
  | {
      readonly kind: "active";
      readonly principalUid: string;
      readonly householdId: string;
      readonly memberId: string;
      readonly membershipGeneration?: string;
    }
  | { readonly kind: "unauthenticated"; readonly code: "AUTH_REQUIRED" }
  | {
      readonly kind: "forbidden";
      readonly code: "ACTIVE_HOUSEHOLD_MEMBERSHIP_REQUIRED" | "CAPABILITY_REQUIRED";
    };

export interface CaptureMembershipResolver {
  resolve(
    principalUid: string | undefined,
    authToken?: Readonly<Record<string, unknown>>,
  ): Promise<CaptureMembershipResolution>;
}

function active(data: FirebaseFirestore.DocumentData | undefined): boolean {
  return (
    data !== undefined &&
    data.lifecycleState !== "deleted" &&
    data.lifecycleState !== "removed" &&
    data.status !== "removed" &&
    data.deletedAt === undefined &&
    data.removedAt === undefined
  );
}

function matchesNativeMembershipHint(
  authToken: Readonly<Record<string, unknown>> | undefined,
  householdId: string,
  memberId: string,
): boolean {
  if (authToken?.hcaClient !== "native") return true;
  const householdHint = authToken.hcaCaptureHouseholdId;
  const memberHint = authToken.hcaCaptureMemberId;
  // 발급 당시의 신원 힌트는 현재 권한을 승인하지 않습니다. 다른 가구나 멤버로
  // 바뀐 세션의 오래된 알림을 새 scope로 재해석하지 않는 데만 사용합니다.
  return (
    (householdHint === undefined || (typeof householdHint === "string" && householdHint.trim() === householdId)) &&
    (memberHint === undefined || (typeof memberHint === "string" && memberHint.trim() === memberId))
  );
}

export class FirebaseCaptureMembershipResolver
  implements CaptureMembershipResolver
{
  constructor(
    private readonly database: firestore.Firestore,
    private readonly purpose: "capture" | "diagnostic" = "capture",
  ) {}

  private authorize(
    snapshot: firestore.DocumentSnapshot,
    principalUid: string,
    householdId: string,
    memberId: string,
  ): CaptureMembershipResolution {
    // paymentCapture:submit은 서버가 부여하는 내부 권한입니다. 명시적으로
    // 쓰기를 제한한 가구원에게는 발급하지 않으며 진단은 기존 소속 검사만 사용합니다.
    if (this.purpose === "capture" && !memberCapabilities(snapshot.data()).includes("household.write")) {
      return { kind: "forbidden", code: "CAPABILITY_REQUIRED" };
    }
    return { kind: "active", principalUid, householdId, memberId, ...membershipGeneration(snapshot) };
  }

  claimReference(principalUid: string) {
    return this.database.collection("principalMembershipClaims").doc(principalClaimId(principalUid));
  }

  async resolve(
    principalUid: string | undefined,
    authToken?: Readonly<Record<string, unknown>>,
    unit?: { transaction: firestore.Transaction; claim: firestore.DocumentSnapshot },
  ): Promise<CaptureMembershipResolution> {
    principalUid = principalUid?.trim();
    if (principalUid === undefined || principalUid === "") {
      return { kind: "unauthenticated", code: "AUTH_REQUIRED" };
    }

    const claimSnapshot = unit?.claim ?? await this.claimReference(principalUid).get();
    if (claimSnapshot.exists) {
      const claim = claimSnapshot.data();
      const householdId =
        typeof claim?.householdId === "string" ? claim.householdId.trim() : "";
      const memberId =
        typeof claim?.memberId === "string" ? claim.memberId.trim() : "";
      if (
        active(claim) &&
        claim?.lifecycleState === "active" &&
        claim?.householdLifecycleState !== "deleted" &&
        claim?.principalUid === principalUid &&
        householdId !== "" &&
        memberId !== "" &&
        matchesNativeMembershipHint(authToken, householdId, memberId)
      ) {
        return this.authorize(claimSnapshot, principalUid, householdId, memberId);
      }
      return {
        kind: "forbidden",
        code: "ACTIVE_HOUSEHOLD_MEMBERSHIP_REQUIRED",
      };
    }

    // Migration 호환 경로입니다. 전역 claim이 없는 기존 데이터만 canonical
    // membership과 member를 확인하고, 정상 마이그레이션된 사용자는 위의 단일
    // 문서 조회에서 종료합니다.
    const query = this.database
      .collection("users")
      .doc(principalUid)
      .collection("householdMembershipViews")
      .where("lifecycleState", "==", "active")
      .limit(2);
    const views = unit ? await unit.transaction.get(query) : await query.get();
    if (views.size !== 1) {
      return {
        kind: "forbidden",
        code: "ACTIVE_HOUSEHOLD_MEMBERSHIP_REQUIRED",
      };
    }

    const view = views.docs[0].data();
    const householdId =
      typeof view.householdId === "string" ? view.householdId : views.docs[0].id;
    const memberId = typeof view.memberId === "string" ? view.memberId : "";
    if (householdId.trim() === "" || memberId.trim() === "" || !matchesNativeMembershipHint(authToken, householdId, memberId)) {
      return {
        kind: "forbidden",
        code: "ACTIVE_HOUSEHOLD_MEMBERSHIP_REQUIRED",
      };
    }

    const household = this.database.collection("households").doc(householdId);
    const binding = household.collection("memberships").doc(principalUid);
    const member = household.collection("members").doc(memberId);
    const [householdSnapshot, membershipSnapshot, memberSnapshot] = unit
      ? await unit.transaction.getAll(household, binding, member)
      : await this.database.getAll(household, binding, member);
    const membership = membershipSnapshot.data();
    const canonicalMemberId =
      typeof membership?.memberId === "string" ? membership.memberId : undefined;
    if (
      !householdSnapshot.exists ||
      !membershipSnapshot.exists ||
      !memberSnapshot.exists ||
      !active(householdSnapshot.data()) ||
      !active(membership) ||
      !active(memberSnapshot.data()) ||
      (membership?.principalUid !== undefined && membership.principalUid !== principalUid) ||
      (membership?.householdId !== undefined && membership.householdId !== householdId) ||
      canonicalMemberId !== memberId
    ) {
      return {
        kind: "forbidden",
        code: "ACTIVE_HOUSEHOLD_MEMBERSHIP_REQUIRED",
      };
    }

    return this.authorize(membershipSnapshot, principalUid, householdId, memberId);
  }
}

// Android 결제 요청마다 인증한 주체만 보관하고, 재실행되는 트랜잭션마다
// 완료 기록과 같은 시점의 소속을 다시 확인합니다.
export class FirebaseCaptureWriteAccess {
  readonly membershipGeneration: string;

  constructor(
    private readonly memberships: FirebaseCaptureMembershipResolver,
    private readonly actor: CaptureApprovalActor,
  ) {
    if (!actor.membershipGeneration) throw new CaptureMembershipLost();
    this.membershipGeneration = actor.membershipGeneration;
  }

  async read(
    transaction: firestore.Transaction,
    receipt: firestore.DocumentReference,
    ...others: firestore.DocumentReference[]
  ) {
    const uid = this.actor.principalId;
    const [claim, ...documents] = await transaction.getAll(this.memberships.claimReference(uid), receipt, ...others);
    await this.verifySender(transaction, claim, documents[0]);
    return documents;
  }

  protected async verifySender(
    transaction: firestore.Transaction,
    claim: firestore.DocumentSnapshot,
    receipt: firestore.DocumentSnapshot,
  ) {
    const uid = this.actor.principalId;
    const current = await this.memberships.resolve(uid, undefined, { transaction, claim });
    if (current.kind !== "active" ||
      current.householdId !== this.actor.householdId ||
      current.memberId !== this.actor.actingMemberId ||
      current.membershipGeneration !== this.membershipGeneration ||
      !receiptMatchesMembership(receipt, claim, this.membershipGeneration)) {
      throw new CaptureMembershipLost();
    }
  }
}
