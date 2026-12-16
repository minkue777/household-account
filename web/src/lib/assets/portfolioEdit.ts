import { isGoldEtfSubType, type Asset } from '@/types/asset';
import type { VersionedPortfolioEntity } from './portfolioAuthority';

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  if (
    typeof left === 'object' && left !== null
    && typeof right === 'object' && right !== null
  ) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return false;
}

function changedPatch<Entity extends object>(
  current: Entity,
  patch: Partial<Entity>
): Partial<Entity> {
  const currentRecord = current as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(patch).filter(
      ([key, value]) => !valuesEqual(currentRecord[key], value)
    )
  ) as Partial<Entity>;
}

/**
 * A form can stay open while the authoritative read model advances in the
 * background. Only values that differ both from the frozen edit base and from
 * the current projection are actual user intent. This keeps system-updated
 * fields out of a stale form submission without hiding a real user edit.
 */
export function intendedPatch<Entity extends object>(
  editBase: Entity,
  current: Entity,
  submitted: Partial<Entity>
): Partial<Entity> {
  return changedPatch(current, changedPatch(editBase, submitted));
}

export function assetConflictPatch(
  editBase: Asset,
  submittedPatch: Partial<Asset>
): Partial<Asset> {
  const isPhysicalGold =
    (submittedPatch.type ?? editBase.type) === 'gold'
    && !isGoldEtfSubType(submittedPatch.subType ?? editBase.subType);
  const quantityWasEdited =
    Object.prototype.hasOwnProperty.call(submittedPatch, 'quantity');
  if (!isPhysicalGold || !quantityWasEdited) {
    return submittedPatch;
  }

  // Physical-gold balance is derived from quantity and the latest quote. A
  // quote refresh may legitimately change currentBalance while the modal is
  // open; quantity remains the user's conflict-bearing input.
  const { currentBalance: _derivedBalance, ...conflictPatch } = submittedPatch;
  return conflictPatch;
}

// 시세 갱신과의 충돌을 해소할 때도 같은 버전의 단가와 수량으로 금액을 계산합니다.
export function assetPatchForVersion(base: Asset, patch: Partial<Asset>): Partial<Asset> {
  if (base.type !== 'gold' || isGoldEtfSubType(base.subType) || patch.quantity === undefined) {
    return patch;
  }
  if (!base.quantity || base.quantity <= 0 || patch.quantity <= 0) {
    throw new Error('INVALID_GOLD_QUANTITY');
  }
  const currentBalance = Math.round((base.currentBalance / base.quantity) * patch.quantity);
  if (!Number.isSafeInteger(currentBalance) || currentBalance <= 0) {
    throw new Error('INVALID_GOLD_VALUATION');
  }
  return { ...patch, currentBalance };
}

export function intendedAssetPatch(
  editBase: Asset,
  current: Asset,
  submitted: Partial<Asset>
): Partial<Asset> {
  const patch = intendedPatch(editBase, current, submitted);
  const isPhysicalGold =
    (patch.type ?? submitted.type ?? editBase.type) === 'gold'
    && !isGoldEtfSubType(patch.subType ?? submitted.subType ?? editBase.subType);
  const quantityWasEdited = Object.prototype.hasOwnProperty.call(
    patch,
    'quantity'
  );
  if (!isPhysicalGold || quantityWasEdited) {
    return patch;
  }

  // currentBalance is not an independently editable field for physical gold.
  // If quantity did not change, a balance difference came from a quote refresh.
  const { currentBalance: _derivedBalance, ...userPatch } = patch;
  return userPatch;
}

export function changedFieldsStillMatch<Entity extends VersionedPortfolioEntity>(
  original: Entity,
  fresh: Entity,
  patch: Partial<Entity>
): boolean {
  const originalRecord = original as unknown as Record<string, unknown>;
  const freshRecord = fresh as unknown as Record<string, unknown>;
  return Object.keys(patch).every((key) =>
    valuesEqual(originalRecord[key], freshRecord[key])
  );
}

export function sameEntityContent<Entity extends VersionedPortfolioEntity>(
  left: Entity,
  right: Entity
): boolean {
  const leftRecord = left as unknown as Record<string, unknown>;
  const rightRecord = right as unknown as Record<string, unknown>;
  const keys = new Set(Object.keys(leftRecord));
  keys.delete('aggregateVersion');
  keys.delete('updatedAt');
  return Array.from(keys).every((key) =>
    valuesEqual(leftRecord[key], rightRecord[key])
  );
}

export function sameAssetContent(left: Asset, right: Asset): boolean {
  if (left.ownerRef === undefined || right.ownerRef === undefined) {
    return sameEntityContent(left, right);
  }
  // Display names are joined from profiles; ownerRef is the persisted identity.
  return sameEntityContent({ ...left, owner: undefined }, { ...right, owner: undefined });
}

function commandErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

export function isAssetVersionMismatch(error: unknown): boolean {
  return commandErrorCode(error) === 'ASSET_VERSION_MISMATCH';
}

export function isPositionVersionMismatch(error: unknown): boolean {
  return commandErrorCode(error) === 'POSITION_VERSION_MISMATCH';
}
