import { render, screen } from '@testing-library/react';

import AssetSummaryCard from '@/components/assets/AssetSummaryCard';
import { ALL_MEMBERS_OPTION } from '@/lib/assets/memberOptions';
import { ASSET_TYPE_CONFIG, type Asset } from '@/types/asset';

function asset(
  id: string,
  type: Asset['type'],
  currentBalance: number
): Asset {
  return {
    id,
    aggregateVersion: 1,
    householdId: 'household-1',
    name: id,
    type,
    currentBalance,
    currency: 'KRW',
    isActive: true,
    order: 0,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-07-23T00:00:00.000Z'),
  };
}

describe('자산 요약 구성 차트 계약', () => {
  test('순자산에는 모든 대출을 반영하고 도넛은 담보 대출만 부동산에서 차감한다', () => {
    render(<AssetSummaryCard
      assets={[
        asset('주택', 'property', 5_000_000),
        asset('예금', 'savings', 1_000_000),
        { ...asset('담보', 'loan', 2_000_000), subType: '주택담보대출' },
        { ...asset('신용', 'loan', 500_000), subType: '신용대출' },
        { ...asset('종료', 'loan', 10_000_000), subType: '전세대출', isActive: false },
      ]}
      dailyChange={{ memberKey: ALL_MEMBERS_OPTION, amount: 0 }}
      selectedMember={ALL_MEMBERS_OPTION}
      memberOptions={[{ key: ALL_MEMBERS_OPTION, label: ALL_MEMBERS_OPTION }]}
      onMemberChange={jest.fn()}
      onAddOwner={jest.fn()}
    />);
    expect(screen.getByTestId('asset-total')).toHaveTextContent('3,500,000원');
    expect(screen.getByLabelText(`${ASSET_TYPE_CONFIG.property.label} 75.0%`)).toBeInTheDocument();
    expect(screen.getByLabelText(`${ASSET_TYPE_CONFIG.savings.label} 25.0%`)).toBeInTheDocument();
  });

  test('초기 자산 화면에서 유형별 비중과 합계를 즉시 표시한다', () => {
    const { container } = render(
      <AssetSummaryCard
        assets={[
          asset('예금', 'savings', 3_000_000),
          asset('주식', 'stock', 1_000_000),
        ]}
        dailyChange={{ memberKey: ALL_MEMBERS_OPTION, amount: 0 }}
        selectedMember={ALL_MEMBERS_OPTION}
        memberOptions={[{ key: ALL_MEMBERS_OPTION, label: ALL_MEMBERS_OPTION }]}
        onMemberChange={jest.fn()}
        onAddOwner={jest.fn()}
      />
    );

    const chart = screen.getByRole('img', { name: '자산 유형별 구성' });
    expect(chart).toBeInTheDocument();
    expect(chart).toHaveAttribute('data-renderer', 'conic-gradient');
    expect(container.querySelector('circle[stroke-dasharray]')).toBeNull();
    expect(
      screen.getByLabelText(`${ASSET_TYPE_CONFIG.savings.label} 75.0%`)
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(`${ASSET_TYPE_CONFIG.stock.label} 25.0%`)
    ).toBeInTheDocument();
    expect(screen.getByText(/4,000,000/)).toBeInTheDocument();
  });

  test('[T-AST-011] 가구원 전환 중에는 직전 가구원의 일간 변동값을 표시하지 않는다', () => {
    const memberOptions = [
      { key: 'member-a', label: '가람' },
      { key: 'member-b', label: '나래' },
    ];
    const assets = [
      {
        ...asset('가람 자산', 'savings', 3_000_000),
        owner: '가람',
        ownerRef: { kind: 'profile' as const, profileId: 'member-a' },
      },
      {
        ...asset('나래 자산', 'savings', 2_000_000),
        owner: '나래',
        ownerRef: { kind: 'profile' as const, profileId: 'member-b' },
      },
    ];
    const { rerender } = render(
      <AssetSummaryCard
        assets={assets}
        dailyChange={{ memberKey: 'member-a', amount: 123_456 }}
        selectedMember="member-a"
        memberOptions={memberOptions}
        onMemberChange={jest.fn()}
        onAddOwner={jest.fn()}
      />
    );

    expect(screen.getByText(/123,456원/)).toBeInTheDocument();

    rerender(
      <AssetSummaryCard
        assets={assets}
        dailyChange={{ memberKey: 'member-a', amount: 123_456 }}
        selectedMember="member-b"
        memberOptions={memberOptions}
        onMemberChange={jest.fn()}
        onAddOwner={jest.fn()}
      />
    );

    expect(screen.queryByText(/123,456원/)).not.toBeInTheDocument();

    rerender(
      <AssetSummaryCard
        assets={assets}
        dailyChange={{ memberKey: 'member-b', amount: 234_567 }}
        selectedMember="member-b"
        memberOptions={memberOptions}
        onMemberChange={jest.fn()}
        onAddOwner={jest.fn()}
      />
    );

    expect(screen.getByText(/234,567원/)).toBeInTheDocument();
  });
});
