import type { CaptureApprovalActor } from "./captureAuthorizationInputPort";
import type { ForeignPayment } from "../../../../../household-finance/ledger/public";
import type { CaptureQuickEditSnapshot } from "./captureBranchSubmissionInputPort";

export type CaptureOriginChannel = "android-notification" | "ios-shortcut";

export type CaptureSourceEvidence =
  | {
      readonly kind: "android-registered-package";
      readonly sourceType: string;
      readonly packageName: string;
      readonly registryVersion: string;
    }
  | {
      readonly kind: "ios-shortcut-credential";
      readonly sourceType: "ios-shortcut";
      readonly credentialIdHash: string;
    };

export interface CapturePaymentObservation {
  readonly branchId: string;
  readonly observationType: "approval" | "cancellation";
  readonly amountInWon: number;
  readonly occurredLocalDate?: string;
  readonly occurredLocalTime?: string;
  readonly zoneId: "Asia/Seoul";
  readonly merchantEvidence: { readonly rawCandidate: string };
  readonly cardEvidence?: {
    readonly companyLabel: string;
    readonly maskedToken?: string;
  };
  readonly localCurrencyType?: "gyeonggi" | "daejeon" | "sejong";
  readonly dueDate?: string;
}

export interface CaptureBalanceObservation {
  readonly branchId: string;
  readonly currencyType: "gyeonggi" | "daejeon" | "sejong";
  readonly balanceInWon: number;
  readonly observedAt: string;
}

export interface CaptureEnvelopeInput {
  readonly contractVersion: "capture-envelope.v1";
  readonly observationId: string;
  readonly originChannel: CaptureOriginChannel;
  readonly sourceEvidence: CaptureSourceEvidence;
  readonly observedAt: string;
  readonly parser: {
    readonly parserId: string;
    readonly parserVersion: string;
  };
  readonly rawPayloadHash: string;
  readonly paymentObservation?: CapturePaymentObservation;
  readonly balanceObservation?: CaptureBalanceObservation;
}

export interface CaptureSubmissionCommand {
  /** 서버 원문 파서와 환율 조회로만 생성하며 공개 typed wire에서는 받지 않습니다. */
  readonly foreignPayment?: ForeignPayment;
  readonly actor: CaptureApprovalActor;
  readonly rootIdempotencyKey: string;
  readonly envelope: CaptureEnvelopeInput;
  /** 실제 raw ingress가 원 입력 전체에서 계산하며 공개 typed wire에서는 받지 않습니다. */
  readonly verifiedRawPayloadHash?: string;
  /** 서버 parser에서만 받는 원승인 총액이며 공개 wire 필드가 아닙니다. */
  readonly approvalAmountInWon?: number;
  /** 서버 parser가 결정하며 Android/iOS 공개 wire에서는 받지 않습니다. */
  readonly paymentKind?: "card" | "bill";
  /** 서버의 고지서 parser가 만든 청구 제목이며 공개 wire에서 받지 않습니다. */
  readonly parsedMemo?: string;
}

export interface QuickEditCategory {
  readonly categoryId: string;
  readonly name: string;
  readonly color: string;
}

export type CaptureSubmittedTransactionResult =
  | {
      readonly kind: "created";
      readonly transactionId: string;
      readonly editable: true;
      readonly captureLineageId: string;
      readonly aggregateVersion: number;
      /** 구버전 receipt replay는 Android의 단일 Query fallback을 사용합니다. */
      readonly quickEditSnapshot?: CaptureQuickEditSnapshot & {
        readonly categories?: readonly QuickEditCategory[];
        readonly nativeQuickEdit?: true;
      };
    }
  | {
      readonly kind: "duplicate";
      readonly existingTransactionId: string;
      readonly editable: boolean;
      readonly followUp:
        | {
            readonly kind: "outboxQueued";
            readonly eventType: "CaptureDuplicateObserved.v1";
            readonly eventId: string;
          }
        | { readonly kind: "notRequested" };
    }
  | { readonly kind: "cancelled"; readonly transactionIds: readonly string[] }
  | {
      readonly kind: "needsConfirmation";
      readonly captureLineageIds: readonly string[];
    }
  | { readonly kind: "notFound"; readonly resource: "cancellationTarget" }
  | { readonly kind: "rejected"; readonly code: string }
  | { readonly kind: "retryableFailure"; readonly code: string };

export type CaptureSubmittedBalanceResult =
  | {
      readonly kind: "recorded";
      readonly status: "created" | "updated" | "staleIgnored";
      readonly balanceId: string;
      readonly balanceVersion: number;
    }
  | { readonly kind: "rejected"; readonly code: string }
  | { readonly kind: "retryableFailure"; readonly code: string };

export interface CaptureSubmissionResult {
  readonly observationId: string;
  /** 암호문 저장으로 서버 처리가 끝나며 앱에서 기기 키로 내용을 확인한다. */
  readonly deviceProcessing?: "queued";
  /** 기기 전용 가구의 Android 신규 승인만 편집 대기를 시작한다. */
  readonly quickEditPending?: true;
  readonly transactionResult?: CaptureSubmittedTransactionResult;
  readonly balanceResult?: CaptureSubmittedBalanceResult;
  readonly completion: "terminal" | "partial-retryable";
}

export type CaptureSubmissionOutcome =
  | { readonly kind: "success"; readonly value: CaptureSubmissionResult }
  | {
      readonly kind: "conflict";
      readonly code: "IDEMPOTENCY_PAYLOAD_MISMATCH";
    }
  | { readonly kind: "Unauthenticated"; readonly code: "AUTH_REQUIRED" }
  | {
      readonly kind: "Forbidden";
      readonly code:
        | "HOUSEHOLD_REQUIRED"
        | "ACTOR_MISMATCH"
        | "CAPABILITY_REQUIRED";
    };

export interface CaptureSubmissionInputPort {
  /** 단축어 인증 후 서버가 해석한 자격 ID로, 요청 본문이나 보관할 명령에 포함하지 않는다. */
  submit(command: CaptureSubmissionCommand, credentialId?: string): Promise<CaptureSubmissionOutcome>;
}
