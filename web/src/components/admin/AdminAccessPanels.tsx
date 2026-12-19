import { Activity } from 'lucide-react';
import type { AdminOperationsDashboardWireView } from '@/platform/functions-api';
import { EmptyState, formatDateTime, Panel } from './AdminOperationsPanel';
import { AdminAndroidAppVersions } from './AdminAndroidAppVersions';

export function AdminMemberAccessPanel({ households }: Pick<AdminOperationsDashboardWireView, 'households'>) {
  const rows = households
    .filter(household => household.lifecycleState === 'active')
    .flatMap(household => {
      const entries = household.protectedHome && household.members.length === 0
        ? [household]
        : household.members.filter(member => member.lifecycleState === 'active' && member.linkedPrincipal);
      return entries.map(activity => ({
        household,
        activity,
        member: 'memberId' in activity ? activity : null,
      }));
    })
    .sort(
      (left, right) =>
        right.activity.todayAccessCount - left.activity.todayAccessCount
        || right.activity.totalAccessCount - left.activity.totalAccessCount
        || (right.activity.lastAccessAt ?? '').localeCompare(left.activity.lastAccessAt ?? '')
        || left.household.name.localeCompare(right.household.name, 'ko')
        || (left.member?.displayName ?? '').localeCompare(right.member?.displayName ?? '', 'ko')
    );
  return (
    <Panel
      title="사용자별 접속"
      description="활성 사용자별 접속 현황 · Android 버전은 앱 접속이나 알림 등록 때 마지막으로 확인한 값입니다."
    >
      {rows.length === 0 ? (
        <EmptyState>접속 통계를 집계할 활성 사용자가 없습니다.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-xs">
            <thead className="border-b border-slate-800 text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">사용자</th>
                <th className="px-4 py-3 font-medium">가계부</th>
                <th className="px-4 py-3 font-medium">Android 앱</th>
                <th className="px-4 py-3 text-right font-medium">오늘 접속</th>
                <th className="px-4 py-3 text-right font-medium">누적 접속</th>
                <th className="px-4 py-3 text-right font-medium">최근 접속</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {rows.map(({ household, activity, member }) => (
                <tr
                  key={member ? `member:${household.householdId}:${member.memberId}` : `total:${household.householdId}`}
                  className="text-slate-300"
                >
                  <td className="px-4 py-3 font-medium text-slate-100">
                    {member ? member.displayName : '가구 합계'}
                  </td>
                  <td className="px-4 py-3 text-slate-500">
                    {household.name}
                  </td>
                  <td className="px-4 py-3">
                    {member ? <AdminAndroidAppVersions versions={member.androidAppVersions} /> : '—'}
                  </td>
                  <td className="px-4 py-3 text-right font-mono font-semibold text-sky-300">
                    {activity.todayAccessCount.toLocaleString('ko-KR')}회
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-slate-300">
                    {activity.totalAccessCount.toLocaleString('ko-KR')}회
                  </td>
                  <td className="px-4 py-3 text-right text-slate-500">
                    {formatDateTime(activity.lastAccessAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function shortDate(value: string): string {
  return `${Number(value.slice(5, 7))}/${Number(value.slice(8, 10))}`;
}

export function AdminDailyAccessPanel({
  dailyAccess,
  total,
}: Pick<AdminOperationsDashboardWireView, 'dailyAccess'> & { total: number }) {
  const maxDailyAccess = Math.max(1, ...dailyAccess.map(({ count }) => count));

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 shadow-xl shadow-black/10">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <p className="text-sm font-semibold text-slate-100">앱 접속 추이</p>
          <p className="mt-1 text-xs text-slate-500">
            최근 14일 · 집계 기능 적용 이후의 앱 실행 완료 횟수
          </p>
        </div>
        <div className="flex items-center gap-2 text-slate-400">
          <Activity className="h-4 w-4" />
          <span className="font-mono text-xl font-semibold text-slate-100">
            {total.toLocaleString('ko-KR')}
          </span>
          <span className="text-xs">누적</span>
        </div>
      </div>
      <div className="flex h-48 items-end gap-1.5 border-b border-slate-800 px-1">
        {dailyAccess.map((daily) => {
          const height = daily.count === 0
            ? 2
            : Math.max(7, Math.round((daily.count / maxDailyAccess) * 100));
          return (
            <div
              key={daily.date}
              className="group relative flex h-full min-w-0 flex-1 items-end"
            >
              <div
                className="w-full rounded-t-sm bg-gradient-to-t from-sky-600 to-cyan-300 transition-colors group-hover:from-sky-500 group-hover:to-cyan-200"
                style={{ height: `${height}%` }}
              />
              <div className="pointer-events-none absolute bottom-[calc(100%+8px)] left-1/2 z-10 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-200 shadow-xl group-hover:block">
                {daily.date} · {daily.count}회
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex gap-1.5 px-1 text-[10px] text-slate-600">
        {dailyAccess.map((daily, index) => (
          <span key={daily.date} className="min-w-0 flex-1 text-center">
            {index % 2 === 0 || index === dailyAccess.length - 1
              ? shortDate(daily.date)
              : ''}
          </span>
        ))}
      </div>
    </div>
  );
}
