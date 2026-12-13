import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createHouseholdCommandRouter } from "../../src/bootstrap/commands/householdCommandRouter";
import {
  HouseholdCommandRejection,
  type HouseholdCommandHandler,
  type HouseholdCommandResult,
  withHouseholdCommandReceiptValue,
} from "../../src/bootstrap/commands/householdCommand";
import type {
  HouseholdCommandReceiptClaim,
  HouseholdCommandReceiptPort,
} from "../../src/bootstrap/commands/householdCommandPorts";
import {
  startInteractiveLatencyInvocation,
  type InteractiveLatencyLogEntry,
} from "../../src/observability/interactiveLatency";

class ReceiptMemory implements HouseholdCommandReceiptPort {
  claimCount = 0;
  completeCount = 0;

  private readonly values = new Map<
    string,
    { payloadHash: string; result?: HouseholdCommandResult }
  >();

  async claim(input: {
    receiptId: string;
    payloadHash: string;
  }): Promise<HouseholdCommandReceiptClaim> {
    this.claimCount += 1;
    const existing = this.values.get(input.receiptId);
    if (existing === undefined) {
      this.values.set(input.receiptId, { payloadHash: input.payloadHash });
      return { kind: "claimed" };
    }
    if (existing.payloadHash !== input.payloadHash) {
      return { kind: "payload-mismatch" };
    }
    return existing.result === undefined
      ? { kind: "in-progress" }
      : { kind: "completed", result: existing.result };
  }

  async complete(input: {
    receiptId: string;
    payloadHash: string;
    result: HouseholdCommandResult;
  }): Promise<void> {
    this.completeCount += 1;
    this.values.set(input.receiptId, {
      payloadHash: input.payloadHash,
      result: input.result,
    });
  }

  async abandon(input: {
    receiptId: string;
    payloadHash: string;
  }): Promise<void> {
    if (this.values.get(input.receiptId)?.payloadHash === input.payloadHash) {
      this.values.delete(input.receiptId);
    }
  }
}

function subject(
  customExecute?: HouseholdCommandHandler["execute"],
  idempotencyBoundary?: HouseholdCommandHandler["idempotencyBoundary"],
  access?: HouseholdCommandHandler["access"],
  permitsAdministrator?: boolean,
) {
  let executions = 0;
  const receipts = new ReceiptMemory();
  const router = createHouseholdCommandRouter({
    handlers: new Map([
      [
        "ledger.record-manual-transaction.v1",
        {
          access,
          permitsAdministrator,
          ...(idempotencyBoundary === undefined
            ? {}
            : { idempotencyBoundary }),
          async execute(context) {
            executions += 1;
            if (customExecute !== undefined) return customExecute(context);
            return {
              actor: context.actor?.actingMemberId,
              payload: context.envelope.payload,
            };
          },
        },
      ],
      [
        "access.resolve-signed-in-user.v1",
        { access: "signed-in-user", idempotencyBoundary: "read-only", execute: async ({ principalUid }) => ({ principalUid }) },
      ],
    ]),
    memberships: {
      async resolveActor({ principalUid, householdId }) {
        return principalUid === "uid-a" && householdId === "household-a"
          ? {
              kind: "active",
              actor: {
                principalUid,
                householdId,
                actingMemberId: "member-a",
                capabilities: [],
              },
            }
          : { kind: "forbidden" };
      },
    },
    receipts,
    hashes: {
      hash: (value) =>
        createHash("sha256").update(value, "utf8").digest("hex"),
    },
  });
  const request = {
    contractVersion: "household-command.v1",
    commandId: "command-a",
    idempotencyKey: "idempotency-a",
    householdId: "household-a",
    command: "ledger.record-manual-transaction.v1",
    payload: { merchant: "가맹점", amountInWon: 10_000 },
  };
  return { router, request, receipts, executions: () => executions };
}

describe("Household command bootstrap boundary", () => {
  it.each([
    ["household-command.v0", "UPDATE_REQUIRED"],
    ["household-command.v00", "UNSUPPORTED_CONTRACT_VERSION"],
    ["household-command.v2", "UNSUPPORTED_CONTRACT_VERSION"],
    ["unknown", "UNSUPPORTED_CONTRACT_VERSION"],
    [undefined, "UNSUPPORTED_CONTRACT_VERSION"],
  ])("[PWA-008] 쓰기 계약 %s은 실행·완료 기록 없이 %s로 거부한다", async (contractVersion, code) => {
    const fixture = subject();
    const result = await fixture.router.execute({
      principalUid: "uid-a",
      request: { ...fixture.request, contractVersion },
      requestedAt: "2026-12-13T09:00:00+09:00",
    });
    expect(result).toMatchObject({ kind: "error", code, retryable: false });
    expect(fixture.executions()).toBe(0);
    expect(fixture.receipts.claimCount).toBe(0);
    expect(fixture.receipts.completeCount).toBe(0);
  });

  it("derives the actor from Auth and Membership instead of payload identity", async () => {
    const fixture = subject();
    const result = await fixture.router.execute({
      principalUid: "uid-a",
      request: fixture.request,
      requestedAt: "2026-07-21T09:00:00+09:00",
    });

    expect(result).toMatchObject({
      kind: "success",
      data: { actor: "member-a" },
    });
  });

  it("rejects client supplied identity fields before command execution", async () => {
    const fixture = subject();
    const result = await fixture.router.execute({
      principalUid: "uid-a",
      request: {
        ...fixture.request,
        payload: { actingMemberId: "member-b", merchant: "가맹점" },
      },
      requestedAt: "2026-07-21T09:00:00+09:00",
    });

    expect(result).toMatchObject({
      kind: "error",
      code: "FORBIDDEN_IDENTITY_FIELD",
    });
    expect(fixture.executions()).toBe(0);
  });

  it("allows householdId omission only for the tenantless onboarding allowlist", async () => {
    const fixture = subject();
    const tenantless = await fixture.router.execute({
      principalUid: "uid-a",
      request: {
        contractVersion: "household-command.v1",
        commandId: "resolve-a",
        idempotencyKey: "resolve-a",
        command: "access.resolve-signed-in-user.v1",
        payload: {},
      },
      requestedAt: "2026-07-21T09:00:00+09:00",
    });
    const missingTenant = await fixture.router.execute({
      principalUid: "uid-a",
      request: { ...fixture.request, householdId: undefined },
      requestedAt: "2026-07-21T09:00:00+09:00",
    });

    expect(tenantless.kind).toBe("success");
    expect(missingTenant).toMatchObject({
      kind: "error",
      code: "HOUSEHOLD_ID_REQUIRED",
    });
    expect(fixture.receipts.claimCount).toBe(0);
    expect(fixture.receipts.completeCount).toBe(0);
  });

  it("replays a completed result and rejects idempotency payload mismatch", async () => {
    const fixture = subject();
    const call = (request: unknown) =>
      fixture.router.execute({
        principalUid: "uid-a",
        request,
        requestedAt: "2026-07-21T09:00:00+09:00",
      });

    const first = await call(fixture.request);
    const replay = await call(fixture.request);
    const mismatch = await call({
      ...fixture.request,
      payload: { merchant: "다른 가맹점", amountInWon: 10_000 },
    });

    expect(first.kind).toBe("success");
    expect(replay).toMatchObject({ kind: "success", replayed: true });
    expect(mismatch).toMatchObject({
      kind: "error",
      code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
    });
    expect(fixture.executions()).toBe(1);
  });

  it("도메인 원자 receipt가 같은 wire key를 소유하면 router receipt I/O를 생략한다", async () => {
    const fixture = subject(undefined, "domain-command-id");
    const result = await fixture.router.execute({
      principalUid: "uid-a",
      request: {
        ...fixture.request,
        idempotencyKey: fixture.request.commandId,
      },
      requestedAt: "2026-07-21T09:00:00+09:00",
    });

    expect(result).toMatchObject({
      kind: "success",
      data: { actor: "member-a" },
    });
    expect(fixture.receipts.claimCount).toBe(0);
    expect(fixture.receipts.completeCount).toBe(0);
  });

  it("domain commandId receipt와 wire idempotency key가 다르면 router receipt를 유지한다", async () => {
    const fixture = subject(undefined, "domain-command-id");
    await fixture.router.execute({
      principalUid: "uid-a",
      request: fixture.request,
      requestedAt: "2026-07-21T09:00:00+09:00",
    });

    expect(fixture.receipts.claimCount).toBe(1);
    expect(fixture.receipts.completeCount).toBe(1);
  });

  it("retryable rejection은 receipt를 버려 같은 idempotency key로 재시도할 수 있다", async () => {
    let attempt = 0;
    const fixture = subject(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new HouseholdCommandRejection("TEMPORARY_UNAVAILABLE", true);
      }
      return { recovered: true };
    });
    const call = () =>
      fixture.router.execute({
        principalUid: "uid-a",
        request: fixture.request,
        requestedAt: "2026-07-21T09:00:00+09:00",
      });

    await expect(call()).resolves.toMatchObject({
      kind: "error",
      retryable: true,
      details: { domainCode: "TEMPORARY_UNAVAILABLE" },
    });
    await expect(call()).resolves.toMatchObject({
      kind: "success",
      data: { recovered: true },
    });
    expect(attempt).toBe(2);
  });

  it("일회성 secret은 최초 응답에만 포함하고 receipt replay에는 저장하지 않는다", async () => {
    const fixture = subject(async () =>
      withHouseholdCommandReceiptValue(
        { invitationCode: "SECRET-CODE", expiresAt: "2026-07-21T09:05:00.000Z" },
        {
          kind: "invitation-already-issued",
          expiresAt: "2026-07-21T09:05:00.000Z",
        },
      ),
    );
    const call = () =>
      fixture.router.execute({
        principalUid: "uid-a",
        request: fixture.request,
        requestedAt: "2026-07-21T09:00:00.000Z",
      });

    await expect(call()).resolves.toMatchObject({
      kind: "success",
      data: { invitationCode: "SECRET-CODE" },
    });
    await expect(call()).resolves.toMatchObject({
      kind: "success",
      replayed: true,
      data: { kind: "invitation-already-issued" },
    });
  });

  it("actor, receipt, handler 단계를 요청 데이터 없이 구조화 계측한다", async () => {
    const fixture = subject();
    const entries: InteractiveLatencyLogEntry[] = [];
    const latency = startInteractiveLatencyInvocation(
      "executeHouseholdCommand",
      { sink: { write: (entry) => entries.push(entry) } },
    );

    const result = await latency.run(() =>
      fixture.router.execute({
        principalUid: "uid-a",
        request: fixture.request,
        requestedAt: "2026-07-21T09:00:00+09:00",
      }),
    );
    latency.complete(result.kind === "success" ? "succeeded" : "rejected");

    expect(entries.map((entry) => entry.stage)).toEqual([
      "actor-membership",
      "command-receipt-claim",
      "handler",
      "command-receipt-complete",
      "total",
    ]);
    expect(
      new Set(entries.map((entry) => entry.operation)),
    ).toEqual(new Set(["ledger.record-manual-transaction.v1"]));
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("uid-a");
    expect(serialized).not.toContain("household-a");
    expect(serialized).not.toContain("command-a");
    expect(serialized).not.toContain("amountInWon");
  });
});

it("관리자 정책은 이름 추론 없이 적용되며 다른 principal의 관리자 객체로 우회할 수 없다", async () => {
  const fixture = subject(async context => ({ administrator: context.administrator?.principalRef }), undefined, "administrator");
  const input = { principalUid: "uid-admin", request: fixture.request, requestedAt: "2026-10-05T00:00:00Z" };
  await expect(fixture.router.execute(input)).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  await expect(fixture.router.execute({ ...input, administrator: { principalRef: "another", capabilities: [] } }))
    .resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  expect(fixture.executions()).toBe(0);
  expect(fixture.receipts.claimCount).toBe(0);
  await expect(fixture.router.execute({ ...input, administrator: { principalRef: "uid-admin", capabilities: ["admin.asset-owner-profile.archive"] } }))
    .resolves.toMatchObject({ kind: "success", data: { administrator: "uid-admin" } });
});

it("정책을 생략한 명령은 관리자가 제출해도 실제 가구 membership을 요구한다", async () => {
  const fixture = subject();
  await expect(fixture.router.execute({ principalUid: "uid-admin", request: fixture.request,
    requestedAt: "2026-10-05T00:00:00Z", administrator: { principalRef: "uid-admin", capabilities: ["admin.household-data.read"] } }))
    .resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  expect(fixture.executions()).toBe(0);
});

it("관리자 예외가 명시된 명령도 검증된 동일 principal만 membership 없이 실행한다", async () => {
  const fixture = subject(async context => ({ administrator: context.administrator?.principalRef, member: context.actor?.actingMemberId }), undefined, undefined, true);
  const input = { principalUid: "uid-admin", request: fixture.request, requestedAt: "2026-10-28T00:00:00Z" };
  await expect(fixture.router.execute(input)).resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  await expect(fixture.router.execute({ ...input, administrator: { principalRef: "another", capabilities: ["portfolio.market.refresh"] } }))
    .resolves.toMatchObject({ kind: "error", code: "HOUSEHOLD_FORBIDDEN" });
  expect(fixture.receipts.claimCount).toBe(0);
  await expect(fixture.router.execute({ ...input, administrator: { principalRef: "uid-admin", capabilities: ["portfolio.market.refresh"] } }))
    .resolves.toMatchObject({ kind: "success", data: { administrator: "uid-admin", member: undefined } });
});
