'use client';

import { useState } from 'react';
import { Search, X } from 'lucide-react';
import Portal from '../common/Portal';
import { deferHomeContent } from '../home/deferredHomeContent';
import type { SearchContentProps } from './SearchContent';

const SearchContent = deferHomeContent(
  () => import(/* webpackChunkName: "home-search" */ './SearchContent'), '검색', null,
);

type OpenSearchProps = Omit<SearchContentProps, 'keyword'> & {
  onClose: () => void;
  initialKeyword?: string;
};

export default function SearchModal({ isOpen, ...props }: OpenSearchProps & { isOpen: boolean }) {
  return isOpen ? <OpenSearch {...props} /> : null;
}

function OpenSearch({ initialKeyword = '', onClose, ...props }: OpenSearchProps) {
  const [keyword, setKeyword] = useState(initialKeyword);
  const isIncome = props.transactionType === 'income';
  const searchPlaceholder = isIncome ? '수입처명이나 메모를 검색해보세요' : '지출처명, 메모, 카드명, 태그 검색';

  return (
    <Portal>
      <div
        className="fixed inset-0 z-[9999] flex items-start justify-center px-4 pt-12 md:pt-20"
        onClick={onClose}
      >
        {/* Keep changing search results outside the backdrop-filter element. */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-slate-900/30 backdrop-blur-[2px]" />
        <div
          className="relative flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="border-b border-slate-100 p-4">
            <div className="flex items-center gap-3">
              <div className="relative flex-1">
                <input
                  type="text"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                  placeholder={searchPlaceholder}
                  autoFocus
                  className="w-full rounded-xl bg-slate-100 py-3 pl-10 pr-10 text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <Search className="absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
                {keyword && (
                  <button
                    onClick={() => setKeyword('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full p-1 transition-colors hover:bg-slate-200"
                    aria-label="검색어 지우기"
                  >
                    <X className="h-4 w-4 text-slate-400" />
                  </button>
                )}
              </div>
              <button
                onClick={onClose}
                className="rounded-xl p-3 transition-colors hover:bg-slate-100"
                aria-label="닫기"
              >
                <X className="h-5 w-5 text-slate-500" />
              </button>
            </div>
          </div>

          {!keyword.trim() && (
            <div className="overflow-y-auto px-4 py-16 text-center text-slate-400">
              <Search className="mx-auto mb-3 h-12 w-12 text-slate-300" />
              <p>{isIncome ? '수입처명이나 메모를 검색해보세요.' : '지출처명, 메모, 카드명, 태그를 검색해보세요.'}</p>
            </div>
          )}
          <SearchContent {...props} keyword={keyword} />
        </div>
      </div>
    </Portal>
  );
}
