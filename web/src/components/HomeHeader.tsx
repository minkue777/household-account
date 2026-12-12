'use client';

import { useRef, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChartPie, Search, Settings } from 'lucide-react';
import type { TransactionType } from '@/types/expense';
import { useHousehold } from '@/contexts/HouseholdContext';
import './winter.css';

const actionClass = 'flex items-center gap-2 rounded-xl border border-white/80 bg-white/95 p-2 text-slate-700 shadow-sm hover:bg-white md:px-4';

interface HeaderProps {
  section: '지출' | '수입' | '자산';
  onAssetIntent?: () => void;
  children: ReactNode;
}

function HouseholdHeader({ section, onAssetIntent, children }: HeaderProps) {
  const { household } = useHousehold();
  const isAssets = section === '자산';
  return (
    <header className={`winter-header${isAssets ? ' winter-header-assets' : ''}`}>
      <div className="winter-snow" aria-hidden="true" />
      <Link href={section === '지출' ? '/income' : '/'} prefetch={isAssets ? undefined : false} className="min-w-0 hover:opacity-90">
        <h1 className="font-bold leading-tight text-white">
          <span className="block truncate">{household?.name || '우리집'}</span>
          {section}
        </h1>
      </Link>
      <Link
        href={isAssets ? '/' : '/assets'}
        prefetch={isAssets ? undefined : false}
        className="winter-mascot"
        onPointerDown={onAssetIntent}
        onFocus={onAssetIntent}
      >
        <img src="/winter/santa.webp" alt={isAssets ? '홈으로 이동' : '자산으로 이동'} />
      </Link>
      <div className="winter-actions">{children}</div>
    </header>
  );
}

export function AssetsHeader() {
  return (
    <HouseholdHeader section="자산">
      <Link href="/assets/stats" aria-label="자산 통계" className={actionClass}>
        <ChartPie className="h-5 w-5" />
      </Link>
    </HouseholdHeader>
  );
}

interface HomeHeaderProps {
  onSearchClick: () => void;
  transactionType: TransactionType;
}

export default function HomeHeader({ onSearchClick, transactionType }: HomeHeaderProps) {
  const router = useRouter();
  const assetRoutePrefetchStarted = useRef(false);
  const handleAssetNavigationIntent = () => {
    if (assetRoutePrefetchStarted.current) return;
    assetRoutePrefetchStarted.current = true;
    router.prefetch('/assets');
  };

  return (
    <HouseholdHeader
      section={transactionType === 'income' ? '수입' : '지출'}
      onAssetIntent={handleAssetNavigationIntent}
    >
      <button onClick={onSearchClick} aria-label="검색" className={actionClass}>
        <Search className="h-5 w-5" />
        <span className="hidden md:inline">검색</span>
      </button>
      <Link href="/settings" aria-label="설정" prefetch={false} className={actionClass}>
        <Settings className="h-5 w-5" />
        <span className="hidden md:inline">설정</span>
      </Link>
      <Link href="/stats" aria-label="통계" prefetch={false} className={actionClass}>
        <ChartPie className="h-5 w-5" />
        <span className="hidden md:inline">통계</span>
      </Link>
    </HouseholdHeader>
  );
}
