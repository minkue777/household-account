import { createSessionKey } from './deviceKeys';

// 로그인 정보나 금융 데이터를 받지 않습니다. 개인키는 내보내지 않고 CryptoKey로만 전달합니다.
void createSessionKey()
  .then(session => self.postMessage(session))
  .catch(() => self.postMessage(null));
