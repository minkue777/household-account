import { getAssetSignedBalance } from '@/lib/assets/assetMath';
import { getSeoulCalendarDate } from '@/lib/utils/date';
import { ASSET_TYPE_CONFIG, type AssetType } from '@/types/asset';

export interface DeviceAssetDaily {
  localDate: string;
  calculatedAt: string;
  sourceCheckpoint: string;
  total: number;
  financial: number;
  byType: Record<string, number>;
  byOwnerRefKey: Record<string, number>;
  ownerDisplayNames: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function invalid(): never {
  throw new Error('DEVICE_ASSET_CLOSING_INVALID');
}

function ownerKey(owner: unknown): string {
  if (!isRecord(owner)) return invalid();
  if (owner.kind === 'household') return 'household';
  if (owner.kind === 'profile' && text(owner.profileId)) return `profile:${owner.profileId}`;
  return invalid();
}

export function calculateDeviceAssetDaily(
  closing: unknown, localDate: string, previous?: DeviceAssetDaily,
): DeviceAssetDaily {
  if (!isRecord(closing) || closing.localDate !== localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)
    || !text(closing.calculatedAt) || getSeoulCalendarDate(new Date(closing.calculatedAt)) !== localDate
    || !text(closing.sourceCheckpoint) || !Array.isArray(closing.assets) || !isRecord(closing.ownerDisplayNames)
    || (previous && previous.localDate >= localDate)) return invalid();

  // 누락일은 과거부터 처리합니다. 직전 마감 후 사라진 유형과 명의도 잔액 0원으로 남깁니다.
  const byType: Record<string, number> = {};
  const byOwnerRefKey: Record<string, number> = {};
  const ownerDisplayNames: Record<string, string> = {};
  for (const type of Object.keys(ASSET_TYPE_CONFIG)) byType[type] = 0;
  if (closing.typeKeys !== undefined) {
    if (!Array.isArray(closing.typeKeys)) return invalid();
    for (const type of closing.typeKeys) {
      if (!text(type) || type === '__proto__') return invalid();
      byType[type] = 0;
    }
  }
  if (previous) {
    for (const type of Object.keys(previous.byType)) byType[type] = 0;
    for (const key of Object.keys(previous.byOwnerRefKey)) {
      byOwnerRefKey[key] = 0;
      ownerDisplayNames[key] = previous.ownerDisplayNames[key] ?? key;
    }
  }
  for (const [key, name] of Object.entries(closing.ownerDisplayNames)) {
    if (!text(key) || key === '__proto__' || !text(name)) return invalid();
    byOwnerRefKey[key] = 0;
    ownerDisplayNames[key] = name;
  }
  let total = 0;
  let financial = 0;
  const seen = new Set<string>();
  for (const entry of closing.assets) {
    if (!isRecord(entry) || !text(entry.assetId) || seen.has(entry.assetId)
      || entry.lifecycleState !== 'active' || !text(entry.type) || !Object.hasOwn(ASSET_TYPE_CONFIG, entry.type)
      || typeof entry.currentBalance !== 'number' || !Number.isSafeInteger(entry.currentBalance) || entry.currentBalance < 0
      || typeof entry.aggregateVersion !== 'number' || !Number.isSafeInteger(entry.aggregateVersion)
      || entry.aggregateVersion < 1) return invalid();
    seen.add(entry.assetId);
    const key = ownerKey(entry.ownerRef);
    if (!Object.hasOwn(closing.ownerDisplayNames, key)) return invalid();

    const type = entry.type as AssetType;
    const amount = getAssetSignedBalance({ type, currentBalance: entry.currentBalance });
    total += amount;
    if (type !== 'loan' && type !== 'property') financial += amount;
    byType[type] += amount;
    byOwnerRefKey[key] += amount;
    if (![total, financial, byType[type], byOwnerRefKey[key]].every(Number.isSafeInteger)) return invalid();
  }
  return {
    localDate, calculatedAt: closing.calculatedAt, sourceCheckpoint: closing.sourceCheckpoint,
    total, financial, byType, byOwnerRefKey, ownerDisplayNames,
  };
}
