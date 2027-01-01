import { shortcutAutoInstallUrl, shortcutConnectionValue } from '@/features/payment-capture/application/shortcutCredentials';
import sharedShortcut from '@/features/payment-capture/application/sharedShortcut.json';

describe('iPhone 단축어 설치 인증값 계약', () => {
  const raw = 'hca-shortcut.v1.1cb48367-ba4b-4c47-986a-3333a0451300.' + 'Ab0-_'.repeat(8) + '0aA';

  it('자동 연결은 운영 프로젝트의 새 iCloud 공유본에서만 활성화한다', () => {
    const saved = process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL;
    const url = 'https://www.icloud.com/shortcuts/' + 'a'.repeat(32);
    try {
      delete process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL;
      expect(shortcutAutoInstallUrl('my-family')).toBeNull();
      for (const invalid of [sharedShortcut.installUrl, url + '?x=1', url + '/', url.slice(0, -1),
        url.replace('.com/', '.com.example/'), url.replace('https:', 'http:')]) {
        process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL = invalid;
        expect(shortcutAutoInstallUrl('my-family')).toBeNull();
      }
      process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL = url;
      expect(shortcutAutoInstallUrl('demo-household')).toBeNull();
      expect(shortcutAutoInstallUrl('my-family')).toBe(url);
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL;
      else process.env.NEXT_PUBLIC_SHORTCUT_AUTO_INSTALL_URL = saved;
    }
  });

  it.each(['household-first', 'household-second'])('공용 설치본은 %s 프로젝트와 키를 한 줄에 담는다', project => {
    expect(shortcutConnectionValue(raw, project)).toBe(`${project}|${raw}`);
  });

  it.each([
    ['demo-test-project', raw], ['first-project', raw.replace('-4c47-', '-5c47-')],
    ['https://other.example', raw], ['first-project|other', raw], ['project.google.com', raw],
    ['first-project\n', raw], ['abc12', raw], ['first-project', `Bearer ${raw}`],
    ['first-project', `${raw}\n`], ['first-project', raw.slice(0, -1)], ['first-project', raw + 'A'],
    ['first-project', raw.replace('hca-', 'HCA-')], ['first-project', raw.replace('1cb', '1CB')],
    ['first-project', raw.replace('1cb48367', '123')],
  ])('잘못된 프로젝트나 키 조합 %#: 복사값을 만들지 않는다', (project, credential) => {
    expect(shortcutConnectionValue(credential, project)).toBeNull();
  });
});
