import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import type { Transaction } from "firebase-admin/firestore";
import { usesDeviceKey } from "./deviceOnly";

// 기존 무작위 salt 16바이트와 구분합니다. 뒤에 X25519 임시 공개키 32바이트를 붙입니다.
const marker = Buffer.from("hca-x25519-v1!!!");
export type QuickEditGrant = {
  token: string; uid: string; memberId: string; membershipGeneration: string; transactionId: string;
};
const writers = new WeakMap<Transaction, {
  householdId: string; publicKey: string; grant?: QuickEditGrant; balancePath?: string;
}>();

/** 회원과 가구 수신 공개키를 확인한 결제 트랜잭션만 새 문서를 봉인할 수 있습니다. */
export function enableCaptureWrites(tx: Transaction, householdId: string, publicKey: string, grant?: QuickEditGrant) {
  if (!usesDeviceKey(householdId) || writers.has(tx) || !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
      Buffer.from(publicKey, "base64url").toString("base64url") !== publicKey) {
    throw new Error("PRIVATE_CAPTURE_SCOPE_INVALID");
  }
  writers.set(tx, { householdId, publicKey, grant });
}

// 잔액 덮어쓰기는 수신자를 확인한 별도 트랜잭션의 문서 한 건에 한정합니다.
export function enableAndroidBalanceWrite(tx: Transaction, householdId: string, publicKey: string, viewer: string) {
  enableCaptureWrites(tx, householdId, publicKey);
  writers.get(tx)!.balancePath = `households/${householdId}/localCurrencyBalances/android-${viewer}`;
}

export function captureWriteKey(tx: Transaction | undefined, id: string, path: string, mode: string) {
  const writer = tx && writers.get(tx);
  if (!writer) return;
  const [root, owner, collection, doc, extra] = path.split("/");
  const local = root === "households" && owner === id && !!doc && extra === undefined;
  const target = local && ["ledgerTransactions", "captureRecords", "ledgerDedupKeys"].includes(collection);
  const receipt = /^commandReceipts\/payment-capture-ledger\/receipts\/[^/]+$/.test(path);
  const permitted = writer.balancePath
    ? mode === "set" && path === writer.balancePath && local
    : mode === "create" && (target || receipt);
  if (!usesDeviceKey(id) || writer.householdId !== id || !permitted) {
    throw new Error("PRIVATE_CAPTURE_SCOPE_INVALID");
  }
  const grant = writer.grant;
  return { publicKey: writer.publicKey, grant: grant && collection === "ledgerTransactions" &&
    doc === grant.transactionId ? grant : undefined };
}

export function fieldPrefix(bytes: Buffer) {
  return bytes.subarray(0, bytes.subarray(0, marker.length).equals(marker) ? 48 : 16);
}

export function validFieldPrefix(bytes: Buffer) {
  return bytes.subarray(0, marker.length).equals(marker) ? bytes.length === 48 : bytes.length === 16;
}

function peer(raw: string) {
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw }, format: "jwk" });
}

function privateKeyFromSeed(seed: Buffer) {
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed]);
  try { return createPrivateKey({ key: der, format: "der", type: "pkcs8" }); }
  finally { seed.fill(0); der.fill(0); }
}

// APK가 이번 승인에만 만든 난수입니다. 문서 경로와 가입 세대가 달라지면 같은 난수도 사용할 수 없습니다.
// 수신자는 기존 X25519 형식 그대로 읽습니다. 난수와 송신 개인키는 DB에 남기지 않습니다.
function editSender(publicKey: string, path: string, grant: QuickEditGrant) {
  const { token, uid, memberId, membershipGeneration, transactionId } = grant;
  if (!/^[a-f0-9]{64}$/.test(token) || !uid || !memberId || !membershipGeneration || !transactionId || !path) {
    throw new Error("PRIVATE_CAPTURE_SCOPE_INVALID");
  }
  const info = Buffer.from(JSON.stringify(["android-quick-edit-v1", uid, memberId, membershipGeneration, transactionId, path]));
  const seed = Buffer.from(hkdfSync("sha256", Buffer.from(token, "hex"), Buffer.from(publicKey, "base64url"), info, 32));
  const privateKey = privateKeyFromSeed(seed);
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

/** 문서마다 별도 키쌍을 쓰고 각 필드는 경로와 이름에 묶인 AES 키와 무작위 IV로 보호합니다. */
export function createFieldWriter(publicKey: string, path: string, grant?: QuickEditGrant) {
  const pair = grant ? editSender(publicKey, path, grant) : generateKeyPairSync("x25519");
  const ephemeral = Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url");
  const shared = diffieHellman({ privateKey: pair.privateKey, publicKey: peer(publicKey) });
  return {
    prefix: Buffer.concat([marker, ephemeral]),
    derive: (aad: Buffer) => Buffer.from(hkdfSync("sha256", shared, ephemeral, aad, 32)),
    close: () => shared.fill(0),
  };
}

// 기존 방식으로 가구 키를 연 계정과 복구 도구도 같은 수신 키로 읽습니다.
export function deriveReceivedField(key: Buffer, id: string, prefix: Buffer, aad: Buffer) {
  const info = Buffer.from(JSON.stringify(["device-inbox-private-v1", id]));
  const seed = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(32), info, 32));
  const ephemeral = prefix.subarray(marker.length);
  const shared = diffieHellman({ privateKey: privateKeyFromSeed(seed), publicKey: peer(ephemeral.toString("base64url")) });
  try { return Buffer.from(hkdfSync("sha256", shared, ephemeral, aad, 32)); }
  finally { shared.fill(0); }
}
