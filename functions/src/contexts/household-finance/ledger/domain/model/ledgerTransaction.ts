import type { ForeignPayment } from "./foreignPayment";
export type LedgerTransactionType = "expense" | "income";

export interface LedgerTransactionView {
  transactionId: string;
  householdId: string;
  transactionType: LedgerTransactionType;
  merchant: string;
  memo: string;
  tags?: string[];
  amountInWon: number;
  foreignPayment?: ForeignPayment;
  categoryId: string;
  accountingDate: string;
  localTime: string;
  cardDisplay: string;
  /** 거래에 표시하는 카드 구분입니다. 합치기 해제 시 대표 거래의 값을 따릅니다. */
  cardType: "manual" | "captured" | "recurring";
  localCurrencyType?: string;
  /** 최초 생성 경로입니다. 자동 수집은 구체적인 공급자 값을 보존합니다. */
  source?: string;
  recurringPlanId?: string;
  recurringTargetMonth?: string;
  creatorMemberId: string;
  lifecycleState: "active" | "superseded" | "deleted";
  deletedAt?: string;
  aggregateVersion: number;
  notificationRequest?: {
    requesterMemberId: string;
    requestedAt: string;
  };
}

export interface LedgerEvent {
  type: string;
  transactionId: string;
  originChannel?: "web-manual";
  creatorMemberId?: string;
  requesterMemberId?: string;
}

export type LedgerCommandResult =
  | { kind: "success"; value: LedgerTransactionView }
  | { kind: "validation-error"; code: string }
  | { kind: "conflict"; code: string; currentVersion?: number }
  | { kind: "not-found" }
  | { kind: "retryable-failure"; code: string };
