import type * as firestore from "firebase-admin/firestore";

import { safeIntegerAmount } from "../../../../operations/migration/public";
import { calculatePositionAmounts } from "../../../../contexts/portfolio/holdings/public";
import {
  candidateDraft,
  createdAndUpdated,
  legacySchemaInScope,
  lifecycle,
  migrationIssue,
  numberValue,
  positiveInteger,
  rawSha256,
  text,
  type MigrationDocumentData,
  type RuntimeMigrationCandidateDraft,
  type RuntimeMigrationCollectorIssue,
  type RuntimeMigrationCollectorResult,
  type RuntimeMigrationCollectorScope,
} from "./runtimeMigrationCollectorContract";

const VALID_MARKETS = new Set(["KRX", "US", "KOFIA_FUND", "UNRESOLVED"]);
const MANUAL_HOLDING_TYPES = new Set(["bond", "cash", "manual"]);

export interface PortfolioPositionRuntimeMigrationCollectorInput
  extends RuntimeMigrationCollectorScope {
  readonly legacyAssets: readonly firestore.QueryDocumentSnapshot[];
  readonly legacyStocks: readonly firestore.QueryDocumentSnapshot[];
  readonly legacyCrypto: readonly firestore.QueryDocumentSnapshot[];
  readonly canonicalAssets: ReadonlyMap<string, MigrationDocumentData>;
  readonly loadExistingPositionPaths: (paths: readonly string[]) => Promise<ReadonlySet<string>>;
}

export async function collectPortfolioPositionRuntimeMigration(
  input: PortfolioPositionRuntimeMigrationCollectorInput,
): Promise<RuntimeMigrationCollectorResult> {
  const drafts: RuntimeMigrationCandidateDraft[] = [];
  const unresolved: RuntimeMigrationCollectorIssue[] = [];
  const assetIds = new Set([...input.canonicalAssets.keys(), ...input.legacyAssets.map(asset => asset.id)]);
  const paths = new Set<string>();
  const sources = [
    ...input.legacyStocks.map((snapshot) => ({ snapshot, kind: "stock" as const })),
    ...input.legacyCrypto.map((snapshot) => ({ snapshot, kind: "crypto" as const })),
  ].map(({ snapshot, kind }) => {
    const data = snapshot.data();
    const inScope = legacySchemaInScope(data);
    const assetId = text(data, "assetId") || input.mappings.positionAssets?.[snapshot.id] || "";
    const targetPath = inScope && assetId !== "" && assetIds.has(assetId)
      ? `${input.householdPath}/assets/${assetId}/positions/${snapshot.id}` : undefined;
    if (targetPath) paths.add(targetPath);
    return { snapshot, kind, data, inScope, assetId, targetPath };
  });
  const existing = paths.size ? await input.loadExistingPositionPaths([...paths]) : new Set<string>();

  // 조회 경로만 합치고 오류와 후보는 주식·코인 원본 순서대로 판정합니다.
  for (const { snapshot, kind, data, inScope, assetId, targetPath } of sources) {
    if (!inScope) {
      unresolved.push(
        migrationIssue({
          code: "SOURCE_DOCUMENT_INVALID",
          sourceCollection: snapshot.ref.parent.id,
          reference: snapshot.ref.path,
          detailCode: "SOURCE_SCHEMA_OUTSIDE_SCOPE",
        }),
      );
      continue;
    }
    if (assetId === "") {
      unresolved.push(
        migrationIssue({
          code: "POSITION_ASSET_MAPPING_REQUIRED",
          sourceCollection: snapshot.ref.parent.id,
          reference: snapshot.ref.path,
          requiredManifestField: "positionAssets",
        }),
      );
      continue;
    }
    if (targetPath === undefined) {
      unresolved.push(
        migrationIssue({
          code: "POSITION_ASSET_MAPPING_REQUIRED",
          sourceCollection: snapshot.ref.parent.id,
          reference: snapshot.ref.path,
          requiredManifestField: "positionAssets",
          detailCode: "ASSET_NOT_IN_SCOPE",
        }),
      );
      continue;
    }
    if (existing.has(targetPath)) continue;
    const rawMarket = text(data, "market");
    const market =
      kind === "crypto"
        ? "UPBIT_KRW"
        : VALID_MARKETS.has(rawMarket)
          ? rawMarket
          : input.mappings.positionMarkets?.[snapshot.id];
    if (market === undefined) {
      unresolved.push(
        migrationIssue({
          code: "POSITION_MARKET_MAPPING_REQUIRED",
          sourceCollection: snapshot.ref.parent.id,
          reference: snapshot.ref.path,
          requiredManifestField: "positionMarkets",
        }),
      );
      continue;
    }
    const storedCode = text(
      data,
      kind === "stock" ? "stockCode" : "marketCode",
    ).toUpperCase();
    const name = text(data, kind === "stock" ? "stockName" : "coinName");
    const holdingType = text(data, "holdingType");
    const code =
      storedCode !== ""
        ? storedCode
        : kind === "stock" && MANUAL_HOLDING_TYPES.has(holdingType)
          ? `LEGACY:${holdingType.toUpperCase()}:${snapshot.id}`
          : "";
    if (code === "" || name === "") {
      unresolved.push(
        migrationIssue({
          code: "SOURCE_DOCUMENT_INVALID",
          sourceCollection: snapshot.ref.parent.id,
          reference: snapshot.ref.path,
          detailCode: "POSITION_INSTRUMENT_MISSING",
        }),
      );
      continue;
    }
    const quantity = Math.max(0, numberValue(data, 0, "quantity"));
    const averagePriceInWon = Math.max(
      0,
      numberValue(data, 0, "averagePriceInWon", "avgPrice"),
    );
    const rawPrice = data.currentPrice;
    const currentPrice = typeof rawPrice === "number" && Number.isFinite(rawPrice) && rawPrice >= 0
      ? rawPrice : undefined;
    const priceScale = Math.max(1, numberValue(data, 1, "priceScale"));
    const amountInWon = safeIntegerAmount(
      Math.round(calculatePositionAmounts({ quantity, averagePrice: averagePriceInWon, currentPrice, priceScale }).evaluatedAmount),
    );
    const timestamps = createdAndUpdated(data, input.plannedAt);
    const currency = text(data, "currency") === "USD" ? "USD" : "KRW";
    const instrumentType =
      kind === "crypto"
        ? "crypto"
        : MANUAL_HOLDING_TYPES.has(holdingType)
          ? holdingType
        : ["stock", "etf", "etn", "fund"].includes(
              text(data, "instrumentType"),
            )
          ? text(data, "instrumentType")
          : "stock";
    drafts.push(
      candidateDraft(snapshot, {
        targetPath,
        targetData: {
          positionId: snapshot.id,
          householdId: input.scope.householdId,
          assetId,
          positionKind: kind,
          instrumentCode: code,
          instrumentName: name,
          instrumentType,
          market,
          currency,
          ...(kind === "stock"
            ? { holdingType: holdingType || "stock" }
            : {}),
          instrument: {
            market,
            instrumentType: instrumentType.toUpperCase(),
            code,
            name,
            currency,
            priceScale,
          },
          quantity,
          averagePriceInWon,
          priceScale,
          ...(currentPrice !== undefined
            ? {
                lastQuote: {
                  priceInWon: currentPrice,
                  observedAt: text(data, "quoteAsOf") || timestamps.updatedAt,
                  provider: "legacy-observed",
                },
              }
            : {}),
          lifecycleState: lifecycle(data),
          aggregateVersion: Math.max(
            1,
            positiveInteger(data, 1, "aggregateVersion"),
          ),
          schemaVersion: 1,
          ...timestamps,
        },
        action: "create",
        amountInWon,
        sourceAmountInWon: amountInWon,
        logicalCollection: "position",
      }),
    );
    const snapshotId = rawSha256(`migration-initial\u0000${input.scope.migrationId}\u0000${snapshot.ref.path}`);
    drafts.push(candidateDraft(snapshot, {
      targetPath: `${input.householdPath}/assets/${assetId}/positionHistory/${snapshotId}`,
      targetData: {
        snapshotId, householdId: input.scope.householdId, assetId, positionId: snapshot.id,
        instrument: { market, instrumentType: instrumentType.toUpperCase(), code, currency },
        snapshotDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(input.plannedAt)),
        observedAt: input.plannedAt, quantity: lifecycle(data) === "deleted" ? 0 : quantity,
        sourceVersion: Math.max(1, positiveInteger(data, 1, "aggregateVersion")), operation: "added",
        schemaVersion: 1, createdAt: input.plannedAt,
      },
      action: "create", logicalCollection: "position-history", amountInWon: 0, sourceAmountInWon: amountInWon,
    }));
  }

  return { drafts, unresolved };
}
