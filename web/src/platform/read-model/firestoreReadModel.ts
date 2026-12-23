/**
 * Web read-side 전용 Firestore 경계입니다.
 *
 * 이 모듈은 Query/listener API만 노출합니다. Command 측 변경 API와
 * transaction/batch API는 Functions 경계를 거치도록 의도적으로 제외합니다.
 */
import {
  getDoc as firebaseGetDoc, getDocs as firebaseGetDocs,
  getDocFromServer as firebaseGetDocFromServer, getDocsFromServer as firebaseGetDocsFromServer,
  onSnapshot as firebaseOnSnapshot, Timestamp, doc as firebaseDoc,
  type DocumentData, type DocumentReference, type DocumentSnapshot,
  type FirestoreError, type Query, type QuerySnapshot, type SnapshotListenOptions,
} from 'firebase/firestore';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
import { db as firestore } from '@/lib/firebase';
import { getClientSessionScope, isClientSessionWriteBlocked, type ClientSessionScope } from '@/composition/clientSessionScope';
import { requestMembershipResolution } from '@/features/access-household/application/membershipResolutionRecovery';
import { listenWithPrivateFields, readWithPrivateFields, type InitialLedgerRows } from './privateFieldSnapshots';
import type { QuerySnapshot as ServerQuerySnapshot } from './firestoreServerReadModel';

export {
  Timestamp,
  collection,
  collectionGroup,
  doc,
  limit,
  orderBy,
  startAfter,
  documentId,
  query,
  where,
  type DocumentData,
  type DocumentSnapshot,
  type FirestoreError,
  type SnapshotOptions,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';

export { db } from '@/lib/firebase';

/** 같은 가구의 현재 카테고리 암호문만 읽어 기기에 보관한 키를 검증합니다. */
export async function readRecoveryChallenge(householdId: string) {
  const ref = firebaseDoc(firestore, 'households', householdId, 'categoryCatalog', 'current');
  const data = (await firebaseGetDocFromServer(ref)).data();
  if (data?.householdId !== householdId || data.schemaVersion !== 1 || 'categories' in data ||
      typeof data.privateFieldsV1?.categories !== 'string') throw new Error('RECOVERY_CHALLENGE_INVALID');
  return { path: ref.path, fields: { categories: data.privateFieldsV1.categories as string } };
}

/** 개인 잔액은 이 기기의 키로만 엽니다. 평문과 서버 복호화 대체 경로는 사용하지 않습니다. */
export function subscribeAndroidBalance(scope: ClientSessionScope, publish: (amount?: number) => void) {
  const { householdId, memberId } = scope;
  let active = true;
  const current = () => active && scope === getClientSessionScope() && !isClientSessionWriteBlocked(scope);
  if (!current() || scope.accessMode !== 'member' || !memberId || memberId.includes('/')) return () => {};
  const ref = firebaseDoc(firestore, 'households', householdId, 'localCurrencyBalances', 'android-' + memberId);
  let revision = 0;
  const unsubscribe = firebaseOnSnapshot(ref, { includeMetadataChanges: true }, async snapshot => {
    if (!current() || snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
    const read = ++revision;
    const data = snapshot.data();
    const balanceInWon = data?.privateFieldsV1?.balanceInWon;
    if (!data || data.householdId !== householdId || !(data.updatedAt instanceof Timestamp)
      || Object.hasOwn(data, 'balanceInWon') || typeof balanceInWon !== 'string' || !balanceInWon) {
      return publish();
    }
    let amount: unknown;
    try {
      const { readLocalFields } = await import('@/platform/privacy/recoverySession');
      if (!current() || read !== revision) return;
      const { items } = await readLocalFields(scope, [{ path: ref.path, fields: { balanceInWon } }]);
      amount = items[0]?.balanceInWon;
    } catch { /* 기기에서 열 수 없으면 기존 지출 카드를 유지합니다. */ }
    if (current() && read === revision) {
      publish(typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0 ? amount : undefined);
    }
  }, () => {
    if (current()) publish();
    active = false;
  });
  return () => { active = false; unsubscribe(); };
}

export const getDoc = readWithPrivateFields(firebaseGetDoc, Timestamp);
export const getDocs = readWithPrivateFields(firebaseGetDocs, Timestamp);
export const getDocFromServer = readWithPrivateFields(firebaseGetDocFromServer, Timestamp);
export const getDocsFromServer = readWithPrivateFields(firebaseGetDocsFromServer, Timestamp);

/** Listener 종료 뒤 필요한 권한/인증 복구만 요청하고 원래 오류를 전달한다. */
function listenerError(onError?: (error: FirestoreError) => void) {
  return (error: FirestoreError) => {
    if (!requestMembershipResolution(error)
      && (error.code === 'unauthenticated' || String(error.code) === 'firestore/unauthenticated')) {
      requestRemoteSessionRecovery();
    }
    onError?.(error);
  };
}

export function onSnapshot<App extends DocumentData, Stored extends DocumentData>(
  query: Query<App, Stored>,
  options: SnapshotListenOptions,
  next: (snapshot: QuerySnapshot<App, Stored>) => void,
  onError?: (error: FirestoreError) => void,
  initial?: ServerQuerySnapshot | InitialLedgerRows | 'server-first',
): () => void {
  return listenWithPrivateFields(
    (emit, fail) => firebaseOnSnapshot(query, options, emit, fail),
    Timestamp, next, listenerError(onError), initial,
  );
}

export function onDocumentSnapshot<App extends DocumentData, Stored extends DocumentData>(
  document: DocumentReference<App, Stored>,
  options: SnapshotListenOptions,
  next: (snapshot: DocumentSnapshot<App, Stored>) => void,
  onError?: (error: FirestoreError) => void,
  ignoreInitialCache = false,
): () => void {
  return listenWithPrivateFields(
    (emit, fail) => firebaseOnSnapshot(document, options, emit, fail),
    Timestamp, next, listenerError(onError), ignoreInitialCache ? 'server-first' : undefined,
  );
}

interface TimestampLike {
  toDate(): Date;
}

export function timestampToDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'toDate' in value &&
    typeof (value as TimestampLike).toDate === 'function'
  ) {
    return (value as TimestampLike).toDate();
  }
  return undefined;
}
