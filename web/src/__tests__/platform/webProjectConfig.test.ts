/** @jest-environment node */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { webProject } = require('../../../scripts/project-config.cjs');
const testProject = JSON.parse(process.env.HOUSEHOLD_WEB_CONFIG!);

describe('웹과 서비스 워커의 공개 프로젝트 설정', () => {
  it('설정이 없는 복제본은 중단하고, 환경 설정이 잘못돼도 다른 로컬 프로젝트로 넘어가지 않는다', () => {
    const folder = mkdtempSync(join(tmpdir(), 'household-web-project-'));
    const file = join(folder, 'project.local.json');
    try {
      expect(() => webProject({}, file)).toThrow('project.local.json');
      const local = { ...testProject, vapidPublicKey: '' };
      writeFileSync(file, JSON.stringify(local));
      expect(webProject({}, file)).toEqual({ web: local.web, vapidPublicKey: '' });
      expect(() => webProject({ HOUSEHOLD_WEB_CONFIG: '{' }, file)).toThrow('HOUSEHOLD_WEB_CONFIG');
      expect(webProject(process.env, file).vapidPublicKey).toBe(testProject.vapidPublicKey);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('빌드 환경의 임의 필드와 개인 정보가 브라우저 설정에 섞이지 않는다', () => {
    const web = { ...testProject.web, measurementId: 'G-123ABC456D' };
    const extra = { projectId: web.projectId, privateKey: 'not-public', web: { ...web, secret: 'not-public' } };
    expect(webProject({ HOUSEHOLD_WEB_CONFIG: JSON.stringify(extra) })).toEqual({ web, vapidPublicKey: '' });
    const next = require('../../../next.config.js');
    expect(JSON.parse(next.env.NEXT_PUBLIC_FIREBASE_CONFIG)).toEqual(testProject.web);
    expect(next.env.NEXT_PUBLIC_WEB_PUSH_KEY).toBe(testProject.vapidPublicKey);
    expect(next.env).not.toHaveProperty('HOUSEHOLD_WEB_CONFIG');
  });

  it.each(['projectId', 'authDomain', 'storageBucket', 'messagingSenderId', 'appId', 'apiKey', 'measurementId'])(
    '웹 앱의 %s 값이 잘못되면 빌드를 거부한다', field => {
      const mixed = { ...testProject, web: { ...testProject.web, [field]: 'other-project' } };
      expect(() => webProject({ HOUSEHOLD_WEB_CONFIG: JSON.stringify(mixed) })).toThrow('Firebase');
    },
  );

  it('푸시 비공개 키나 잘못된 공개 키를 웹 설정에 포함하지 않는다', () => {
    for (const vapidPublicKey of ['not-a-key', Buffer.alloc(32).toString('base64url')]) {
      expect(() => webProject({ HOUSEHOLD_WEB_CONFIG: JSON.stringify({ ...testProject, vapidPublicKey }) })).toThrow('공개 키');
    }
  });

  it('에뮬레이터 활성화 시 데모 프로젝트만 사용하고 실제 설정과 푸시 키를 읽지 않는다', () => {
    const env = { NEXT_PUBLIC_FIREBASE_EMULATOR_SUITE: 'true', HOUSEHOLD_WEB_CONFIG: '{' };
    for (const projectId of ['', 'demo-', 'demo-with spaces', testProject.projectId]) {
      expect(() => webProject({ ...env, NEXT_PUBLIC_FIREBASE_PROJECT_ID: projectId })).toThrow('demo-');
    }
    const demo = webProject({ ...env, NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-web-test' });
    expect(demo.web.projectId).toBe('demo-web-test');
    expect(demo.web.apiKey).toBe('demo-api-key');
    expect(demo.vapidPublicKey).toBe('');
  });
});
