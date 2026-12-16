import type { Asset } from '@/types/asset';

export const ALL_MEMBERS_OPTION = '전체';
export const HOUSEHOLD_OWNER_OPTION = '가구';

export function assetsForMember(
  assets: Asset[],
  selectedMember: string,
  options: { key: string; label: string }[]
): Asset[] {
  if (selectedMember === ALL_MEMBERS_OPTION) return assets;
  const label = options.find(option => option.key === selectedMember)?.label;
  return assets.filter(asset => asset.ownerRef?.kind === 'profile'
    ? asset.ownerRef.profileId === selectedMember
    : label !== undefined && asset.owner === label);
}
