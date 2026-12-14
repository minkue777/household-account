import type { ReactElement } from 'react';
import { ASSET_TYPE_CONFIG, type AssetType } from '@/types/asset';

const goldBar = (
  <>
    <path d="m1 14 3-10 4-4h10l3 11-4 5H3q-2 0-2-2Z" fill="#ba6809" />
    <path d="M1 14 4 4h10l3 12H3q-2 0-2-2Z" />
    <path d="M4 4 8 0h10l-4 4Z" fill="#ffe37a" />
    <path d="m5 13 1.6-6" stroke="#ffda55" strokeWidth="2.4" />
  </>
);

// 주 색면은 자산에 지정된 색을 따르고 작은 크기에서도 외곽선 없이 형태가 구분되도록 합니다.
const illustrations: Record<AssetType, ReactElement> = {
  savings: (
    <>
      <g transform="rotate(-9 18 20)">
        <rect x="3" y="5" width="30" height="28" rx="4" />
        <rect x="5.5" y="7.5" width="25" height="15" rx="2" fill="#f2f9ff" />
        <path d="M9 11h9m-9 4h17" stroke="#96b9dc" strokeWidth="1.8" />
        <rect x="3" y="18" width="30" height="15" rx="3" />
        <path d="M3 26v3a4 4 0 0 0 4 4h22a4 4 0 0 0 4-4v-3Z" fill="#153d97" opacity=".26" />
        <path d="M8 22.5h8" stroke="white" strokeWidth="2.2" />
      </g>
      <circle cx="29" cy="28" r="9" fill="#d98912" />
      <circle cx="29" cy="26.5" r="9" fill="#ffca42" />
      <path d="m24.6 23.4 2.2 6.5 2.2-6.5 2.2 6.5 2.2-6.5M23.8 26.3h10.4" fill="none" stroke="#955114" strokeWidth="1.65" />
    </>
  ),
  stock: (
    <>
      <rect x="3.5" y="24" width="8.5" height="12" rx="2.2" opacity=".52" />
      <rect x="15.5" y="19" width="8.5" height="17" rx="2.2" opacity=".8" />
      <rect x="27.5" y="14" width="8.5" height="22" rx="2.2" />
      <path d="m5 17 9-8 7 4 11-9m-7 0h7v7" fill="none" stroke="#086450" strokeWidth="3.6" />
    </>
  ),
  crypto: (
    <g transform="rotate(14 20 20)">
      <circle cx="21.5" cy="21.5" r="16.5" fill="#bb5016" />
      <circle cx="18.8" cy="19" r="15" stroke="#ffbf50" strokeWidth="3" />
      <path d="M13 11.5h7.3c6.7 0 7.4 5.6 3.4 7.1 5 1.2 4.4 8.1-2.5 8.1H13v-2.5h1.9V14H13Zm5.4 2.5v3.6h2c3.5 0 3.4-3.6 0-3.6Zm0 6v4.2h2.4c4.2 0 4.2-4.2 0-4.2Z" fill="white" fillRule="evenodd" />
      <path d="M17.5 10v2m4-2v2m-4 14v2.4m4-2.4v2.4" stroke="white" strokeWidth="2" />
    </g>
  ),
  property: (
    <>
      <path d="M26 12V6.5A1.5 1.5 0 0 1 27.5 5h3A1.5 1.5 0 0 1 32 6.5V17Z" fill="#51368d" />
      <path d="M6 17 19 6l15 12v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2Z" opacity=".45" />
      <path d="M20 9 34 19v14a2 2 0 0 1-2 2h-5V21Z" opacity=".32" />
      <path d="M2.6 17.8 17.7 4.3a3.5 3.5 0 0 1 4.6 0l15.1 13.5a2.4 2.4 0 0 1-3.2 3.6L20 9 5.8 21.4a2.4 2.4 0 0 1-3.2-3.6Z" />
      <path d="M11 35v-9a4 4 0 0 1 8 0v9Z" fill="#51368d" />
      <rect x="22.5" y="21.5" width="7" height="7" rx="1.6" fill="#ffdf83" stroke="white" strokeWidth="1.5" />
    </>
  ),
  gold: (
    <>
      <g transform="translate(-.5 19)">{goldBar}</g>
      <g transform="translate(18.5 19)">{goldBar}</g>
      <g transform="translate(9 5)">{goldBar}</g>
    </>
  ),
  loan: (
    <>
      <g transform="rotate(-7 18 19)">
        <path d="M9 3h14l8 8v21a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Z" opacity=".34" />
        <path d="M23 3v6a2 2 0 0 0 2 2h6Z" />
        <path d="M12 12h5m-5 5h10m-10 5h4" stroke="currentColor" strokeWidth="2.6" />
      </g>
      <circle cx="27" cy="27" r="10.5" />
      <circle cx="27" cy="27" r="10.5" fill="#701235" opacity=".18" />
      <path d="m23.8 31.2 6.4-8.4" stroke="white" strokeWidth="2.2" />
      <circle cx="23.2" cy="23.6" r="1.65" fill="white" />
      <circle cx="30.8" cy="30.4" r="1.65" fill="white" />
    </>
  ),
};

export function AssetIcon({ type, color, size = 36 }: { type: AssetType; color?: string; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 40 40"
      className="shrink-0"
      style={{ color: color || ASSET_TYPE_CONFIG[type].color }}
      fill="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {illustrations[type]}
    </svg>
  );
}

export function AssetWalletIcon() {
  return (
    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" className="shrink-0">
      <path d="M2 9a3 3 0 0 1 2.4-3l13-3A2 2 0 0 1 20 5v11H2Z" fill="#0a493d" />
      <rect x="5" y="5" width="13" height="9" rx="1" transform="rotate(-20 5 5)" fill="#80d7ab" />
      <rect x="2" y="7" width="20" height="14" rx="3" fill="#148269" />
      <path d="M17 11h6v6h-6a3 3 0 0 1 0-6Z" fill="#ffcf60" />
      <circle cx="17.5" cy="14" r="1.2" fill="#875527" />
    </svg>
  );
}
