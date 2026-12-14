import { createHash } from "node:crypto";

import { FieldValue, type Firestore, Timestamp } from "firebase-admin/firestore";

import type { ShortcutMessageDiagnosticPort } from "../../../contexts/payment-capture/shortcut-ingestion/application/ports/out/shortcutHttpInboundPorts";

const COLLECTION = "notification_debug_logs";
const MAX_SAMPLE_WINDOW_MS = 2 * 60 * 60 * 1000;

type DiagnosticInput = Parameters<ShortcutMessageDiagnosticPort["retain"]>[0];

function diagnosticId(input: DiagnosticInput): string {
  const rawMessageHash = createHash("sha256")
    .update(input.rawMessage, "utf8")
    .digest("hex");
  const outcomeKey =
    input.parserOutcome.kind === "accepted" ? "accepted" : "rejection";
  return createHash("sha256")
    .update(
      `ios-shortcut-parser-${outcomeKey}\u0000${input.credentialIdHash}\u0000${rawMessageHash}`,
      "utf8",
    )
    .digest("hex");
}

function diagnosticLines(value: string): readonly string[] {
  return value
    .split(/\r\n|[\n\r\u2028\u2029]/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * 인증된 iPhone Shortcut 원문을 파서 개선 기간에만 보존하는 서버 전용 Adapter입니다.
 */
export class FirebaseShortcutMessageDiagnosticAdapter
  implements ShortcutMessageDiagnosticPort
{
  constructor(private readonly database: Firestore) {}

  async retain(input: DiagnosticInput): Promise<void> {
    if (input.parserOutcome.kind === "notification-rejected") {
      const text = input.rawMessage.normalize("NFKC").replace(/[\s\p{Cf}]/gu, "");
      if (/인증|비밀번호|일회용|본인확인|로그인|보안코드|확인코드|otp|passcode|password|verificationcode|securitycode|bearer|(?:\d-?){13,}/iu.test(text)) return;

      // 대화방 제목과 줄바꿈이 달라도 지정된 테스트 문구만 한 번 기록한다.
      const ref = this.database.collection("households").doc(input.actor.householdId)
        .collection("shortcutNotificationDiagnostics").doc(input.credentialIdHash);
      const sample = await ref.get();
      if (!sample.createTime || !sample.updateTime || sample.get("rawMessage") !== undefined) return;
      const marker = sample.get("expectedText");
      if (typeof marker !== "string" || marker.length < 8 || !text.includes(marker)) return;
      const expiresAt = sample.get("expiresAt");
      if (!(expiresAt instanceof Timestamp) || expiresAt.toMillis() <= Date.now() ||
          expiresAt.toMillis() > sample.createTime.toMillis() + MAX_SAMPLE_WINDOW_MS) return;
      await ref.update({
        rawMessage: input.rawMessage,
        parserRejectionCode: input.parserOutcome.code,
        requestedAt: input.requestedAt,
      }, { lastUpdateTime: sample.updateTime });
      return;
    }

    const accepted = input.parserOutcome.kind === "accepted";
    await this.database
      .collection(COLLECTION)
      .doc(diagnosticId(input))
      .set(
        {
          diagnosticType: accepted
            ? "ios-shortcut-parser-accepted"
            : "ios-shortcut-parser-rejection",
          parserOutcome: input.parserOutcome.kind,
          ...(input.parserOutcome.kind === "rejected"
            ? { parserRejectionCode: input.parserOutcome.code }
            : {}),
          householdId: input.actor.householdId,
          memberId: input.actor.actingMemberId,
          packageName: "ios-shortcut",
          source: "ios-shortcut",
          sourceType: "ios-shortcut",
          title: "",
          text: input.normalizedMessage,
          bigText: "",
          textLines: diagnosticLines(input.normalizedMessage),
          fullText: input.rawMessage,
          normalizedText: input.normalizedMessage,
          credentialIdHash: `sha256:${input.credentialIdHash}`,
          payloadHash: `sha256:${input.payloadHash}`,
          rawMessageLength: input.rawMessage.length,
          normalizedMessageLength: input.normalizedMessage.length,
          postedAtMillis: Date.parse(input.requestedAt),
          observedAt: new Date(input.requestedAt),
          collectedAt: new Date().toISOString(),
          requestedAt: input.requestedAt,
          schemaVersion: 2,
          updatedAt: FieldValue.serverTimestamp(),
          createdAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
  }
}
