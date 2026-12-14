import { describe, expect, it, vi } from "vitest";

import { FirebaseShortcutMessageDiagnosticAdapter } from "../../src/adapters/firebase/payment-capture/firebaseShortcutMessageDiagnostic";

describe("FirebaseShortcutMessageDiagnosticAdapter", () => {
  it.each(["[Web발신]", "[카드알림]"])("파서가 거부한 %s 원문과 거부 코드를 관리자 전용 진단 문서로 보존한다", async (marker) => {
    const set = vi.fn(async (_value: unknown, _options: unknown) => undefined);
    const doc = vi.fn(() => ({ set }));
    const collection = vi.fn(() => ({ doc }));
    const adapter = new FirebaseShortcutMessageDiagnosticAdapter({
      collection,
    } as never);
    const rawMessage =
      ` \r\n${marker}\r허유재병원\u2028177,660원 승인\n김*지 롯데5*5* \n`;

    await adapter.retain({
      actor: {
        principalUid: "principal-minji",
        householdId: "household-minji",
        actingMemberId: "member-minji",
        capabilities: ["paymentCapture:submit"],
      },
      credentialIdHash: "credential-hash",
      payloadHash: "payload-hash",
      rawMessage,
      normalizedMessage: rawMessage.trim(),
      parserRejectionCode: "UNSUPPORTED_MESSAGE",
      requestedAt: "2026-08-03T01:42:02.614Z",
    });

    expect(collection).toHaveBeenCalledWith("notification_debug_logs");
    expect(doc).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{64}$/u));
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnosticType: "ios-shortcut-parser-rejection",
        parserOutcome: "rejected",
        householdId: "household-minji",
        memberId: "member-minji",
        sourceType: "ios-shortcut",
        fullText: rawMessage,
        normalizedText: rawMessage.trim(),
        schemaVersion: 2,
        parserRejectionCode: "UNSUPPORTED_MESSAGE",
        credentialIdHash: "sha256:credential-hash",
        payloadHash: "sha256:payload-hash",
        textLines: [
          marker,
          "허유재병원",
          "177,660원 승인",
          "김*지 롯데5*5*",
        ],
      }),
      { merge: true },
    );
  });

  it("같은 credential과 payload는 동일 진단 문서 ID를 사용한다", async () => {
    const ids: string[] = [];
    const adapter = new FirebaseShortcutMessageDiagnosticAdapter({
      collection: () => ({
        doc: (id: string) => {
          ids.push(id);
          return { set: async () => undefined };
        },
      }),
    } as never);
    const input = {
      actor: {
        principalUid: "principal-minji",
        householdId: "household-minji",
        actingMemberId: "member-minji",
        capabilities: ["paymentCapture:submit"] as const,
      },
      credentialIdHash: "credential-hash",
      payloadHash: "payload-hash",
      rawMessage: "지원하지 않는 원문",
      normalizedMessage: "지원하지 않는 원문",
      parserRejectionCode: "UNSUPPORTED_MESSAGE" as const,
      requestedAt: "2026-08-03T01:42:02.614Z",
    };

    await adapter.retain(input);
    await adapter.retain(input);

    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe("ae60ee4d554ea6013c6dc4ef5a61613877fffdaca5b3b0792d279cc53164f17d");
    expect(ids[0]).toBe(ids[1]);
  });
});
