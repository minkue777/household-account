import type * as firestore from "firebase-admin/firestore";

import type {
  PortfolioAtomicResult,
  PortfolioCommandMetadata,
  PortfolioCommandResult,
  PortfolioRefreshLeaseResult,
  PortfolioRuntimeMutation,
  PortfolioRuntimeState,
  PortfolioRuntimeReadScope,
  PortfolioRuntimeStorePort,
} from "../../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import {
  receiptDocument,
  receiptReference,
} from "./firebasePortfolioRuntimeDocuments";
import { FirebasePortfolioRefreshLease } from "./firebasePortfolioRefreshLease";
import { FirebasePortfolioRuntimeMutationWriter } from "./firebasePortfolioRuntimeMutationWriter";
import { FirebasePortfolioRuntimeStateLoader } from "./firebasePortfolioRuntimeStateLoader";
import { activePortfolioHousehold } from "./firebasePortfolioRuntimeValues";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";

/** Firebase composition root for the portfolio runtime persistence port. */
export class FirebasePortfolioRuntimeStore implements PortfolioRuntimeStorePort {
  private readonly loader: FirebasePortfolioRuntimeStateLoader;
  private readonly writer: FirebasePortfolioRuntimeMutationWriter;
  private readonly refreshLease: FirebasePortfolioRefreshLease;

  constructor(private readonly database: firestore.Firestore) {
    this.loader = new FirebasePortfolioRuntimeStateLoader(database);
    this.writer = new FirebasePortfolioRuntimeMutationWriter(database);
    this.refreshLease = new FirebasePortfolioRefreshLease(database);
  }

  async transact(
    metadata: PortfolioCommandMetadata,
    decide: (state: PortfolioRuntimeState) => PortfolioRuntimeMutation,
    scope?: PortfolioRuntimeReadScope,
  ): Promise<PortfolioAtomicResult> {
    const receipt = receiptReference(this.database, metadata);
    try {
      return await this.database.runTransaction(async (transaction) => {
        const recorded = (await transaction.get(receipt)).data();
        if (recorded) {
          if (recorded.payloadFingerprint !== metadata.payloadFingerprint) {
            return { kind: "payload-mismatch" } as const;
          }
          if (recorded.status !== "pending") return {
            kind: "replayed",
            value: recorded.result as PortfolioCommandResult,
          } as const;
        }
        const refresh = metadata.commandName === "portfolio.refresh-market-values.v1";
        if (refresh && metadata.principalUid === "system:asset-valuation-daily") {
          const house = await transaction.get(this.database.collection("households").doc(metadata.householdId));
          if (!activePortfolioHousehold(house.data())) return {
            kind: "committed", value: { kind: "success", value: { skippedReason: "HOUSEHOLD_NOT_ACTIVE" } },
          } as const;
        }
        // 미처리 마감은 아직 이 가구의 원본 수량과 잔액을 참조합니다. 시세만 갱신하는 경우는 허용합니다.
        if (!refresh && isDeviceOnlyHousehold(metadata.householdId)) {
          const pending = await transaction.get(this.database.collection("households").doc(metadata.householdId)
            .collection("deviceMarketClosings").where("status", "==", "pending").limit(1).select("localDate"));
          if (!pending.empty) return {
            kind: "committed", value: { kind: "error", code: "DEVICE_SETTLEMENT_REQUIRED", retryable: true },
          } as const;
        }
        const loaded = await this.loader.load(transaction, metadata.householdId, scope, refresh);
        const mutation = decide(loaded.state);
        this.writer.writeMutation(transaction, metadata, loaded, mutation);
        const pending = mutation.value.kind === "error" ? mutation.value.retryable === true
          : typeof mutation.value.value.failedCount === "number" && mutation.value.value.failedCount > 0;
        const completedTargetKeys = mutation.value.kind === "success"
          ? mutation.value.value.completedTargetKeys ?? []
          : recorded?.completedTargetKeys ?? recorded?.result?.value?.completedTargetKeys ?? [];
        transaction.set(receipt, pending
          ? { householdId: metadata.householdId, payloadFingerprint: metadata.payloadFingerprint, result: mutation.value, completedTargetKeys, status: "pending", updatedAt: metadata.occurredAt }
          : receiptDocument(metadata, mutation.value));
        return { kind: "committed", value: mutation.value } as const;
      });
    } catch (caught) {
      console.error("Portfolio transaction failed", caught);
      return { kind: "commit-failed" };
    }
  }

  async readState(householdId: string, scope?: PortfolioRuntimeReadScope): Promise<PortfolioRuntimeState> {
    return this.database.runTransaction(async (transaction) =>
      (await this.loader.load(transaction, householdId, scope)).state,
      { readOnly: true },
    );
  }

  acquireRefreshLease(
    metadata: PortfolioCommandMetadata,
    scopeKey: string,
  ): Promise<PortfolioRefreshLeaseResult> {
    return this.refreshLease.acquire(metadata, scopeKey);
  }

  releaseRefreshLease(
    metadata: PortfolioCommandMetadata,
    scopeKey: string,
  ): Promise<void> {
    return this.refreshLease.release(metadata, scopeKey);
  }
}
