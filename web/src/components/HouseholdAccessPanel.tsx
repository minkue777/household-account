import type { ReactNode } from 'react';

export default function HouseholdAccessPanel({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-dvh items-start justify-center bg-gradient-to-b from-[#d9e8f7] to-[#f3f6fa] p-4">
      <div className="my-auto w-full max-w-sm overflow-hidden rounded-2xl bg-white shadow-[0_6px_26px_#183d6417]">
        <div className="flex h-24 items-center justify-between bg-[#193957] bg-[url('/winter/night.svg')] bg-cover px-6 text-white">
          <h1 className="text-xl font-bold tracking-tight">가계부</h1>
          <span aria-hidden="true" className="h-20 w-28 bg-[url('/winter/receipt-bear.webp')] bg-contain bg-center bg-no-repeat" />
        </div>
        <div className="p-6">{children}</div>
      </div>
    </main>
  );
}
