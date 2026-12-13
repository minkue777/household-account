import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import './winter.css';

export default function WinterPageHeader({ title, backTo = '/' }: { title: string; backTo?: '/' | '/assets' }) {
  return (
    <header className="winter-header winter-report-header">
      <div className="winter-snow" aria-hidden="true" />
      <div className="winter-actions">
        <Link href={backTo} aria-label={backTo === '/assets' ? '자산으로 돌아가기' : '홈으로 돌아가기'}>
          <ArrowLeft />
        </Link>
      </div>
      <h1 className="text-white">{title}</h1>
      <div className="winter-mascot">
        <img src="/winter/winking-santa.webp" alt="" />
      </div>
    </header>
  );
}
