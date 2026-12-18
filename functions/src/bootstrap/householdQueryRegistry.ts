import type * as firestore from "firebase-admin/firestore";
import { assetStatisticsQuery } from "./queries/assetStatisticsQuery";
import { getStorage } from "firebase-admin/storage";
import { FirebaseLedgerTransactionReader } from "../adapters/firebase/ledger/firebaseLedgerCommandRepository";
import {
  FirebaseInstrumentCatalogStorage,
  RemoteInstrumentCatalogRunSource,
} from "../adapters/firebase/portfolio/firebaseInstrumentCatalog";
import { FirebasePortfolioDividendProjectionReader } from "../adapters/firebase/portfolio/firebasePortfolioDividendProjectionReader";
import { NaverDividendYieldReader } from "../adapters/http/naverDividendYieldReader";
import { FirebasePortfolioInstrumentSearch } from "../adapters/firebase/portfolio/firebasePortfolioInstrumentSearch";
import { FirebasePortfolioMarketData } from "../adapters/firebase/portfolio/firebasePortfolioMarketData";
import { FirebasePortfolioQuoteObservations } from "../adapters/firebase/portfolio/firebasePortfolioQuoteObservations";
import { createInstrumentCatalogApplication } from "../contexts/portfolio/holdings/application/instrumentCatalogApplication";
import { createFirebaseShortcutCredentialLifecycle } from "./commands/shortcutCredentialHouseholdCommandHandlers";
import { createShortcutCredentialHouseholdQueryHandlers } from "./queries/shortcutCredentialHouseholdQueryHandlers";
import { createManifestBackedHouseholdQueryRegistry } from "./queries/householdQueryManifest";
import { createPortfolioMarketHouseholdQueryHandlers } from "./queries/portfolioMarketHouseholdQueryHandlers";
import { createAccessHouseholdQueryHandlers } from "./queries/accessHouseholdQueryHandlers";
import { privateFieldsQuery } from "./queries/privateFieldsQuery";
import { homeMonthQuery } from "./queries/homeMonthQuery";
import { searchPageQuery } from "./queries/searchPageQuery";
import { ledgerReadTimingQuery } from "./queries/ledgerReadTimingQuery";
import { HouseholdQueryRejection, requireHouseholdReadScope } from "./queries/householdQuery";

export function createFirebaseHouseholdQueryRegistry(db: firestore.Firestore) {
  let portfolioInstrumentSearch: FirebasePortfolioInstrumentSearch | undefined;
  const dividendProjection = new FirebasePortfolioDividendProjectionReader(db);
  const dividendYield = new NaverDividendYieldReader();
  async function readYield(code: string) {
    try {
      return await dividendYield.read(code);
    } catch {
      console.warn("DIVIDEND_YIELD_UNAVAILABLE");
      return null;
    }
  }

  function getPortfolioInstrumentSearch(): FirebasePortfolioInstrumentSearch {
    if (portfolioInstrumentSearch !== undefined) return portfolioInstrumentSearch;
    const bucket = getStorage().bucket();
    const storage = new FirebaseInstrumentCatalogStorage(db, bucket);
    const catalog = createInstrumentCatalogApplication({
      runSource: new RemoteInstrumentCatalogRunSource(bucket),
      publicationStore: storage,
      readStore: storage,
      minimumSourceCounts: { domestic: 3_500, us: 9_000 },
    });
    portfolioInstrumentSearch = new FirebasePortfolioInstrumentSearch(catalog);
    return portfolioInstrumentSearch;
  }

  return createManifestBackedHouseholdQueryRegistry([
    ["privacy.open-fields.v1", privateFieldsQuery(db)],
    ["ledger.get-home-month.v1", homeMonthQuery(db)],
    ["ledger.get-search-page.v1", searchPageQuery(db)],
    ["ledger.get-range-page.v1", searchPageQuery(db, "range")],
    ["ledger.report-read-timing.v1", ledgerReadTimingQuery],
    [
      "ledger.get-transaction.v1",
      {
        permitsAdministrator: true,
        async execute(context) {
          const keys = Object.keys(context.envelope.payload);
          const transactionId = context.envelope.payload.transactionId;
          if (
            keys.length !== 1 ||
            typeof transactionId !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(transactionId)
          ) {
            throw new HouseholdQueryRejection("INVALID_PAYLOAD");
          }
          const scope = requireHouseholdReadScope(context);
          const found = await new FirebaseLedgerTransactionReader(
            db,
            scope.householdId,
          ).findTransaction(transactionId);
          if (found.kind === "retryable-failure") {
            throw new HouseholdQueryRejection(found.code, true);
          }
          if (found.value === undefined) {
            throw new HouseholdQueryRejection("NOT_FOUND");
          }
          return found.value;
        },
      },
    ],
    ...createShortcutCredentialHouseholdQueryHandlers(
      createFirebaseShortcutCredentialLifecycle(db),
    ),
    ["reporting.get-asset-history.v1", assetStatisticsQuery(db, "history")],
    ["reporting.get-dividend-year.v1", assetStatisticsQuery(db, "dividends")],
    ...createPortfolioMarketHouseholdQueryHandlers({
      search: {
        search: (input) => getPortfolioInstrumentSearch().search(input),
      },
      quotes: new FirebasePortfolioMarketData(undefined, new FirebasePortfolioQuoteObservations(db)),
      dividends: {
        async read(input) {
          const [projection, yieldValue] = await Promise.all([
            dividendProjection.read(input),
            readYield(input.instrumentCode),
          ]);
          return { ...projection, dividendYield: yieldValue };
        },
        async readMany(input) {
          const [projections, yields] = await Promise.all([
            dividendProjection.readMany(input),
            Promise.all(input.instrumentCodes.map(readYield)),
          ]);
          return projections.map((projection, index) => ({ ...projection, dividendYield: yields[index] }));
        },
      },
    }),
    ...createAccessHouseholdQueryHandlers(db),
  ]);
}
