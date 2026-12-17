import type { AdminOperationsDashboardWireView } from '@/platform/functions-api';
import { EmptyState, formatDateTime, Panel } from './AdminOperationsPanel';

const FUNCTION_ENDPOINT_LABELS: Record<string, string> = {
  executeHouseholdCommand: '가계부 명령',
  executeHouseholdQuery: '가계부 조회',
  submitAndroidRawNotification: 'Android 결제 수집',
  addExpenseFromMessage: 'iPhone 결제 수집',
  consumeNotificationOutbox: 'FCM 알림 발송',
  clientStartup: '클라이언트 앱',
};

// 한 곳에서 업무군, 화면 표시 순서, 한글 이름을 함께 정의합니다.
const operationGroups = {
  '앱 시작': {
    'client.android-app-first-home-complete-paint.v1': 'Android 앱 실행 → 첫 화면 전체 표시',
    'client.ios-pwa-first-home-complete-paint.v1': 'iPhone 앱 실행 → 첫 화면 전체 표시',
  },
  '접속·가계부': {
    'access.resolve-signed-in-user.v1': '로그인 사용자 확인',
    'access.record-app-visit.v1': '앱 접속 기록',
    'access.claim-legacy-membership.v1': '기존 가계부 연결',
    'access.create-household-with-self.v1': '새 가계부 생성',
    'access.join-household-as-self.v1': '초대 코드로 가계부 참여',
    'access.create-invitation.v1': '가구원 초대 코드 생성',
    'access.rename-self.v1': '가구원 이름 변경',
    'access.request-household-deletion.v1': '가계부 삭제 요청',
  },
  '자산 명의자': {
    'access.create-asset-owner-profile.v1': '자산 명의자 추가',
    'access.rename-asset-owner-profile.v1': '자산 명의자 이름 변경',
    'access.archive-asset-owner-profile.v1': '자산 명의자 삭제',
  },
  '지출·수입': {
    'ledger.get-transaction.v1': '지출·수입 상세 조회',
    'ledger.get-home-month.v1': '보호 가구 첫 화면 조회',
    'ledger.get-search-page.v1': '보호 가구 거래 검색',
    'ledger.get-range-page.v1': '보호 가구 기간별 거래 조회',
    'reporting.get-asset-history.v1': '보호 가구 자산 변동 조회',
    'reporting.get-dividend-year.v1': '보호 가구 연간 배당 조회',
    'ledger.record-manual-transaction.v1': '지출·수입 수동 등록',
    'ledger.update-transaction.v1': '지출·수입 수정',
    'ledger.change-transaction-category.v1': '지출 카테고리 변경',
    'ledger.delete-transaction.v1': '지출·수입 삭제',
  },
  '지출 나누기': {
    'ledger.split-transaction.v1': '지출 나누기',
  },
  '지출 합치기': {
    'ledger.merge-transactions.v1': '지출 합치기',
    'ledger.unmerge-transaction.v1': '지출 합치기 취소',
  },
  '월 분할': {
    'ledger.record-manual-monthly-split.v1': '월 분할 지출 등록',
    'ledger.split-existing-transaction-monthly.v1': '지출 월 분할',
    'ledger.reconfigure-monthly-split.v1': '월 분할 재설정',
    'ledger.cancel-monthly-split.v1': '월 분할 취소',
  },
  '카테고리': {
    'category.create.v1': '카테고리 추가',
    'category.update.v1': '카테고리 수정',
    'category.archive.v1': '카테고리 삭제',
    'category.set-budget.v1': '카테고리 예산 설정',
    'category.reorder.v1': '카테고리 순서 변경',
    'category.set-default.v1': '기본 카테고리 설정',
  },
  '첫 화면': {
    'home.update-summary-preferences.v1': '첫 화면 요약 카드 변경',
    'home.select-local-currency.v1': '표시할 지역화폐 선택',
  },
  '자산': {
    'portfolio.create-asset.v1': '자산 추가',
    'portfolio.update-asset.v1': '자산 수정',
    'portfolio.delete-asset.v1': '자산 삭제',
    'portfolio.reorder-assets.v1': '자산 순서 변경',
  },
  '보유 종목': {
    'portfolio.add-position.v1': '주식·코인 종목 추가',
    'portfolio.update-position.v1': '주식·코인 종목 수정',
    'portfolio.delete-position.v1': '주식·코인 종목 삭제',
    'portfolio.refresh-market-values.v1': '보유 자산 시세 갱신',
  },
  '종목 조회': {
    'portfolio.search-instruments.v1': '주식·코인 종목 검색',
    'portfolio.get-instrument-quote.v1': '종목 시세 조회',
    'portfolio.get-dividend-projection.v1': '예상 배당 조회',
    'portfolio.get-dividend-projections.v1': '예상 배당 일괄 조회',
  },
  '가맹점 규칙': {
    'payment-configuration.create-merchant-rule.v1': '가맹점 분류 규칙 추가',
    'payment-configuration.update-merchant-rule.v1': '가맹점 분류 규칙 수정',
    'payment-configuration.delete-merchant-rule.v1': '가맹점 분류 규칙 삭제',
  },
  '카드': {
    'payment-configuration.register-card.v1': '카드 등록',
    'payment-configuration.update-card.v1': '카드 수정',
    'payment-configuration.delete-card.v1': '카드 삭제',
    'payment-configuration.reorder-cards.v1': '카드 순서 변경',
  },
  'iPhone 자동 등록': {
    'shortcut.get-credential-status.v1': 'iPhone 자동 등록 키 확인',
    'shortcut.issue-credential.v1': 'iPhone 자동 등록 키 발급',
    'shortcut.reissue-credential.v1': 'iPhone 자동 등록 키 재발급',
    'shortcut.revoke-credential.v1': 'iPhone 자동 등록 키 폐기',
  },
  '고정비': {
    'recurring.create-plan.v1': '고정비 추가',
    'recurring.update-plan.v1': '고정비 수정',
    'recurring.delete-plan.v1': '고정비 삭제',
  },
  '알림 기기': {
    'notifications.register-endpoint.v1': '알림 기기 등록',
    'notifications.remove-endpoint.v1': '알림 기기 연결 해제',
  },
  '알림 발송': {
    'notifications.deliver-household-request.v1': '가구원 알림 FCM 접수',
    'notifications.deliver-ios-shortcut.v1': 'iPhone 수정 알림 FCM 접수',
  },
  '결제 알림 수집': {
    'payment-capture.submit-android-raw-notification.v1': 'Android 결제 알림 처리',
    'payment-capture.submit-ios-shortcut-message.v1': 'iPhone 결제 알림 처리',
  },
};

const operations = new Map<string, { groupLabel: string; label: string; order: number }>();
for (const [groupLabel, group] of Object.entries(operationGroups)) {
  for (const [operation, label] of Object.entries(group)) {
    operations.set(operation, { groupLabel, label, order: operations.size });
  }
}

const other = { groupLabel: '기타', label: '기타 내부 처리', order: operations.size };

function functionOperationMetadata(operation: string) {
  return operations.get(operation) ?? other;
}

function formatDuration(value: number): string {
  return `${(value / 1_000).toLocaleString('ko-KR', {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  })}초`;
}

export function AdminFunctionLatencyPanel({
  latency,
  loading,
}: {
  latency: AdminOperationsDashboardWireView['functionLatency'];
  loading: boolean;
}) {
  const functionLatency = latency ?? {
    status: 'unavailable' as const,
    windowHours: 24,
    operations: [],
  };
  const sortedFunctionOperations = [...functionLatency.operations].sort((left, right) =>
    functionOperationMetadata(left.operation).order - functionOperationMetadata(right.operation).order
    || left.operation.localeCompare(right.operation)
  );

  return (
    <Panel
      title="사용자 체감·서버 처리 시간"
      description={`최근 ${functionLatency.windowHours}시간 앱 첫 화면과 서버 로직별 total 구조화 로그 집계`}
    >
      {loading && (
        <p role="status" className="px-4 py-3 text-xs text-slate-400">
          처리 시간 통계를 불러오는 중입니다.
        </p>
      )}
      {functionLatency.status === 'partial' && (
        <p role="status" className="px-4 py-3 text-xs text-amber-300">
          조회 한도에 도달하여 최신 일부 기록만 집계했습니다. 전체 기간의 통계가 아닙니다.
        </p>
      )}
      {functionLatency.status === 'unavailable' ? (
        !loading && <EmptyState>Cloud Logging 처리 시간을 읽지 못했습니다.</EmptyState>
      ) : functionLatency.operations.length === 0 ? (
        <EmptyState>
          해당 기간에 수집된 처리 시간 기록이 없습니다.
        </EmptyState>
      ) : (
        <div className="max-h-[420px] overflow-auto">
          <table className="w-full min-w-[1040px] text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-slate-800 bg-slate-900 text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">업무군</th>
                <th className="px-4 py-3 font-medium">처리 업무</th>
                <th className="px-4 py-3 font-medium">측정 경로</th>
                <th className="px-4 py-3 text-right font-medium">호출</th>
                <th className="px-4 py-3 text-right font-medium">성공</th>
                <th className="whitespace-nowrap px-4 py-3 text-right font-medium">제외/거절</th>
                <th className="px-4 py-3 text-right font-medium">실패</th>
                <th className="px-4 py-3 text-right font-medium">평균</th>
                <th className="px-4 py-3 text-right font-medium">P95</th>
                <th className="px-4 py-3 text-right font-medium">최대</th>
                <th className="px-4 py-3 text-right font-medium">최근 호출</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {sortedFunctionOperations.map((operation, index) => {
                const metadata = functionOperationMetadata(operation.operation);
                const previousMetadata = index === 0
                  ? undefined
                  : functionOperationMetadata(sortedFunctionOperations[index - 1].operation);
                return (
                  <tr
                    key={`${operation.endpoint}:${operation.operation}`}
                    className={`text-slate-300 ${
                      previousMetadata && previousMetadata.groupLabel !== metadata.groupLabel
                        ? 'border-t-2 border-slate-700'
                        : ''
                    }`}
                  >
                    <td className="whitespace-nowrap px-4 py-3 font-medium text-sky-400">
                      {metadata.groupLabel}
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-medium text-slate-100">
                        {metadata.label}
                      </p>
                      <p className="mt-0.5 font-mono text-[10px] text-slate-600">
                        {operation.operation}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-slate-400">
                      {FUNCTION_ENDPOINT_LABELS[operation.endpoint] ?? operation.endpoint}
                    </td>
                    <td className="px-4 py-3 text-right font-mono">
                      {operation.sampleCount.toLocaleString('ko-KR')}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-emerald-300">
                      {operation.succeededCount.toLocaleString('ko-KR')}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {operation.rejectedCount?.toLocaleString('ko-KR') ?? '—'}
                    </td>
                    <td className={`px-4 py-3 text-right font-mono ${operation.failedCount > 0 ? 'text-amber-300' : 'text-slate-400'}`}>
                      {operation.failedCount.toLocaleString('ko-KR')}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-sky-300">
                      {formatDuration(operation.averageMs)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-violet-300">
                      {formatDuration(operation.p95Ms)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {formatDuration(operation.maxMs)}
                    </td>
                    <td className="px-4 py-3 text-right text-slate-500">
                      {formatDateTime(operation.latestAt)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
