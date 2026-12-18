import type * as firestore from "firebase-admin/firestore";

import type {
  PortfolioRuntimeState,
  PortfolioRuntimeReadScope,
} from "../../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { mapAsset, mapOwnerProfiles, mapPlan, mapPosition } from "./firebasePortfolioRuntimeMappers";
import { text } from "./firebasePortfolioRuntimeValues";
import type { RepairSource } from "../privacy/protectedFirestore";

export interface LoadedState {
  readonly state: PortfolioRuntimeState;
  readonly canonicalAssetIds: ReadonlySet<string>;
  readonly canonicalPositionIds: ReadonlySet<string>;
  readonly planIds: ReadonlySet<string>;
  readonly marketRefresh?: ReadonlyMap<string, RepairSource>;
}

export class FirebasePortfolioRuntimeStateLoader {
  constructor(private readonly database: firestore.Firestore) {}

  async load(
    transaction: firestore.Transaction,
    householdId: string,
    scope: PortfolioRuntimeReadScope = {},
    forMarketRefresh = false,
  ): Promise<LoadedState> {
    const household = this.database.collection("households").doc(householdId);
    const assetCollection = household.collection("assets");
    const [assetSnapshot, profileSnapshot, planSnapshot, positionSnapshot] = await Promise.all([
      scope.assetId === undefined
        ? transaction.get(assetCollection)
        : transaction.get(assetCollection.doc(scope.assetId)).then(document => ({ docs: document.exists ? [document] : [] })),
      scope.ownerProfiles === false
        ? Promise.resolve({ docs: [] })
        : transaction.get(household.collection("assetOwnerProfiles")),
      scope.automationPlans === false
        ? Promise.resolve({ docs: [] })
        : transaction.get(scope.assetId === undefined
          ? household.collection("assetAutomationPlans")
          : household.collection("assetAutomationPlans").where("assetId", "==", scope.assetId)),
      scope.positions === false
        ? Promise.resolve({ docs: [] })
        : transaction.get(scope.assetId === undefined
          ? this.database.collectionGroup("positions").where("householdId", "==", householdId)
          : assetCollection.doc(scope.assetId).collection("positions")),
    ]);
    const ownerProfiles = mapOwnerProfiles(householdId, profileSnapshot.docs);
    const marketRefresh = forMarketRefresh ? new Map<string, RepairSource>() : undefined;
    const assets = assetSnapshot.docs.flatMap(document => {
      const canonical = document.data();
      const asset = mapAsset({ householdId, assetId: document.id, canonical, ownerProfiles });
      if (asset && canonical) marketRefresh?.set(document.ref.path, { snapshot: document, original: canonical });
      return asset === undefined ? [] : [asset];
    });
    const assetIds = new Set(assets.map(asset => asset.assetId));
    // A group query's householdId field is not proof of its canonical parent.
    const positionDocuments = positionSnapshot.docs.filter(document => {
      const parent = document.ref.parent.parent;
      return parent !== null && assetIds.has(parent.id) &&
        parent.path === `${assetCollection.path}/${parent.id}`;
    });
    const positions = positionDocuments.flatMap(document => {
      const data = document.data();
      const position = mapPosition({
        householdId,
        assetId: document.ref.parent.parent!.id,
        positionId: document.id,
        sourceKind: text(data, "positionKind") === "crypto" ? "crypto" : "stock",
        canonical: data,
      });
      if (position) marketRefresh?.set(document.ref.path, { snapshot: document, original: data });
      return position === undefined ? [] : [position];
    });
    const automationPlans = planSnapshot.docs.flatMap(document => {
      const plan = mapPlan(householdId, document);
      return plan === undefined ? [] : [plan];
    });
    return {
      state: { assets, positions, ownerProfiles, automationPlans },
      ...(marketRefresh && { marketRefresh }),
      canonicalAssetIds: new Set(assetSnapshot.docs.map(({ id }) => id)),
      canonicalPositionIds: new Set(positionDocuments.map(({ id }) => id)),
      planIds: new Set(planSnapshot.docs.map(({ id }) => id)),
    };
  }
}
