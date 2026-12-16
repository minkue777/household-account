import { useCallback, useEffect, useRef, useState } from 'react';

interface Selection<T, Q> { instrument: T; quote: Q | null; loading: boolean }

/** 검색 입력과 선택한 종목의 시세는 같은 편집 수명에 속합니다. */
export function useInstrumentSearch<T extends { name: string }, Q>({ enabled, scopeKey, search, fetchQuote, remote = false }: {
  enabled: boolean;
  scopeKey: string;
  remote?: boolean;
  search: (query: string) => Promise<T[]>;
  fetchQuote: (instrument: T) => Promise<Q>;
}) {
  const [query, setQuery] = useState('');
  const [composing, setComposing] = useState(false);
  const pending = useRef<Promise<void> | null>(null);
  const [results, setResults] = useState<T[]>([]);
  const [searching, setSearching] = useState(false);
  const [selection, setSelection] = useState<Selection<T, Q> | null>(null);
  const current = useRef<Selection<T, Q> | null>(null);
  const assign = useCallback((value: Selection<T, Q> | null) => {
    current.current = value;
    setSelection(value);
  }, []);
  const reset = useCallback(() => {
    assign(null);
    pending.current = null;
    setComposing(false);
    setQuery('');
    setResults([]);
    setSearching(false);
  }, [assign]);

  useEffect(() => {
    reset();
    return () => { current.current = null; };
  }, [enabled, scopeKey, reset]);

  const term = remote ? (composing ? '' : query.trim()) : query;
  useEffect(() => {
    if (!enabled || !term || selection) {
      setResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    if (remote) setResults([]);
    // 첫 요청은 즉시 보내고 원격 응답을 기다리는 동안 바뀐 입력은 마지막 것만 조회합니다.
    const run = () => {
      if (cancelled) return;
      const request = search(term).then(value => {
        if (!cancelled) setResults(value);
      }).catch(error => {
        if (!cancelled) setResults([]);
        console.error('종목 검색 오류:', error);
      }).finally(() => {
        if (pending.current === request) pending.current = null;
        if (!cancelled) setSearching(false);
      });
      if (remote) pending.current = request;
    };
    // 이전 요청이 느려도 확정된 검색어가 오래 기다리지 않도록 합니다.
    if (remote && pending.current) {
      let started = false;
      const startLatest = () => {
        if (cancelled || started) return;
        started = true;
        run();
      };
      const timer = setTimeout(startLatest, 200);
      void pending.current.then(startLatest);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
    run();
    return () => { cancelled = true; };
  }, [enabled, term, selection, search, remote]);

  const select = useCallback(async (instrument: T) => {
    const request: Selection<T, Q> = { instrument, quote: null, loading: true };
    assign(request);
    setQuery(instrument.name);
    setResults([]);
    try {
      const quote = await fetchQuote(instrument);
      if (current.current === request) assign({ instrument, quote, loading: false });
    } catch (error) {
      if (current.current === request) assign({ instrument, quote: null, loading: false });
      console.error('시세 조회 오류:', error);
    }
  }, [assign, fetchQuote]);

  const changeQuery = useCallback((value: string, isComposing = false) => {
    assign(null);
    setComposing(isComposing);
    setQuery(value);
  }, [assign]);

  return { query, setQuery: changeQuery, results, searching, select, reset,
    selected: enabled ? selection?.instrument ?? null : null,
    quote: enabled ? selection?.quote ?? null : null,
    loadingQuote: enabled && (selection?.loading ?? false) };
}
