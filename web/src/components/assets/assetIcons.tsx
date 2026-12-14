import type { ReactElement } from 'react';
import { ASSET_TYPE_CONFIG, type AssetType } from '@/types/asset';

const goldBar = <path d="M2.5 1.6A2 2 0 0 1 4.45 0h5.1a2 2 0 0 1 1.95 1.6L13 8a1.6 1.6 0 0 1-1.55 2H2.55A1.6 1.6 0 0 1 1 8Z" />;

const illustrations: Record<AssetType, ReactElement> = {
  savings: (
    <>
      <rect x="3" y="5" width="26" height="22" rx="4" opacity=".28" />
      <path d="M3 14h26v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" />
      <path d="M8 10h16" stroke="currentColor" strokeWidth="2" opacity=".7" />
      <path d="M8 19h7" stroke="white" strokeWidth="2" />
    </>
  ),
  stock: (
    <>
      <rect x="4" y="17" width="6.5" height="10" rx="2" opacity=".45" />
      <rect x="13" y="11" width="6.5" height="16" rx="2" opacity=".72" />
      <rect x="22" y="5" width="6.5" height="22" rx="2" />
    </>
  ),
  crypto: (
    <>
      <circle cx="16" cy="16" r="13.5" />
      <g transform="rotate(12 16 16)" fill="none" stroke="white">
        <path d="M11 10h6.5a3 3 0 0 1 0 6H13m0-6v12m-2 0h7a3 3 0 0 0 0-6h-1" strokeWidth="2.5" />
        <path d="M14 8v2m3.5-2v2M14 22v2m3.5-2v2" strokeWidth="1.9" />
      </g>
    </>
  ),
  property: (
    <>
      <path d="M5 14 16 5l11 9v11a3 3 0 0 1-3 3h-5v-7a3 3 0 0 0-6 0v7H8a3 3 0 0 1-3-3Z" opacity=".63" />
      <path d="m4 15 10.7-9.4a2 2 0 0 1 2.6 0L28 15" stroke="currentColor" strokeWidth="4" fill="none" />
    </>
  ),
  gold: (
    <>
      <g transform="translate(9 5)" opacity=".68">{goldBar}</g>
      <g transform="translate(2 17)">{goldBar}</g>
      <g transform="translate(16 17)">{goldBar}</g>
    </>
  ),
  loan: (
    <>
      <path d="M9 3h10l8 8v15a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z" />
      <path d="M19 3v6a2 2 0 0 0 2 2h6Z" fill="white" opacity=".6" />
      <path d="m13 22 7-8" stroke="white" strokeWidth="2.3" />
      <circle cx="12.5" cy="14.4" r="1.65" fill="white" />
      <circle cx="20.5" cy="21.6" r="1.65" fill="white" />
    </>
  ),
};

export function AssetIcon({ type, color, size = 32 }: { type: AssetType; color?: string; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      className="shrink-0"
      style={{ color: color || ASSET_TYPE_CONFIG[type].color }}
      fill="currentColor"
      strokeLinecap="round"
    >
      {illustrations[type]}
    </svg>
  );
}

export function AssetWalletIcon() {
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" className="shrink-0" fill="#148269">
      <path d="M2 10V9a3 3 0 0 1 2.3-3l13-3A2 2 0 0 1 20 5v5Z" opacity=".45" />
      <rect x="2" y="7" width="20" height="14" rx="3" />
      <circle cx="17.5" cy="14" r="1.6" fill="white" />
    </svg>
  );
}
