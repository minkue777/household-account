import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createHouseholdFieldDecryptor, createInboxReceiver } from "../../../../web/src/platform/privacy/deviceInbox";
import { openQuickEditFields, sealCaptureFields } from "../../../src/adapters/firebase/privacy/fieldCipher";

it("앱의 승인별 난수로 쓴 거래와 수정 결과를 기존 웹 키로 읽고, 나머지 자료에는 접근하지 못한다", async () => {
  const household = "sample";
  const key = await crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), "HKDF", false, ["deriveKey"]);
  const { publicKey } = await createInboxReceiver(key, household);
  const grant = { token: randomBytes(32).toString("hex"), uid: "one", memberId: "a", membershipGeneration: "first",
    transactionId: "capture-" + "a".repeat(48) };
  const path = `households/${household}/ledgerTransactions/${grant.transactionId}`;
  const open = createHouseholdFieldDecryptor(key, household);
  const aad = new TextEncoder().encode(JSON.stringify(["household-field-v1", household, path, "memo"]));
  const seal = (memo: string) => sealCaptureFields(publicKey, household, path, { memo }, grant);
  const first = seal("최초 승인");
  expect(seal("최초 승인").memo).not.toBe(first.memo);
  for (const memo of ["최초 승인", "수정한 값"]) {
    const fields = seal(memo);
    const bytes = new Uint8Array(Buffer.from(fields.memo, "base64"));
    expect(JSON.parse(new TextDecoder().decode(await open(aad, bytes.slice(0, 16), bytes.slice(16))))).toBe(memo);
    expect(openQuickEditFields(publicKey, grant, household, path, fields)).toEqual({ memo });
  }
  for (const invalid of [{ uid: "two" }, { memberId: "b" }, { membershipGeneration: "second" },
    { token: randomBytes(32).toString("hex") }, { transactionId: "other" }]) {
    expect(() => openQuickEditFields(publicKey, { ...grant, ...invalid }, household, path, first)).toThrow();
  }
  expect(() => openQuickEditFields(publicKey, grant, household, path + "2", first)).toThrow();
  expect(() => openQuickEditFields(publicKey, grant, household, path, { merchant: first.memo })).toThrow();
  const normal = sealCaptureFields(publicKey, household, path, { memo: "다른 경로" });
  expect(() => openQuickEditFields(publicKey, grant, household, path, normal)).toThrow();
});
