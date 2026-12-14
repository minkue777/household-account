import { createHash } from "node:crypto";

import { FieldValue, type Firestore } from "firebase-admin/firestore";

import type { ShortcutMessageDiagnosticPort } from "../../../contexts/payment-capture/shortcut-ingestion/application/ports/out/shortcutHttpInboundPorts";

const COLLECTION = "notification_debug_logs";
const DIAGNOSTIC_TYPE = "ios-shortcut-parser-rejection";

type DiagnosticInput = Parameters<ShortcutMessageDiagnosticPort["retain"]>[0];

function diagnosticId(input: DiagnosticInput): string {
  const rawMessageHash = createHash("sha256")
    .update(input.rawMessage, "utf8")
    .digest("hex");
  return createHash("sha256")
    .update(
      `${DIAGNOSTIC_TYPE}\u0000${input.credentialIdHash}\u0000${rawMessageHash}`,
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
    await this.database
      .collection(COLLECTION)
      .doc(diagnosticId(input))
      .set(
        {
          diagnosticType: DIAGNOSTIC_TYPE,
          parserOutcome: "rejected",
          parserRejectionCode: input.parserRejectionCode,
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
