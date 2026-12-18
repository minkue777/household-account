import type * as firestore from "firebase-admin/firestore";

import { homeCards } from "../../../../platform/home-preferences/domain/homeSummary";
import {
  candidateDraft,
  createdAndUpdated,
  fieldsMatch,
  migrationIssue,
  objectValue,
  positiveInteger,
  type RuntimeMigrationCandidateDraft,
  type RuntimeMigrationCollectorIssue,
  type RuntimeMigrationCollectorResult,
  type RuntimeMigrationCollectorScope,
} from "./runtimeMigrationCollectorContract";

export interface PreferencesRuntimeMigrationCollectorInput
  extends RuntimeMigrationCollectorScope {
  readonly householdSnapshot: firestore.DocumentSnapshot;
  readonly homePreference?: firestore.QueryDocumentSnapshot;
}

export function collectPreferencesRuntimeMigration(
  input: PreferencesRuntimeMigrationCollectorInput,
): RuntimeMigrationCollectorResult {
  const drafts: RuntimeMigrationCandidateDraft[] = [];
  const unresolved: RuntimeMigrationCollectorIssue[] = [];
  const householdData = input.householdSnapshot.data() ?? {};
  const legacyHome = objectValue(householdData, "homeSummaryConfig");
  const targetData = {
    householdId: input.scope.householdId,
    ...homeCards(legacyHome.leftCard, legacyHome.rightCard),
    aggregateVersion: positiveInteger(
      householdData,
      0,
      "homeSummaryConfigVersion",
    ),
    schemaVersion: 2,
    ...createdAndUpdated(householdData, input.plannedAt),
  };
  const preferenceFields = [
    "householdId",
    "left",
    "right",
    "aggregateVersion",
    "schemaVersion",
  ];
  if (input.homePreference === undefined) {
    drafts.push(
      candidateDraft(input.householdSnapshot, {
        targetPath: `${input.householdPath}/homePreferences/home`,
        targetData,
        action: "create",
        amountInWon: 0,
        sourceAmountInWon: 0,
        logicalCollection: "home-preference",
      }),
    );
  } else if (
    !fieldsMatch(input.homePreference.data(), targetData, preferenceFields)
  ) {
    unresolved.push(
      migrationIssue({
        code: "CANONICAL_TARGET_CONFLICT",
        sourceCollection: "households",
        reference: input.householdSnapshot.ref.path,
        detailCode: "HOME_PREFERENCE_ALREADY_DIFFERS",
      }),
    );
  }

  return { drafts, unresolved };
}
