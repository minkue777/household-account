import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type {
  PortfolioCommandMetadata,
  PortfolioRuntimeMutation,
} from "../../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { seoulDate } from "../../../contexts/portfolio/automation/domain/value-objects/localDate";
import { FirebaseTransactionalOutbox } from "../outbox/firebaseTransactionalOutbox";
import { updateWithPlaintextRepair } from "../privacy/protectedFirestore";
import {
  canonicalAssetDocument,
  canonicalPositionDocument,
  planDocument,
} from "./firebasePortfolioRuntimeDocuments";
import { hash, holdingVersion, stable } from "./firebasePortfolioRuntimeValues";
import { isDeviceOnlyHousehold } from "../privacy/deviceOnly";
import type { LoadedState } from "./firebasePortfolioRuntimeStateLoader";

export class FirebasePortfolioRuntimeMutationWriter {
  constructor(private readonly database: firestore.Firestore) {}

  writeMutation(
    transaction: firestore.Transaction,
    metadata: PortfolioCommandMetadata,
    before: LoadedState,
    mutation: PortfolioRuntimeMutation,
  ): void {
    if (!mutation.writes) return;
    const deviceOnly = isDeviceOnlyHousehold(metadata.householdId);
    const household = this.database
      .collection("households")
      .doc(metadata.householdId);
    const beforeAssets = new Map(
      before.state.assets.map((asset) => [asset.assetId, asset]),
    );
    for (const asset of mutation.state.assets) {
      const previous = beforeAssets.get(asset.assetId);
      if (previous === asset || (previous?.aggregateVersion === asset.aggregateVersion && stable(previous) === stable(asset))) continue;
      const canonicalCreated = !before.canonicalAssetIds.has(asset.assetId);
      const canonicalReference = household.collection("assets").doc(asset.assetId);
      const refresh = before.marketRefresh?.get(canonicalReference.path);
      if (canonicalCreated) {
        transaction.create(
          canonicalReference,
          canonicalAssetDocument(asset, true),
        );
      } else if (refresh && previous) {
        // 시세 갱신으로 수량·메모 등을 재암호화하거나 구형 문서에 기본값을 덮어쓰지 않습니다.
        updateWithPlaintextRepair(transaction, refresh, {
          ...(stable(refresh.original.ownerRef) !== stable(asset.ownerRef) ? { ownerRef: asset.ownerRef } : {}),
          ...(asset.currentBalance === previous.currentBalance ? {} : { currentBalance: asset.currentBalance }),
          ...(asset.costBasis === previous.costBasis ? {} : { costBasis: asset.costBasis ?? FieldValue.delete() }),
          aggregateVersion: asset.aggregateVersion,
          ...(deviceOnly ? { quoteVersionRange: { from: holdingVersion(refresh.original), to: asset.aggregateVersion } } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        transaction.set(
          canonicalReference,
          canonicalAssetDocument(asset, false),
          { merge: true },
        );
      }
    }

    const beforePositions = new Map(
      before.state.positions.map((position) => [position.positionId, position]),
    );
    for (const position of mutation.state.positions) {
      const previous = beforePositions.get(position.positionId);
      if (previous === position || (previous?.aggregateVersion === position.aggregateVersion && stable(previous) === stable(position))) continue;
      const canonicalReference = household
        .collection("assets")
        .doc(position.assetId)
        .collection("positions")
        .doc(position.positionId);
      const canonicalCreated = !before.canonicalPositionIds.has(position.positionId);
      const refresh = before.marketRefresh?.get(canonicalReference.path);
      if (canonicalCreated) {
        transaction.create(
          canonicalReference,
          canonicalPositionDocument(position, true),
        );
      } else if (refresh && previous) {
        updateWithPlaintextRepair(transaction, refresh, {
          // 환율·달러 가격이 섞이지 않도록 시세 객체 전체를 바꾸고 구형 현재가를 지웁니다.
          ...(stable(position.lastQuote) === stable(previous.lastQuote) ? {} : {
            lastQuote: position.lastQuote ?? FieldValue.delete(),
            currentPrice: FieldValue.delete(),
          }),
          ...(position.quoteAsOf === previous.quoteAsOf ? {} : { quoteAsOf: position.quoteAsOf ?? FieldValue.delete() }),
          aggregateVersion: position.aggregateVersion,
          ...(deviceOnly ? { quoteVersionRange: { from: holdingVersion(refresh.original), to: position.aggregateVersion } } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        // 종목과 시세는 한 묶음으로 교체해야 이전 달러 가격·환율 정보가 섞이지 않습니다.
        transaction.update(canonicalReference, canonicalPositionDocument(position, false));
      }
      if (
        previous === undefined ||
        previous.quantity !== position.quantity ||
        previous.lifecycleState !== position.lifecycleState
      ) {
        const snapshotId = hash(
          `${metadata.commandId}\u0000${position.positionId}\u0000quantity`,
        );
        transaction.create(
          household
            .collection("assets")
            .doc(position.assetId)
            .collection("positionHistory")
            .doc(snapshotId),
          {
            snapshotId,
            householdId: metadata.householdId,
            assetId: position.assetId,
            positionId: position.positionId,
            instrument: {
              market: position.market,
              ...(position.exchange === undefined
                ? {}
                : { exchange: position.exchange }),
              instrumentType: position.instrumentType.toLocaleUpperCase("en-US"),
              code: position.instrumentCode,
              currency: position.currency,
            },
            snapshotDate: seoulDate(metadata.occurredAt),
            quantity:
              position.lifecycleState === "deleted" ? 0 : position.quantity,
            observedAt: metadata.occurredAt,
            sourceVersion: position.aggregateVersion,
            operation:
              previous === undefined
                ? "added"
                : position.lifecycleState === "deleted"
                  ? "deleted"
                  : "quantity-changed",
            schemaVersion: 1,
            createdAt: FieldValue.serverTimestamp(),
          },
        );
      }
    }

    const beforePlans = new Map(
      before.state.automationPlans.map((plan) => [plan.planId, plan]),
    );
    for (const plan of mutation.state.automationPlans) {
      const previous = beforePlans.get(plan.planId);
      if (previous === plan || (previous !== undefined && stable(previous) === stable(plan))) continue;
      const reference = household
        .collection("assetAutomationPlans")
        .doc(plan.planId);
      if (!before.planIds.has(plan.planId)) {
        transaction.create(reference, planDocument(plan, true));
        if (plan.activationMonthDisposition === "included") {
          const targetMonth = plan.firstActivatedOn.slice(0, 7);
          const executionKey = `${plan.householdId}:${plan.assetId}:${plan.operation}:${targetMonth}`;
          const executionHash = hash(executionKey);
          const executionId = `automation-execution-${executionHash}`;
          const asset = mutation.state.assets.find(item => item.assetId === plan.assetId)!;
          transaction.create(household.collection("assetAutomationExecutions").doc(executionHash), {
            executionId, executionKey, occurrenceId: metadata.commandId, householdId: plan.householdId,
            planId: plan.planId, assetId: plan.assetId, operation: plan.operation, targetMonth,
            appliedRevision: plan.currentRevision, appliedAmountInWon: 0, balanceDeltaInWon: 0,
            resultingBalanceInWon: asset.currentBalance, resultingAssetVersion: asset.aggregateVersion,
            status: "included", reason: "included-in-current-balance", processedAt: metadata.occurredAt,
            schemaVersion: 1, createdAt: FieldValue.serverTimestamp(),
          });
          transaction.create(household.collection("assetAutomationExecutionReceipts").doc(executionHash), {
            receiptId: executionHash, executionId, executionKey, occurrenceId: metadata.commandId,
            householdId: plan.householdId, resultingAssetVersion: asset.aggregateVersion,
            status: "completed", terminalAt: metadata.occurredAt, schemaVersion: 1, createdAt: FieldValue.serverTimestamp(),
          });
        }
      } else {
        transaction.set(reference, planDocument(plan, false), { merge: true });
      }
      if (
        previous === undefined ||
        previous.currentRevision !== plan.currentRevision
      ) {
        const resumed = previous?.status === "suspended" || previous?.status === "recovering-before-stop";
        transaction.create(
          household
            .collection("assetAutomationPlanRevisions")
            .doc(`${plan.planId}_${plan.currentRevision}`),
          {
            revisionId: `${plan.planId}_${plan.currentRevision}`,
            planId: plan.planId,
            householdId: plan.householdId,
            assetId: plan.assetId,
            operation: plan.operation,
            revision: plan.currentRevision,
            effectiveFrom: plan.updatedAt,
            ...(plan.stopEffectiveAt ? { change: "suspend" } : resumed ? { change: "resume" } : {}),
            ...(resumed && previous.stopEffectiveAt ? { stopEffectiveAt: previous.stopEffectiveAt } : {}),
            amountInWon: plan.amountInWon,
            configuredDay: plan.configuredDay,
            ...(plan.repaymentMethod === undefined
              ? {}
              : { repaymentMethod: plan.repaymentMethod }),
            ...(plan.annualInterestRate === undefined
              ? {}
              : { annualInterestRate: plan.annualInterestRate }),
            schemaVersion: 1,
            createdAt: FieldValue.serverTimestamp(),
          },
        );
      }
    }

    const outbox = new FirebaseTransactionalOutbox(this.database);
    for (const event of mutation.events) {
      outbox.append(transaction, {
        eventId: hash(
          `${metadata.commandId}\u0000${event.eventType}\u0000${event.aggregateId}\u0000${event.aggregateVersion}`,
        ),
        eventType: event.eventType,
        householdId: metadata.householdId,
        aggregateId: event.aggregateId,
        aggregateVersion: event.aggregateVersion,
        occurredAt: metadata.occurredAt,
        correlationId: metadata.commandId,
        causationId: metadata.commandId,
        payload: event.payload,
      });
    }
  }
}
