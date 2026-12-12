import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configure, installationRequest, json, prepare } from './configure.mjs';

const base = fileURLToPath(new URL('./', import.meta.url));
try {
  const request = installationRequest(process.argv.slice(2), json(join(base, 'release.json')).blocked);
  if (!['interactive', 'android'].includes(request.mode)) throw Error('Android 설치 명령을 확인하세요.');
  const directory = request.directory ?? base;
  const profile = join(directory, 'my-project.json');
  if (!existsSync(profile)) throw Error('먼저 웹 설치를 마치고 같은 폴더에서 실행하세요.');
  const settings = json(profile);
  if (request.project && request.project !== settings.project) throw Error('프로젝트 설정이 다릅니다.');
  const source = join(directory, 'google-services.json');
  if (!existsSync(source)) {
    throw Error('Firebase에 com.household.account.p' + settings.number +
      ' 앱을 등록하고 google-services.json을 이 폴더에 넣으세요. ' + directory);
  }
  const site = join(mkdtempSync(join(directory, 'mobile-')), 'site');
  prepare(base, site);
  configure(base, site, { ...settings, android: json(source) });
  console.log('Android Studio에서 이 폴더를 여세요.', join(site, 'android'));
  console.log('본인의 서명 키를 보관하세요. 서버와 웹은 변경하지 않았습니다.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
