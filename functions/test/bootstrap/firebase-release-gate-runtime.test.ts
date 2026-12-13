import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDeploymentTargetCompatibilityApplication } from '../../src/platform/delivery-assurance/application/deploymentTargetCompatibilityApplication';
import { readDeploymentMarker } from '../../src/bootstrap/deploymentMarker';

describe('[REL-001][REL-002][REL-003] 실제 배포 wrapper의 실패 차단', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const scripts = () => Promise.all([import('../../scripts/deploy-firebase.mjs')]);
  const sha = 'a'.repeat(40);
  const smokeInput = { projectId: 'household-ci-example', releaseId: 'release-1',
    queryDeployment: { releaseId: 'release-1', commitSha: sha, artifactSha256: 'b'.repeat(64) } };
  const boundaryBody = () => ({ result: {
    contractVersion: 'household-query-response.v1', queryId: 'smoke-release-1', deployment: smokeInput.queryDeployment,
    result: { kind: 'rejected', error: { code: 'AUTH_REQUIRED', retryable: false } },
  } });

  it('배포와 운영 도구는 로컬에서 선택한 개인 프로젝트만 사용하고 설정 누락·혼합·데모 연결을 차단한다', () => {
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', undefined);
    vi.stubEnv('FIREBASE_AUTH_EMULATOR_HOST', undefined);
    const root = mkdtempSync(join(tmpdir(), 'household-release-project-'));
    const module = join(root, 'functions/scripts/project-config.cjs');
    mkdirSync(join(root, 'functions/scripts'), { recursive: true });
    mkdirSync(join(root, 'config'));
    copyFileSync(new URL('../../scripts/project-config.cjs', import.meta.url), module);
    const { requireProductionProject, requireOperationsProject } = createRequire(import.meta.url)(module);
    const project = 'private-ledger-qa';
    const write = (id: string, webProject = id) => writeFileSync(join(root, 'config/project.local.json'), JSON.stringify({
      projectId: id, web: { projectId: webProject, authDomain: webProject + '.firebaseapp.com',
        storageBucket: webProject + '.firebasestorage.app', messagingSenderId: '1234567890', appId: '1:1234567890:web:abcd' },
    }));
    expect(() => requireProductionProject(project)).toThrow('PROJECT_CONFIG_REQUIRED');
    write(project, 'foreign-project');
    expect(() => requireProductionProject(project)).toThrow('PROJECT_CONFIG_MISMATCH');
    for (const id of ['demo-sample', 'household-ci-example']) {
      write(id);
      expect(() => requireProductionProject(id)).toThrow('PROJECT_CONFIG_MISMATCH');
    }
    write(project);
    expect(() => requireProductionProject(project)).not.toThrow();
    expect(() => requireProductionProject('foreign-project')).toThrow('EXPLICIT_PRODUCTION_PROJECT_REQUIRED');
    expect(() => requireOperationsProject('demo-sample')).toThrow('Emulator');
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', '127.0.0.1:8080');
    expect(() => requireOperationsProject('demo-sample')).not.toThrow();
    expect(() => requireOperationsProject(project)).toThrow('PRODUCTION_EMULATOR_MIXED');
    expect(() => requireProductionProject('household-ci-example')).toThrow('PRODUCTION_EMULATOR_MIXED');
  });

  it('다른 프로젝트의 채널과 비밀 키는 조회 전에 거부하며 두 필수 비밀 키가 모두 필요하다', async () => {
    const [script] = await scripts();
    const credential = { getAccessToken: vi.fn() };
    const project = 'private-ledger-qa';
    const shortcut = `projects/${project}/secrets/SHORTCUT_CREDENTIAL_PEPPER/versions/latest`;
    const relay = `projects/${project}/secrets/FUND_NAV_RELAY/versions/3`;
    expect(() => script.requireSecretReferences([shortcut, relay], project)).not.toThrow();
    expect(() => script.requireSecretReferences([shortcut], project)).toThrow('FUND_NAV_RELAY_SECRET_BINDING_REQUIRED');
    expect(() => script.requireSecretReferences([relay], project)).toThrow('SHORTCUT_SECRET_BINDING_REQUIRED');
    expect(() => script.requireSecretReferences([shortcut, relay, relay.replace(project, 'other')], project)).toThrow('SECRET_PROJECT_MISMATCH');
    for (const path of ['projects/other/notificationChannels/1', `projects/${project}/notificationChannels/../../other`]) {
      await expect(script.verifyCloudResource(credential, path, project)).rejects.toThrow('CLOUD_RESOURCE_PROJECT_MISMATCH');
    }
    expect(credential.getAccessToken).not.toHaveBeenCalled();
  });

  it('기본 smoke는 자격 없이 실제 Query의 인증 거부와 marker만 검증하고 개인 접근을 미검증으로 남긴다', async () => {
    const [script] = await scripts();
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(boundaryBody())));
    await expect(script.verifyFirebaseSmoke(smokeInput)).resolves.toEqual({ userAccessChecked: false });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe('https://asia-northeast3-household-ci-example.cloudfunctions.net/executeHouseholdQuery');
    expect(options?.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(options?.body as string)).toEqual({ data: {
      contractVersion: 'household-query.v1', query: 'access.list-asset-owner-profiles.v1', queryId: 'smoke-release-1',
      householdId: 'deployment-smoke-no-household', payload: {},
    } });
  });

  it.each([
    { name: '무인증 성공', change: { result: { kind: 'succeeded', value: {} } } },
    { name: '잘못된 거부', change: { result: { kind: 'rejected', error: { code: 'FORBIDDEN', retryable: false } } } },
    { name: '재시도 가능한 거부', change: { result: { kind: 'rejected', error: { code: 'AUTH_REQUIRED', retryable: true } } } },
    { name: '다른 계약', change: { contractVersion: 'household-query-response.v2' } },
    { name: '다른 요청 응답', change: { queryId: 'other-query' } },
  ])('기본 smoke는 $name 응답을 통과시키지 않는다', async ({ change }) => {
    const [script] = await scripts();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ result: { ...boundaryBody().result, ...change } })));
    await expect(script.verifyFirebaseSmoke(smokeInput)).rejects.toThrow('SMOKE_AUTH_BOUNDARY_FAILED');
  });

  it.each([undefined, { ...smokeInput.queryDeployment, commitSha: 'c'.repeat(40) }])(
    '인증 거부가 정상이어도 누락되거나 다른 배포 marker는 거부한다', async deployment => {
      const [script] = await scripts();
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ result: { ...boundaryBody().result, deployment } })));
      await expect(script.verifyFirebaseSmoke(smokeInput)).rejects.toThrow('SMOKE_DEPLOYMENT_MARKER_MISMATCH');
    },
  );

  it('HTTP 실패와 연결 오류는 올바른 모양의 응답이 있어도 배포 성공이 아니다', async () => {
    const [script] = await scripts();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(boundaryBody()), { status: 503 }))
      .mockRejectedValueOnce(new Error('test-connection-failed'));
    await expect(script.verifyFirebaseSmoke(smokeInput)).rejects.toThrow('SMOKE_AUTH_BOUNDARY_FAILED');
    await expect(script.verifyFirebaseSmoke(smokeInput)).rejects.toThrow('test-connection-failed');
  });

  it('선택한 사용자 토큰이 있을 때만 기존 로그인 해석과 실제 가구 Query를 추가 검증한다', async () => {
    const [script] = await scripts();
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(boundaryBody())))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { result: { kind: 'succeeded', value: {
        kind: 'membership-found', membership: { householdId: 'resolved-household' },
      } } } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { deployment: smokeInput.queryDeployment, result: { kind: 'succeeded', value: { profiles: [] } } } })));
    await expect(script.verifyFirebaseSmoke({ ...smokeInput, token: 'test-token' })).resolves.toEqual({ userAccessChecked: true });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[0]![1]?.headers).toEqual({ 'content-type': 'application/json' });
    expect(request.mock.calls[1]![0]).toContain('/executeHouseholdCommand');
    expect(request.mock.calls[1]![1]?.headers).toEqual({ authorization: 'Bearer test-token', 'content-type': 'application/json' });
    expect(request.mock.calls[2]![1]?.headers).toEqual({ authorization: 'Bearer test-token', 'content-type': 'application/json' });
    expect(JSON.parse(request.mock.calls[2]![1]?.body as string).data.householdId).toBe('resolved-household');
  });

  it('선택한 사용자 검증이 실패하면 기본 경계 검사만으로 통과 처리하지 않는다', async () => {
    const [script] = await scripts();
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(boundaryBody())))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { result: { kind: 'succeeded', value: { kind: 'membership-missing' } } } })));
    await expect(script.verifyFirebaseSmoke({ ...smokeInput, token: 'test-token' })).rejects.toThrow('SMOKE_ACTIVE_MEMBERSHIP_REQUIRED');
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    { verificationStatus: 'VERIFIED', enabled: true, expected: true },
    { verificationStatus: 'VERIFICATION_STATUS_UNSPECIFIED', enabled: true, expected: true },
    { verificationStatus: undefined, enabled: true, expected: true },
    { verificationStatus: 'UNVERIFIED', enabled: true, expected: false },
    { verificationStatus: 'VERIFIED', enabled: false, expected: false },
    { verificationStatus: 'unknown-new-status', enabled: true, expected: false },
  ])('Monitoring 실제 GET 응답의 활성·검증 상태를 해석한다: $verificationStatus / $enabled', async ({ verificationStatus, enabled, expected }) => {
    const [script] = await scripts();
    const resource = 'projects/household-ci-example/notificationChannels/channel-1';
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ name: resource, enabled, verificationStatus })));
    await expect(script.verifyCloudResource({ getAccessToken: async () => ({ access_token: 'test-credential' }) }, resource, smokeInput.projectId)).resolves.toBe(expected);
    expect(request).toHaveBeenCalledWith(`https://monitoring.googleapis.com/v3/${resource}`, expect.objectContaining({ headers: { authorization: 'Bearer test-credential' } }));
  });
  it('Monitoring 권한 오류와 다른 채널 응답은 배포 허가로 사용하지 않는다', async () => {
    const [script] = await scripts();
    const resource = 'projects/household-ci-example/notificationChannels/channel-1';
    const credential = { getAccessToken: async () => ({ access_token: 'test-credential' }) };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{}', { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'different-channel', enabled: true, verificationStatus: 'VERIFIED' })));
    await expect(script.verifyCloudResource(credential, resource, smokeInput.projectId)).rejects.toThrow('MONITORING_CHANNEL_UNAVAILABLE');
    await expect(script.verifyCloudResource(credential, resource, smokeInput.projectId)).resolves.toBe(false);
  });
  it('[T-REL-001][REL-001] 배포 후보는 CI 증거 없이 검증하고 CI 통과 결과를 만들지 않는다', async () => {
    const [script] = await scripts();
    const manifest = JSON.parse(readFileSync(new URL('../../../docs/operations/firebase-release-manifest.example.json', import.meta.url), 'utf8'));
    manifest.commitSha = sha;
    const hashes = { dependencyLockHash: manifest.dependencyLockHash, contractHash: manifest.contractHash,
      rulesHash: manifest.rulesHash, indexesHash: manifest.indexesHash, artifact: manifest.artifacts[0] };
    const result = await script.verifyCandidate(manifest, manifest.firebaseProjectId,
      { dirty: '', head: sha, hashes, compatibility: createDeploymentTargetCompatibilityApplication("household-ci-example") });
    expect(result).toMatchObject({ kind: 'approved', deployAuthorization: { releaseId: manifest.releaseId, manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      ci: { policy: 'independent', workflow: 'quality-gates.yml', commitSha: sha, status: 'not-evaluated' } });
    expect(result).not.toHaveProperty('gateResults');
    expect(result.ci).not.toHaveProperty('runId');
  });
  it('실제 predeploy guard 진입점은 wrapper의 project/manifest 없는 직접 실행을 거절한다', () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/deploy-firebase.mjs', import.meta.url)), '--guard'], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, HOUSEHOLD_DEPLOY_PROJECT: '', HOUSEHOLD_DEPLOY_MANIFEST: '' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--project와 --manifest가 필요합니다.');
    expect(result.stdout).not.toContain('approved');
  });
  it('dirty workspace와 변경 artifact를 policy 호출 전에 차단한다', async () => {
    const [script] = await scripts();
    const hashes = { dependencyLockHash: 'l', contractHash: 'c', rulesHash: 'r', indexesHash: 'i', artifact: { name: 'firebase-functions', sha256: 'a' } };
    const manifest = { releaseId: 'release-1', environment: 'production', contractVersion: 'v1', compatibility: { releaseId: 'release-1' }, firebaseProjectId: 'household-ci-example', commitSha: sha, ...hashes, artifacts: [hashes.artifact] };
    const dependencies = { dirty: 'modified', head: sha, hashes, compatibility: createDeploymentTargetCompatibilityApplication("household-ci-example") };
    await expect(script.verifyCandidate(manifest, manifest.firebaseProjectId, dependencies)).rejects.toThrow('CLEAN_EXACT_HEAD_REQUIRED');
    await expect(script.verifyCandidate({ ...manifest, artifacts: [] }, manifest.firebaseProjectId, { ...dependencies, dirty: '' })).rejects.toThrow('ARTIFACT_MISMATCH');
    await expect(script.verifyCandidate(manifest, undefined, { ...dependencies, dirty: '' })).rejects.toThrow('EXPLICIT_PRODUCTION_PROJECT_REQUIRED');
    await expect(script.verifyCandidate({ ...manifest, environment: 'test' }, manifest.firebaseProjectId, dependencies)).rejects.toThrow('PRODUCTION_ENVIRONMENT_REQUIRED');
    await expect(script.verifyCandidate({ ...manifest, compatibility: { releaseId: 'other' } }, manifest.firebaseProjectId, dependencies)).rejects.toThrow('COMPATIBILITY_RELEASE_MISMATCH');
  });
  it('child codebase의 실제 배포 파일도 hash에 포함하고 marker 자체의 순환 hash는 피한다', async () => {
    const [script] = await scripts();
    const directory = mkdtempSync(join(tmpdir(), 'household-release-hash-test-'));
    for (const codebase of ['functions', 'functions-payment-capture', 'functions-access-session']) {
      mkdirSync(join(directory, codebase, 'lib'), { recursive: true });
      for (const name of ['package.json', 'package-lock.json', 'index.js']) writeFileSync(join(directory, codebase, name), '{}');
      writeFileSync(join(directory, codebase, 'lib', 'runtime.js'), 'original');
    }
    mkdirSync(join(directory, 'web')); mkdirSync(join(directory, 'contracts'));
    writeFileSync(join(directory, 'web', 'package-lock.json'), '{}');
    for (const path of ['firestore.rules', 'storage.rules', 'firestore.indexes.json']) writeFileSync(join(directory, path), '{}');
    const before = script.currentHashes(directory);
    script.writeDeploymentMarker({ releaseId: 'r1', commitSha: sha }, before.artifact, directory);
    expect(script.currentHashes(directory)).toEqual(before);
    const marker = readDeploymentMarker(join(directory, 'functions/lib/bootstrap/deployment-marker.json'));
    expect(marker).toEqual({ releaseId: 'r1', commitSha: sha, artifactSha256: before.artifact.sha256 });
    expect(() => script.requireSmokeMarker({ result: { deployment: marker } }, { releaseId: 'r1', commitSha: sha }, before.artifact)).not.toThrow();
    writeFileSync(join(directory, 'functions-payment-capture', 'lib', 'runtime.js'), 'changed child');
    expect(script.currentHashes(directory).artifact.sha256).not.toBe(before.artifact.sha256);
  });
  it('guard actor와 실제 서버 marker가 승인 candidate와 다르면 거부한다', async () => {
    const [script] = await scripts();
    const manifest = { releaseId: 'r1', commitSha: sha, authorizedActorIds: ['operator'] };
    const artifact = { sha256: 'b'.repeat(64) };
    expect(() => script.requireAuthorizedActor(manifest, 'someone-else')).toThrow('UNAUTHORIZED_RELEASE_ACTOR');
    expect(() => script.requireSmokeMarker({ result: { deployment: { releaseId: 'old-release', commitSha: sha, artifactSha256: artifact.sha256 } } }, manifest, artifact)).toThrow('SMOKE_DEPLOYMENT_MARKER_MISMATCH');
    expect(() => script.requireSmokeMarker({ result: { deployment: { releaseId: manifest.releaseId, commitSha: sha, artifactSha256: artifact.sha256 } } }, manifest, artifact)).not.toThrow();
  });
});
