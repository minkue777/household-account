'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AssetsHeader } from '@/components/HomeHeader';
import { Asset, AssetOwnerOption, AssetType, isGoldEtfSubType } from '@/types/asset';
import { subscribeToAssets } from '@/lib/assetService';
import { refreshAllMarketValues } from '@/features/portfolio/application/marketRefresh';
import AssetSummaryCard from '@/components/assets/AssetSummaryCard';
import AssetList from '@/components/assets/AssetList';
import AssetAddModal from '@/components/assets/AssetAddModal';
import AssetEditModal from '@/components/assets/AssetEditModal';
import AssetHistoryModal from '@/components/assets/AssetHistoryModal';
import AssetOwnerProfileModal from '@/components/assets/AssetOwnerProfileModal';
import { useHousehold } from '@/contexts/HouseholdContext';
import {
  ALL_MEMBERS_OPTION,
  assetsForMember,
  HOUSEHOLD_OWNER_OPTION,
} from '@/lib/assets/memberOptions';
import { assetOwnerProfiles } from '@/features/access-household/application/assetOwnerProfiles';
import {
  selectVisibleAssetOwnerProfiles,
  type AssetOwnerProfileView,
} from '@/features/access-household/domain/assetOwnerProfile';
import { subscribeToAssetOwnerProfiles } from '@/platform/read-model/firestoreAssetOwnerProfileReadModel';
import {
  readDailyAssetChangeSnapshot,
  readAssetOwnerProfileSnapshot,
  readAssetSnapshot,
  writeDailyAssetChangeSnapshot,
  writeAssetOwnerProfileSnapshot,
  writeAssetSnapshot,
} from '@/features/portfolio/application/portfolioReadSnapshot';
import { useHouseholdHoldingSnapshots } from '@/lib/utils/useHouseholdHoldingSnapshots';
import {
  calculateRealtimeDailyAssetChanges,
  type PreviousAssetDailySummary,
} from '@/features/portfolio/application/dailyAssetChangeSummary';
import { readPreviousAssetDailySummary } from '@/platform/read-model/assetDailyChangeReadModel';
import { getTodayLocalDate } from '@/lib/utils/date';
import { subscribeVisibleResume } from '@/platform/interaction/subscribeVisibleResume';

export default function AssetsPage() {
  const {
    household,
    isSessionVerified = true,
    remoteReadEpoch = 0,
  } = useHousehold();
  const [sourceViewAssets, setAssets] = useState<Asset[]>([]);
  const [today, setToday] = useState(getTodayLocalDate);
  useEffect(() => subscribeVisibleResume(() => setToday(getTodayLocalDate())), []);
  const [dailyChanges, setDailyChanges] = useState<{
    householdId: string | null;
    amounts: Record<string, number>;
  }>({
    householdId: null,
    amounts: {},
  });
  const [isLoading, setIsLoading] = useState(true);
  const [assetReadError, setAssetReadError] = useState(false);
  const [readEpoch, setReadEpoch] = useState(0);
  const [holdingsRetry, setHoldingsRetry] = useState(0);
  const [sourceAssets, setSourceAssets] = useState<readonly Asset[] | null>(null);
  const [serverAssetsReady, setServerAssetsReady] = useState(false);
  const [previousDailySummary, setPreviousDailySummary] = useState<{
    householdId: string | null;
    date?: string;
    ready: boolean;
    value?: PreviousAssetDailySummary;
  }>({
    householdId: null,
    ready: false,
  });

  const [showAddModal, setShowAddModal] = useState(false);
  const [addModalType, setAddModalType] = useState<AssetType>('savings');
  const [selectedAsset, setSelectedAsset] = useState<Asset | null>(null);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showOwnerModal, setShowOwnerModal] = useState(false);
  const [selectedMember, setSelectedMember] = useState<string>(ALL_MEMBERS_OPTION);
  const [ownerProfiles, setOwnerProfiles] = useState<AssetOwnerProfileView[]>([]);
  const assets = useMemo(() => {
    const names = new Map(ownerProfiles.map(profile => [profile.profileId, profile.displayName]));
    return sourceViewAssets.map(asset => asset.ownerRef?.kind === 'profile'
      ? { ...asset, owner: names.get(asset.ownerRef.profileId) ?? asset.owner }
      : asset);
  }, [sourceViewAssets, ownerProfiles]);
  const cachedAssetsRef = useRef<readonly Asset[] | undefined>(undefined);
  const holdingSnapshots = useHouseholdHoldingSnapshots(
    household?.id,
    isSessionVerified,
    remoteReadEpoch + holdingsRetry
  );
  const visibleOwnerProfiles = useMemo(
    () => selectVisibleAssetOwnerProfiles(ownerProfiles),
    [ownerProfiles]
  );

  const memberOptions = useMemo(
    () => [
      { key: ALL_MEMBERS_OPTION, label: '전체' },
      ...visibleOwnerProfiles.map((profile) => ({
        key: profile.profileId,
        label: profile.displayName,
      })),
    ],
    [visibleOwnerProfiles]
  );
  const ownerOptions = useMemo<AssetOwnerOption[]>(
    () => [
      {
        key: 'household',
        label: HOUSEHOLD_OWNER_OPTION,
        ownerRef: { kind: 'household' },
      },
      ...visibleOwnerProfiles.map((profile) => ({
        key: profile.profileId,
        label: profile.displayName,
        ownerRef: { kind: 'profile' as const, profileId: profile.profileId },
      })),
    ],
    [visibleOwnerProfiles]
  );

  useLayoutEffect(() => {
    const householdId = household?.id;
    setAssetReadError(false);
    if (!householdId) {
      cachedAssetsRef.current = undefined;
      setServerAssetsReady(false);
      setPreviousDailySummary({
        householdId: null,
        ready: false,
      });
      return;
    }
    const cachedAssets = readAssetSnapshot(householdId);
    const cachedProfiles = readAssetOwnerProfileSnapshot(householdId);
    cachedAssetsRef.current = cachedAssets;
    setSourceAssets(null);
    setServerAssetsReady(false);
    setPreviousDailySummary({
      householdId,
      ready: false,
    });
    if (cachedAssets !== undefined) {
      setAssets(cachedAssets);
      setIsLoading(false);
    } else {
      setAssets([]);
      setIsLoading(true);
    }
    if (cachedProfiles !== undefined) {
      setOwnerProfiles(cachedProfiles);
    } else {
      setOwnerProfiles([]);
    }
  }, [household?.id]);

  useLayoutEffect(() => {
    const householdId = household?.id;
    if (householdId) {
      setDailyChanges({ householdId, amounts: readDailyAssetChangeSnapshot(householdId, today) ?? {} });
    }
  }, [household?.id, today]);

  useEffect(() => {
    let cancelled = false;
    let frameId: number | undefined;
    let delayId: number | undefined;
    let fallbackId: number | undefined;
    let started = false;

    const warm = () => {
      if (cancelled || started) return;
      started = true;
      if (frameId !== undefined) window.cancelAnimationFrame(frameId);
      if (delayId !== undefined) window.clearTimeout(delayId);
      if (fallbackId !== undefined) window.clearTimeout(fallbackId);
      void import('@/composition/stockInstrumentCatalogRuntime')
        .then(({ warmStockInstrumentCatalog }) => warmStockInstrumentCatalog())
        .catch((error) => console.error('종목 카탈로그 준비 오류:', error));
    };

    if (typeof window.requestAnimationFrame === 'function') {
      frameId = window.requestAnimationFrame(() => {
        frameId = undefined;
        delayId = window.setTimeout(warm, 0);
      });
      fallbackId = window.setTimeout(warm, 1_000);
    } else {
      delayId = window.setTimeout(warm, 0);
    }

    return () => {
      cancelled = true;
      if (frameId !== undefined) window.cancelAnimationFrame(frameId);
      if (delayId !== undefined) window.clearTimeout(delayId);
      if (fallbackId !== undefined) window.clearTimeout(fallbackId);
    };
  }, []);

  useEffect(() => {
    if (!isSessionVerified || !household?.id) {
      setServerAssetsReady(false);
      return undefined;
    }
    setServerAssetsReady(false);
    if (cachedAssetsRef.current === undefined) setIsLoading(true);
    let active = true;
    const fail = () => { if (active) { setAssetReadError(true); setIsLoading(false); setServerAssetsReady(false); } };
    let unsubscribe: (() => void) | undefined;
    try { unsubscribe = subscribeToAssets(
      (newAssets) => {
        if (!active) return;
        setAssets(newAssets);
        setIsLoading(false);
      },
      cachedAssetsRef.current,
      (nextSourceAssets, metadata) => {
        if (!active) return;
        setAssetReadError(false);
        if (cachedAssetsRef.current !== nextSourceAssets) {
          cachedAssetsRef.current = nextSourceAssets;
          setSourceAssets(nextSourceAssets);
          writeAssetSnapshot(household.id, nextSourceAssets);
        }
        if (!metadata.fromCache) {
          setServerAssetsReady(true);
        }
      }, fail
    ); } catch { fail(); }
    return () => { active = false; unsubscribe?.(); };
  }, [household?.id, isSessionVerified, remoteReadEpoch, readEpoch]);

  useEffect(() => {
    if (
      !isSessionVerified
      || !household?.id
      || !serverAssetsReady
    ) return undefined;

    void refreshAllMarketValues().catch(console.error);
    return undefined;
  }, [
    household?.id,
    isSessionVerified,
    serverAssetsReady,
  ]);

  useEffect(() => {
    const householdId = household?.id;
    if (!householdId || !isSessionVerified) {
      setOwnerProfiles([]);
      return;
    }
    return subscribeToAssetOwnerProfiles(
      householdId,
      (profiles) => {
        setOwnerProfiles(profiles);
        writeAssetOwnerProfileSnapshot(householdId, profiles);
      },
      (error) => console.error('자산 명의자 구독 오류:', error)
    );
  }, [household?.id, isSessionVerified, remoteReadEpoch]);

  useEffect(() => {
    if (!memberOptions.some(({ key }) => key === selectedMember)) {
      setSelectedMember(ALL_MEMBERS_OPTION);
    }
  }, [memberOptions, selectedMember]);

  useEffect(() => {
    const householdId = household?.id;
    if (!isSessionVerified || !householdId) {
      setPreviousDailySummary({
        householdId: null,
        ready: false,
      });
      return undefined;
    }

    let cancelled = false;
    void readPreviousAssetDailySummary(householdId, today)
      .then((value) => {
        if (!cancelled) {
          setPreviousDailySummary({
            householdId,
            date: today,
            ready: true,
            value,
          });
        }
      })
      .catch((error) => {
        console.error('전일 자산 요약 조회 오류:', error);
      });

    return () => {
      cancelled = true;
    };
  }, [household?.id, isSessionVerified, remoteReadEpoch, today]);

  useEffect(() => {
    const householdId = household?.id;
    if (!isSessionVerified || !householdId) {
      setDailyChanges({ householdId: null, amounts: {} });
      return undefined;
    }

    if (sourceAssets === null) return undefined;

    if (sourceAssets.length === 0) {
      const amounts = Object.fromEntries(memberOptions.map(({ key }) => [key, 0]));
      setDailyChanges({
        householdId,
        amounts,
      });
      writeDailyAssetChangeSnapshot(householdId, amounts, today);
      return undefined;
    }

    if (
      previousDailySummary.householdId !== householdId
      || previousDailySummary.date !== today
      || !previousDailySummary.ready
    ) {
      return undefined;
    }

    const activeAssets = sourceAssets.filter((asset) => asset.isActive);
    const calculated = calculateRealtimeDailyAssetChanges({
      assets: activeAssets,
      ownerProfiles,
      previous: previousDailySummary.value,
    });
    const amounts = {
      [ALL_MEMBERS_OPTION]: calculated.total,
      ...calculated.byProfileId,
    };
    setDailyChanges({ householdId, amounts });
    writeDailyAssetChangeSnapshot(householdId, amounts, today);
    return undefined;
  }, [
    household?.id,
    isSessionVerified,
    memberOptions,
    ownerProfiles,
    previousDailySummary,
    sourceAssets,
    today,
  ]);

  const handleAssetClick = (asset: Asset) => {
    setSelectedAsset(asset);

    if (asset.type === 'gold' && !isGoldEtfSubType(asset.subType)) {
      setShowEditModal(true);
      return;
    }

    if (asset.type === 'stock' || asset.type === 'crypto' || asset.type === 'gold') {
      setShowHistoryModal(true);
      return;
    }

    setShowEditModal(true);
  };

  const handleAddClick = () => {
    setAddModalType('savings');
    setShowAddModal(true);
  };

  const handleEditAsset = () => {
    setSelectedAsset((current) => (
      current === null
        ? null
        : assets.find((asset) => asset.id === current.id) ?? current
    ));
    setShowHistoryModal(false);
    setShowEditModal(true);
  };

  useEffect(() => {
    if (selectedAsset === null) return;
    const latest = assets.find((asset) => asset.id === selectedAsset.id);
    if (
      latest !== undefined
      && (latest.aggregateVersion !== selectedAsset.aggregateVersion || latest.owner !== selectedAsset.owner)
    ) {
      setSelectedAsset(latest);
    }
  }, [assets, selectedAsset]);

  const visibleAssets = useMemo(() => assetsForMember(assets, selectedMember, memberOptions),
    [assets, selectedMember, memberOptions]);

  return (
    <main className="winter-page min-h-screen px-4 md:px-6 lg:px-8">
      <div className="mx-auto max-w-lg">
        <AssetsHeader />

        {assetReadError && <p role="alert" className="mb-4 text-sm text-red-600">자산 목록을 불러오지 못했습니다. <button className="underline" onClick={() => setReadEpoch(value => value + 1)}>다시 시도</button></p>}
        {assetReadError && sourceAssets === null && cachedAssetsRef.current === undefined ? null : isLoading ? (
          <div className="py-12 text-center text-slate-400">로딩 중...</div>
        ) : (
          <div className="space-y-6">
            <AssetSummaryCard
              assets={assets}
              dailyChange={{
                memberKey: selectedMember,
                amount:
                  dailyChanges.householdId === household?.id
                    ? dailyChanges.amounts[selectedMember] ?? 0
                    : 0,
              }}
              selectedMember={selectedMember}
              memberOptions={memberOptions}
              onMemberChange={setSelectedMember}
              onAddOwner={() => setShowOwnerModal(true)}
            />

            <AssetList
              assets={visibleAssets}
              allAssets={assets}
              onAssetClick={handleAssetClick}
              onAddClick={handleAddClick}
            />
          </div>
        )}

        {showAddModal && (
          <AssetAddModal
            key={household?.id}
            isOpen={true}
            onClose={() => setShowAddModal(false)}
            defaultType={addModalType}
            defaultOwnerKey={
              selectedMember === ALL_MEMBERS_OPTION ? 'household' : selectedMember
            }
            ownerOptions={ownerOptions}
          />
        )}

        {showOwnerModal && (
          <AssetOwnerProfileModal
            isOpen={true}
            profiles={visibleOwnerProfiles}
            onClose={() => setShowOwnerModal(false)}
            onCreate={async (displayName) => {
              if (!household?.id) return;
              await assetOwnerProfiles.create(household.id, displayName);
            }}
            onRename={async (profile, displayName) => {
              if (!household?.id) return;
              await assetOwnerProfiles.rename(
                household.id,
                profile.profileId,
                displayName,
                profile.aggregateVersion
              );
            }}
          />
        )}

        {showEditModal && (
          <AssetEditModal
            key={selectedAsset?.id}
            isOpen={true}
            onClose={() => {
              setShowEditModal(false);
              setSelectedAsset(null);
            }}
            asset={selectedAsset}
          />
        )}

        {showHistoryModal && (
          <AssetHistoryModal
            isOpen={true}
            onClose={() => {
              setShowHistoryModal(false);
              setSelectedAsset(null);
            }}
            asset={selectedAsset}
            onEditAsset={handleEditAsset}
            stockHoldings={holdingSnapshots.stockHoldings}
            cryptoHoldings={holdingSnapshots.cryptoHoldings}
            stockHoldingsError={holdingSnapshots.stockHoldingsError}
            cryptoHoldingsError={holdingSnapshots.cryptoHoldingsError}
            onRetryHoldings={() => setHoldingsRetry(value => value + 1)}
            stockHoldingsReady={holdingSnapshots.stockHoldingsReady}
            cryptoHoldingsReady={holdingSnapshots.cryptoHoldingsReady}
          />
        )}

      </div>
    </main>
  );
}
