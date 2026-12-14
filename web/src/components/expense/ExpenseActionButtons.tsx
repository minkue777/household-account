import type { ReactNode } from 'react';

interface ActionButtonConfig {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  icon?: ReactNode;
}

interface ExpenseActionButtonsProps {
  leftButton?: ActionButtonConfig;
  rightButton: ActionButtonConfig;
  className?: string;
}

function ActionButton({ label, onClick, disabled, icon, primary }: ActionButtonConfig & { primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 font-medium transition-colors disabled:cursor-not-allowed disabled:bg-slate-300 ${
        primary ? 'expense-primary text-white' : 'bg-slate-200 text-slate-800'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

export default function ExpenseActionButtons({
  leftButton,
  rightButton,
  className = '',
}: ExpenseActionButtonsProps) {
  return (
    <div className={`flex gap-2 ${className}`}>
      {leftButton && <ActionButton {...leftButton} />}
      <ActionButton {...rightButton} primary />
    </div>
  );
}

