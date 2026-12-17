import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, restoreArchive, scan, writeArchive } from "./household-privacy.mjs";
import { HouseholdKeys } from "../lib/adapters/firebase/privacy/householdKeys.js";
import { createHouseholdCodec } from "../lib/adapters/firebase/privacy/householdPrivacy.js";

test("가구별 백업 복구, 동시수정 보존, 재개, 이관 후 전수 대조", async () => {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? "", /^(127\.0\.0\.1|localhost):[0-9]+$/);
  const project = "demo-household-migrate";
  const app = initializeApp({ projectId: project }, project);
  const db = getFirestore(app);
  const home = db.collection("households").doc(randomUUID());
  const id = home.id;
  const folder = await mkdtemp(join(tmpdir(), "hh-sealed-"));
  const file = join(folder, "backup.hhb");
  const secretKeys = new Map();
  const kms = {
    wrap: async (_id, key) => {
      const name = randomUUID();
      secretKeys.set(name, key);
      return name;
    },
    unwrap: async (_id, encoded) => secretKeys.get(encoded),
  };
  try {
    const keys = new HouseholdKeys(db, kms);
    const metadata = await keys.createMetadata(id);
    const codec = createHouseholdCodec(keys);
    const receipt = db.collection("commandReceipts").doc("portfolio").collection("receipts").doc(id);
    const ledger = home.collection("ledgerTransactions").doc("legacy");
    const foreign = db.collection("households").doc("other").collection("ledgerTransactions").doc("ledger");
    const records = { amountInWon: 7500, merchant: "가계부 가상 식당", memo: "메모", createdAt: Timestamp.now() };
    await ledger.set(records);
    await foreign.set(records);
    await receipt.set({ householdId: id, result: { amountInWon: 7500 } });
    await home.set(metadata);
    const { pending } = await scan(db, home, codec);
    assert.equal(pending.length, 2);
    await writeArchive(file, kms, project, id, metadata, pending);
    assert.equal((await readFile(file, "utf8")).includes(records.merchant), false);
    await assert.rejects(restoreArchive(file, kms, project, "other"));
    const restored = await restoreArchive(file, kms, project, id);
    assert.deepEqual(restored, { metadata, rows: pending });
    await ledger.update({ amountInWon: 8800 });
    await assert.rejects(migrate(db, home, codec, restored.rows), /CONCURRENT_CHANGE/);
    const recovery = await scan(db, home, codec);
    await migrate(db, home, codec, recovery.pending);
    assert.equal((await scan(db, home, codec)).pending.length, 0);
    assert.equal((await ledger.get()).get("amountInWon"), undefined);
    assert.equal((await receipt.get()).get("result"), undefined);
    assert.equal((await foreign.get()).get("amountInWon"), 7500);
    const row = await codec.decode(ledger.path, (await ledger.get()).data());
    assert.equal(row.amountInWon, 8800);
    assert.equal(row.merchant, records.merchant);
  } finally {
    await rm(file, { force: true });
    await rmdir(folder);
    await deleteApp(app);
  }
});
