import { clearClientSessionScope, setClientSessionScope } from '@/composition/clientSessionScope';
jest.mock('@/platform/android-host/androidHostBridge', () => ({
  isAndroidHostAvailable: () => true,
}));

jest.mock('@/lib/authService', () => ({
  getCurrentUser: jest.fn(),
  refreshAndroidWebAuth: jest.fn(),
  restoreAndroidHostAuth: jest.fn(),
}));

import {
  getCurrentUser,
  refreshAndroidWebAuth,
  restoreAndroidHostAuth,
} from '@/lib/authService';
import {
  REMOTE_SESSION_RECOVERED_EVENT,
  withFirebaseCallableRecovery,
} from '@/platform/functions-api/firebaseCallableRecovery';

const mockGetCurrentUser = jest.mocked(getCurrentUser);
const mockRefreshAndroidWebAuth = jest.mocked(refreshAndroidWebAuth);
const mockRestoreAndroidHostAuth = jest.mocked(restoreAndroidHostAuth);

describe('Android Firebase callable 인증 복구 계약', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('unauthenticated이면 Native 세션을 복구하고 같은 요청을 한 번 재시도한다', async () => {
    const user = { uid: 'uid-1' };
    mockGetCurrentUser.mockReturnValue(user as never);
    mockRefreshAndroidWebAuth.mockResolvedValue({ user } as never);
    const operation = jest.fn()
      .mockRejectedValueOnce({ code: 'functions/unauthenticated' })
      .mockResolvedValueOnce('accepted');
    const recovered = jest.fn();
    window.addEventListener(REMOTE_SESSION_RECOVERED_EVENT, recovered);

    await expect(withFirebaseCallableRecovery(operation)).resolves.toBe('accepted');

    expect(operation).toHaveBeenCalledTimes(2);
    expect(mockRefreshAndroidWebAuth).toHaveBeenCalledWith(user);
    expect(mockRestoreAndroidHostAuth).not.toHaveBeenCalled();
    expect(recovered).toHaveBeenCalledTimes(1);
    window.removeEventListener(REMOTE_SESSION_RECOVERED_EVENT, recovered);
  });

  it('동시에 만료된 두 명령은 인증을 한 번만 갱신하고 각 요청을 한 번씩 재전송한다', async () => {
    const user = { uid: 'uid-1' };
    mockGetCurrentUser.mockReturnValue(user as never);
    mockRefreshAndroidWebAuth.mockResolvedValue({ user } as never);
    const expired = { code: 'functions/unauthenticated' };
    const operations = ['a', 'b'].map(id => jest.fn().mockRejectedValueOnce(expired).mockResolvedValue(id));
    await expect(Promise.all(operations.map(operation => withFirebaseCallableRecovery(operation)))).resolves.toEqual(['a', 'b']);
    expect(mockRefreshAndroidWebAuth).toHaveBeenCalledTimes(1);
    for (const operation of operations) expect(operation).toHaveBeenCalledTimes(2);
  });

  it('복구 실패 뒤 다음 요청은 새 인증 시도를 할 수 있다', async () => {
    const user = { uid: 'uid-1' };
    mockGetCurrentUser.mockReturnValue(user as never);
    mockRefreshAndroidWebAuth.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ user } as never);
    const expired = { code: 'functions/unauthenticated' };
    const call = jest.fn().mockRejectedValueOnce(expired).mockRejectedValueOnce(expired).mockResolvedValue('ok');
    await expect(withFirebaseCallableRecovery(call)).rejects.toThrow('offline');
    await expect(withFirebaseCallableRecovery(call)).resolves.toBe('ok');
    expect(mockRefreshAndroidWebAuth).toHaveBeenCalledTimes(2);
  });

  it('업무 permission-denied는 인증 문제로 오인해 재시도하지 않는다', async () => {
    const failure = { code: 'functions/permission-denied' };
    const operation = jest.fn().mockRejectedValue(failure);

    await expect(withFirebaseCallableRecovery(operation)).rejects.toBe(failure);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(mockRefreshAndroidWebAuth).not.toHaveBeenCalled();
    expect(mockRestoreAndroidHostAuth).not.toHaveBeenCalled();
  });
});

describe('가구 전환과 인증 복구가 겹치는 경우', () => {
  const actor = { householdId: 'h', memberId: 'm', principalUid: 'u', sessionGeneration: 1 };
  const next = () => setClientSessionScope({ ...actor, sessionGeneration: 2 });
  const listener = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    mockRefreshAndroidWebAuth.mockReset();
    setClientSessionScope(actor);
    mockGetCurrentUser.mockReturnValue({ uid: 'u' } as never);
    window.addEventListener(REMOTE_SESSION_RECOVERED_EVENT, listener);
  });
  afterEach(() => {
    clearClientSessionScope();
    window.removeEventListener(REMOTE_SESSION_RECOVERED_EVENT, listener);
  });

  it.each(['응답 전', '복구 중', '다른 UID', '복구 이벤트', '인증 해제'])('%s 변경 시 재전송을 막는다', async phase => {
    const operation = jest.fn().mockRejectedValueOnce({ code: 'functions/unauthenticated' }).mockResolvedValue('late');
    if (phase === '복구 이벤트') listener.mockImplementationOnce(next);
    mockRefreshAndroidWebAuth.mockImplementationOnce(async () => {
      if (phase === '복구 중') next();
      return { user: { uid: phase === '다른 UID' ? 'new' : 'u' } } as never;
    });
    const pending = withFirebaseCallableRecovery(operation);
    if (phase === '응답 전') next();
    if (phase === '인증 해제') clearClientSessionScope();
    await expect(pending).rejects.toThrow('SESSION_CHANGED');
    expect(operation).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(phase === '복구 이벤트' ? 1 : 0);
    if (phase === '응답 전' || phase === '인증 해제') expect(mockRefreshAndroidWebAuth).not.toHaveBeenCalled();
  });

  it('이전 가구의 성공 응답도 새 화면에 반환하지 않는다', async () => {
    const pending = withFirebaseCallableRecovery(async () => '이전 가구');
    next();
    await expect(pending).rejects.toThrow('SESSION_CHANGED');
  });
});
