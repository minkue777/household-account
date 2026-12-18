import type { ClientSessionScope } from '@/composition/clientSessionScope';

export interface StoredMonth {
  month: string;
  digest: string;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

export const maxMonths = 120;
export const maxBytes = 8_000_000;
const STORE = 'months';
const CURRENT = 'current';
let database: Promise<IDBDatabase> | undefined;
let generation = 0;

function openDatabase() {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('household-device-ledger', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onerror = request.onblocked = () => reject();
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = db.onclose = () => { db.close(); database = undefined; };
        resolve(db);
      };
    });
    void database.catch(() => { database = undefined; });
  }
  return database;
}

async function bounded<T>(task: Promise<T>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<undefined>(resolve => {
      timeout = setTimeout(() => resolve(undefined), 120);
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

// WebKit은 쓰기 직후 페이지가 닫히면 아직 커밋되지 않은 사본을 버릴 수 있습니다.
function write(db: IDBDatabase, change: (store: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject();
    change(tx.objectStore(STORE));
    tx.commit?.();
  });
}

/** 로그아웃이나 사용자 전환 전에 시작한 읽기는 이후 새 캐시를 쓸 수 없습니다. */
export async function clearDeviceLedgerCache() {
  generation++;
  await bounded(openDatabase().then(db => write(db, store => store.clear())));
}

function validMonths(entries: Map<string, StoredMonth>) {
  if (!(entries instanceof Map) || entries.size > maxMonths) return false;
  let bytes = 0;
  for (const [id, entry] of Array.from(entries)) {
    if (!entry || typeof id !== 'string' || !/^(expense|income)\/\d{4}-(0[1-9]|1[0-2])$/.test(id)
      || entry.month !== id.split('/')[1] || typeof entry.digest !== 'string' || !/^[0-9a-f]{64}$/.test(entry.digest)
      || !(entry.iv instanceof Uint8Array) || entry.iv.length !== 12
      || !(entry.ciphertext instanceof ArrayBuffer) || entry.ciphertext.byteLength <= 16) return false;
    bytes += entry.ciphertext.byteLength + entry.iv.byteLength;
  }
  return bytes <= maxBytes;
}

async function load(scope: ClientSessionScope, active: () => boolean) {
  const identity = new TextEncoder().encode(JSON.stringify([scope.principalUid, scope.memberId, scope.householdId]));
  const [db, hash] = await Promise.all([openDatabase(), crypto.subtle.digest('SHA-256', identity)]);
  const owner = btoa(String.fromCharCode(...Array.from(new Uint8Array(hash))));
  const entries = await new Promise<Map<string, StoredMonth>>((resolve, reject) => {
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
    const request = store.get(CURRENT);
    request.onerror = () => reject();
    request.onsuccess = () => {
      const saved = request.result;
      if (saved?.owner === owner && validMonths(saved.entries)) return resolve(saved.entries);
      if (saved && active()) store.clear();
      resolve(new Map());
    };
  });
  return {
    entries,
    save(months: Map<string, StoredMonth>) {
      if (!active()) return;
      // 원본 객체나 CryptoKey를 구조화 복제하지 않고 저장할 암호문 속성만 고릅니다.
      const copy = new Map<string, StoredMonth>();
      months.forEach(({ month, digest, iv, ciphertext }, id) => copy.set(id, { month, digest, iv, ciphertext }));
      return bounded(write(db, store => {
        if (copy.size) store.put({ owner, entries: copy }, CURRENT);
        else store.clear();
      }));
    },
  };
}

/** 세션에서 최초 한 번만 읽고, 저장소가 응답하지 않으면 바로 서버 원본으로 진행합니다. */
export async function loadDeviceLedgerCache(scope: ClientSessionScope, current: () => boolean) {
  const initial = generation;
  let expired = false;
  const disk = await bounded(load(scope, () => !expired && generation === initial && current()));
  expired = !disk;
  return disk;
}
