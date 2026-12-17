/**
 * Web read-side 전용 Firestore 경계입니다.
 *
 * 이 모듈은 Query/listener API만 노출합니다. Command 측 변경 API와
 * transaction/batch API는 Functions 경계를 거치도록 의도적으로 제외합니다.
 */
import {
  getDoc as firebaseGetDoc, getDocs as firebaseGetDocs,
  getDocFromServer as firebaseGetDocFromServer, getDocsFromServer as firebaseGetDocsFromServer,
  onSnapshot as firebaseOnSnapshot, Timestamp,
  type DocumentData, type DocumentReference, type DocumentSnapshot,
  type FirestoreError, type Query, type QuerySnapshot, type SnapshotListenOptions,
} from 'firebase/firestore';
import { requestRemoteSessionRecovery } from '@/platform/functions-api/firebaseCallableRecovery';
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
