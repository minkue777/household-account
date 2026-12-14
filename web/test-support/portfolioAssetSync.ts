import { portfolioReplies, replySource, resetReplySources } from './portfolioCommandReplies';
import { resetClientOptimisticProjections } from '@/composition/resetClientOptimisticProjections';
import { portfolioCommands } from '@/features/portfolio/application/portfolioCommands';
import type { Asset, CryptoHolding, StockHolding } from '@/types/asset';
import { portfolioOptimisticProjection } from '@/features/portfolio/application/portfolioOptimisticProjection';

// 자산 서비스를 불러오기 전에 이 파일을 먼저 가져와 각 테스트 파일에 모의 구독과 명령을 등록합니다.
export const mockOnSnapshot = jest.fn();

jest.mock('@/platform/read-model/firestoreReadModel', () => ({
  db: { kind: 'db' },
  collection: jest.fn((...segments: unknown[]) => ({ kind: 'collection', segments })),
  collectionGroup: jest.fn((...segments: unknown[]) => ({ kind: 'collectionGroup', segments })),
  doc: jest.fn((...segments: unknown[]) => ({ kind: 'document', segments })),
  getDoc: jest.fn(),
  getDocs: jest.fn(),
  query: jest.fn((...constraints: unknown[]) => ({ kind: 'query', constraints })),
  where: jest.fn((...args: unknown[]) => ({ kind: 'where', args })),
  orderBy: jest.fn((...args: unknown[]) => ({ kind: 'orderBy', args })),
  onSnapshot: (...args: unknown[]) => mockOnSnapshot(...args),
  timestampToDate: (value: unknown) => value instanceof Date ? value : undefined,
}));

jest.mock('@/composition/clientSessionScope', () => ({
  requireClientSessionScope: () => ({
    sessionGeneration: 1,
    principalUid: 'uid-1',
    householdId: 'house-1',
    memberId: 'member-1',
    accessMode: 'member',
  }),
}));

jest.mock('@/features/portfolio/application/portfolioCommands', () => ({
  portfolioCommands: {
    createAsset: jest.fn(),
    updateAsset: jest.fn(),
    deleteAsset: jest.fn(),
    reorderAssets: jest.fn(),
    addPosition: jest.fn(),
    updatePosition: jest.fn(),
    deletePosition: jest.fn(),
    refreshMarketValues: jest.fn(),
  },
}));

export const mockedCommands = portfolioCommands as jest.Mocked<typeof portfolioCommands>;

export function setupPortfolioAssetSync() {
  beforeEach(() => {
    resetReplySources();
    resetClientOptimisticProjections();
    jest.clearAllMocks();
    mockOnSnapshot.mockReset().mockReturnValue(jest.fn());
    mockedCommands.updateAsset.mockReset().mockImplementation(async (...args) => portfolioReplies.updateAsset(...args));
    mockedCommands.deleteAsset.mockReset().mockImplementation(async (...args) => portfolioReplies.deleteAsset(...args));
    mockedCommands.reorderAssets.mockReset().mockImplementation(async (...args) => portfolioReplies.reorderAssets(...args));
    mockedCommands.updatePosition.mockReset().mockImplementation(async (...args) => portfolioReplies.updatePosition(...args));
    mockedCommands.deletePosition.mockReset().mockImplementation(async (...args) => portfolioReplies.deletePosition(...args));
  });

  afterEach(() => {
    resetClientOptimisticProjections();
    jest.useRealTimers();
  });
}

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

export function asset(overrides: Partial<Asset> = {}): Asset {
  return replySource({
    id: 'asset-1',
    aggregateVersion: 3,
    householdId: 'house-1',
    name: '새마을금고 출자금',
    type: 'savings',
    ownerRef: { kind: 'household' },
    memo: '',
    currentBalance: 20_000_000,
    currency: 'KRW',
    isActive: true,
    order: 0,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

export function stockHolding(overrides: Partial<StockHolding> = {}): StockHolding {
  return replySource({
    id: 'stock-1',
    aggregateVersion: 3,
    householdId: 'house-1',
    assetId: 'asset-1',
    holdingType: 'stock',
    instrumentType: 'stock',
    priceScale: 1,
    stockCode: '005930',
    stockName: '삼성전자',
    market: 'KRX',
    quantity: 10,
    avgPrice: 70_000,
    currentPrice: 80_000,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

export function cryptoHolding(overrides: Partial<CryptoHolding> = {}): CryptoHolding {
  return replySource({
    id: 'crypto-1',
    aggregateVersion: 3,
    householdId: 'house-1',
    assetId: 'asset-2',
    marketCode: 'KRW-BTC',
    coinName: '비트코인',
    quantity: 0.1,
    avgPrice: 100_000_000,
    currentPrice: 110_000_000,
    createdAt: new Date('2026-07-01T00:00:00Z'),
    updatedAt: new Date('2026-07-01T00:00:00Z'),
    ...overrides,
  });
}

export function snapshotAsset(value: Asset | StockHolding | CryptoHolding): { id: string; data: () => Record<string, unknown> } {
  if ('assetId' in value && !portfolioOptimisticProjection.current(value.assetId)) {
    const parents = portfolioOptimisticProjection.subscribe(() => {}, 'house-1');
    parents.publish([asset({ id: value.assetId, type: 'stock' })], 'server');
  }
  const { id, ...data } = value;
  return {
    id,
    data: () => 'assetId' in value ? {
      ...data,
      positionKind: 'stockCode' in value ? 'stock' : 'crypto',
      instrumentCode: 'stockCode' in value ? value.stockCode : value.marketCode,
      instrumentName: 'stockName' in value ? value.stockName : value.coinName,
      averagePriceInWon: value.avgPrice,
      lastQuote: value.currentPrice === undefined ? undefined : { priceInWon: value.currentPrice },
      lifecycleState: 'active',
    } : {
      ...data,
      lifecycleState: value.isActive ? 'active' : 'deleted',
      automation: {
        recurringContributionAmount: value.recurringContributionAmount,
        recurringContributionDay: value.recurringContributionDay,
        lastAutoContributionMonth: value.lastAutoContributionMonth,
        loanInterestRate: value.loanInterestRate,
        loanRepaymentMethod: value.loanRepaymentMethod,
        loanMonthlyPaymentAmount: value.loanMonthlyPaymentAmount,
        loanPaymentDay: value.loanPaymentDay,
        lastAutoRepaymentMonth: value.lastAutoRepaymentMonth,
      },
    },
  };
}

export function listenerArguments(callIndex = -1) {
  const [, options, next, error] = mockOnSnapshot.mock.calls.at(callIndex) as [
    unknown,
    { includeMetadataChanges: boolean },
    (snapshot: {
      metadata: { fromCache: boolean };
      docs: ReturnType<typeof snapshotAsset>[];
    }) => void,
    (error: unknown) => void,
  ];
  return { options, next, error };
}

export async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
