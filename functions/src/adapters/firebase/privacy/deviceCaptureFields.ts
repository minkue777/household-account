import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import type { Transaction } from "firebase-admin/firestore";
import { usesDeviceKey } from "./deviceOnly";

// 기존 무작위 salt 16바이트와 구분합니다. 뒤에 X25519 임시 공개키 32바이트를 붙입니다.
const marker = Buffer.from("hca-x25519-v1!!!");
const writers = new WeakMap<Transaction, { householdId: string; publicKey: string }>();

/** 회원과 가구 수신 공개키를 확인한 결제 트랜잭션만 새 문서를 봉인할 수 있습니다. */
export function enableCaptureWrites(tx: Transaction, householdId: string, publicKey: string) {
  if (!usesDeviceKey(householdId) || writers.has(tx) || !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
      Buffer.from(publicKey, "base64url").toString("base64url") !== publicKey) {
    throw new Error("PRIVATE_CAPTURE_SCOPE_INVALID");
  }
  writers.set(tx, { householdId, publicKey });
}

export function captureWriteKey(tx: Transaction | undefined, id: string, path: string, mode: string) {
  const writer = tx && writers.get(tx);
  if (!writer) return;
  const [root, owner, collection, doc, extra] = path.split("/");
  const local = root === "households" && owner === id && !!doc && extra === undefined;
  const target = local && ["ledgerTransactions", "captureRecords", "ledgerDedupKeys"].includes(collection);
  const receipt = /^commandReceipts\/payment-capture-ledger\/receipts\/[^/]+$/.test(path);
  const balance = mode === "merge" && (/^balances\/[^/]+$/.test(path) ||
    (local && collection === "localCurrencyBalances"));
  const balanceReceipt = mode === "set" && local && collection === "balanceObservationReceipts";
  if (!usesDeviceKey(id) || writer.householdId !== id ||
      !(balance || balanceReceipt || (mode === "create" && (target || receipt)))) {
    throw new Error("PRIVATE_CAPTURE_SCOPE_INVALID");
  }
  return writer.publicKey;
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

/** 문서마다 새 키쌍을 만들고 각 필드는 경로와 이름에 묶인 별도의 AES 키로 씁니다. */
export function createFieldWriter(publicKey: string) {
  const pair = generateKeyPairSync("x25519");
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
  const der = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed]);
  const ephemeral = prefix.subarray(marker.length);
  try {
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const shared = diffieHellman({ privateKey, publicKey: peer(ephemeral.toString("base64url")) });
    try { return Buffer.from(hkdfSync("sha256", shared, ephemeral, aad, 32)); }
    finally { shared.fill(0); }
  } finally { seed.fill(0); der.fill(0); }
}
