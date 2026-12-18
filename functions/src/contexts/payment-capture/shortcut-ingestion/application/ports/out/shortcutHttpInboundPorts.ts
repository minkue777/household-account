import type { ShortcutCardMessageParseResult } from "../../../domain/model/shortcutCardMessage";
import type {
  ShortcutHttpAuthorizationDecision,
  ShortcutHttpPaymentIntakeResult,
  ShortcutHttpRequestProcessingResult,
} from "../../../domain/model/shortcutHttpInbound";
import type { CardNotificationStatus, ShortcutCredentialActor } from "../../../domain/model/shortcutCredentialLifecycle";

export interface ShortcutHttpCredentialAuthorizationPort {
  authorize(input: {
    readonly bearerCredential: string | null;
    readonly requestedAt: string;
  }): Promise<ShortcutHttpAuthorizationDecision>;
}

export interface ShortcutHttpMessageParserPort {
  parse(input: {
    readonly message: string;
    readonly receivedAt: string;
    readonly zoneId: "Asia/Seoul";
  }): ShortcutCardMessageParseResult;
}

/** 인증 후 파서가 거부한 문자·카드 알림의 원문과 거부 사유만 임시 보존합니다. */
export interface ShortcutMessageDiagnosticPort {
  retain(input: {
    readonly actor: ShortcutCredentialActor;
    readonly credentialIdHash: string;
    readonly payloadHash: string;
    readonly rawMessage: string;
    readonly normalizedMessage: string;
    readonly parserRejectionCode: Extract<ShortcutCardMessageParseResult, { kind: "Rejected" }>["code"];
    readonly requestedAt: string;
  }): Promise<void>;
}

export interface ShortcutHttpPaymentIntakePort {
  submit(input: {
    readonly commandId: string;
    readonly credentialId: string;
    readonly payloadHash: string;
    readonly requestedAt: string;
    readonly actor: ShortcutCredentialActor;
    readonly v1ReceiptSuffix?: string;
    readonly parsed: Exclude<ShortcutCardMessageParseResult, { kind: "Rejected" | "Classified" }>;
  }): Promise<ShortcutHttpPaymentIntakeResult>;
}

export type ShortcutHttpReceiptClaimResult =
  | { readonly kind: "claimed"; readonly leaseToken: string; readonly receivedAt?: string }
  | {
      readonly kind: "completed";
      readonly result: ShortcutHttpRequestProcessingResult;
    }
  | { readonly kind: "in-progress" }
  | { readonly kind: "payload-mismatch" };

export interface ShortcutHttpReceiptPort {
  claim(input: {
    readonly receiptKey: string;
    readonly payloadHash: string;
    readonly receivedAt?: string;
    readonly householdId?: string;
  }): Promise<ShortcutHttpReceiptClaimResult>;
  finish(input: {
    readonly receiptKey: string;
    readonly leaseToken: string;
    readonly result?: ShortcutHttpRequestProcessingResult;
    readonly cardNotification?: {
      readonly credentialId: string;
      readonly status: CardNotificationStatus;
    };
  }): Promise<boolean>;
  waitForCompletion(
    receiptKey: string,
  ): Promise<ShortcutHttpRequestProcessingResult>;
}

export interface ShortcutHttpHashPort {
  hash(value: string): string;
}

export interface ShortcutHttpCredentialGatePort {
  evaluate(credentialId: string): Promise<
    | { readonly kind: "allowed" }
    | { readonly kind: "rate-limited" }
    | { readonly kind: "quota-exceeded" }
  >;
}

export interface ShortcutHttpIngressGatePort {
  evaluateIp(remoteAddress: string): Promise<
    | { readonly kind: "allowed" }
    | { readonly kind: "rate-limited" }
    | { readonly kind: "quota-exceeded" }
  >;
}
