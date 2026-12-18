import type {
  HouseholdCommandActor,
  HouseholdAdministratorActor,
  HouseholdCommandEnvelope,
  HouseholdCommandHandler,
  HouseholdCommandResult,
} from "./householdCommand";
import { canonicalJson } from '../../platform/shared-kernel/canonicalJson';
import { runWithKmsAccount } from "../../adapters/firebase/privacy/deviceOnly";
import {
  HOUSEHOLD_COMMAND_CONTRACT_VERSION,
  householdCommandReceiptValue,
  HouseholdCommandRejection,
} from "./householdCommand";
import type {
  HouseholdCommandHashPort,
  HouseholdCommandMembershipPort,
  HouseholdCommandReceiptPort,
} from "./householdCommandPorts";
import {
  measureCurrentInteractiveLatency,
  setCurrentInteractiveLatencyOperation,
} from "../../observability/interactiveLatency";

const RESERVED_IDENTITY_FIELDS = new Set([
  "principalUid",
  "actingMemberId",
  "actor",
  "role",
  "capabilities",
]);

const STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const COMMAND_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\.v[1-9][0-9]*$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, maxLength = 160): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

function stableId(value: unknown): value is string {
  return nonEmptyString(value, 160) && STABLE_ID_PATTERN.test(value);
}

function containsReservedIdentityField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsReservedIdentityField);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, nested]) =>
      RESERVED_IDENTITY_FIELDS.has(key) || containsReservedIdentityField(nested),
  );
}

function error(
  code: Extract<HouseholdCommandResult, { kind: "error" }> ["code"],
  input: { commandId?: string; retryable?: boolean; details?: Record<string, unknown> } = {},
): Extract<HouseholdCommandResult, { kind: "error" }> {
  return {
    kind: "error",
    code,
    retryable: input.retryable ?? false,
    ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
    ...(input.details === undefined ? {} : { details: input.details }),
  };
}

function parseEnvelope(raw: unknown): HouseholdCommandEnvelope | HouseholdCommandResult {
  if (!isRecord(raw)) return error("INVALID_CONTRACT");
  if (raw.contractVersion === "household-command.v0") return error("UPDATE_REQUIRED");
  if (raw.contractVersion !== HOUSEHOLD_COMMAND_CONTRACT_VERSION) {
    return error("UNSUPPORTED_CONTRACT_VERSION");
  }
  if (!stableId(raw.commandId)) return error("COMMAND_ID_REQUIRED");
  if (!stableId(raw.idempotencyKey)) {
    return error("IDEMPOTENCY_KEY_REQUIRED", { commandId: raw.commandId.trim() });
  }
  if (!nonEmptyString(raw.command, 120) || !COMMAND_PATTERN.test(raw.command)) {
    return error("COMMAND_REQUIRED", { commandId: raw.commandId.trim() });
  }
  if (!isRecord(raw.payload)) {
    return error("INVALID_CONTRACT", { commandId: raw.commandId.trim() });
  }
  if (
    raw.householdId !== undefined &&
    !stableId(raw.householdId)
  ) {
    return error("INVALID_CONTRACT", { commandId: raw.commandId.trim() });
  }
  if (containsReservedIdentityField(raw.payload)) {
    return error("FORBIDDEN_IDENTITY_FIELD", {
      commandId: raw.commandId.trim(),
    });
  }

  if (raw.readModelVersion !== undefined && raw.readModelVersion !== "privateFieldsV1") {
    return error("UPDATE_REQUIRED", { commandId: raw.commandId });
  }
  const allowedFields = new Set([
    "nativeQuickEdit",
    "readModelVersion",
    "contractVersion",
    "commandId",
    "idempotencyKey",
    "householdId",
    "command",
    "payload",
  ]);
  if (Object.keys(raw).some((key) => !allowedFields.has(key))) {
    return error("INVALID_CONTRACT", { commandId: raw.commandId.trim() });
  }

  return {
    contractVersion: HOUSEHOLD_COMMAND_CONTRACT_VERSION,
    commandId: raw.commandId.trim(),
    idempotencyKey: raw.idempotencyKey.trim(),
    command: raw.command.trim(),
    payload: raw.payload,
    ...(raw.householdId === undefined
      ? {}
      : { householdId: raw.householdId.trim() }),
  };
}

export interface HouseholdCommandRouter {
  execute(input: {
    readonly principalUid: string | undefined;
    readonly request: unknown;
    readonly requestedAt: string;
    readonly administrator?: HouseholdAdministratorActor;
  }): Promise<HouseholdCommandResult>;
}

export function createHouseholdCommandRouter(input: {
  readonly handlers: ReadonlyMap<string, HouseholdCommandHandler>;
  readonly memberships: HouseholdCommandMembershipPort;
  readonly receipts: HouseholdCommandReceiptPort;
  readonly hashes: HouseholdCommandHashPort;
  readonly isProtectedHousehold?: (householdId: string) => Promise<boolean>;
  readonly nativeQuickEdit?: (actor: HouseholdCommandActor, command: HouseholdCommandEnvelope, proof: unknown,
    execute: () => Promise<HouseholdCommandResult>) => Promise<HouseholdCommandResult>;
}): HouseholdCommandRouter {
  return {
    async execute(request) {
      if (!nonEmptyString(request.principalUid, 256)) {
        return error("AUTH_REQUIRED");
      }
      const principalUid = request.principalUid.trim();
      const parsed = parseEnvelope(request.request);
      if ("kind" in parsed) return parsed;

      const handler = input.handlers.get(parsed.command);
      const tenantless = handler?.access === "signed-in-user";
      if (tenantless && parsed.householdId !== undefined) {
        return error("HOUSEHOLD_ID_NOT_ALLOWED", {
          commandId: parsed.commandId,
        });
      }
      if (!tenantless && parsed.householdId === undefined) {
        return error("HOUSEHOLD_ID_REQUIRED", { commandId: parsed.commandId });
      }

      if (handler === undefined) {
        return error("COMMAND_NOT_AVAILABLE", { commandId: parsed.commandId });
      }
      setCurrentInteractiveLatencyOperation(parsed.command);

      const requiresAdministrator = handler.access === "administrator";
      // 구 버전 웹은 암호화된 금액·수량을 0으로 해석할 수 있습니다.
      // Android의 네이티브 퀵 에딧은 서버가 풀어 준 거래만 읽습니다.
      const native = parsed.commandId.startsWith("android:") && [
        "ledger.update-transaction.v1", "ledger.delete-transaction.v1", "ledger.split-transaction.v1",
        "ledger.request-notification.v1", "notifications.register-endpoint.v1", "notifications.remove-endpoint.v1",
      ].includes(parsed.command);
      const stale = !native && isRecord(request.request) && request.request.readModelVersion === undefined;
      const needsPolicy = stale || (request.administrator !== undefined &&
        (requiresAdministrator || handler.permitsAdministrator === true));
      const protectedHousehold = needsPolicy && parsed.householdId !== undefined &&
        await input.isProtectedHousehold?.(parsed.householdId);
      const administrator =
        !protectedHousehold &&
        (requiresAdministrator || handler.permitsAdministrator === true) &&
        request.administrator?.principalRef === principalUid
          ? request.administrator
          : undefined;
      if (
        requiresAdministrator &&
        administrator === undefined
      ) {
        return error("HOUSEHOLD_FORBIDDEN", { commandId: parsed.commandId });
      }

      const householdId = parsed.householdId;
      const actor =
        householdId === undefined || administrator !== undefined
          ? undefined
          : await measureCurrentInteractiveLatency(
              "actor-membership",
              () =>
                input.memberships.resolveActor({
                  principalUid,
                  householdId,
                }),
            );
      if (actor?.kind === "forbidden") {
        return error("HOUSEHOLD_FORBIDDEN", { commandId: parsed.commandId });
      }
      if (actor?.kind === "household-not-active") {
        return error("HOUSEHOLD_NOT_ACTIVE", { commandId: parsed.commandId });
      }
      if (protectedHousehold && stale) return error("UPDATE_REQUIRED", { commandId: parsed.commandId });
      if (handler.requiresHouseholdWrite && !actor?.actor.capabilities.includes("household.write")) {
        return error("HOUSEHOLD_FORBIDDEN", { commandId: parsed.commandId });
      }

      // 영수증도 같은 계정의 권한으로 열고 완료해야 재시도 때 결과를 재사용할 수 있습니다.
      const execute = async (): Promise<HouseholdCommandResult> => {
        const domainOwnsReceipt =
          handler.idempotencyBoundary === "domain-idempotency-key" ||
          (handler.idempotencyBoundary === "domain-command-id" &&
            parsed.commandId === parsed.idempotencyKey);
        let receipt: { receiptId: string; payloadHash: string } | undefined;
        if (handler.idempotencyBoundary !== "read-only" && !domainOwnsReceipt) {
          const payloadHash = input.hashes.hash(canonicalJson({
            contractVersion: parsed.contractVersion,
            command: parsed.command,
            householdId: parsed.householdId,
            payload: parsed.payload,
          }));
          const receiptId = input.hashes.hash(
            `${principalUid}\u0000${parsed.idempotencyKey}`,
          );
          const claim = await measureCurrentInteractiveLatency(
            "command-receipt-claim",
            () =>
              input.receipts.claim({
                ...(handler.requiresHouseholdWrite ? { writeActor: actor?.actor } : {}),
                receiptId,
                principalUid,
                command: parsed.command,
                payloadHash,
                legacyEnvelope: parsed,
                ...(householdId === undefined ? {} : { householdId }),
                requestedAt: request.requestedAt,
              }),
          );
          if (claim.kind === "forbidden") {
            return error("HOUSEHOLD_FORBIDDEN", { commandId: parsed.commandId });
          }
          if (claim.kind === "payload-mismatch") {
            return error("IDEMPOTENCY_PAYLOAD_MISMATCH", {
              commandId: parsed.commandId,
            });
          }
          if (claim.kind === "in-progress") {
            return error("COMMAND_IN_PROGRESS", {
              commandId: parsed.commandId,
              retryable: true,
            });
          }
          if (claim.kind === "completed") {
            return claim.result.kind === "success"
              ? { ...claim.result, commandId: parsed.commandId, replayed: true }
              : { ...claim.result, commandId: parsed.commandId };
          }

          receipt = { receiptId, payloadHash };
        }

        try {
          const data = await measureCurrentInteractiveLatency("handler", () =>
            handler.execute({
              envelope: parsed,
              principalUid,
              ...(actor?.kind === "active" ? { actor: actor.actor } : {}),
              ...(administrator !== undefined ? { administrator } : {}),
              requestedAt: request.requestedAt,
            }),
          );
          const result: HouseholdCommandResult = {
            kind: "success",
            commandId: parsed.commandId,
            data,
          };
          if (receipt) {
            await measureCurrentInteractiveLatency(
              "command-receipt-complete",
              () =>
                input.receipts.complete({
                  receiptId: receipt.receiptId,
                  payloadHash: receipt.payloadHash,
                  result: {
                    ...result,
                    data: householdCommandReceiptValue(data),
                  },
                  completedAt: request.requestedAt,
                }),
            );
          }
          return result;
        } catch (caught) {
          const rejection = caught instanceof HouseholdCommandRejection ? caught : undefined;
          const result = error("COMMAND_FAILED", {
            commandId: parsed.commandId,
            retryable: rejection?.retryable ?? true,
            ...(rejection ? { details: { domainCode: rejection.code } } : {}),
          });
          if (receipt) {
            if (result.retryable) {
              await measureCurrentInteractiveLatency("command-receipt-abandon", () => input.receipts.abandon(receipt));
            } else {
              await measureCurrentInteractiveLatency("command-receipt-complete", () => input.receipts.complete({
                ...receipt, result, completedAt: request.requestedAt,
              }));
            }
          }
          return result;
        }
      };
      // 검증값은 권한을 확인한 뒤에만 사용합니다. 도메인 명령이나 영수증에는 전달하지 않습니다.
      if (isRecord(request.request) && "nativeQuickEdit" in request.request) {
        if (!actor || !input.nativeQuickEdit) return error("INVALID_CONTRACT", { commandId: parsed.commandId });
        return input.nativeQuickEdit(actor.actor, parsed, request.request.nativeQuickEdit, execute);
      }
      return runWithKmsAccount(householdId, principalUid, actor?.actor.actingMemberId, execute);
    },
  };
}
