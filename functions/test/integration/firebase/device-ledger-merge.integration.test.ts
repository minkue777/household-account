import { randomBytes } from "node:crypto";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { describe, expect, it, vi } from "vitest";
import {
  FirebaseHouseholdCommandMembershipAdapter,
  FirebaseHouseholdCommandReceiptAdapter,
  Sha256HouseholdCommandHashAdapter,
} from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";
import { privacyFirestore } from "../../../src/adapters/firebase/privacy/householdPrivacy";
import { createHouseholdCommandRouter } from "../../../src/bootstrap/commands/householdCommandRouter";
import { createLedgerHouseholdCommandHandlers } from "../../../src/bootstrap/commands/ledgerHouseholdCommandHandlers";
import { receiveDeviceAnswer, withDeviceOperation } from "../../../src/bootstrap/deviceOperation";
import { createInboxReceiver } from "../../../../web/src/platform/privacy/deviceInbox";
import { processDeviceBatch } from "../../../../web/src/platform/privacy/deviceWorkFields";

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("기기 키 가구의 지출 합치기", () => {
  it("원본만 한 번에 열고 거래와 두 영수증을 암호화하며 재시도 후에도 원복할 수 있다", async () => {
    const projectId = "demo-device-ledger-merge";
    const app = initializeApp({ projectId }, projectId);
    const raw = getFirestore(app);
    const householdId = randomBytes(12).toString("hex");
    const uid = "user-" + householdId;
    const memberId = "member";
    const session = randomBytes(32).toString("hex");
    const base = "households/" + householdId;
    const ledger = raw.collection(base + "/ledgerTransactions");
    const keyBytes = randomBytes(32);
    const key = await crypto.subtle.importKey("raw", new Uint8Array(keyBytes), "HKDF", false, ["deriveKey"]);
    const receiver = await createInboxReceiver(key, householdId);
    const kms = vi.fn(async (): Promise<never> => { throw new Error("KMS_FORBIDDEN"); });
    const initial = privacyFirestore(raw, { wrap: kms, unwrap: async () => keyBytes });
    const db = privacyFirestore(raw, { wrap: kms, unwrap: kms });
    const memberships = new FirebaseHouseholdCommandMembershipAdapter(db);
    const router = createHouseholdCommandRouter({
      memberships,
      handlers: createLedgerHouseholdCommandHandlers(db),
      receipts: new FirebaseHouseholdCommandReceiptAdapter(db),
      hashes: new Sha256HouseholdCommandHashAdapter(),
    });
    const device = { householdId, deviceOperation: { memberId, session } };
    function send(command: string, commandId: string, payload: Record<string, unknown>) {
      return withDeviceOperation(db, uid, {
        ...device, contractVersion: "household-command.v1", readModelVersion: "privateFieldsV1",
        command, commandId, idempotencyKey: "retry-" + commandId, payload,
      }, request => router.execute({ principalUid: uid, requestedAt: new Date().toISOString(), request }));
    }
    const ref = raw.doc(base + "/deviceWork/" + uid + "/sessions/" + session);
    const seen = new Set<string>();
    const requests: { mode: string; path: string }[][] = [];
    const errors: unknown[] = [];
    const stop = ref.onSnapshot(snapshot => {
      const data = snapshot.data();
      if (!data || data.answer || seen.has(data.messageId)) return;
      const { messageId, packet } = data;
      seen.add(messageId);
      void (async () => {
        const body = await receiver.open(messageId, packet);
        const items: { mode: string; path: string }[] = JSON.parse(body).items;
        requests.push(items.map(({ mode, path }) => ({ mode, path })));
        const aad = JSON.stringify(["device-work-v1", householdId, memberId, uid, session, messageId]);
        const answer = await processDeviceBatch(key, householdId, aad, body);
        await receiveDeviceAnswer(db, uid, { action: "answer", householdId, memberId, messageId, session, answer });
      })().catch(error => errors.push(error));
    });
    try {
      const binding = { householdId, memberId, principalUid: uid, lifecycleState: "active", aggregateVersion: 1 };
      const setup = raw.batch();
      setup.set(raw.doc("operations/devicePrivacyPilot"), {
        version: 1, householdId, enabledAt: Timestamp.now(), inboxReady: true, inboxPublicKey: receiver.publicKey,
      });
      setup.set(raw.doc(base), { householdId, encryptionVersion: 1, encryptedHouseholdKey: "fixture", devicePilot: true });
      setup.set(raw.doc(memberships.claimReference(uid).path), binding);
      setup.set(raw.doc(base + "/memberships/" + uid), { ...binding, status: "active" });
      setup.set(raw.doc(base + "/members/" + memberId), { householdId, memberId, linkedPrincipalUid: uid, lifecycleState: "active" });
      await setup.commit();
      const originals = [
        { id: "first", merchant: "합성 가게 하나", amountInWon: 1200 },
        { id: "second", merchant: "합성 가게 둘", amountInWon: 3400 },
      ];
      const paths = originals.map(item => ledger.doc(item.id).path);
      for (const { id, merchant, amountInWon } of originals) {
        await initial.doc(ledger.doc(id).path).set({
          householdId, transactionType: "expense", lifecycleState: "active", aggregateVersion: 1,
          merchant, amountInWon, categoryId: "etc", memo: "", accountingDate: "2026-12-10", localTime: "12:30",
          cardDisplay: "카드", cardType: "captured", source: "manual", originChannel: "web", creatorMemberId: memberId,
        });
      }
      vi.stubEnv("DEVICE_ONLY_HOUSEHOLD_ID", householdId);
      const merge = "ledger.merge-transactions.v1";
      const payload = { targetTransactionId: "first", sourceTransactionId: "second", expectedVersions: { first: 1, second: 1 } };
      const mergedId = "merged:join";
      const merged = { transactionId: mergedId, amountInWon: 4600, merchant: originals[0].merchant, mergeLeafIds: ["first", "second"] };
      const result = await send(merge, "join", payload);
      expect(errors).toEqual([]);
      expect(result).toMatchObject({ kind: "success", data: { transactionId: mergedId, transaction: merged } });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toHaveLength(2);
      expect(requests[0]).toEqual(expect.arrayContaining(paths.map(path => ({ mode: "open", path }))));

      const rows = await ledger.get();
      expect(rows.size).toBe(3);
      for (const row of rows.docs) {
        expect(row.get("amountInWon")).toBeUndefined();
        expect(row.get("merchant")).toBeUndefined();
        expect(row.get("privateFieldsV1")).toMatchObject({ merchant: expect.any(String), amountInWon: expect.any(String) });
        if (row.id !== mergedId) expect(row.data()).toMatchObject({ lifecycleState: "superseded", aggregateVersion: 2 });
      }
      const mergedRow = await ledger.doc(mergedId).get();
      expect(mergedRow.get("mergedFrom")).toBeUndefined();
      expect(mergedRow.get("privateFieldsV1.mergedFrom")).toEqual(expect.any(String));
      const receipts = await Promise.all(["household-command", "household-finance-ledger-transformation"].map(async context => {
        const matches = await raw.collection("commandReceipts/" + context + "/receipts").where("householdId", "==", householdId).get();
        expect(matches.size).toBe(1);
        const row = matches.docs[0];
        expect(row.get("status")).toBe("completed");
        expect(row.get("result")).toBeUndefined();
        expect(row.get("privateFieldsV1.result")).toEqual(expect.any(String));
        return db.doc(row.ref.path);
      }));
      const [transaction, outer, inner, ...sources] = await withDeviceOperation(db, uid, device,
        () => db.getAll(db.doc(mergedRow.ref.path), ...receipts, ...paths.map(path => db.doc(path))));
      for (const [index, { merchant, amountInWon }] of originals.entries()) {
        expect(sources[index].data()).toMatchObject({ merchant, amountInWon });
      }
      expect(transaction.data()).toMatchObject({ amountInWon: 4600, lifecycleState: "active",
        mergedFrom: originals.map(item => ({ amount: item.amountInWon, merchant: item.merchant })) });
      expect(outer.get("result")).toEqual(result);
      expect(inner.get("result")).toMatchObject({ kind: "success", transactionIds: [mergedId], transactions: [merged] });

      expect(await send(merge, "join", payload)).toEqual({ ...result, replayed: true });
      expect(await send(merge, "join", { ...payload, sourceTransactionId: "other" }))
        .toMatchObject({ kind: "error", code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
      expect((await ledger.get()).size).toBe(3);
      requests.length = 0;
      expect(await send("ledger.unmerge-transaction.v1", "undo", { transactionId: mergedId, expectedVersion: 1 }))
        .toMatchObject({ kind: "success", data: { transactionIds: ["first", "second"] } });
      expect(requests.flat()).toContainEqual({ path: paths[0], mode: "seal" });
      const restored = await withDeviceOperation(db, uid, device, () => db.getAll(...paths.map(path => db.doc(path))));
      for (const [index, { merchant, amountInWon }] of originals.entries()) {
        expect(restored[index].data()).toMatchObject({ lifecycleState: "active", aggregateVersion: 3, merchant, amountInWon });
      }
      expect((await ledger.doc(mergedId).get()).get("lifecycleState")).toBe("deleted");
      expect(errors).toEqual([]);
      expect(kms).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.unstubAllEnvs();
      await deleteApp(app);
    }
  }, 45000);
});
