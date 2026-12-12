import { describe, expect, it } from "vitest";
import {
  createNotificationTargetPlanner,
  type EndpointFact,
  type MemberFact,
  type NotificationTargetDecision,
  type NotificationTargetPlanner,
  type TransactionRecordedNotificationInput,
} from "../../../src/contexts/notifications/public";

export interface NotificationTargetPolicyContractSubject
  extends NotificationTargetPlanner {}

export function createSubject(): NotificationTargetPolicyContractSubject {
  return createNotificationTargetPlanner();
}

const members: readonly MemberFact[] = [
  { householdId: "house-1", memberId: "member-requester", status: "active", pushDelivery: "enabled" },
  { householdId: "house-1", memberId: "member-creator", status: "active", pushDelivery: "enabled" },
  { householdId: "house-1", memberId: "member-third", status: "active", pushDelivery: "enabled" },
  { householdId: "house-1", memberId: "member-muted", status: "active", pushDelivery: "disabled" },
  { householdId: "house-1", memberId: "member-removed", status: "removed", pushDelivery: "enabled" },
  { householdId: "house-2", memberId: "member-other-house", status: "active", pushDelivery: "enabled" },
];

const endpoints: readonly EndpointFact[] = [
  { endpointId: "requester-android", householdId: "house-1", memberId: "member-requester", platform: "android", status: "active" },
  { endpointId: "requester-ios", householdId: "house-1", memberId: "member-requester", platform: "ios-pwa", status: "active" },
  { endpointId: "creator-ios-a", householdId: "house-1", memberId: "member-creator", platform: "ios-pwa", status: "active" },
  { endpointId: "creator-ios-b", householdId: "house-1", memberId: "member-creator", platform: "ios-pwa", status: "active" },
  { endpointId: "creator-android", householdId: "house-1", memberId: "member-creator", platform: "android", status: "active" },
  { endpointId: "creator-inactive", householdId: "house-1", memberId: "member-creator", platform: "ios-pwa", status: "inactive" },
  { endpointId: "third-android", householdId: "house-1", memberId: "member-third", platform: "android", status: "active" },
  { endpointId: "muted-android", householdId: "house-1", memberId: "member-muted", platform: "android", status: "active" },
  { endpointId: "removed-ios", householdId: "house-1", memberId: "member-removed", platform: "ios-pwa", status: "active" },
  { endpointId: "other-house-ios", householdId: "house-2", memberId: "member-other-house", platform: "ios-pwa", status: "active" },
];

const transactionInput = (
  overrides: Partial<TransactionRecordedNotificationInput> = {},
): TransactionRecordedNotificationInput => ({
  eventId: "event-transaction-1",
  householdId: "house-1",
  transactionId: "expense-1",
  transactionType: "expense",
  originChannel: "android-notification",
  creatorMemberId: "member-creator",
  members,
  endpoints,
  ...overrides,
});

const targetIds = (decision: NotificationTargetDecision): readonly string[] =>
  decision.kind === "Recipients"
    ? decision.targets.map((target) => target.endpointId).sort()
    : [];

describe("거래 알림 수신 대상 공개 계약", () => {
  it("[PUSH-004] 지정 카드 승인은 대상자의 동일 가구 활성 iPhone에만 지출 편집 알림을 한 번씩 만든다", () => {
    const recipient = "member-creator";
    const otherHouse: EndpointFact = {
      endpointId: "other-house", memberId: recipient, householdId: "house-2", platform: "ios-pwa", status: "active",
    };
    const result = createSubject().forRecordedTransaction(transactionInput({
      creatorMemberId: "member-requester",
      cardRecipientMemberId: recipient,
      endpoints: [...endpoints, ...endpoints, otherHouse],
    }));
    expect(targetIds(result)).toEqual(["creator-ios-a", "creator-ios-b"]);
    if (result.kind !== "Recipients") throw new Error("지정된 아이폰 수신자가 필요합니다.");
    for (const target of result.targets) {
      expect(target).toMatchObject({
        recipientMemberId: recipient,
        platform: "ios-pwa",
        payload: { type: "expense-created", clickTarget: "expense-edit", expenseId: "expense-1" },
      });
    }
  });

  it.each(["member-muted", "member-removed", "member-other-house"])(
    "[PUSH-004][PUSH-014] 카드 지정 수신자 %s의 기기가 있어도 수신 가능한 가구원이 아니면 대체 발송하지 않는다",
    (cardRecipientMemberId) => {
      const device: EndpointFact = {
        endpointId: "old-phone", householdId: "house-1", memberId: cardRecipientMemberId,
        platform: "ios-pwa", status: "active",
      };
      const result = createSubject().forRecordedTransaction(transactionInput({
        cardRecipientMemberId, endpoints: [...endpoints, device],
      }));
      expect(result).toEqual({ kind: "NoTarget", reason: "NO_ACTIVE_ENDPOINT" });
    },
  );

  it("[PUSH-004] 수집자 본인 카드는 iPhone이 있어도 Android 빠른 수정만 사용한다", () => {
    const result = createSubject().forRecordedTransaction(transactionInput({
      cardRecipientMemberId: "member-creator",
    }));
    expect(result).toEqual({ kind: "NoTarget", reason: "ANDROID_USES_QUICK_EDIT" });
  });

  it("[T-PUSH-001/T-PUSH-005][PUSH-004][DEC-013] 카드 수신자 지정이 없는 Android 지출은 생성자와 다른 가구원 모두에게 자동 푸시를 만들지 않는다", () => {
    const result = createSubject().forRecordedTransaction(
      transactionInput({ originChannel: "android-notification" }),
    );

    expect(result).toEqual({ kind: "NoTarget", reason: "ANDROID_USES_QUICK_EDIT" });
  });

  it("[T-IOS-NOTIFY-001/T-PUSH-001/T-PUSH-005][PUSH-004][DEC-013/DEC-020] iPhone Shortcut 지출은 생성자의 모든 활성 iPhone PWA endpoint에만 편집 푸시를 만든다", () => {
    const result = createSubject().forRecordedTransaction(
      transactionInput({ originChannel: "ios-shortcut" }),
    );

    expect(targetIds(result)).toEqual(["creator-ios-a", "creator-ios-b"]);
    if (result.kind === "Recipients") {
      expect(result.targets).toHaveLength(2);
      expect(result.targets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            recipientMemberId: "member-creator",
            platform: "ios-pwa",
            payload: {
              payloadVersion: "notification-payload.v1",
              type: "expense-created",
              clickTarget: "expense-edit",
              expenseId: "expense-1",
            },
          }),
        ]),
      );
    }
  });

  it.each(["web-manual", "recurring", "system"])(
    "[T-PUSH-002/T-PUSH-005][PUSH-004][DEC-013] %s 거래는 저장만 하고 자동 푸시를 만들지 않는다",
    (originChannel) => {
      const result = createSubject().forRecordedTransaction(
        transactionInput({ originChannel }),
      );

      expect(result).toEqual({
        kind: "NoTarget",
        reason: "AUTO_PUSH_NOT_ALLOWED_FOR_CHANNEL",
      });
    },
  );

  it("[T-PUSH-005][PUSH-004] 알 수 없는 originChannel은 조용한 무알림 성공이 아니라 생산자 계약 오류다", () => {
    const result = createSubject().forRecordedTransaction(
      transactionInput({ originChannel: "future-channel" }),
    );

    expect(result).toEqual({ kind: "ContractFailure", code: "UNKNOWN_ORIGIN_CHANNEL" });
  });

  it("[T-PUSH-001][PUSH-004][DEC-013] creator 누락은 알림을 생략하는 우회 조건이 아니라 Event 계약 오류다", () => {
    const result = createSubject().forRecordedTransaction(
      transactionInput({ originChannel: "ios-shortcut", creatorMemberId: undefined }),
    );

    expect(result).toEqual({ kind: "ContractFailure", code: "CREATOR_MEMBER_REQUIRED" });
  });

  it("[T-PUSH-005][PUSH-005][DEC-013/DEC-022] 명시적 알림 요청은 creator가 아니라 requester만 제외하고 다른 활성 멤버의 모든 활성 모바일 endpoint로 fan-out한다", () => {
    const result = createSubject().forExplicitHouseholdRequest({
      eventId: "event-explicit-1",
      householdId: "house-1",
      transactionId: "expense-1",
      creatorMemberId: "member-creator",
      requesterMemberId: "member-requester",
      members,
      endpoints,
    });

    expect(targetIds(result)).toEqual([
      "creator-android",
      "creator-ios-a",
      "creator-ios-b",
      "third-android",
    ]);
    expect(targetIds(result)).not.toContain("other-house-ios");
    if (result.kind === "Recipients") {
      expect(
        result.targets.every((target) =>
          endpoints.some(
            (endpoint) =>
              endpoint.endpointId === target.endpointId &&
              endpoint.householdId === "house-1",
          ),
        ),
      ).toBe(true);
      expect(result.targets.every((target) => target.recipientMemberId !== "member-requester")).toBe(true);
      expect(result.targets.every((target) => target.recipientMemberId !== "member-removed")).toBe(true);
      expect(result.targets.every((target) => target.payload.type === "household-notification-requested")).toBe(true);
    }
  });

  it("[T-PUSH-005][PUSH-005] 요청자 외 활성 가구원이 없으면 first-match 대상을 만들지 않고 NoTarget이다", () => {
    const result = createSubject().forExplicitHouseholdRequest({
      eventId: "event-explicit-alone",
      householdId: "house-1",
      transactionId: "expense-1",
      creatorMemberId: "member-requester",
      requesterMemberId: "member-requester",
      members: [
        {
          householdId: "house-1",
          memberId: "member-requester",
          status: "active",
          pushDelivery: "enabled",
        },
      ],
      endpoints: [endpoints[0]],
    });

    expect(result).toEqual({ kind: "NoTarget", reason: "NO_OTHER_HOUSEHOLD_MEMBER" });
  });

  it("[T-PUSH-005][PUSH-005] 다른 활성 가구원이 있어도 활성 모바일 endpoint가 하나도 없으면 NoTarget이다", () => {
    const result = createSubject().forExplicitHouseholdRequest({
      eventId: "event-explicit-no-endpoint",
      householdId: "house-1",
      transactionId: "expense-1",
      creatorMemberId: "member-creator",
      requesterMemberId: "member-requester",
      members: [members[0], members[1]],
      endpoints: [endpoints[0], { ...endpoints[2], status: "inactive" }],
    });

    expect(result).toEqual({ kind: "NoTarget", reason: "NO_ACTIVE_ENDPOINT" });
  });

  it("[T-PUSH-005/T-PUSH-011][PUSH-005/PUSH-014] 푸시 수신이 꺼진 멤버는 활성 endpoint가 있어도 명시적 알림 대상에서 제외한다", () => {
    const result = createSubject().forExplicitHouseholdRequest({
      eventId: "event-explicit-muted",
      householdId: "house-1",
      transactionId: "expense-1",
      creatorMemberId: "member-creator",
      requesterMemberId: "member-requester",
      members,
      endpoints,
    });

    expect(targetIds(result)).not.toContain("muted-android");
    expect(targetIds(result)).toContain("third-android");
  });

  it("[T-IOS-NOTIFY-001/T-PUSH-011][PUSH-004/PUSH-014] iPhone Shortcut 생성자의 푸시 수신이 꺼져 있으면 편집 알림을 만들지 않는다", () => {
    const result = createSubject().forRecordedTransaction(
      transactionInput({
        originChannel: "ios-shortcut",
        creatorMemberId: "member-muted",
      }),
    );

    expect(result).toEqual({ kind: "NoTarget", reason: "NO_ACTIVE_ENDPOINT" });
  });

  it("[T-PUSH-005][PUSH-005] requester가 없는 명시적 요청은 누구도 임의 제외하지 않고 계약 오류로 끝난다", () => {
    const result = createSubject().forExplicitHouseholdRequest({
      eventId: "event-explicit-no-requester",
      householdId: "house-1",
      transactionId: "expense-1",
      creatorMemberId: "member-creator",
      requesterMemberId: undefined,
      members,
      endpoints,
    });

    expect(result).toEqual({ kind: "ContractFailure", code: "REQUESTER_MEMBER_REQUIRED" });
  });
});
