import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import { createMerchantRuleCategoryArchiveApplication } from "../../../src/contexts/payment-capture/configuration/public";

import { FirebasePaymentConfigurationAtomicStore } from "../../../src/adapters/firebase/payment-configuration/firebasePaymentConfigurationAtomicStore";
import { createPaymentConfigurationRuntimeApplication } from "../../../src/contexts/payment-capture/configuration/application/paymentConfigurationRuntimeApplication";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

function command(
  sequence: number,
  commandName: string,
  payloadFingerprint = `payload-${sequence}`,
) {
  return {
    actor: { householdId: "house-1", memberId: "member-1" },
    commandId: `command-${sequence}`,
    idempotencyKey: `idempotency-${sequence}`,
    commandName,
    payloadFingerprint,
    occurredAt: `2026-07-21T00:${String(sequence).padStart(2, "0")}:00.000Z`,
  };
}

describe("Firebase payment configuration atomic adapter", () => {
  it("보관 중 저장 실패 뒤 동일 요청은 규칙을 한 번만 이전한다", async () => {
    const db = new InMemoryFirestore();
    const path = "households/h/merchantRules/r";
    db.seed(path, { householdId: "h", keyword: "가게", matchType: "contains", active: true,
      priority: 1, mapping: { categoryId: "a" }, aggregateVersion: 1 });
    const archive = createMerchantRuleCategoryArchiveApplication(new FirebasePaymentConfigurationAtomicStore(db as unknown as firestore.Firestore));
    const input = { householdId: "h", processId: "archive", sourceCategoryId: "a", destinationCategoryId: "b", occurredAt: "2026-12-01T00:00:00Z" };
    vi.spyOn(db, "runTransaction").mockRejectedValueOnce(new Error("storage unavailable"));
    expect(await archive.remap(input)).toEqual({ kind: "retryable-failure", code: "MERCHANT_REMAP_COMMIT_FAILED" });
    expect(db.document(path)).toMatchObject({ aggregateVersion: 1, mapping: { categoryId: "a" } });
    expect(db.paths("commandReceipts/")).toHaveLength(0);
    expect(await archive.remap(input)).toEqual({ kind: "success" });
    expect(await archive.remap(input)).toEqual({ kind: "success" });
    expect(db.document(path)).toMatchObject({ aggregateVersion: 2, mapping: { categoryId: "b" } });
    expect(db.paths("commandReceipts/")).toHaveLength(1);
  });
  it("현재 Web payload를 canonical에만 쓰고 rule claim·version·멱등성을 보장한다", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("households/house-1/members/member-1", {
      householdId: "house-1",
      displayName: "민규",
      lifecycleState: "active",
    });
    const application = createPaymentConfigurationRuntimeApplication(
      new FirebasePaymentConfigurationAtomicStore(
        memory as unknown as firestore.Firestore,
      ),
    );
    const createInput = {
      ...command(1, "payment-configuration.create-merchant-rule.v1"),
      rule: {
        merchantKeyword: " 스타벅스 , 스타벅스리저브 ",
        matchType: "contains",
        mapping: { merchant: "스타벅스", category: "food" },
      },
    };

    const first = await application.createMerchantRule(createInput);
    const replay = await application.createMerchantRule(createInput);

    expect(first).toEqual(replay);
    expect(first.kind).toBe("success");
    if (first.kind !== "success") return;
    const ruleId = first.value.ruleId as string;
    expect(memory.document(`households/house-1/merchantRules/${ruleId}`)).toMatchObject({
      householdId: "house-1",
      keyword: "스타벅스 , 스타벅스리저브",
      normalizedKeywords: ["스타벅스", "스타벅스리저브"],
      matchType: "contains",
      priority: 10,
      mapping: { merchant: "스타벅스", categoryId: "food" },
      aggregateVersion: 1,
      schemaVersion: 2,
    });
    expect(memory.has(`merchant_rules/${ruleId}`)).toBe(false);
    expect(memory.transactionReads().some(({ path }) => path.startsWith("merchant_rules"))).toBe(false);
    expect(memory.paths("households/house-1/merchantRuleClaims/")).toHaveLength(1);
    expect(memory.paths("commandReceipts/payment-configuration/receipts/")).toHaveLength(1);

    const duplicate = await application.createMerchantRule({
      ...command(2, "payment-configuration.create-merchant-rule.v1"),
      rule: {
        merchantKeyword: "다른 키워드",
        matchType: "contains",
        priority: 10,
        mapping: { category: "food" },
      },
    });
    expect(duplicate).toEqual({
      kind: "rejected",
      code: "MERCHANT_RULE_PRIORITY_CONFLICT",
    });
    expect(memory.paths("households/house-1/merchantRules/")).toHaveLength(1);
  });

  it("카드 owner를 Actor로 고정하고 claim·순서·퇴역을 canonical 한 transaction으로 반영한다", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("households/house-1/members/member-1", {
      householdId: "house-1",
      displayName: "민규",
    });
    const application = createPaymentConfigurationRuntimeApplication(
      new FirebasePaymentConfigurationAtomicStore(
        memory as unknown as firestore.Firestore,
      ),
    );

    const first = await application.registerCard({
      ...command(10, "payment-configuration.register-card.v1"),
      card: { cardLabel: "국민", cardLastFour: "1234" },
    });
    const second = await application.registerCard({
      ...command(11, "payment-configuration.register-card.v1"),
      card: { cardLabel: "삼성", cardLastFour: "5678" },
    });
    expect(first.kind).toBe("success");
    expect(second.kind).toBe("success");
    if (first.kind !== "success" || second.kind !== "success") return;
    const firstId = first.value.cardId as string;
    const secondId = second.value.cardId as string;

    expect(memory.document(`households/house-1/registeredCards/${firstId}`)).toMatchObject({
      ownerMemberId: "member-1",
      cardCompanyCode: "국민",
      lastFour: "1234",
      lifecycle: "active",
      aggregateVersion: 1,
    });
    expect(memory.has(`registered_cards/${firstId}`)).toBe(false);

    expect(
      await application.registerCard({
        ...command(12, "payment-configuration.register-card.v1"),
        card: { cardLabel: "국민", cardLastFour: "1234" },
      }),
    ).toEqual({ kind: "rejected", code: "DUPLICATE_CARD" });

    expect(
      await application.reorderCards({
        ...command(13, "payment-configuration.reorder-cards.v1"),
        expectedCollectionVersion: 0,
        cardIds: [secondId, firstId],
      }),
    ).toEqual({ kind: "success", value: {} });
    expect(memory.document(`households/house-1/registeredCards/${secondId}`)).toMatchObject({
      order: 0,
    });
    expect(memory.document(`households/house-1/registeredCards/${firstId}`)).toMatchObject({
      order: 1,
    });

    expect(
      await application.deleteCard({
        ...command(14, "payment-configuration.delete-card.v1"),
        expectedVersion: 1,
        cardId: firstId,
      }),
    ).toEqual({ kind: "success", value: {} });
    expect(memory.document(`households/house-1/registeredCards/${firstId}`)).toMatchObject({
      lifecycle: "retired",
      aggregateVersion: 2,
    });
    expect(memory.has(`registered_cards/${firstId}`)).toBe(false);
    expect(memory.paths("households/house-1/registeredCardClaims/")).toHaveLength(1);
  });

  it("등록 카드의 끝 4자리를 빈 값으로 저장해 모든 같은 카드사 결제를 허용한다", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("households/house-1/members/member-1", {
      householdId: "house-1",
      displayName: "민규",
    });
    const application = createPaymentConfigurationRuntimeApplication(
      new FirebasePaymentConfigurationAtomicStore(
        memory as unknown as firestore.Firestore,
      ),
    );

    const created = await application.registerCard({
      ...command(20, "payment-configuration.register-card.v1"),
      card: { cardLabel: "삼성", cardLastFour: "1234" },
    });
    expect(created.kind).toBe("success");
    if (created.kind !== "success") return;
    const cardId = created.value.cardId as string;

    expect(
      await application.updateCard({
        ...command(21, "payment-configuration.update-card.v1"),
        expectedVersion: 1,
        cardId,
        changes: { cardLastFour: "4321" },
      }),
    ).toEqual({ kind: "success", value: {} });
    expect(
      memory.document(`households/house-1/registeredCards/${cardId}`),
    ).toMatchObject({ lastFour: "4321", aggregateVersion: 2 });

    memory.clearTransactionReads();
    expect(
      await application.updateCard({
        ...command(22, "payment-configuration.update-card.v1"),
        expectedVersion: 2,
        cardId,
        changes: { cardLastFour: "" },
      }),
    ).toEqual({ kind: "success", value: {} });
    expect(
      memory.document(`households/house-1/registeredCards/${cardId}`),
    ).toMatchObject({ lastFour: "", aggregateVersion: 3 });
    expect(memory.has(`registered_cards/${cardId}`)).toBe(false);
    expect(memory.transactionReads()).toEqual(
      expect.arrayContaining([
        {
          kind: "document",
          path: `households/house-1/registeredCards/${cardId}`,
        },
      ]),
    );
    expect(
      memory.transactionReads().every(({ kind }) => kind === "document"),
    ).toBe(true);
    expect(
      memory.transactionReads().some(({ path }) =>
        path.includes("paymentConfigurationMeta"),
      ),
    ).toBe(false);
    expect(memory.transactionReads().some(({ path }) => path.startsWith("registered_cards") || path.includes("/members/"))).toBe(false);
  });

  it("카드 수정 receipt를 재생하고 다른 payload는 상태 변경 없이 거부한다", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("households/house-1/members/member-1", {
      householdId: "house-1",
      displayName: "이민규",
    });
    const application = createPaymentConfigurationRuntimeApplication(
      new FirebasePaymentConfigurationAtomicStore(
        memory as unknown as firestore.Firestore,
      ),
    );
    const created = await application.registerCard({
      ...command(30, "payment-configuration.register-card.v1"),
      card: { cardLabel: "삼성", cardLastFour: "1234" },
    });
    expect(created.kind).toBe("success");
    if (created.kind !== "success") return;
    const cardId = created.value.cardId as string;
    const update = {
      ...command(31, "payment-configuration.update-card.v1"),
      expectedVersion: 1,
      cardId,
      changes: { cardLastFour: "4321" },
    };

    expect(await application.updateCard(update)).toEqual({
      kind: "success",
      value: {},
    });
    expect(await application.updateCard(update)).toEqual({
      kind: "success",
      value: {},
    });
    expect(
      await application.updateCard({
        ...update,
        payloadFingerprint: "different-payload",
        changes: { cardLastFour: "9999" },
      }),
    ).toEqual({
      kind: "rejected",
      code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
    });
    expect(
      memory.document(`households/house-1/registeredCards/${cardId}`),
    ).toMatchObject({ lastFour: "4321", aggregateVersion: 2 });
  });

  it("단건 claim 조회로 다른 카드와 겹치는 끝 4자리 수정을 거부한다", async () => {
    const memory = new InMemoryFirestore();
    memory.seed("households/house-1/members/member-1", {
      householdId: "house-1",
      displayName: "이민규",
    });
    const application = createPaymentConfigurationRuntimeApplication(
      new FirebasePaymentConfigurationAtomicStore(
        memory as unknown as firestore.Firestore,
      ),
    );
    const first = await application.registerCard({
      ...command(40, "payment-configuration.register-card.v1"),
      card: { cardLabel: "삼성", cardLastFour: "1234" },
    });
    const second = await application.registerCard({
      ...command(41, "payment-configuration.register-card.v1"),
      card: { cardLabel: "삼성", cardLastFour: "5678" },
    });
    expect(first.kind).toBe("success");
    expect(second.kind).toBe("success");
    if (second.kind !== "success") return;
    const secondId = second.value.cardId as string;

    expect(
      await application.updateCard({
        ...command(42, "payment-configuration.update-card.v1"),
        expectedVersion: 1,
        cardId: secondId,
        changes: { cardLastFour: "1234" },
      }),
    ).toEqual({ kind: "rejected", code: "DUPLICATE_CARD" });
    expect(
      memory.document(`households/house-1/registeredCards/${secondId}`),
    ).toMatchObject({ lastFour: "5678", aggregateVersion: 1 });
    expect(
      memory.paths("households/house-1/registeredCardClaims/"),
    ).toHaveLength(2);
  });
});
