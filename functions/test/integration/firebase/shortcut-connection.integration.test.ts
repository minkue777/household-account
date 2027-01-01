import { randomUUID } from "node:crypto";
import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  FirebaseHouseholdCommandMembershipAdapter,
  FirebaseHouseholdCommandReceiptAdapter,
  Sha256HouseholdCommandHashAdapter,
} from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { createHouseholdCommandRouter } from "../../../src/bootstrap/commands/householdCommandRouter";
import {
  createFirebaseShortcutCredentialLifecycle,
  createShortcutCredentialHouseholdCommandHandlers,
} from "../../../src/bootstrap/commands/shortcutCredentialHouseholdCommandHandlers";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("iPhone 단축어 자동 연결", () => {
  let app: App;
  let db: Firestore;
  const requestedAt = "2026-11-01T09:00:00.000Z";
  const expiresAt = "2026-11-01T09:05:00.000Z";
  const command = "shortcut.prepare-connection.v1";

  beforeAll(() => {
    vi.stubEnv("SHORTCUT_CREDENTIAL_PEPPER", "emulator-only-shortcut-pepper-32-characters");
    vi.stubEnv("SHORTCUT_INSTALL_URL", "https://www.icloud.com/shortcuts/test");
    app = initializeApp({ projectId: "demo-shortcut-connection" }, randomUUID());
    db = getFirestore(app);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.terminate();
    await deleteApp(app);
  });

  async function fixture() {
    const house = db.collection("households").doc();
    const principalUid = "uid-" + house.id;
    const binding = { householdId: house.id, principalUid, memberId: "member", lifecycleState: "active" };
    const membership = house.collection("memberships").doc(principalUid);
    const member = house.collection("members").doc(binding.memberId);
    const credentials = house.collection("shortcutCredentials");
    const connections = house.collection("shortcutConnections");
    const memberships = new FirebaseHouseholdCommandMembershipAdapter(db);
    await db.batch().set(house, { lifecycleState: "active" }).set(membership, binding)
      .set(member, { lifecycleState: "active" }).set(memberships.claimReference(principalUid), binding).commit();

    const lifecycle = createFirebaseShortcutCredentialLifecycle(db);
    const router = createHouseholdCommandRouter({
      memberships, receipts: new FirebaseHouseholdCommandReceiptAdapter(db),
      hashes: new Sha256HouseholdCommandHashAdapter(),
      handlers: createShortcutCredentialHouseholdCommandHandlers(lifecycle),
    });
    const send = (id: string, payload: object = {}) => router.execute({
      principalUid, requestedAt,
      request: { contractVersion: "household-command.v1", command, commandId: id,
        idempotencyKey: id, householdId: house.id, payload, readModelVersion: "privateFieldsV1" },
    });
    const prepare = async (id: string, payload: object = {}) => {
      const response = await send(id, payload);
      expect(response).toMatchObject({ kind: "success", data: {
        kind: "prepared", expiresAt, code: expect.stringMatching(/^hca-link\.v1\.[A-Za-z0-9_-]{43}$/),
      } });
      if (response.kind !== "success") throw new Error("CONNECTION_NOT_PREPARED");
      return (response.data as { code: string }).code;
    };
    const exchange = (code: string, at = requestedAt) => lifecycle.exchangeConnection({ code, requestedAt: at });
    const authorize = (bearerCredential: string) => lifecycle.authorize({ bearerCredential, requestedAt, distinguishReplacement: true });
    const session = { ...binding, membershipState: "active", householdState: "active" } as const;
    return { house, member, membership, session, credentials, connections, lifecycle, send, prepare, exchange, authorize };
  }

  it("[IOS-013] 준비 명령을 재전송해도 코드는 한 번만 반환하고 동시 교환은 한 번만 승인한다", async () => {
    const { session, credentials, connections, send, prepare, exchange, authorize } = await fixture();
    const code = await prepare("connect");
    expect((await connections.get()).size).toBe(1);
    expect((await credentials.get()).empty).toBe(true);
    expect(await send("connect")).toEqual({
      kind: "success", commandId: "connect", replayed: true, data: { kind: "alreadyPrepared" },
    });
    const stored = async () => {
      const groups = ["shortcutConnections", "shortcutCredentialSubjects", "shortcutCredentials", "operationReceipts", "receipts"];
      const snapshots = await Promise.all(groups.map(group => db.collectionGroup(group).get()));
      return JSON.stringify(snapshots.flatMap(snapshot => snapshot.docs.map(doc => [doc.ref.path, doc.data()])));
    };
    expect(await stored()).not.toContain(code);
    expect(await authorize(code)).toMatchObject({ kind: "unauthenticated" });
    const results = await Promise.all([exchange(code), exchange(code)]);
    expect(results.map(result => result.kind).sort()).toEqual(["connected", "invalid"]);
    const winner = results.find(result => result.kind === "connected");
    if (winner?.kind !== "connected") throw new Error("CONNECTION_MISSING");
    expect(await authorize(winner.rawCredential)).toEqual({ kind: "authorized", actor: {
      principalUid: session.principalUid, householdId: session.householdId,
      actingMemberId: session.memberId, capabilities: ["paymentCapture:submit"],
    } });
    expect((await credentials.get()).size).toBe(1);
    expect(await exchange(code)).toMatchObject({ kind: "invalid" });
    const persisted = await stored();
    expect(persisted).not.toContain(code);
    expect(persisted).not.toContain(winner.rawCredential);
  }, 30_000);

  it("[IOS-013] 재연결 준비·만료 때 기존 단축어는 유효하고 마지막 코드 교환 때만 키가 교체된다", async () => {
    const { lifecycle, credentials, session, send, prepare, exchange, authorize } = await fixture();
    const first = await lifecycle.issue({ session, requestedAt, idempotencyKey: "legacy", issuanceMode: "if-absent" });
    if (first.kind !== "issued") throw new Error("ISSUE_FAILED");
    const payload = { currentCredentialId: first.credentialId, expectedVersion: first.credentialVersion };
    expect(await send("without-confirmation")).toMatchObject({ kind: "error", details: { domainCode: "CREDENTIAL_VERSION_MISMATCH" } });
    const expired = await prepare("expires", payload);
    expect(await exchange(expired, expiresAt)).toMatchObject({ kind: "invalid" });
    const superseded = await prepare("superseded", payload);
    const current = await prepare("current", payload);
    expect(await exchange(superseded)).toMatchObject({ kind: "invalid" });
    expect(await authorize(first.rawCredential)).toMatchObject({ kind: "authorized" });
    const result = await exchange(current);
    if (result.kind !== "connected") throw new Error("RECONNECT_FAILED");
    expect(await authorize(first.rawCredential)).toMatchObject({ kind: "unauthenticated", code: "CREDENTIAL_REPLACED" });
    expect(await authorize(result.rawCredential)).toMatchObject({ kind: "authorized" });
    expect((await credentials.get()).docs.map(doc => doc.get("status")).sort()).toEqual(["active", "revoked"]);
  });

  it("[IOS-013] 연결을 기다리는 동안 다른 기기에서 발급한 키를 이전 연결 코드로 바꿀 수 없다", async () => {
    const { lifecycle, credentials, session, prepare, exchange, authorize } = await fixture();
    const code = await prepare("waiting");
    const other = await lifecycle.issue({ session, requestedAt, idempotencyKey: "other", issuanceMode: "if-absent" });
    if (other.kind !== "issued") throw new Error("ISSUE_FAILED");
    expect(await exchange(code)).toMatchObject({ kind: "invalid" });
    expect(await authorize(other.rawCredential)).toMatchObject({ kind: "authorized" });
    expect((await credentials.get()).size).toBe(1);
  });

  it("[IOS-013] 교환 저장이 중단되면 코드를 소비하거나 기존 키를 폐기하지 않는다", async () => {
    const { credentials, session, lifecycle, prepare, exchange, authorize } = await fixture();
    const first = await lifecycle.issue({ session, requestedAt, idempotencyKey: "original" });
    if (first.kind !== "issued") throw new Error("ISSUE_FAILED");
    const code = await prepare("retry", { currentCredentialId: first.credentialId, expectedVersion: first.credentialVersion });
    const runTransaction = db.runTransaction.bind(db);
    const abort = vi.spyOn(db, "runTransaction").mockImplementation(operation => runTransaction(async transaction => {
      await operation(transaction);
      throw new Error("TEST_ABORT_BEFORE_COMMIT");
    }));
    try {
      expect(await exchange(code)).toEqual({ kind: "retryableFailure" });
    } finally {
      abort.mockRestore();
    }
    expect((await credentials.get()).size).toBe(1);
    expect(await authorize(first.rawCredential)).toMatchObject({ kind: "authorized" });
    expect(await exchange(code)).toMatchObject({ kind: "connected" });
  });

  it.each(["house", "membership", "member"] as const)("[IOS-013] 준비 후 %s 비활성화 시 교환 전에 권한을 재확인한다", async key => {
    const context = await fixture();
    const code = await context.prepare("pending");
    await context[key].update({ lifecycleState: key === "house" ? "deleted" : "removed" });
    expect(await context.exchange(code)).toMatchObject({ kind: "invalid" });
    expect((await context.credentials.get()).empty).toBe(true);
  });
});
