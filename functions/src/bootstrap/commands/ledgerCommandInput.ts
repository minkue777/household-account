import { validateExpenseTags } from "../../contexts/household-finance/ledger/domain/policies/expenseTags";
import {
  HouseholdCommandRejection,
  type HouseholdCommandExecutionContext,
} from "./householdCommand";

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HouseholdCommandRejection("INVALID_PAYLOAD");
  }
  return value as Record<string, unknown>;
}

export function stringValue(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string") {
    throw new HouseholdCommandRejection(`${field.toUpperCase()}_REQUIRED`);
  }
  return value;
}

export function numberValue(payload: Record<string, unknown>, field: string): number {
  const value = payload[field];
  if (typeof value !== "number") {
    throw new HouseholdCommandRejection(`${field.toUpperCase()}_REQUIRED`);
  }
  return value;
}

export function optionalString(
  payload: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = payload[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HouseholdCommandRejection(`${field.toUpperCase()}_INVALID`);
  }
  return value;
}

export function optionalTags(payload: Record<string, unknown>): string[] | undefined {
  if (payload.tags === undefined) return undefined;
  const result = validateExpenseTags(payload.tags);
  if (result.kind !== "valid") throw new HouseholdCommandRejection(result.code);
  return result.tags;
}

export function transactionTypeValue(payload: Record<string, unknown>): "expense" | "income" {
  const value = stringValue(payload, "transactionType");
  if (value !== "expense" && value !== "income") {
    throw new HouseholdCommandRejection("TRANSACTION_TYPE_INVALID");
  }
  return value;
}

export function versionMap(value: unknown): Readonly<Record<string, number>> {
  const input = record(value);
  const entries = Object.entries(input);
  if (
    entries.length === 0 ||
    entries.some(
      ([transactionId, version]) =>
        transactionId.trim() === "" ||
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        version < 1,
    )
  ) {
    throw new HouseholdCommandRejection("EXPECTED_VERSIONS_INVALID");
  }
  return Object.fromEntries(entries) as Readonly<Record<string, number>>;
}

export function writableActor(context: HouseholdCommandExecutionContext) {
  if (context.actor?.principalUid !== context.principalUid ||
      context.actor.householdId !== context.envelope.householdId ||
      !context.actor.capabilities.includes("household.write")) {
    throw new HouseholdCommandRejection("HOUSEHOLD_FORBIDDEN");
  }
  return context.actor;
}
