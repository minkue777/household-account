import Link from 'next/link';
import HouseholdAccessPanel from '@/components/HouseholdAccessPanel';

export default function JoinPage() {
  return (
    <HouseholdAccessPanel>
      <h2 className="text-center text-lg font-semibold text-slate-800">이미 가계부에 연결되어 있습니다</h2>
      <p className="mt-2 break-keep text-center text-sm leading-6 text-slate-600">
        한 Google 계정은 하나의 가계부만 사용합니다. 다른 초대 코드를 사용하려면 현재 계정에서 로그아웃해 주세요.
      </p>
      <Link href="/" className="winter-dialog-primary mt-5 block rounded-xl py-3 text-center font-semibold text-white">
        가계부로 돌아가기
      </Link>
    </HouseholdAccessPanel>
  );
}
