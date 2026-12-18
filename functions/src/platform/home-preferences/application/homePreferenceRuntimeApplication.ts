import type {
  HomePreferenceAtomicStorePort,
  HomePreferenceCommandMetadata,
} from "./ports/out/homePreferenceAtomicStorePort";
import { WEB_HOME_CARD_TYPE } from "../domain/homeSummary";

export interface HomePreferenceRuntimeCommand {
  readonly actor: { readonly householdId: string; readonly memberId: string };
  readonly commandId: string;
  readonly idempotencyKey: string;
  readonly commandName: string;
  readonly payloadFingerprint: string;
  readonly occurredAt: string;
  readonly expectedVersion: number;
}

export type HomePreferenceRuntimeResult =
  | { readonly kind: "success"; readonly value: Readonly<Record<string, never>> }
  | { readonly kind: "rejected"; readonly code: string; readonly retryable?: true };

function metadata(input: HomePreferenceRuntimeCommand): HomePreferenceCommandMetadata {
  return {
    commandId: input.commandId,
    idempotencyKey: input.idempotencyKey,
    commandName: input.commandName,
    payloadFingerprint: input.payloadFingerprint,
    householdId: input.actor.householdId,
    actorMemberId: input.actor.memberId,
    occurredAt: input.occurredAt,
  };
}

function finalResult(
  result: Awaited<ReturnType<HomePreferenceAtomicStorePort["transact"]>>,
): HomePreferenceRuntimeResult {
  if (result.kind === "committed" || result.kind === "replayed") {
    return { kind: "success", value: result.value };
  }
  if (result.kind === "payload-mismatch") {
    return { kind: "rejected", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" };
  }
  if (result.kind === "commit-failed") {
    return { kind: "rejected", code: "ATOMIC_COMMIT_FAILED", retryable: true };
  }
  return {
    kind: "rejected",
    code: "code" in result ? result.code : "HOME_PREFERENCE_COMMAND_REJECTED",
  };
}

export function createHomePreferenceRuntimeApplication(
  store: HomePreferenceAtomicStorePort,
) {
  return {
    async updateSummary(
      input: HomePreferenceRuntimeCommand & {
        readonly leftCard: unknown;
        readonly rightCard: unknown;
      },
    ): Promise<HomePreferenceRuntimeResult> {
      const left =
        typeof input.leftCard === "string"
          ? WEB_HOME_CARD_TYPE.get(input.leftCard)
          : undefined;
      const right =
        typeof input.rightCard === "string"
          ? WEB_HOME_CARD_TYPE.get(input.rightCard)
          : undefined;
      if (left === undefined || right === undefined) {
        return { kind: "rejected", code: "UNSUPPORTED_HOME_CARD_TYPE" };
      }
      if (left === right) {
        return { kind: "rejected", code: "DUPLICATE_HOME_CARD_TYPE" };
      }
      return finalResult(
        await store.transact(metadata(input), (current) => {
          if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion !== current.aggregateVersion) {
            return { kind: "rejected", code: "HOME_CONFIGURATION_VERSION_MISMATCH" };
          }
          const changed =
            current.left !== left ||
            current.right !== right;
          return {
            state: {
              ...current,
              left,
              right,
              aggregateVersion: changed
                ? current.aggregateVersion + 1
                : current.aggregateVersion,
            },
            value: {},
            writes: changed,
          };
        }),
      );
    },
  };
}
