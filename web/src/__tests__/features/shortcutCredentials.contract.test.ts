import { shortcutAuthorizationValue, shortcutConnectionValue } from '@/features/payment-capture/application/shortcutCredentials';

describe('iPhone 단축어 설치 인증값 계약', () => {
  it('가져오기 질문에 붙여넣을 값은 Authorization 헤더 전체다', () => {
    const credential = 'hca-shortcut.v1.credential-id.secret';

    expect(shortcutAuthorizationValue(credential)).toBe(`Bearer ${credential}`);
  });

  const raw = 'hca-shortcut.v1.1cb48367-ba4b-4c47-986a-3333a0451300.' + 'Ab0-_'.repeat(8) + '0aA';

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
