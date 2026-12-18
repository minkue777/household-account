import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { createFirebaseHouseholdQueryRegistry } from "../../src/bootstrap/householdQueryRegistry";
import { afterAll, describe, expect, it } from "vitest";

import type { HouseholdQueryHandler } from "../../src/bootstrap/queries/householdQuery";
import {
  HOUSEHOLD_QUERY_NAMES,
  createManifestBackedHouseholdQueryRegistry,
} from "../../src/bootstrap/queries/householdQueryManifest";
import { readContractJson } from "../support/contract-json";

interface Manifest {
  readonly queries: readonly { readonly name: string }[];
}

const app = initializeApp({ projectId: "demo-query-registry" }, "query-registry");
afterAll(() => deleteApp(app));

describe("household query runtime registry", () => {
  const handler: HouseholdQueryHandler = { async execute() {} };

  it("공개 manifest의 모든 query와 런타임 registry가 정확히 일치한다", () => {
    const manifest = readContractJson<Manifest>(
      "fixtures/system/household-query-manifest.v1.json",
    );
    const registry = createFirebaseHouseholdQueryRegistry(getFirestore(app));

    expect([...registry.keys()].sort()).toEqual(
      manifest.queries.map(({ name }) => name).sort(),
    );
    expect([...registry].filter(([, handler]) => !handler.permitsAdministrator).map(([name]) => name))
      .toEqual(["privacy.open-fields.v1", "ledger.get-home-month.v1", "ledger.get-search-page.v1",
        "ledger.get-range-page.v1", "ledger.report-read-timing.v1", "shortcut.get-credential-status.v1",
        "reporting.get-asset-history.v1", "reporting.get-dividend-year.v1"]);
    expect([...registry].filter(([, handler]) => handler.usesExternalQueryQuota).map(([name]) => name))
      .toEqual([
        "portfolio.search-instruments.v1",
        "portfolio.get-instrument-quote.v1",
        "portfolio.get-dividend-projection.v1",
        "portfolio.get-dividend-projections.v1",
      ]);
  });

  it("누락·비공개·중복 query handler는 composition 단계에서 실패한다", () => {
    expect(() => createManifestBackedHouseholdQueryRegistry([])).toThrow(
      /Public query handlers are missing/u,
    );
    expect(() =>
      createManifestBackedHouseholdQueryRegistry([
        ...HOUSEHOLD_QUERY_NAMES.map((name) => [name, handler] as const),
        ["internal.query.v1", handler] as const,
      ]),
    ).toThrow(/missing from the public manifest/u);
    expect(() =>
      createManifestBackedHouseholdQueryRegistry([
        ...HOUSEHOLD_QUERY_NAMES.map((name) => [name, handler] as const),
        [HOUSEHOLD_QUERY_NAMES[0], handler] as const,
      ]),
    ).toThrow(/registered more than once/u);
  });
});
