import type { Expense } from '@/types/expense';

export interface LedgerDay {
  expenses: Expense[];
  total: number;
}

export function groupLedgerByDate(expenses: readonly Expense[]) {
  const days = new Map<string, LedgerDay>();
  for (const expense of expenses) {
    let day = days.get(expense.date);
    if (!day) {
      day = { expenses: [], total: 0 };
      days.set(expense.date, day);
    }
    day.expenses.push(expense);
    day.total += expense.amount;
  }
  return days;
}
