import { describe, expect, it, vi } from "vitest";

import { createShortcutHttpRequestProcessorApplication } from "../../src/contexts/payment-capture/shortcut-ingestion/application/shortcutHttpRequestProcessorApplication";
import { createShortcutCardMessageParser } from "../../src/contexts/payment-capture/shortcut-ingestion/public";

describe.each([
  ["문자", "[Web발신]\r\n국민1234승인\r\n10,000원\r\n07/19 08:50 스타벅스"],
  ["카드 알림", "[카드알림]\nKB국민카드1234 승인\n10,000원\n07/19 08:50\n스타벅스"],
])("Shortcut %s 파싱 성공", (_, message) => {
  it.each([
    [{ kind: "created", transactionId: "txn" }, { kind: "success", transaction: { kind: "created" } }],
    [{ kind: "duplicate", existingTransactionId: "txn" }, { kind: "success", transaction: { kind: "duplicate" } }],
    [{ kind: "rejected", code: "CARD_NOT_REGISTERED_FOR_ACTOR" }, { kind: "error", code: "CARD_NOT_REGISTERED_FOR_ACTOR" }],
    [{ kind: "retryable-failure" }, { kind: "error", code: "PAYMENT_INTAKE_TEMPORARILY_UNAVAILABLE" }],
  ] as const)("[T-IOS-DIAG-001][IOS-014] 결제 처리 결과와 관계없이 원문 진단을 남기지 않는다 (%#)", async (intake, expected) => {
    const retain = vi.fn();
    const submit = vi.fn(async () => intake);
    const processor = createShortcutHttpRequestProcessorApplication({
      credentials: {
        async authorize() {
          return {
            kind: "authorized",
            credential: {
              credentialId: "credential-minji",
              actor: {
                principalUid: "uid-minji",
                householdId: "household-family",
                actingMemberId: "member-minji",
                capabilities: ["paymentCapture:submit"],
              },
            },
          };
        },
      },
      credentialGate: { evaluate: async () => ({ kind: "allowed" }) },
      parser: createShortcutCardMessageParser(),
      intake: { submit },
      receipts: {
        claim: async () => ({ kind: "claimed", leaseToken: "test-lease" }),
        finish: async () => true,
        async waitForCompletion() {
          throw new Error("unexpected receipt wait");
        },
      },
      hashes: { hash: (value) => value },
      messageDiagnostics: { retain },
    });

    const result = await processor.process({
      bearerCredential: "raw-credential",
      diagnosticRawMessage: message,
      normalizedMessage: message,
      requestedAt: "2026-07-19T10:00:00+09:00",
    });

    expect(result).toMatchObject(expected);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(retain).not.toHaveBeenCalled();
  });
});
