import type { AssetOwnerProfileWireView } from './accessContractTypes';

export const HOUSEHOLD_QUERY_CONTRACT_VERSION = 'household-query.v1' as const;
export const HOUSEHOLD_QUERY_RESPONSE_CONTRACT_VERSION =
  'household-query-response.v1' as const;

export interface LedgerReadObservation {
  operation: 'search' | 'statistics';
  platform: 'android' | 'ios-pwa' | 'web';
  result: 'success' | 'failure' | 'cancelled';
  source: 'device' | 'server' | 'firestore' | 'cache' | 'unknown';
  totalMs: number;
  readMs: number;
  requestMs: number;
  decryptMs: number;
  renderMs: number;
  firstInputMs: number;
  latestInputMs: number;
  firstPageMs: number;
  maxPageMs: number;
  pages: number;
  kib: number;
}

interface LedgerDeviceRequest {
  devicePublicKey?: string;
  deviceFormat?: 'compact-v1' | 'compact-local-v1';
  gzipHeader?: true;
  knownMonths?: Record<string, string>;
  overview?: true;
  monthCache?: true;
}

export interface HouseholdQueryPayloads {
  'ledger.report-read-timing.v1': LedgerReadObservation;
  'ledger.get-home-month.v1': { month: string };
  'ledger.get-search-page.v1': LedgerDeviceRequest & { transactionType: 'expense' | 'income'; afterId?: string };
  'ledger.get-range-page.v1': LedgerDeviceRequest & {
    startDate: string; endDate: string; transactionType: 'expense' | 'income' | 'all';
    afterDate?: string; afterId?: string;
  };
  'shortcut.get-credential-status.v1': Record<string, never>;
  'reporting.get-asset-history.v1': { endDate: string; afterDate?: string; afterId?: string };
  'reporting.get-dividend-year.v1': { year: number; afterId?: string };
  'portfolio.search-instruments.v1': {
    assetClass: 'stock' | 'crypto';
    query: string;
    limit?: number;
  };
  'portfolio.get-instrument-quote.v1': {
    market: PortfolioQueryMarket;
    code: string;
    name?: string;
    instrumentType?: PortfolioQueryInstrumentType;
    priceScale?: number;
  };
  'portfolio.get-dividend-projection.v1': {
    instrumentCode: string;
  };
  'portfolio.get-dividend-projections.v1': {
    instrumentCodes: string[];
  };
  'access.list-asset-owner-profiles.v1': { includeArchived?: boolean };
  'privacy.open-fields.v1': { devicePublicKey?: string; items: Array<{ path: string; fields: Record<string, string> }> };
}

export type PortfolioQueryMarket =
  | 'KRX'
  | 'US'
  | 'KOFIA_FUND'
  | 'UPBIT_KRW'
  | 'PHYSICAL_GOLD';

export type PortfolioQueryInstrumentType =
  | 'stock'
  | 'etf'
  | 'etn'
  | 'fund'
  | 'crypto'
  | 'gold';

export interface PortfolioQueryInstrument {
  market: PortfolioQueryMarket;
  instrumentType: PortfolioQueryInstrumentType;
  code: string;
  name: string;
  priceScale?: number;
}

export interface PortfolioQuoteQueryResult {
  instrument: PortfolioQueryInstrument;
  priceInWon: number;
  observedAt: string;
  provider: string;
  quoteAsOf?: string;
}

export interface PortfolioDividendProjectionQueryResult {
  code: string;
  name: string;
  recentDividend: number | null;
  paymentDate: string | null;
  frequency: number | null;
  dividendYield: number | null;
  annualDividendPerShare: number | null;
  isEstimated: false;
  paymentEvents: Array<{ paymentDate: string; dividend: number }>;
}

export interface ProtectedHomeMonth {
  kind: 'ready';
  month: string;
  transactions: Array<{ id: string; data: Record<string, unknown>; digest: string }>;
  catalog: Record<string, unknown> | null;
  balances: Array<{ id: string; data: Record<string, unknown> }>;
}

export interface CompactLedgerPage {
  kind: 'compact';
  months: Record<string, string>;
  reusedMonths: string[];
  sealedRows: import('@/platform/privacy/deviceKeys').SealedPayload;
  sealedMonthKeys?: import('@/platform/privacy/deviceKeys').SealedPayload;
  scanned: number;
  nextAfterId: string | null;
  nextAfterDate?: string | null;
}

export interface DeviceLedgerPage {
  kind: 'device';
  transactions: Array<{ id: string; data: Record<string, unknown>; fields: Record<string, string> }>;
  sealedKeys: import('@/platform/privacy/deviceKeys').SealedPayload;
  scanned: number;
  nextAfterId: string | null;
  nextAfterDate?: string | null;
}

export interface HouseholdQueryResults {
  'ledger.report-read-timing.v1': { recorded: true };
  'ledger.get-home-month.v1': ProtectedHomeMonth | { kind: 'fallback' };
  'ledger.get-search-page.v1': CompactLedgerPage | DeviceLedgerPage | {
    kind: 'ready';
    transactions: Array<{ id: string; data: Record<string, unknown> }>;
    nextAfterId: string | null;
  } | { kind: 'fallback' };
  'ledger.get-range-page.v1': CompactLedgerPage | DeviceLedgerPage | {
    kind: 'ready';
    transactions: ProtectedHomeMonth['transactions'];
    scanned: number;
    nextAfterId: string | null;
    nextAfterDate: string | null;
  } | { kind: 'fallback' };
  'reporting.get-asset-history.v1': {
    kind: 'ready';
    householdId: string;
    rows: Array<{ id: string; data: Record<string, unknown> }>;
    nextAfterId: string | null;
    nextAfterDate: string | null;
  } | { kind: 'fallback' };
  'reporting.get-dividend-year.v1': {
    kind: 'ready';
    householdId: string;
    year: number;
    snapshot: Record<string, unknown> | null;
    events: Array<{ id: string; data: Record<string, unknown> }>;
    nextAfterId: string | null;
  } | { kind: 'fallback' };
  'shortcut.get-credential-status.v1':
    | {
        kind: 'found';
        credential: {
          credentialId: string;
          credentialVersion: number;
          status: 'active' | 'revoked';
          masked: true;
          issuedAt: string;
          lastUsedAt?: string;
          cardNotificationStatus?: 'recorded' | 'unregistered' | 'unsupported' | 'review';
          cardNotificationAt?: string;
        };
      }
    | { kind: 'notFound' };
  'portfolio.search-instruments.v1': {
    items: PortfolioQueryInstrument[];
    truncated: boolean;
    stale: boolean;
    catalogAsOf?: string;
    catalogVersion?: string;
  };
  'portfolio.get-instrument-quote.v1': PortfolioQuoteQueryResult;
  'portfolio.get-dividend-projection.v1': PortfolioDividendProjectionQueryResult;
  'portfolio.get-dividend-projections.v1': { items: PortfolioDividendProjectionQueryResult[] };
  'access.list-asset-owner-profiles.v1': { profiles: AssetOwnerProfileWireView[] };
  'privacy.open-fields.v1': { items: Array<Record<string, unknown>>; sealedKeys?: never } |
    { sealedKeys: import('@/platform/privacy/deviceKeys').SealedPayload; items?: never };
}

export type HouseholdQueryName = keyof HouseholdQueryPayloads & keyof HouseholdQueryResults;

export interface HouseholdQueryEnvelope<Name extends HouseholdQueryName = HouseholdQueryName> {
  contractVersion: typeof HOUSEHOLD_QUERY_CONTRACT_VERSION;
  queryId: string;
  householdId: string;
  query: Name;
  payload: HouseholdQueryPayloads[Name];
}

export type HouseholdQueryOutcome<Result> =
  | { kind: 'succeeded'; value: Result }
  | { kind: 'rejected'; error: { code: string; retryable: boolean } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseHouseholdQueryWireResponse<Result>(
  value: unknown,
  expectedQueryId: string
): HouseholdQueryOutcome<Result> {
  if (!isRecord(value) || value.contractVersion !== HOUSEHOLD_QUERY_RESPONSE_CONTRACT_VERSION) {
    throw new Error('지원하지 않는 조회 응답 계약입니다.');
  }
  if (value.queryId !== expectedQueryId || !isRecord(value.result)) {
    throw new Error('조회 응답이 요청과 일치하지 않습니다.');
  }
  if (value.result.kind === 'succeeded' && 'value' in value.result) {
    return value.result as HouseholdQueryOutcome<Result>;
  }
  if (
    value.result.kind === 'rejected' &&
    isRecord(value.result.error) &&
    typeof value.result.error.code === 'string' &&
    typeof value.result.error.retryable === 'boolean'
  ) {
    return value.result as HouseholdQueryOutcome<Result>;
  }
  throw new Error('알 수 없는 조회 결과입니다.');
}
