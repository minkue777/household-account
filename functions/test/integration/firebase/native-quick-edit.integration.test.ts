import { randomBytes, randomUUID } from "node:crypto";
import { Firestore, Timestamp } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { categoryOptions } from "../../../src/adapters/firebase/categories/categoryCatalogDocument";
import { accessDevicePilot } from "../../../src/adapters/firebase/privacy/devicePilotStore";
import { decodeProtectedDocument, sealField } from "../../../src/adapters/firebase/privacy/fieldCipher";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createInboxReceiver } from "../../../../web/src/platform/privacy/deviceInbox";
import { categoryCatalogDocument } from "../../support/category-catalog-document";

const projectId = "demo-household-native-edit";
const householdId = "native-edit";
const memberId = "member-a";
const root = `households/${householdId}`;
const emulator = process.env.FIRESTORE_EMULATOR_HOST;
const secret = randomBytes(32);
const denyKms = vi.fn(async (): Promise<never> => { throw new Error("UNEXPECTED_KMS"); });
const send = vi.fn(async () => "fixture-message");
const categories = [
  { categoryId: "food", name: "식비", color: "#336699" },
  { categoryId: "life", name: "생활", color: "#337755" },
];

describe.skipIf(!emulator)("기기 전용 가구의 Android 빠른 편집", () => {
  let raw: Firestore;
  let db: Firestore;
  let publicKey: string;
  let submit: typeof import("../../../src/bootstrap/firebaseCaptureSubmission").submitAndroidRawNotification;
  let execute: typeof import("../../../src/bootstrap/firebaseHouseholdCommand").executeHouseholdCommand;

  beforeAll(async () => {
    if (!/^(localhost|127\.0\.0\.1):\d+$/.test(emulator!)) throw new Error("LOCAL_EMULATOR_REQUIRED");
    raw = new Firestore({ projectId });
    db = privacyFirestore(raw, { wrap: denyKms, unwrap: denyKms });
    const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    publicKey = (await createInboxReceiver(key, householdId)).publicKey;
    vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
    vi.stubEnv("DEVICE_KMS_ACCOUNT_HASH", "");
    vi.doMock("../../../src/config", () => ({ db, REGION: "asia-northeast3", messaging: { send } }));
    ({ submitAndroidRawNotification: submit } = await import("../../../src/bootstrap/firebaseCaptureSubmission"));
    ({ executeHouseholdCommand: execute } = await import("../../../src/bootstrap/firebaseHouseholdCommand"));
  });

  afterAll(async () => {
    vi.doUnmock("../../../src/config");
    vi.unstubAllEnvs();
    await raw?.terminate();
  });

  beforeEach(async () => {
    const cleared = await fetch(
      `http://${emulator}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
      { method: "DELETE" },
    );
    if (!cleared.ok) throw new Error("EMULATOR_RESET_FAILED");
    send.mockClear();
    denyKms.mockClear();
    const batch = raw.batch();
    batch.set(raw.doc("operations/devicePrivacyPilot"), {
      version: 1, householdId, inboxReady: true, inboxPublicKey: publicKey, publicClassificationReady: true,
    });
    batch.set(raw.doc(root), {
      householdId, lifecycleState: "active", devicePilot: true, encryptionVersion: 1, encryptedHouseholdKey: "fixture",
    });
    for (const suffix of ["a", "b"]) {
      const principalUid = "account-" + suffix;
      const member = { householdId, memberId: "member-" + suffix, lifecycleState: "active" };
      const membership = { ...member, principalUid, status: "active", capabilities: ["household.read", "household.write"] };
      batch.set(raw.doc(`${root}/members/${member.memberId}`), { ...member, linkedPrincipalUid: principalUid });
      batch.set(raw.doc(`${root}/memberships/${principalUid}`), membership);
      batch.set(raw.doc(`principalMembershipClaims/${principalClaimId(principalUid)}`), membership);
    }
    const catalog = raw.doc(root + "/categoryCatalog/current");
    const { categories: entries, ...metadata } = categoryCatalogDocument(householdId, [
      { ...categories[0], budgetInWon: 150000 }, categories[1], { categoryId: "old", state: "archived" },
    ], { defaultCategoryId: "food" });
    batch.set(catalog, { ...metadata, categoryOptions: categoryOptions(entries), categoryOptionsVersion: 1,
      privateFieldsV1: { categories: sealField(secret, householdId, catalog.path, "categories", entries) } });
    batch.set(raw.doc(root + "/registeredCards/toss"), { householdId, ownerMemberId: memberId, companyLabel: "토스" });
    await batch.commit();
  });

  afterEach(async () => {
    expect(denyKms).not.toHaveBeenCalled();
    expect((await raw.collectionGroup("sessions").get()).empty).toBe(true);
  });

  function context(suffix = "a") {
    return { auth: { uid: "account-" + suffix, token: {
      hcaClient: "native", hcaCaptureHouseholdId: householdId, hcaCaptureMemberId: "member-" + suffix,
    } } } as Parameters<typeof submit.run>[1];
  }

  function approvalInput(merchant = "합성 가게") {
    return {
      contractVersion: "android-raw-notification.v1", observationId: randomBytes(16).toString("hex"),
      nativeQuickEdit: randomBytes(32).toString("hex"), packageName: "viva.republica.toss",
      notification: { postedAt: new Date().toISOString(), title: "토스",
        textLines: [`토스뱅크 체크카드 | ${merchant}`, "10,000원 결제", "500원 캐시백"] },
    };
  }

  async function approve(merchant = "합성 가게") {
    const input = approvalInput(merchant);
    const token = input.nativeQuickEdit;
    const { result } = await submit.run(input, context());
    const transaction = result.transactionResult;
    expect(transaction).toMatchObject({ kind: "created", editable: true, aggregateVersion: 1,
      quickEditSnapshot: { nativeQuickEdit: true, merchant, amountInWon: 10000, categoryId: "food", aggregateVersion: 1 } });
    expect(result.quickEditPending).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(token);
    if (transaction?.kind !== "created") throw new Error("APPROVAL_REQUIRED");
    expect(transaction.quickEditSnapshot?.transactionId).toBe(transaction.transactionId);
    expect(transaction.quickEditSnapshot?.categories).toEqual(categories);
    return { token, transactionId: transaction.transactionId, memberId };
  }

  type Edit = Awaited<ReturnType<typeof approve>>;
  const ledger = () => raw.collection(root + "/ledgerTransactions");
  async function read(id: string) {
    const entry = await ledger().doc(id).get();
    return decodeProtectedDocument(secret, householdId, entry.ref.path, entry.data()!);
  }

  function command(edit: Edit, operation: string, fields: Record<string, unknown> = {}) {
    const operationId = randomUUID();
    const commandId = "android:" + operationId;
    return {
      contractVersion: "household-command.v1", command: `ledger.${operation}.v1`, commandId, householdId,
      idempotencyKey: ["update-transaction", "delete-transaction"].includes(operation)
        ? commandId : "android-quick-edit:" + operationId,
      nativeQuickEdit: edit, payload: { transactionId: edit.transactionId, expectedVersion: 1, ...fields },
    };
  }

  async function executeTwice(request: ReturnType<typeof command>) {
    const first = await execute.run(request, context());
    expect(first).toMatchObject({ commandId: request.commandId, result: { kind: "succeeded" } });
    const replay = await execute.run(request, context());
    expect(["already-processed", "succeeded"]).toContain(replay.result.kind);
    expect(replay).toEqual({ ...first, result: { ...first.result, kind: replay.result.kind } });
    expect(JSON.stringify([first, replay])).not.toContain(request.nativeQuickEdit.token);
  }

  const denied = { result: { kind: "rejected", error: { code: "NATIVE_QUICK_EDIT_UNAVAILABLE", retryable: false } } };

  it("토큰이 없는 구버전 앱은 웹에서만 편집하고 잘못된 토큰은 승인 전에 거절한다", async () => {
    const { nativeQuickEdit, ...legacy } = approvalInput();
    await expect(submit.run({ ...legacy, nativeQuickEdit: nativeQuickEdit.slice(1) }, context()))
      .rejects.toMatchObject({ code: "invalid-argument" });
    expect((await ledger().get()).empty).toBe(true);
    const { result } = await submit.run(legacy, context());
    expect(result.quickEditPending).toBe(true);
    expect(result.transactionResult).toBeUndefined();
    const [entry] = (await ledger().get()).docs;
    await expect(accessDevicePilot(db, "account-a", { action: "inbox", householdId, memberId, quickEdit: true }))
      .resolves.toEqual({ action: "inbox", rows: [], quickEditIds: [entry.id] });
  });

  it("승인 응답을 잃어도 최초 토큰으로만 편집할 거래를 다시 받고 원장을 중복 등록하지 않는다", async () => {
    const input = approvalInput();
    const first = await submit.run(input, context());
    expect(first.result.transactionResult?.kind).toBe("created");
    const other = await submit.run({ ...input, nativeQuickEdit: randomBytes(32).toString("hex") }, context());
    expect(other.result.transactionResult).toBeUndefined();
    expect(other.result.quickEditPending).toBeUndefined();
    expect(await submit.run(input, context())).toEqual(first);
    expect((await ledger().get()).size).toBe(1);
  });

  it("본인 승인만 네이티브에 표시하고 같은 수정 요청을 두 번 보내도 한 번만 암호화 저장한다", async () => {
    const edit = await approve();
    await expect(accessDevicePilot(db, "account-a", { action: "inbox", householdId, memberId, quickEdit: true }))
      .resolves.toEqual({ action: "inbox", rows: [] });
    const patch = { merchant: "수정한 상점", amountInWon: 8500, categoryId: "life", memo: "합성 메모", tags: ["여행"] };
    const request = command(edit, "update-transaction", { patch });
    await executeTwice(request);
    await expect(execute.run({ ...request, nativeQuickEdit: { ...edit, token: randomBytes(32).toString("hex") } }, context()))
      .resolves.toMatchObject(denied);
    expect(await read(edit.transactionId)).toMatchObject({ ...patch, aggregateVersion: 2, lifecycleState: "active" });
    const stored = await Promise.all([ledger().get(), raw.collectionGroup("receipts").get(), raw.collection("outboxEvents").get()]);
    const serialized = JSON.stringify(stored.flatMap(result => result.docs.map(doc => doc.data())));
    for (const value of [edit.token, "합성 가게", patch.merchant, patch.memo, "여행"]) expect(serialized).not.toContain(value);
  });

  it("토큰·대상 거래·발신자가 바뀌면 두 거래 모두 보존한다", async () => {
    const first = await approve();
    const second = await approve("다른 가게");
    const request = command(first, "delete-transaction");
    for (const nativeQuickEdit of [{ ...first, token: second.token }, second]) {
      await expect(execute.run({ ...request, nativeQuickEdit }, context())).resolves.toMatchObject(denied);
    }
    await expect(execute.run({ ...request, nativeQuickEdit: { ...first, memberId: "member-b" } }, context("b")))
      .resolves.toMatchObject(denied);
    for (const edit of [first, second]) {
      expect(await read(edit.transactionId)).toMatchObject({ aggregateVersion: 1, lifecycleState: "active" });
    }
    await executeTwice(request);
    expect(await read(first.transactionId)).toMatchObject({ aggregateVersion: 2, lifecycleState: "deleted" });
  });

  it("같은 계정과 가구원 ID로 재가입해도 이전 가입 때 받은 토큰은 사용할 수 없다", async () => {
    const edit = await approve();
    const claim = raw.doc("principalMembershipClaims/" + principalClaimId("account-a"));
    const membership = (await claim.get()).data()!;
    await claim.delete();
    await claim.create(membership);
    await expect(execute.run(command(edit, "delete-transaction"), context())).resolves.toMatchObject(denied);
    expect(await read(edit.transactionId)).toMatchObject({ aggregateVersion: 1, lifecycleState: "active" });
  });

  it("편집 권한을 잃거나 거래 생성 후 72시간이 지난 경우 원장을 변경하지 않는다", async () => {
    const edit = await approve();
    const request = command(edit, "delete-transaction");
    const binding = raw.doc(root + "/memberships/account-a");
    await binding.update({ capabilities: ["household.read"] });
    await expect(execute.run(request, context())).resolves.toMatchObject(denied);
    await binding.update({ capabilities: ["household.read", "household.write"] });
    const createdAt = Timestamp.fromMillis(Date.now() - 72 * 60 * 60 * 1000 - 1);
    await ledger().doc(edit.transactionId).update({ createdAt });
    await expect(execute.run(request, context())).resolves.toMatchObject(denied);
    expect(await read(edit.transactionId)).toMatchObject({ aggregateVersion: 1, lifecycleState: "active" });
  });

  it("다른 가구원이 웹에서 가맹점을 바꾸면 이전 승인 화면의 수정은 재시도 없이 거절하고 암호문을 보존한다", async () => {
    const edit = await approve();
    const request = command(edit, "update-transaction", { patch: { merchant: "이전 화면에서 수정" } });
    const entry = ledger().doc(edit.transactionId);
    const merchant = "가족이 수정한 가게";
    await entry.update({
      "privateFieldsV1.merchant": sealField(secret, householdId, entry.path, "merchant", merchant),
      aggregateVersion: 2,
    });
    const before = (await entry.get()).data();
    const response = await execute.run(request, context());
    expect((await entry.get()).data()).toEqual(before);
    expect(await read(edit.transactionId)).toMatchObject({ aggregateVersion: 2, merchant, amountInWon: 10000 });
    expect(response).toMatchObject({
      commandId: request.commandId, result: { kind: "rejected", error: { code: "VERSION_MISMATCH", retryable: false } },
    });
  });

  it("같은 발신자의 두 승인을 각각 수정하고 새 명령 ID로 이미 편집한 거래에 덮어쓸 수 없다", async () => {
    const first = await approve();
    const second = await approve("두 번째 가게");
    const update = (edit: Edit, memo: string) => command(edit, "update-transaction", { patch: { memo } });
    const a = update(first, "첫 거래");
    const b = update(second, "둘째 거래");
    expect(a.commandId).not.toBe(b.commandId);
    await Promise.all([executeTwice(a), executeTwice(b)]);
    await expect(execute.run(update(first, "뒤늦은 수정"), context())).resolves.toMatchObject({
      result: { kind: "rejected", error: { code: "VERSION_MISMATCH", retryable: false } },
    });
    expect(await read(first.transactionId)).toMatchObject({ aggregateVersion: 2, memo: "첫 거래" });
    expect(await read(second.transactionId)).toMatchObject({ aggregateVersion: 2, memo: "둘째 거래" });
  });

  it("항목 분할은 원본을 보존하고 재전송해도 암호화된 두 항목만 생성한다", async () => {
    const edit = await approve();
    const baseDraft = { merchant: "합성 가게", amountInWon: 10000, categoryId: "food", memo: "" };
    const items = [{ ...baseDraft, merchant: "점심", amountInWon: 7000 },
      { ...baseDraft, merchant: "잡화", amountInWon: 3000, categoryId: "life" }];
    await executeTwice(command(edit, "split-transaction", { operation: { kind: "items", baseDraft, items } }));
    expect(await read(edit.transactionId)).toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
    const parts = await ledger().where("derivedFromTransactionId", "==", edit.transactionId).get();
    expect(parts.size).toBe(2);
    expect(await Promise.all(parts.docs.map(doc => read(doc.id)))).toEqual(
      expect.arrayContaining(items.map(item => expect.objectContaining(item))),
    );
  });

  it.each([
    ["android", "가계부 알림"],
    ["ios-pwa", "합성 가게 10,000원 결제"],
  ])("가족 알림을 재요청해도 발신자를 제외하고 %s 수신자에게 한 번만 발송한다", async (platform, title) => {
    const edit = await approve();
    for (const suffix of ["a", "b"]) {
      await raw.doc("notificationEndpoints/test-" + suffix).set({
        householdId, memberId: "member-" + suffix, fid: "fixture-" + suffix,
        platform, status: "active", lastConfirmedAt: new Date().toISOString(),
      });
    }
    await executeTwice(command(edit, "request-notification"));
    expect(await read(edit.transactionId)).toMatchObject({ aggregateVersion: 2, notificationRequest: { requesterMemberId: memberId } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      fid: "fixture-b", data: expect.objectContaining({ expenseId: edit.transactionId }),
      notification: expect.objectContaining({ title }),
    }));
  });
});
