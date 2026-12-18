import { httpsCallable } from 'firebase/functions';
import type { ClientSessionScope } from '@/composition/clientSessionScope';
import { checkDeviceSession } from './devicePrivacy';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';

export async function answerDeviceWork(scope: ClientSessionScope, session: string, messageId: string, answer: string) {
  checkDeviceSession(scope);
  const call = httpsCallable<unknown, { action: string }>(getFidSafeFirebaseFunctions(), 'syncDevicePrivacy', { timeout: 15000 });
  const { data } = await call({ action: 'answer', householdId: scope.householdId, memberId: scope.memberId, session, messageId, answer });
  checkDeviceSession(scope);
  if (data?.action !== 'answer') throw new Error('DEVICE_ANSWER_FAILED');
}
