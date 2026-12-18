'use client';

import { useLayoutEffect } from 'react';
import Portal from './Portal';

interface ModalOverlayProps {
  children: React.ReactNode;
  onClose?: () => void;
  className?: string;
}

// 터치 화면에서는 움직이는 홈 전체를 흐리게 합성하지 않고 같은 명도의 배경을 유지한다.
export const ledgerOverlayClass = 'fixed inset-0 z-[9999] flex items-start justify-center overflow-x-hidden overflow-y-auto bg-slate-900/45 p-4 [-webkit-tap-highlight-color:transparent] [@media(hover:hover)_and_(pointer:fine)]:backdrop-blur-[5px]';

// 편집창과 그 위의 확인창이 다른 순서로 닫혀도 마지막 창에서만 스크롤을 복구한다.
let openCount = 0;
let bodyOverflow = '';
let htmlOverflow = '';

export default function ModalOverlay({ children, onClose, className }: ModalOverlayProps) {
  useLayoutEffect(() => {
    if (openCount++ === 0) {
      bodyOverflow = document.body.style.overflow;
      htmlOverflow = document.documentElement.style.overflow;
      document.body.style.overflow = 'hidden';
      document.documentElement.style.overflow = 'hidden';
    }

    return () => {
      if (--openCount === 0) {
        document.body.style.overflow = bodyOverflow;
        document.documentElement.style.overflow = htmlOverflow;
      }
    };
  }, []);

  return (
    <Portal>
      <div
        className={
          className ||
          'fixed inset-0 z-[9999] flex items-start justify-center overflow-y-auto bg-slate-950/40 p-4 backdrop-blur-sm sm:items-center sm:py-6'
        }
        onClick={(e) => {
          if (e.target === e.currentTarget && onClose) {
            onClose();
          }
        }}
      >
        {children}
      </div>
    </Portal>
  );
}
