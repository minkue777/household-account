export interface DiagnosticActor {
  readonly householdId: string;
  readonly memberId: string;
}

export interface CaptureDeliveryFailure {
  readonly observationId: string;
  readonly stage: "SCOPE" | "ENQUEUE" | "QUEUE_READ" | "SUBMIT" | "LOCAL_COMMIT";
  readonly code: string;
}

export interface DiagnosticNotification {
  readonly packageName: string;
  readonly sourceType: string;
  readonly parserRejectionCode: string;
  readonly title: string;
  readonly text: string;
  readonly bigText: string;
  readonly textLines: readonly string[];
  readonly fullText: string;
  readonly postedAtMillis: number;
  readonly collectedAt: string;
  readonly captureFailure?: CaptureDeliveryFailure;
}

export interface DiagnosticDocument extends DiagnosticNotification {
  readonly diagnosticId: string;
  readonly householdId: string;
  readonly memberId: string;
}

export type DiagnosticBusinessOutcome = "Accepted" | "Ignored";

export type DiagnosticCollectionResult =
  | {
      readonly kind: "Collected";
      readonly diagnosticId: string;
      readonly businessOutcome: DiagnosticBusinessOutcome;
    }
  | {
      readonly kind: "Skipped";
      readonly reason: "ACTOR_REQUIRED" | "SOURCE_NOT_REGISTERED" | "EXCLUDED" | "PARSED";
      readonly parserCode?: string;
      readonly businessOutcome: DiagnosticBusinessOutcome;
    }
  | {
      readonly kind: "BestEffortFailure";
      readonly code: "DIAGNOSTIC_WRITE_FAILED";
      readonly businessOutcome: DiagnosticBusinessOutcome;
    };

export interface DiagnosticRetentionInputPort {
  collect(input: {
    readonly actor?: DiagnosticActor;
    readonly notification: Omit<DiagnosticNotification, "sourceType" | "fullText" | "parserRejectionCode">;
    readonly businessOutcome: DiagnosticBusinessOutcome;
  }): Promise<DiagnosticCollectionResult>;
}
