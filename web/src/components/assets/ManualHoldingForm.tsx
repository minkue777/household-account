'use client';

import { Landmark, Plus, WalletMinimal } from 'lucide-react';
import FormattedIntegerInput from '@/components/common/FormattedIntegerInput';
import { AssetEntry } from './AssetFormFields';

interface ManualHoldingFormProps {
  name: string;
  onNameChange: (value: string) => void;
  currentValue: string;
  onCurrentValueChange: (value: string) => void;
  isAdding: boolean;
  onAdd: () => void;
}

export default function ManualHoldingForm({
  name,
  onNameChange,
  currentValue,
  onCurrentValueChange,
  isAdding,
  onAdd,
}: ManualHoldingFormProps) {
  return (
    <div>
      <AssetEntry icon={Landmark} label="항목명">
        <input
          type="text"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="항목명 입력"
          className="text-right"
        />
      </AssetEntry>
      <AssetEntry icon={WalletMinimal} label="금액" unit="원">
        <FormattedIntegerInput
          value={currentValue}
          onValueChange={onCurrentValueChange}
          placeholder="0"
          className="asset-balance text-right"
        />
      </AssetEntry>
      <button
        type="button"
        onClick={onAdd}
        disabled={!name.trim() || !currentValue || isAdding}
        className="winter-dialog-primary mt-3 flex min-h-11 w-full items-center justify-center gap-1 rounded-xl font-semibold text-white disabled:bg-slate-100 disabled:text-slate-500"
      >
        {!isAdding && <Plus aria-hidden className="h-4 w-4" />}
        {isAdding ? '추가 중...' : '항목 추가'}
      </button>
    </div>
  );
}
