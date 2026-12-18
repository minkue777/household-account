import type * as firestore from "firebase-admin/firestore";

import type {
  PortfolioRuntimeState,
  PortfolioRuntimeReadScope,
} from "../../../contexts/portfolio/core/application/ports/out/portfolioRuntimeStorePort";
import { mapAsset, mapOwnerProfiles, mapPlan, mapPosition } from "./firebasePortfolioRuntimeMappers";
import { stable, text } from "./firebasePortfolioRuntimeValues";
import { privateFieldNames } from "../privacy/fieldPolicy";
import { wasEncryptedField } from "../privacy/protectedFirestore";

export interface LoadedState {
  readonly state: PortfolioRuntimeState;
  readonly canonicalAssetIds: ReadonlySet<string>;
  readonly canonicalPositionIds: ReadonlySet<string>;
  readonly planIds: ReadonlySet<string>;
  readonly marketRefresh?: {
    readonly fieldsToProtect: ReadonlyMap<string, firestore.DocumentData>;
    readonly ownerRefRepairs: ReadonlySet<string>;
  };
}

async function refreshFieldsToProtect(
  transaction: firestore.Transaction,
  household: firestore.DocumentReference,
  documents: readonly firestore.DocumentSnapshot[],
) {
  const fields = new Map<string, firestore.DocumentData>();
  for (const document of documents) {
    const data = document.data();
    if (!data) continue;
    const names = privateFieldNames(document.ref.path, data).filter(name => !wasEncryptedField(document, name));
    if (!names.length) continue;
    // 평문이 남아 있을 때만 가구의 보호 여부를 한 번 확인합니다. 누락 필드는 채우지 않습니다.
    if (!fields.size && (await transaction.get(household)).get("encryptionVersion") !== 1) break;
    fields.set(document.ref.path, Object.fromEntries(names.map(name => [name, data[name]])));
  }
  return fields;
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
    const ownerRefRepairs = new Set<string>();
    const assets = assetSnapshot.docs.flatMap(document => {
      const canonical = document.data();
      const asset = mapAsset({ householdId, assetId: document.id, canonical, ownerProfiles });
      if (forMarketRefresh && asset && stable(canonical?.ownerRef) !== stable(asset.ownerRef)) {
        ownerRefRepairs.add(document.id);
      }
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
      return position === undefined ? [] : [position];
    });
    const automationPlans = planSnapshot.docs.flatMap(document => {
      const plan = mapPlan(householdId, document);
      return plan === undefined ? [] : [plan];
    });
    return {
      state: { assets, positions, ownerProfiles, automationPlans },
      ...(forMarketRefresh ? { marketRefresh: {
        fieldsToProtect: await refreshFieldsToProtect(transaction, household, [...assetSnapshot.docs, ...positionDocuments]),
        ownerRefRepairs,
      } } : {}),
      canonicalAssetIds: new Set(assetSnapshot.docs.map(({ id }) => id)),
      canonicalPositionIds: new Set(positionDocuments.map(({ id }) => id)),
      planIds: new Set(planSnapshot.docs.map(({ id }) => id)),
    };
  }
}
