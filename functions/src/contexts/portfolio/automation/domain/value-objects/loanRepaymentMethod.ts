import type { LoanRepaymentMethod } from "../policies/loanPrincipalPayment";

const methods = new Map<string, LoanRepaymentMethod>([
  ["equal-principal-and-interest", "equal-principal-and-interest"],
  ["equal-principal", "equal-principal"],
  ["bullet", "bullet"],
  ["원리금균등상환", "equal-principal-and-interest"],
  ["원금균등상환", "equal-principal"],
  ["만기일시상환", "bullet"],
]);

export function normalizeLoanRepaymentMethod(value: string): LoanRepaymentMethod | undefined {
  const token = value.toLocaleLowerCase("ko-KR").replace(/\s+/gu, "");
  return methods.get(token);
}
