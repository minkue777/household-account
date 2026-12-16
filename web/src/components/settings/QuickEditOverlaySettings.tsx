'use client';

import { useEffect, useRef, useState } from 'react';
import { Edit2 } from 'lucide-react';
import { AndroidBridge } from '@/lib/bridges/androidBridge';

interface QuickEditOverlaySettingsProps {
  householdId?: string | null;
  memberId?: string | null;
  memberName?: string | null;
}

export default function QuickEditOverlaySettings({
  householdId,
  memberId,
  memberName,
}: QuickEditOverlaySettingsProps) {
  const [isAndroidApp, setIsAndroidApp] = useState(false);
  const [isEnabled, setIsEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const revision = useRef(0);

  useEffect(() => {
    setIsAndroidApp(AndroidBridge.isAvailable());
  }, []);

  useEffect(() => {
    if (!isAndroidApp || !householdId || !memberId) {
      return;
    }
    const request = ++revision.current;
    setSaving(false);
    setIsEnabled(true);
    void AndroidBridge.isQuickEditOverlayEnabled(householdId, memberId)
      .then((enabled) => {
        if (request === revision.current) setIsEnabled(enabled);
      })
      .catch(() => {});
    return () => { revision.current += 1; };
  }, [householdId, isAndroidApp, memberId]);

  if (!isAndroidApp || !householdId || !memberId) {
    return null;
  }

  const handleToggle = () => {
    const request = ++revision.current;
    const nextEnabled = !isEnabled;
    setSaving(true);
    setIsEnabled(nextEnabled);
    void AndroidBridge.setQuickEditOverlayEnabled(householdId, memberId, nextEnabled)
      .catch(() => { if (request === revision.current) setIsEnabled(!nextEnabled); })
      .finally(() => { if (request === revision.current) setSaving(false); });
  };

  return (
    <div className="p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <Edit2 aria-hidden className="h-5 w-5 shrink-0 text-[#126047]" strokeWidth={1.8} />
          <div className="min-w-0">
            <div className="text-[15px] font-semibold text-slate-800">결제 후 바로 편집</div>
            <div className="break-keep text-[13px] text-slate-500">결제 알림 후 편집창 자동 열기</div>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          disabled={saving}
          aria-checked={isEnabled}
          aria-label={`${memberName || '본인'} 결제 후 바로 편집`}
          onClick={handleToggle}
          className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${
            isEnabled ? 'bg-[#096147]' : 'bg-slate-300'
          }`}
        >
          <span
            className={`absolute left-1 top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
              isEnabled ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </button>
      </div>
    </div>
  );
}
