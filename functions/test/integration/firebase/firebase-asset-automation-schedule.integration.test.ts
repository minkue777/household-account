import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, setLogFunction, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FirebaseAssetAutomationRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebaseAssetAutomationRuntimeStore";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { FirebasePortfolioRuntimeStore } from "../../../src/adapters/firebase/portfolio/firebasePortfolioRuntimeStore";
import { createAssetAutomationScheduledApplication } from "../../../src/contexts/portfolio/automation/public";
import { createPortfolioRuntimeApplication } from "../../../src/contexts/portfolio/core/application/portfolioRuntimeApplication";
import { createAssetAutomationScheduledPages } from "../../../src/operations/scheduling/assetAutomationScheduledPages";

const PROJECT_ID = "demo-household-account-asset-automation";
const HOUSEHOLD_ID = "household-automation-test";
const ASSET_ID = "asset-automation-test";
const PLAN_ID = `${ASSET_ID}_savings-contribution`;
const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST
  ? describe
  : describe.skip;

let app: App;
let database: Firestore;

async function openAccount(operation: "savings-contribution" | "loan-repayment", day = 18) {
  const household = database.collection("households").doc(HOUSEHOLD_ID);
  await household.set({ lifecycleState: "active" });
  const commands = createPortfolioRuntimeApplication({
    store: new FirebasePortfolioRuntimeStore(database),
    marketQuotes: { async getQuote() { throw new Error("UNEXPECTED_PROVIDER_CALL"); } },
  });
  const job = createAssetAutomationScheduledApplication({ store: new FirebaseAssetAutomationRuntimeStore(database) });
  const metadata = (id: string, date: string) => ({
    householdId: household.id, principalUid: "uid", actorMemberId: "member",
    commandName: id === "create" ? "portfolio.create-asset.v1" : "portfolio.update-asset.v1",
    commandId: id, idempotencyKey: id, payloadFingerprint: id, occurredAt: `${date}T12:00:00+09:00`,
  });
  const savings = operation === "savings-contribution";
  const terms = (amount: number, configuredDay: number) => savings
    ? { recurringContributionAmount: amount, recurringContributionDay: configuredDay }
    : { loanMonthlyPaymentAmount: amount, loanPaymentDay: configuredDay, loanInterestRate: 3.8, loanRepaymentMethod: "equal-principal" };
  const created = await commands.createAsset({
    metadata: metadata("create", "2026-01-01"),
    asset: {
      name: "자동화 계좌", type: savings ? "savings" : "loan", subType: savings ? "installment" : "credit",
      ownerRef: { kind: "household" }, currency: "KRW", currentBalance: 1_000_000, ...terms(100_000, day),
    },
  });
  if (created.kind !== "success") throw new Error(created.code);
  const assetId = String(created.value.assetId);
  const asset = household.collection("assets").doc(assetId);
  const planId = `${assetId}_${operation}`;
  const plan = household.collection("assetAutomationPlans").doc(planId);
  const run = (asOfDate: string) => job.processPage({
    occurrenceId: `daily:${asOfDate}`, asOfDate, processedAt: `${asOfDate}T18:00:00+09:00`, limit: 20,
  });
  const change = async (date: string, amount: number, configuredDay = day) => {
    const request = {
      metadata: metadata(`change-${date}-${amount}`, date), assetId,
      expectedVersion: (await asset.get()).get("aggregateVersion"),
      changes: terms(amount, amount ? configuredDay : 0),
    };
    const result = await commands.updateAsset(request);
    expect(result.kind).toBe("success");
    expect(await commands.updateAsset(request)).toEqual(result);
  };
  const executions = async () =>
    (await household.collection("assetAutomationExecutions").orderBy("targetMonth").get()).docs.map(doc => doc.data());
  return { household, assetId, asset, plan, run, change, executions, commands, metadata };
}

async function clearEmulator(): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (host === undefined) return;
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!response.ok) {
    throw new Error(`Firestore emulator clear failed: ${response.status}`);
  }
}

async function seed(input: {
  readonly householdId?: string;
  readonly operation?: "savings-contribution" | "loan-repayment";
  readonly nextDueDate?: string;
  readonly balance?: number;
  readonly revision?: boolean;
}) {
  const operation = input.operation ?? "savings-contribution";
  const planId = `${ASSET_ID}_${operation}`;
  const household = database.collection("households").doc(input.householdId ?? HOUSEHOLD_ID);
  const asset = {
    assetId: ASSET_ID,
    householdId: household.id,
    name: "자동화 자산",
    type: operation === "loan-repayment" ? "loan" : "savings",
    subType: operation === "loan-repayment" ? "credit" : "installment",
    ownerRef: { kind: "household" },
    currency: "KRW",
    currentBalance: input.balance ?? 1_000_000,
    memo: "",
    order: 0,
    lifecycleState: "active",
    aggregateVersion: 3,
    automation: {},
    schemaVersion: 1,
    createdAt: "2025-12-01T00:00:00.000Z",
    updatedAt: "2025-12-01T00:00:00.000Z",
  };
  await Promise.all([
    household.set({ lifecycleState: "active", aggregateVersion: 1 }),
    household.collection("assets").doc(ASSET_ID).set(asset),
    household.collection("assetAutomationPlans").doc(planId).set({
      planId,
      householdId: household.id,
      assetId: ASSET_ID,
      operation,
      kind: operation === "loan-repayment" ? "loan-repayment" : "savings-deposit",
      status: "active",
      amountInWon: 100_000,
      configuredDay: 18,
      firstActivatedOn: "2025-12-01",
      firstApplicableMonth: "2026-01",
      activationMonthDisposition: "applicable",
      nextDueDate: input.nextDueDate ?? "2026-01-18",
      currentRevision: 1,
      aggregateVersion: 1,
      createdAt: "2025-12-01T00:00:00.000Z",
      updatedAt: "2025-12-01T00:00:00.000Z",
      schemaVersion: 1,
    }),
  ]);
  if (input.revision !== false) {
    await household
      .collection("assetAutomationPlanRevisions")
      .doc(`${planId}_1`)
      .set({
        revisionId: `${planId}_1`,
        planId,
        householdId: household.id,
        assetId: ASSET_ID,
        operation,
        revision: 1,
        effectiveFrom: "2025-12-01T00:00:00.000Z",
        amountInWon: operation === "loan-repayment" ? 10_000 : 100_000,
        configuredDay: 18,
        ...(operation === "loan-repayment"
          ? {
              annualInterestRate: 5,
              repaymentMethod: "equal-principal-and-interest",
            }
          : {}),
        schemaVersion: 1,
      });
  }
  return { household, planId };
}

describeWithFirestoreEmulator("Firebase asset automation scheduled runtime", () => {
  beforeAll(() => {
    app = initializeApp({ projectId: PROJECT_ID }, `asset-automation-${Date.now()}`);
    database = getFirestore(app);
  });

  beforeEach(clearEmulator);

  afterAll(async () => {
    if (app !== undefined) await deleteApp(app);
  });

  it("[T-AUTO-003] 처리 대상 목록은 가구 키 없이 읽고 실제 납입 전에는 계획 암호문을 검증한다", async () => {
    const { household, planId } = await seed({});
    const plan = household.collection("assetAutomationPlans").doc(planId);
    await household.update({ encryptionVersion: 1, encryptedHouseholdKey: "fixture" });
    const kms = { wrap: async () => "fixture", unwrap: vi.fn(async () => Buffer.alloc(32, 1)) };
    await privacyFirestore(database, kms).doc(plan.path).set((await plan.get()).data()!);
    expect((await plan.get()).get("privateFieldsV1.amountInWon")).toEqual(expect.any(String));
    kms.unwrap.mockClear();
    const store = new FirebaseAssetAutomationRuntimeStore(privacyFirestore(database, kms));
    const asOfDate = "2026-03-31";
    const { plans } = await store.listDuePlans({ asOfDate, limit: 10 });
    expect(plans).toMatchObject([{ planId, operation: "savings-contribution", assetId: ASSET_ID, nextDueDate: "2026-01-18" }]);
    expect(kms.unwrap).not.toHaveBeenCalled();
    await plan.update({ "privateFieldsV1.amountInWon": "corrupted" });
    const result = await store.applyNextDue({ plan: plans[0], asOfDate, processedAt: "2026-03-31T00:00:00Z", occurrenceId: "visit" });
    expect(result).toMatchObject({ kind: "retryable-failure", code: "AUTOMATION_UOW_COMMIT_FAILED" });
    expect(kms.unwrap).toHaveBeenCalledTimes(1);
    expect((await household.collection("assetAutomationExecutions").get()).empty).toBe(true);
    expect((await household.collection("assets").doc(ASSET_ID).get()).get("currentBalance")).toBe(1_000_000);
  });

  it.each([
    ["savings-contribution", 100_000, 1_100_000, 1_200_000],
    ["savings-contribution", 90_000, 1_100_000, 1_190_000],
    ["loan-repayment", 100_000, 900_000, 800_000],
    ["loan-repayment", 90_000, 900_000, 810_000],
  ] as const)("[T-AUTO-003] %s 중지 후 %i원 재개 시 중지 월은 제외하고 기존 실행을 보존한다", async (operation, amount, january, april) => {
    const { household, assetId, asset, plan, run, change, executions } = await openAccount(operation);
    await run("2026-01-18");
    const [first] = await executions();
    await change("2026-01-22", 0);
    await change("2026-04-02", amount);
    expect((await run("2026-04-02")).results).toEqual([]);
    expect((await asset.get()).get("currentBalance")).toBe(january);
    expect((await plan.get()).data()).toMatchObject({
      status: "active", nextDueDate: "2026-04-18", amountInWon: amount, currentRevision: 3,
      firstActivatedOn: "2026-01-01", firstApplicableMonth: "2026-01",
    });
    expect((await run("2026-04-18")).results).toMatchObject([{ kind: "applied", targetMonth: "2026-04" }]);
    expect((await run("2026-04-18")).results).toEqual([]);
    expect((await asset.get()).get("currentBalance")).toBe(april);
    const key = `${household.id}:${assetId}:${operation}`;
    expect(await executions()).toEqual([
      first,
      expect.objectContaining({ executionKey: `${key}:2026-04`, appliedRevision: 3, appliedAmountInWon: amount }),
    ]);
    expect(first).toMatchObject({ executionKey: `${key}:2026-01`, appliedRevision: 1, appliedAmountInWon: 100_000 });
    expect((await household.collection("assetAutomationExecutionReceipts").get()).size).toBe(2);
    expect((await household.collection("assetAutomationPlanRevisions").orderBy("revision").get()).docs.map(doc => doc.data()))
      .toMatchObject([{ revision: 1 }, { revision: 2, change: "suspend" }, { revision: 3, change: "resume" }]);
  });

  it.each([
    [18, "2026-04-17", "2026-04-18"],
    [18, "2026-04-18", "2026-04-18"],
    [18, "2026-04-19", "2026-05-18"],
    [31, "2026-02-28", "2026-02-28"],
    [31, "2028-02-29", "2028-02-29"],
  ] as const)("[T-AUTO-003] %i일 납입을 %s 재개하면 %s부터 반영한다", async (day, resumedOn, firstDue) => {
    const { asset, plan, run, change, executions } = await openAccount("savings-contribution", day);
    await change("2026-01-02", 0);
    await change(resumedOn, 90_000);
    expect((await plan.get()).get("nextDueDate")).toBe(firstDue);
    expect((await run(firstDue)).results).toMatchObject([{ kind: "applied" }]);
    expect(await executions()).toMatchObject([{ effectiveDate: firstDue, appliedRevision: 3 }]);
    expect((await asset.get()).get("currentBalance")).toBe(1_090_000);
  });

  it("[T-AUTO-003] 두 번 중지하고 재개해도 각 구간의 미납 월만 당시 납입일과 금액으로 복구한다", async () => {
    const { run, change, executions, asset } = await openAccount("savings-contribution");
    await change("2026-02-18", 0);
    await change("2026-05-22", 90_000, 22);
    await change("2026-06-15", 0);
    await change("2026-08-23", 80_000, 20);
    expect((await run("2026-09-20")).results.map(result => result.kind)).toEqual(["applied", "applied", "applied", "applied"]);
    expect(await executions()).toMatchObject([
      { effectiveDate: "2026-01-18", appliedRevision: 1, appliedAmountInWon: 100_000 },
      { effectiveDate: "2026-02-18", appliedRevision: 1, appliedAmountInWon: 100_000 },
      { effectiveDate: "2026-05-22", appliedRevision: 3, appliedAmountInWon: 90_000 },
      { effectiveDate: "2026-09-20", appliedRevision: 5, appliedAmountInWon: 80_000 },
    ]);
    expect((await asset.get()).get("currentBalance")).toBe(1_370_000);
  });

  it("[T-AUTO-003] 중지 중 미납을 마친 계획은 재개하더라도 같은 달에 다시 실행하지 않는다", async () => {
    const { run, change, executions, asset, plan } = await openAccount("loan-repayment");
    await change("2026-01-19", 0);
    await run("2026-01-20");
    expect((await plan.get()).data()).toMatchObject({ status: "suspended", lastAppliedMonth: "2026-01" });
    await change("2026-01-22", 90_000, 25);
    expect((await run("2026-01-25")).results).toEqual([]);
    await run("2026-02-25");
    expect(await executions()).toMatchObject([
      { effectiveDate: "2026-01-18", appliedRevision: 1 },
      { effectiveDate: "2026-02-25", appliedRevision: 3 },
    ]);
    expect((await asset.get()).get("currentBalance")).toBe(810_000);
  });

  it("[T-AUTO-003] 약정일에 미처리 상태로 중지 후 즉시 재개해도 자정에 도래한 금액은 유지한다", async () => {
    const { run, change, executions } = await openAccount("savings-contribution");
    await change("2026-01-18", 0);
    await change("2026-01-18", 90_000);
    await run("2026-02-18");
    expect(await executions()).toMatchObject([
      { effectiveDate: "2026-01-18", appliedRevision: 1, appliedAmountInWon: 100_000 },
      { effectiveDate: "2026-02-18", appliedRevision: 3, appliedAmountInWon: 90_000 },
    ]);
  });

  it("[T-AUTO-003] 중지 revision이 없는 구형 계획은 저장된 중지 시각으로만 복구 범위를 정한다", async () => {
    const { run, change, executions, plan, asset } = await openAccount("savings-contribution");
    await asset.update({ "automation.recurringContributionAmount": 0, "automation.recurringContributionDay": 0 });
    await plan.update({ status: "recovering-before-stop", stopEffectiveAt: "2026-01-22T03:00:00Z" });
    await change("2026-04-18", 90_000);
    await run("2026-04-18");
    expect(await executions()).toMatchObject([
      { effectiveDate: "2026-01-18", appliedRevision: 1, appliedAmountInWon: 100_000 },
      { effectiveDate: "2026-04-18", appliedRevision: 2, appliedAmountInWon: 90_000 },
    ]);
  });

  it("[T-AUTO-003] 활성 계획을 계산할 수 없으면 자산과 계획을 함께 보존한다", async () => {
    const { commands, asset, assetId, plan, metadata, change } = await openAccount("savings-contribution");
    await change("2026-01-02", 0);
    const before = await asset.get();
    const previous = await plan.get();
    const command = {
      metadata: metadata("invalid", "2026-04-02"), assetId, expectedVersion: before.get("aggregateVersion"),
      changes: { recurringContributionAmount: 90_000, recurringContributionDay: 18, lastAutoContributionMonth: "9999-12" },
    };
    expect(await commands.updateAsset(command)).toEqual({ kind: "error", code: "INVALID_AUTOMATION_PLAN" });
    expect((await asset.get()).data()).toEqual(before.data());
    expect((await plan.get()).data()).toEqual(previous.data());
  });

  it("삭제 중에는 월별 계획을 보존하고 다음 가구를 처리하며 복원 뒤 밀린 월을 한 번씩 반영한다", async () => {
    const { household } = await seed({ householdId: "a-paused" });
    const { household: alsoPaused } = await seed({ householdId: "b-paused" });
    const { household: active } = await seed({ householdId: "c-active", operation: "loan-repayment" });
    const store = new FirebaseAssetAutomationRuntimeStore(database);
    const run = createAssetAutomationScheduledApplication({ store });
    const input = { occurrenceId: "paused", asOfDate: "2026-02-19", processedAt: "2026-02-19T00:00:00Z", limit: 10 };
    const { plans: [queued] } = await store.listDuePlans({ asOfDate: input.asOfDate, limit: 1 });
    await Promise.all([household, alsoPaused].map(reference => reference.update({ lifecycleState: "deleted" })));
    expect(await store.applyNextDue({ ...input, plan: queued })).toMatchObject({ kind: "skipped", code: "HOUSEHOLD_NOT_ACTIVE" });
    const first = await run.processPage(input);
    expect(first.results).toMatchObject([{ kind: "skipped", code: "HOUSEHOLD_NOT_ACTIVE" }]);
    const second = await run.processPage({ ...input, cursor: first.nextCursor });
    expect(second.results).toMatchObject([{ kind: "skipped", code: "HOUSEHOLD_NOT_ACTIVE" }]);
    const third = await run.processPage({ ...input, cursor: second.nextCursor });
    expect(third.results.map(result => result.kind)).toEqual(["applied", "applied"]);
    expect((await active.collection("assetAutomationExecutions").get()).size).toBe(2);
    expect((await household.collection("assets").doc(ASSET_ID).get()).get("currentBalance")).toBe(1_000_000);
    expect((await household.collection("assetAutomationPlans").doc(PLAN_ID).get()).get("nextDueDate")).toBe("2026-01-18");
    expect((await household.collection("assetAutomationExecutionReceipts").get()).empty).toBe(true);
    expect((await household.collection("assetAutomationExecutions").get()).empty).toBe(true);

    // 복원과 이미 큐에 있던 1월 작업은 순서가 정해져 있지 않습니다.
    await Promise.all([
      household.update({ lifecycleState: "active" }),
      store.applyNextDue({ ...input, plan: queued }),
    ]);
    for (const due of ["2026-01-18", "2026-02-18"]) {
      const command = { ...input, occurrenceId: "restored", plan: { ...queued, nextDueDate: due } };
      const recovered = await store.applyNextDue(command);
      expect(["applied", "already-processed"]).toContain(recovered.kind);
      expect(await store.applyNextDue(command)).toMatchObject({ kind: "already-processed", targetMonth: due.slice(0, 7) });
    }
    expect((await household.collection("assets").doc(ASSET_ID).get()).get("currentBalance")).toBe(1_200_000);
    expect((await household.collection("assetAutomationExecutionReceipts").get()).size).toBe(2);
    expect((await household.collection("assetAutomationExecutions").get()).size).toBe(2);
  });

  it("여러 누락 월을 oldest-first로 적용하고 Asset·Plan·claim·receipt·Outbox·legacy projection을 함께 commit한다", async () => {
    const { household } = await seed({});
    const store = new FirebaseAssetAutomationRuntimeStore(database);
    const result = await createAssetAutomationScheduledApplication({ store }).processPage({
      occurrenceId: "asset-automation-daily:2026-03-20",
      asOfDate: "2026-03-20",
      processedAt: "2026-03-19T15:00:00.000Z",
      limit: 100,
    });

    expect(result.results.map((entry) => entry.kind)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    expect(
      (await household.collection("assets").doc(ASSET_ID).get()).data(),
    ).toMatchObject({
      currentBalance: 1_300_000,
      aggregateVersion: 6,
      automation: { lastAutoContributionMonth: "2026-03" },
    });
    expect((await database.collection("assets").doc(ASSET_ID).get()).exists).toBe(false);
    expect((await household.collection("assetAutomationPlans").doc(PLAN_ID).get()).data()).toMatchObject({
      lastAppliedMonth: "2026-03",
      nextDueDate: "2026-04-18",
      aggregateVersion: 4,
    });
    expect((await household.collection("assetAutomationExecutions").get()).size).toBe(3);
    expect((await household.collection("assetAutomationExecutionReceipts").get()).size).toBe(3);
    expect((await database.collection("outboxEvents").get()).size).toBe(6);
  });

  it("Scheduler page checkpoint가 target 상한 뒤 같은 Plan을 이어 처리하고 빈 마지막 page를 terminal로 닫는다", async () => {
    await seed({});
    const pages = createAssetAutomationScheduledPages({
      database,
      occurrenceId: "asset-automation-daily:2026-03-20",
      asOfDate: "2026-03-20",
      processedAt: "2026-03-19T15:00:00.000Z",
      pageSize: 2,
    });

    const first = await pages.nextPage();
    expect(first).toMatchObject({
      targets: [{ outcome: { kind: "SUCCEEDED" } }, { outcome: { kind: "SUCCEEDED" } }],
    });
    expect(first?.terminal).not.toBe(true);
    expect(first?.checkpointAfter).toEqual(expect.any(String));

    const second = await pages.nextPage(first?.checkpointAfter);
    expect(second).toMatchObject({
      checkpointBefore: first?.checkpointAfter,
      targets: [{ outcome: { kind: "SUCCEEDED" } }],
    });
    expect(second?.terminal).not.toBe(true);

    const terminal = await pages.nextPage(second?.checkpointAfter);
    expect(terminal).toEqual({
      checkpointBefore: second?.checkpointAfter,
      checkpointAfter: "asset-automation:complete",
      terminal: true,
      targets: [],
    });
    expect(await pages.nextPage(terminal?.checkpointAfter)).toBeUndefined();
  });

  it("[T-AUTO-003] 첫 건과 중간의 연속 손상 계획만 격리하고 다음 가구를 한 번씩 처리한다", async () => {
    const invalid = await Promise.all(["", " ", "2026-01-19x", "2026-01-20 "].map((nextDueDate, i) =>
      seed({ householdId: `invalid-${i}`, nextDueDate })));
    const { household: paused } = await seed({ householdId: "deleted", nextDueDate: "" });
    await paused.update({ lifecycleState: "deleted" });
    const { household: first } = await seed({ householdId: "first" });
    const { household: second, planId } = await seed({ householdId: "second", nextDueDate: "2026-01-21" });
    await second.collection("assetAutomationPlanRevisions").doc(`${planId}_1`).update({ configuredDay: 21 });
    const pages = createAssetAutomationScheduledPages({
      database, occurrenceId: "damaged", asOfDate: "2026-01-22", processedAt: "2026-01-22T00:00:00Z", pageSize: 1,
    });
    let cursor: string | undefined;
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) {
      const page = await pages.nextPage(cursor);
      expect(page).toBeDefined();
      if (page?.terminal) break;
      cursor = page?.checkpointAfter;
      const checkpoint = JSON.parse(Buffer.from(cursor!, "base64url").toString());
      if (checkpoint.nextDueDate !== undefined) expect(["2026-01-18", "2026-01-21"]).toContain(checkpoint.nextDueDate);
      outcomes.push(...page!.targets.map(target => target.outcome.kind));
    }
    expect(outcomes).toEqual(["SKIPPED", "SKIPPED", "SKIPPED", "SUCCEEDED", "SKIPPED", "SKIPPED", "SUCCEEDED"]);
    const rerun = await pages.nextPage();
    expect(rerun?.targets).toMatchObject([{ outcome: { kind: "SKIPPED", receipt: "HOUSEHOLD_NOT_ACTIVE" } }]);
    expect((await pages.nextPage(rerun?.checkpointAfter))?.terminal).toBe(true);
    expect((await paused.collection("assetAutomationPlans").doc(PLAN_ID).get()).get("status")).toBe("active");
    for (const { household } of invalid) {
      expect((await household.collection("assetAutomationPlans").doc(PLAN_ID).get()).data())
        .toMatchObject({ status: "needs-attention", attentionCode: "INVALID_TARGET_MONTH" });
      expect((await household.collection("assetAutomationExecutions").get()).empty).toBe(true);
      expect((await household.collection("assets").doc(ASSET_ID).get()).get("currentBalance")).toBe(1_000_000);
    }
    for (const household of [first, second]) {
      expect((await household.collection("assets").doc(ASSET_ID).get()).get("currentBalance")).toBe(1_100_000);
      expect((await household.collection("assetAutomationExecutions").get()).size).toBe(1);
    }
  });

  it.each([
    { status: "suspended" },
    { status: "recovering-before-stop" },
    { aggregateVersion: 2 },
    { nextDueDate: "2026-01-18" },
  ])("[T-AUTO-003] 조회 뒤 변경된 손상 계획은 격리하지 않는다 %j", async patch => {
    const { household } = await seed({ nextDueDate: "2025-02-29" });
    const { household: other } = await seed({ householdId: "other" });
    const reference = household.collection("assetAutomationPlans").doc(PLAN_ID);
    const store = new FirebaseAssetAutomationRuntimeStore(database);
    const input = { asOfDate: "2026-01-18", occurrenceId: "repair", processedAt: "2026-01-18T03:00:00Z", limit: 1 };
    const page = await store.listDuePlans(input);
    await reference.update(patch);
    const before = await reference.get();
    expect((await store.applyNextDue({ ...input, plan: page.plans[0] })).kind).toBe("skipped");
    expect((await reference.get()).data()).toEqual(before.data());
    const run = createAssetAutomationScheduledApplication({ store });
    const next = await run.processPage({ ...input, cursor: page.nextCursor });
    if ("nextDueDate" in patch) await run.processPage({ ...input, cursor: next.nextCursor });
    expect((await other.collection("assets").doc(ASSET_ID).get()).get("currentBalance")).toBe(1_100_000);
  });

  it("같은 월 동시 실행은 create-only claim 하나와 already-processed 하나로 수렴한다", async () => {
    await seed({ nextDueDate: "2026-07-18" });
    const store = new FirebaseAssetAutomationRuntimeStore(database);
    const due = await store.listDuePlans({
      asOfDate: "2026-07-18",
      limit: 1,
    });
    const target = due.plans[0];
    const runTransaction = database.runTransaction.bind(database);
    const attempts: number[] = [];
    const failures: unknown[] = [];
    const sdkLog: string[] = [];
    let outcomes: Awaited<ReturnType<typeof store.applyNextDue>>[] = [];
    setLogFunction(message => sdkLog.push(message));
    const observed = vi.spyOn(database, "runTransaction").mockImplementation(operation => {
      const index = attempts.push(0) - 1;
      return runTransaction(transaction => {
        attempts[index] += 1;
        return operation(transaction);
      }).catch(error => {
        failures.push({ index, code: error.code, message: error.message });
        throw error;
      });
    });
    try {
      outcomes = await Promise.all([
        store.applyNextDue({
          plan: target,
          asOfDate: "2026-07-18",
          occurrenceId: "run-a",
          processedAt: "2026-07-17T15:00:00.000Z",
        }),
        store.applyNextDue({
          plan: target,
          asOfDate: "2026-07-18",
          occurrenceId: "run-b",
          processedAt: "2026-07-17T15:00:00.000Z",
        }),
      ]);

      expect(outcomes.map(({ kind }) => kind).sort()).toEqual([
        "already-processed",
        "applied",
      ]);
      const household = database.collection("households").doc(HOUSEHOLD_ID);
      expect((await household.collection("assetAutomationExecutions").get()).size).toBe(1);
      expect((await household.collection("assetAutomationExecutionReceipts").get()).size).toBe(1);
      expect((await household.collection("assets").doc(ASSET_ID).get()).data()).toMatchObject({
        currentBalance: 1_100_000, aggregateVersion: 4,
      });
      expect((await household.collection("assetAutomationPlans").doc(PLAN_ID).get()).data()).toMatchObject({
        lastAppliedMonth: "2026-07", nextDueDate: "2026-08-18", aggregateVersion: 2,
      });
      expect((await database.collection("outboxEvents").get()).size).toBe(2);
    } catch (error) {
      console.error({ outcomes, attempts, failures, sdkLog });
      throw error;
    } finally {
      observed.mockRestore();
      setLogFunction(null);
    }
  }, 15_000);

  it("원리금균등 대출은 현재 잔액 기준 원금만 차감하고 잘못된 revision은 needs-attention으로 격리한다", async () => {
    const loan = await seed({
      operation: "loan-repayment",
      nextDueDate: "2026-07-18",
      balance: 100_000,
    });
    const store = new FirebaseAssetAutomationRuntimeStore(database);
    const due = await store.listDuePlans({ asOfDate: "2026-07-18", limit: 1 });
    expect(
      await store.applyNextDue({
        plan: due.plans[0],
        asOfDate: "2026-07-18",
        occurrenceId: "loan-run",
        processedAt: "2026-07-17T15:00:00.000Z",
      }),
    ).toMatchObject({ kind: "applied", targetMonth: "2026-07" });
    expect((await loan.household.collection("assets").doc(ASSET_ID).get()).data()?.currentBalance).toBe(90_417);

    await clearEmulator();
    const invalid = await seed({ nextDueDate: "2026-07-18", revision: false });
    const invalidDue = await store.listDuePlans({ asOfDate: "2026-07-18", limit: 1 });
    expect(
      await store.applyNextDue({
        plan: invalidDue.plans[0],
        asOfDate: "2026-07-18",
        occurrenceId: "invalid-run",
        processedAt: "2026-07-17T15:00:00.000Z",
      }),
    ).toEqual({
      kind: "needs-attention",
      targetId: `${HOUSEHOLD_ID}:${ASSET_ID}:savings-contribution:2026-07`,
      code: "AUTOMATION_REVISION_NOT_FOUND",
    });
    expect((await invalid.household.collection("assetAutomationPlans").doc(invalid.planId).get()).data()).toMatchObject({
      status: "needs-attention",
      attentionCode: "AUTOMATION_REVISION_NOT_FOUND",
      nextDueDate: "2026-07-18",
    });
  });

  it("keeps an overdue month on the revision effective at its due instant", async () => {
    const { household, planId } = await seed({ nextDueDate: "2026-07-18" });
    await Promise.all([
      household.collection("assetAutomationPlans").doc(planId).update({
        amountInWon: 200_000,
        configuredDay: 25,
        currentRevision: 2,
        updatedAt: "2026-07-20T03:00:00.000Z",
      }),
      household
        .collection("assetAutomationPlanRevisions")
        .doc(`${planId}_2`)
        .set({
          revisionId: `${planId}_2`,
          planId,
          householdId: HOUSEHOLD_ID,
          assetId: ASSET_ID,
          operation: "savings-contribution",
          revision: 2,
          effectiveFrom: "2026-07-20T03:00:00.000Z",
          amountInWon: 200_000,
          configuredDay: 25,
          schemaVersion: 1,
        }),
    ]);

    const store = new FirebaseAssetAutomationRuntimeStore(database);
    const due = await store.listDuePlans({ asOfDate: "2026-07-20", limit: 1 });
    expect(
      await store.applyNextDue({
        plan: due.plans[0],
        asOfDate: "2026-07-20",
        occurrenceId: "revision-boundary-run",
        processedAt: "2026-07-20T04:00:00.000Z",
      }),
    ).toMatchObject({ kind: "applied", targetMonth: "2026-07" });

    expect((await household.collection("assets").doc(ASSET_ID).get()).data()).toMatchObject({
      currentBalance: 1_100_000,
    });
    expect((await household.collection("assetAutomationPlans").doc(planId).get()).data()).toMatchObject({
      lastAppliedMonth: "2026-07",
      nextDueDate: "2026-08-25",
      currentRevision: 2,
    });
    const executions = await household.collection("assetAutomationExecutions").get();
    expect(executions.docs[0]?.data()).toMatchObject({
      targetMonth: "2026-07",
      appliedRevision: 1,
      appliedAmountInWon: 100_000,
    });
  });
});
