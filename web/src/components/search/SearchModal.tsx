'use client';

import { useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import Portal from '../common/Portal';
import { deferHomeContent } from '../home/deferredHomeContent';
import type { SearchContentProps } from './SearchContent';
import { LedgerReadTiming } from '@/platform/performance/ledgerReadTiming';

const SearchContent = deferHomeContent(
  () => import(/* webpackChunkName: "home-search" */ './SearchContent'), '검색', null,
);

type OpenSearchProps = Omit<SearchContentProps, 'keyword' | 'timing'> & {
  onClose: () => void;
  initialKeyword?: string;
};

export default function SearchModal({ isOpen, ...props }: OpenSearchProps & { isOpen: boolean }) {
  return isOpen ? <OpenSearch {...props} /> : null;
}

function OpenSearch({ initialKeyword = '', onClose, ...props }: OpenSearchProps) {
  const [keyword, setKeyword] = useState(initialKeyword);
  const [timing] = useState(() => {
    const sample = new LedgerReadTiming('search');
    if (initialKeyword.trim()) sample.input();
    return sample;
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const isIncome = props.transactionType === 'income';
  const searchPlaceholder = isIncome ? '수입처명이나 메모를 검색해보세요' : '지출처명, 메모, 카드명, 태그 검색';

  return (
    <Portal>
      <div
        className="fixed inset-0 z-[9999] flex items-start justify-center px-4 pt-[min(7.5dvh,80px)]"
        onClick={onClose}
      >
        {/* Keep changing search results outside the backdrop-filter element. */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-slate-900/20 backdrop-blur-sm" />
        <div
          role="dialog"
          aria-modal="true"
          aria-label={isIncome ? '수입 검색' : '지출 검색'}
          className="relative flex max-h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="winter-dialog-header flex shrink-0 items-center gap-1 py-3 pl-4 pr-2">
            <div className="flex min-w-0 flex-1 items-center rounded-xl bg-white pl-3 text-[#126047] focus-within:ring-2 focus-within:ring-[#f2d59e]">
              <Search aria-hidden className="h-5 w-5 shrink-0" />
              <input
                ref={inputRef}
                type="text"
                enterKeyHint="search"
                aria-label="검색어"
                value={keyword}
                onChange={(event) => {
                  if (event.target.value.trim()) timing.input();
                  setKeyword(event.target.value);
                }}
                placeholder={searchPlaceholder}
                autoFocus
                className="h-11 min-w-0 flex-1 rounded-xl bg-transparent px-2 text-base font-medium text-slate-800 placeholder:text-sm placeholder:font-normal placeholder:text-slate-500 focus:outline-none max-[359px]:placeholder:text-xs max-[359px]:placeholder:tracking-tight"
              />
              {keyword && (
                <button
                  type="button"
                  onClick={() => {
                    setKeyword('');
                    inputRef.current?.focus();
                  }}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-xl"
                  aria-label="검색어 지우기"
                >
                  <X className="h-[18px] w-[18px] rounded-full bg-slate-200 p-0.5 text-slate-600" />
                </button>
              )}
            </div>
            <button type="button" onClick={onClose} className="winter-dialog-icon shrink-0 rounded-lg" aria-label="닫기">
              <X className="h-5 w-5" />
            </button>
          </div>

          {!keyword.trim() && (
            <div className="overflow-y-auto px-4 py-8 text-center text-sm text-slate-500">
              <div aria-hidden className="mx-auto mb-3 h-14 bg-[url('/winter/snowman.svg')] bg-contain bg-center bg-no-repeat" />
              <p className="break-keep">{isIncome ? '수입처명이나 메모를 검색해보세요.' : '지출처명, 메모, 카드명, 태그를 검색해보세요.'}</p>
            </div>
          )}
          <SearchContent {...props} keyword={keyword} timing={timing} />
        </div>
      </div>
    </Portal>
  );
}
