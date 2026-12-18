import {
  DocumentReference, FieldPath,
  type BulkWriter, type CollectionReference, type DocumentData, type DocumentSnapshot,
  type Firestore, type Query, type QueryDocumentSnapshot, type QuerySnapshot, type ReadOptions,
  type SetOptions, type Transaction, type WriteBatch,
} from "firebase-admin/firestore";

export interface FirestoreCodec {
  encode(path: string, data: DocumentData, mode: "set" | "merge" | "update" | "create", repair?: RepairSource, transaction?: Transaction): Promise<DocumentData>;
  decode(path: string, data: DocumentData, projected?: boolean): Promise<DocumentData>;
}

export interface RepairSource {
  readonly snapshot: DocumentSnapshot;
  readonly original: DocumentData;
}

// 원래 문서는 SDK에 전달하지 않습니다. 보호 대상일 때만 코덱이 필요한 값을 꺼냅니다.
const repairs = new WeakMap<DocumentData, RepairSource>();
export function updateWithPlaintextRepair(transaction: Transaction, source: RepairSource, changes: DocumentData) {
  const patch = { ...changes };
  repairs.set(patch, source);
  transaction.update(source.snapshot.ref, patch);
}

const privateFields = "privateFieldsV1";
const encryptedNames = new WeakMap<DocumentSnapshot, readonly string[]>();

/** 복호화 값이 같아도 이전 평문은 암호화 저장에서 제외하면 안 됩니다. */
export function wasEncryptedField(snapshot: DocumentSnapshot, name: string): boolean {
  return encryptedNames.get(snapshot)?.includes(name) ?? false;
}

type Field = string | FieldPath;
type Mask = readonly Field[];
type Operation = "create" | "set" | "update" | "delete";

function isMap(value: unknown): value is DocumentData {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

// SDK 값(Timestamp, FieldValue, GeoPoint 등)은 직렬화하거나 일반 객체로 펼치지 않습니다.
function copy<T>(value: T, reference: (ref: DocumentReference) => DocumentReference): T {
  if (value instanceof DocumentReference) return reference(value) as T;
  if (value instanceof Date) return new Date(value) as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  if (Array.isArray(value)) return value.map(item => copy(item, reference)) as T;
  if (!isMap(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item, reference)])) as T;
}

function fieldPath(field: Field, data: DocumentData, prefix: string[] = []): string[] | undefined {
  if (typeof field === "string") return field.split(".");
  for (const [key, value] of Object.entries(data)) {
    const path = [...prefix, key];
    if (field.isEqual(new FieldPath(...path))) return path;
    if (isMap(value)) {
      const nested = fieldPath(field, value, path);
      if (nested) return nested;
    }
  }
  return undefined;
}

function valueAt(data: DocumentData, path: string[]): unknown {
  return path.reduce<unknown>((value, key) =>
    isMap(value) && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined, data);
}

// 복호화한 객체에서도 select/getAll이 지정한 하위 필드만 반환합니다.
function project(data: DocumentData, fields?: Mask): DocumentData {
  if (!fields) return data;
  const result: DocumentData = Object.create(null);
  for (const field of fields) {
    const path = fieldPath(field, data);
    if (!path) continue;
    const value = valueAt(data, path);
    if (value === undefined) continue;
    let target = result;
    for (const key of path.slice(0, -1)) target = target[key] ??= Object.create(null);
    target[path[path.length - 1]] = value;
  }
  return result;
}

function readMask(fields: Mask): Field[] {
  if (!fields.length) return [];
  // 객체는 최상위 필드 단위로 암호화합니다. SDK FieldPath의 내부 표현은 해석하지 않습니다.
  const roots = new Set<string>();
  for (const field of fields) {
    if (typeof field !== "string" || field.startsWith(privateFields)) {
      return [...fields, privateFields, "privateHouseholdIdV1"];
    }
    roots.add(privateFields + "." + field.split(".")[0]);
  }
  return [...fields, ...roots, "privateHouseholdIdV1"];
}

/** Admin SDK의 동기 참조/쓰기 API를 유지하고 실제 I/O 경계에서만 코덱을 기다립니다. */
export function protectedFirestore(raw: Firestore, codec: FirestoreCodec): Firestore {
  const originals = new WeakMap<object, object>();
  const projections = new WeakMap<Query, Mask>();
  function unwrap<T>(value: T): T {
    return (originals.get(value as object) as T | undefined) ?? value;
  }

  // 반환된 참조와 커서가 SDK의 instanceof 및 동일성 검사를 통과하도록 원본을 보존합니다.
  function wrap<T extends object>(target: T, operations: object): T {
    const proxy = new Proxy(target, {
      get(source, key) {
        if (Object.prototype.hasOwnProperty.call(operations, key)) return Reflect.get(operations, key);
        const value = Reflect.get(source, key);
        if (typeof value !== "function" || typeof key !== "string") return value;
        if (key === "isEqual") return (other: unknown) => value.call(source, unwrap(other));
        if (["constructor", "toString", "settings", "terminate"].includes(key)) return value.bind(source);
        // 새 SDK 경로가 평문 저장 우회로가 되지 않도록 명시적으로 지원하는 메서드만 허용합니다.
        return () => { throw new Error(`PROTECTED_FIRESTORE_UNSUPPORTED:${key}`); };
      },
    });
    originals.set(proxy, target);
    return proxy;
  }

  async function snapshot<T extends DocumentSnapshot>(source: T, mask?: Mask): Promise<T> {
    const stored = source.data();
    const data = stored === undefined ? undefined : project(await codec.decode(source.ref.path, stored, !!mask), mask);
    const result = wrap(source, {
      ref: document(source.ref),
      data: () => copy(data, document),
      get(field: Field) {
        const path = data && fieldPath(field, data);
        return path && data ? copy(valueAt(data, path), document) : undefined;
      },
    });
    // 원본 필드의 보호 여부는 시세·정기지출 계획을 다시 저장할 때만 필요합니다.
    if (stored?.[privateFields] && /\/(?:assets|positions|recurringPlans)\/[^/]+$|^recurring_expenses\//.test(source.ref.path)) {
      encryptedNames.set(result, Object.keys(stored[privateFields]));
    }
    return result;
  }

  async function results(source: QuerySnapshot, query: Query): Promise<QuerySnapshot> {
    const docs = await Promise.all(source.docs.map(doc => snapshot(doc, projections.get(query))));
    return wrap(source, {
      query, docs,
      forEach(callback: (doc: QueryDocumentSnapshot) => void, thisArg?: unknown) {
        for (const doc of docs) callback.call(thisArg, doc);
      },
      docChanges: () => source.docChanges().map(change => ({
        type: change.type, oldIndex: change.oldIndex, newIndex: change.newIndex, doc: docs[change.newIndex],
      })),
    });
  }

  function getAll(reader: Firestore | Transaction) {
    return async (...targets: (DocumentReference | ReadOptions)[]) => {
      const last = targets[targets.length - 1];
      const mask = last && "fieldMask" in last ? last.fieldMask : undefined;
      const args = targets.map(unwrap);
      if (mask) args[args.length - 1] = { ...last, fieldMask: readMask(mask) };
      return Promise.all((await reader.getAll(...args)).map(doc => snapshot(doc, mask)));
    };
  }

  function query(source: Query, mask?: Mask): Query {
    const chain = (method: "where" | "orderBy" | "limit" | "limitToLast" | "offset"
      | "startAfter" | "startAt" | "endBefore" | "endAt") => (...args: unknown[]) =>
      query(Reflect.apply(source[method], source, args.map(unwrap)), mask);
    const collection = source as CollectionReference;
    const result = wrap(source, {
      get firestore() { return database; },
      get parent() { return collection.parent && document(collection.parent); },
      doc: (id?: string) => document(id === undefined ? collection.doc() : collection.doc(id)),
      listDocuments: async () => (await collection.listDocuments()).map(document),
      async add(data: DocumentData) {
        const ref = document(collection.doc());
        await ref.create(data);
        return ref;
      },
      where: chain("where"), orderBy: chain("orderBy"), limit: chain("limit"),
      limitToLast: chain("limitToLast"), offset: chain("offset"),
      startAfter: chain("startAfter"), startAt: chain("startAt"),
      endBefore: chain("endBefore"), endAt: chain("endAt"),
      select: (...fields: Field[]) => query(source.select(...readMask(fields)), fields),
      get: async () => results(await source.get(), result),
    });
    if (mask) projections.set(result, mask);
    return result;
  }

  async function prepare(method: Operation, ref: DocumentReference, args: unknown[], repair?: RepairSource, transaction?: Transaction): Promise<unknown[]> {
    if (method === "delete") return args;
    if (method === "update" && !isMap(args[0])) {
      const condition = args.length % 2 ? [args.pop()] : [];
      const entries: [string, unknown][] = [];
      for (let i = 0; i < args.length; i += 2) {
        const key = args[i];
        if (typeof key !== "string") throw new Error("PROTECTED_FIRESTORE_UPDATE_REQUIRES_STRING_PATH");
        entries.push([key, args[i + 1]]);
      }
      args = [Object.fromEntries(entries), ...condition];
    }
    const [data, ...options] = args;
    if (!isMap(data)) throw new Error("PROTECTED_FIRESTORE_DOCUMENT_REQUIRED");
    const setting = method === "set" ? options[0] as SetOptions | undefined : undefined;
    const mask = setting && "mergeFields" in setting ? setting.mergeFields : undefined;
    const mode = mask || (setting && "merge" in setting && setting.merge) ? "merge" : method;
    const selected = mask ? copy(project(data, mask), unwrap) : data;
    const encoded = await codec.encode(ref.path, selected, mode, repair, transaction);
    if (mask && isMap(encoded[privateFields])) {
      // mergeFields는 선택된 map 전체를 교체합니다. 다른 암호문은 반드시 남겨 둡니다.
      for (const field of mask) {
        const path = fieldPath(field, selected);
        if (path && path.length > 1 && Object.prototype.hasOwnProperty.call(encoded[privateFields], path[0])) {
          throw new Error("PRIVATE_NESTED_MERGE_UNSUPPORTED");
        }
      }
      const added = Object.keys(encoded[privateFields]).map(key => `${privateFields}.${key}`);
      if ("privateHouseholdIdV1" in encoded) added.push("privateHouseholdIdV1");
      return [encoded, { ...setting, mergeFields: [...mask, ...added] }];
    }
    return [encoded, ...options];
  }

  function document(source: DocumentReference): DocumentReference {
    const write = (method: Operation) => async (...args: unknown[]) =>
      Reflect.apply(source[method], source, await prepare(method, source, copy(args, unwrap)));
    return wrap(source, {
      get firestore() { return database; },
      get parent() { return query(source.parent); },
      collection: (name: string) => query(source.collection(name)),
      listCollections: async () => (await source.listCollections()).map(item => query(item)),
      get: async () => snapshot(await source.get()),
      create: write("create"), set: write("set"), update: write("update"), delete: write("delete"),
    });
  }

  function staged<T extends Transaction | WriteBatch>(source: T) {
    const pending: (() => Promise<() => void>)[] = [];
    let closed = false;
    function stage(method: Operation) {
      return (ref: DocumentReference, ...args: unknown[]) => {
        if (closed) throw new Error("PROTECTED_FIRESTORE_WRITE_CLOSED");
        const repair = method === "update" ? repairs.get(args[0] as DocumentData) : undefined;
        const input = copy(args, unwrap);
        pending.push(async () => {
          const encoded = await prepare(method, ref, input, repair, "get" in proxy ? proxy : undefined);
          return () => Reflect.apply(source[method], source, [unwrap(ref), ...encoded]);
        });
        return proxy;
      };
    }
    async function flush() {
      if (closed) throw new Error("PROTECTED_FIRESTORE_WRITE_CLOSED");
      closed = true;
      // 코덱 실패 시 하나도 제출하지 않습니다. 성공하면 호출 순서대로 같은 SDK 원자 작업에 추가합니다.
      const writes = await Promise.all(pending.map(prepareWrite => prepareWrite()));
      for (const write of writes) write();
    }
    function checkRead() {
      if (pending.length) throw new Error("Firestore transactions require all reads to be executed before all writes.");
    }
    const proxy = wrap(source, {
      create: stage("create"), set: stage("set"), update: stage("update"), delete: stage("delete"),
      ...("commit" in source && !("get" in source) ? {
        commit: async () => { await flush(); return source.commit(); },
      } : {
        async get(target: Query | DocumentReference) {
          checkRead();
          const reader = source as Transaction;
          return "collection" in target
            ? snapshot(await reader.get(unwrap(target)))
            : results(await reader.get(unwrap(target)), target);
        },
        getAll(...targets: (DocumentReference | ReadOptions)[]) {
          checkRead();
          return getAll(source as Transaction)(...targets);
        },
      }),
    });
    return { proxy, flush };
  }

  function bulk(source: BulkWriter): BulkWriter {
    let pending = Promise.resolve();
    let closed = false;
    function write(method: Operation) {
      return (ref: DocumentReference, ...args: unknown[]) => {
        if (closed) throw new Error("PROTECTED_FIRESTORE_WRITE_CLOSED");
        const input = copy(args, unwrap);
        const submission = pending.then(async () => {
          const encoded = await prepare(method, ref, input);
          return { result: Reflect.apply(source[method], source, [unwrap(ref), ...encoded]) };
        });
        // close/flush는 제출 완료까지 기다리며 각 쓰기 실패는 개별 Promise로 전달합니다.
        pending = submission.then(() => undefined, () => undefined);
        return submission.then(({ result }) => result);
      };
    }
    return wrap(source, {
      create: write("create"), set: write("set"), update: write("update"), delete: write("delete"),
      flush: async () => { await pending; return source.flush(); },
      close: async () => { closed = true; await pending; return source.close(); },
    });
  }

  const database: Firestore = wrap(raw, {
    doc: (path: string) => document(raw.doc(path)),
    collection: (path: string) => query(raw.collection(path)),
    collectionGroup: (id: string) => query(raw.collectionGroup(id)),
    listCollections: async () => (await raw.listCollections()).map(item => query(item)),
    getAll: getAll(raw),
    batch: () => staged(raw.batch()).proxy,
    bulkWriter: (options?: Parameters<Firestore["bulkWriter"]>[0]) => bulk(raw.bulkWriter(options)),
    runTransaction<T>(operation: (transaction: Transaction) => Promise<T>,
      options?: Parameters<Firestore["runTransaction"]>[1]) {
      return raw.runTransaction(async transaction => {
        const { proxy, flush } = staged(transaction);
        const value = await operation(proxy);
        await flush();
        return value;
      }, options);
    },
  });
  return database;
}
