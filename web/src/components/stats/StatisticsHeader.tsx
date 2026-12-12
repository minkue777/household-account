import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import '../winter.css';

export default function StatisticsHeader({ section }: { section: '지출' | '자산' }) {
  const assets = section === '자산';
  return (
    <header className="winter-header winter-report-header">
      <div className="winter-snow" aria-hidden="true" />
      <div className="winter-actions">
        <Link href={assets ? '/assets' : '/'} aria-label={assets ? '자산으로 돌아가기' : '홈으로 돌아가기'}>
          <ArrowLeft />
        </Link>
      </div>
      <h1 className="text-white">{section} 통계</h1>
      <div className="winter-mascot">
        <img src="/winter/bear-santa.webp" alt="" />
      </div>
    </header>
  );
}
