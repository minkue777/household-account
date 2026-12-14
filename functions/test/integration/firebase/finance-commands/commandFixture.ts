import type {
  HouseholdCommandActor,
  HouseholdCommandExecutionContext,
} from "../../../../src/bootstrap/commands/householdCommand";

export const HOUSEHOLD_ID = "household-finance-command-test";

export const REQUESTED_AT = "2026-07-21T09:00:00.000Z";

export const actor: HouseholdCommandActor = {
  principalUid: "uid-finance-member",
  householdId: HOUSEHOLD_ID,
  actingMemberId: "member-finance",
  capabilities: ["household.read", "household.write"],
};

function context(input: {
  command: string;
  commandId: string;
  payload: Record<string, unknown>;
}): HouseholdCommandExecutionContext {
  return {
    principalUid: actor.principalUid,
    requestedAt: REQUESTED_AT,
    actor,
    envelope: {
      contractVersion: "household-command.v1",
      command: input.command,
      commandId: input.commandId,
      idempotencyKey: input.commandId,
      householdId: HOUSEHOLD_ID,
      payload: input.payload,
    },
  };
}

export async function execute(
  handlers: ReadonlyMap<string, { execute(context: HouseholdCommandExecutionContext): Promise<unknown> }>,
  command: string,
  commandId: string,
  payload: Record<string, unknown>,
) {
  return handlers.get(command)!.execute(context({ command, commandId, payload }));
}
