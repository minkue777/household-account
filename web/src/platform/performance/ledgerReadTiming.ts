import { getClientSessionScope } from '@/composition/clientSessionScope';
import { Platform } from '@/lib/utils/platform';
import { isAndroidHostAvailable } from '@/platform/android-host/androidHostBridge';
import type { LedgerReadObservation } from '@/platform/functions-api/householdQueryContract';

const now = () => performance.now();
const elapsed = (start: number | undefined, end: number) => start === undefined ? 0 : Math.max(0, Math.round(end - start));
let navigation: { at: number; scope: ReturnType<typeof getClientSessionScope> } | undefined;

export function markStatisticsNavigation() {
  navigation = { at: now(), scope: getClientSessionScope() };
}

/** 한 검색창의 첫 결과 또는 한 통계 기간만 관측합니다. 입력값·거래·오류 객체는 받지 않습니다. */
export class LedgerReadTiming {
  private readonly scope = getClientSessionScope();
  private readonly start = now();
  private first?: number;
  private latest?: number;
  private reading?: number;
  private ready?: number;
  private requestMs = 0;
  private decryptMs = 0;
  private pages = 0;
  private firstPageMs = 0;
  private maxPageMs = 0;
  private bytes = 0;
  private sent = false;
  source: LedgerReadObservation['source'] = 'unknown';

  constructor(private readonly operation: LedgerReadObservation['operation']) {
    if (operation === 'statistics') {
      if (navigation && navigation.scope === this.scope && this.start - navigation.at < 60_000) {
        this.start = navigation.at;
      }
      navigation = undefined;
    }
  }

  input() {
    this.latest = now();
    this.first ??= this.latest;
  }

  begin() { this.reading = now(); }
  resolved() { this.ready = now(); }

  page(start: number, encodedBytes = 0) {
    const ms = elapsed(start, now());
    if (this.pages === 0) this.firstPageMs = ms;
    this.pages += 1;
    this.maxPageMs = Math.max(this.maxPageMs, ms);
    this.requestMs += ms;
    this.bytes += encodedBytes;
  }

  decrypted(start: number) { this.decryptMs += elapsed(start, now()); }

  // 첫 프레임이 표시된 뒤 전송합니다. 그 전에 입력·기간이 바뀌면 이전 프레임을 취소합니다.
  afterPaint(failed: boolean) {
    if (this.sent || typeof requestAnimationFrame !== 'function') return;
    const renderStart = Math.max(this.ready ?? now(), this.latest ?? 0);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => this.finish(failed ? 'failure' : 'success', renderStart));
    });
    return () => cancelAnimationFrame(frame);
  }

  cancel() {
    if (this.reading !== undefined && (this.operation === 'statistics' || this.first !== undefined)) {
      this.finish('cancelled');
    }
  }

  private finish(result: LedgerReadObservation['result'], renderStart?: number) {
    const end = now();
    if (this.sent || !this.scope || this.scope.accessMode !== 'member' ||
        getClientSessionScope() !== this.scope || end - this.start > 600_000) return;
    this.sent = true;
    const input = this.latest;
    const sample = {
      operation: this.operation, source: this.source, result,
      totalMs: elapsed(this.start, end), readMs: elapsed(this.reading, this.ready ?? end),
      firstInputMs: elapsed(this.first, end), latestInputMs: elapsed(input, end),
      requestMs: this.requestMs, decryptMs: this.decryptMs,
      renderMs: elapsed(renderStart, end), firstPageMs: this.firstPageMs, maxPageMs: this.maxPageMs,
      pages: this.pages, kib: Math.round(this.bytes / 1024),
    };
    void import('@/composition/webQueryRuntime').then(async ({ getHouseholdQueryClient }) => {
      if (getClientSessionScope() !== this.scope) return;
      await getHouseholdQueryClient().execute('ledger.report-read-timing.v1', {
        ...sample, platform: isAndroidHostAvailable() ? 'android' : Platform.isIOSPWA() ? 'ios-pwa' : 'web',
      });
    }).catch(() => { /* 진단 실패는 원장이나 로그인 상태를 변경하지 않습니다. */ });
  }
}
