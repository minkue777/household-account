import { type ClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession } from '@/platform/functions-api/devicePrivacy';
import { db, doc, onDocumentSnapshot } from '@/platform/read-model/firestoreReadModel';
import { activeRecoveryKey } from './recoverySession';
import { createInboxReceiver } from './deviceInbox';
import { answerDeviceWork } from '@/platform/functions-api/deviceWorkAnswer';
import { processDeviceBatch } from './deviceWorkFields';

export async function withDeviceOperation<T>(
  scope: ClientSessionScope, request: object, execute: (payload: unknown) => Promise<T>,
): Promise<T> {
  checkDeviceSession(scope);
  const key = await activeRecoveryKey(scope);
  if (!key) throw new Error('RECOVERY_KEY_MISSING');
  const { householdId, memberId, principalUid } = scope;
  const session = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const reference = doc(db, 'households', householdId, 'deviceWork', principalUid, 'sessions', session);
  let current = true;
  let receiver: ReturnType<typeof createInboxReceiver> | undefined;
  const settling = 'action' in request && request.action === 'settle';
  const dividendSettlement = settling && !('notificationsOnly' in request);
  // 저장된 가구 키로 실제 X25519 교환이 가능한 기기만 새 결제 형식을 요청합니다.
  if (settling) {
    try {
      receiver = createInboxReceiver(key, householdId);
      await receiver;
      request = { ...request, captureFieldVersion: 1 };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'DEVICE_INBOX_UNSUPPORTED') throw error;
      receiver = undefined;
    }
    checkDeviceSession(scope);
  }
  const handled = new Set<string>();
  let abort!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { abort = reject; });
  const stop = () => { if (current) abort(new Error('DEVICE_OPERATION_FAILED')); };
  function check() {
    if (!current) throw new Error('DEVICE_SESSION_CHANGED');
    checkDeviceSession(scope);
  }
  const unsubscribe = onDocumentSnapshot(reference, { includeMetadataChanges: true }, snapshot => {
    if (!current || snapshot.metadata.fromCache || !snapshot.exists()) return;
    const { memberId: member, messageId, packet, answer } = snapshot.data();
    if (answer !== undefined || handled.has(messageId)) return;
    if (member !== memberId || typeof messageId !== 'string' || !/^[a-f0-9]{64}$/.test(messageId)) return stop();
    handled.add(messageId);
    void (async () => {
      check();
      receiver ??= createInboxReceiver(key, householdId);
      const clear = await (await receiver).open(messageId, packet);
      check();
      const aad = JSON.stringify(['device-work-v1', householdId, memberId, principalUid, session, messageId]);
      const response = await processDeviceBatch(key, householdId, aad, clear, dividendSettlement);
      check();
      await answerDeviceWork(scope, session, messageId, response);
    })().catch(stop);
  }, stop);
  try {
    check();
    const result = await Promise.race([failed, execute({ ...request, deviceOperation: { session, memberId } })]);
    check();
    return result;
  } finally {
    current = false;
    unsubscribe();
  }
}
