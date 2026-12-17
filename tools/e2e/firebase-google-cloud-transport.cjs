// Cloud Logging, KMS and service-account OAuth have no Emulator. Replace only these
// external provider boundaries; the real reader, parser, aggregation and UI run.
const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve, dirname, join, relative } = require('node:path');
// 각 에뮬레이터는 자기 codebase의 Admin SDK를 로드합니다. 같은 SDK의 자격 증명과 앱을 사용합니다.
const root = resolve(__dirname, '../..');
const cwd = relative(root, process.cwd());
const codebase = ['functions-payment-capture', 'functions-access-session'].includes(cwd) ? cwd : 'functions';
const requireFunctions = createRequire(join(root, codebase, 'package.json'));
const { ApplicationDefaultCredential } = requireFunctions(
  join(dirname(requireFunctions.resolve('firebase-admin/app')), 'credential-internal.js'),
);
const { getFirestore } = requireFunctions('firebase-admin/firestore');
const { getApp } = requireFunctions('firebase-admin/app');
const projectId = 'demo-household-account-e2e';
const accessToken = 'e2e-cloud-logging-provider-token';
const loggingUrl = 'https://logging.googleapis.com/v2/entries:list';
const kmsOrigin = 'https://cloudkms.googleapis.com/';
const kmsKeyUrl = `${kmsOrigin}v1/projects/${projectId}/locations/asia-northeast3/keyRings/household-privacy/cryptoKeys/household-storage`;
const originalFetch = globalThis.fetch;

function assertLocalDemo() {
  let config;
  try { config = JSON.parse(process.env.FIREBASE_CONFIG || '{}'); }
  catch { throw new Error('E2E Cloud Logging transport requires a valid Firebase configuration'); }
  const projects = [process.env.GCLOUD_PROJECT, process.env.GOOGLE_CLOUD_PROJECT, config.projectId]
    .filter(value => value !== undefined && value !== '');
  if (process.env.HOUSEHOLD_E2E_CLOUD_LOGGING_TRANSPORT !== 'true'
      || process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8080'
      || projects.length === 0
      || projects.some(value => value !== projectId)) {
    throw new Error('E2E Cloud Logging transport may only run against the local demo Firebase Emulator');
  }
}

ApplicationDefaultCredential.prototype.getAccessToken = async function () {
  assertLocalDemo();
  // This is a provider credential, not a Firebase user ID/custom token. User
  // authentication and SDK verification remain on their real Emulator paths.
  return { access_token: accessToken, expires_in: 3600 };
};

function kmsResponse(url, body) {
  const aad = Buffer.from(body.additionalAuthenticatedData, 'base64');
  const [version, project, id] = JSON.parse(aad.toString('utf8'));
  if (version !== 'household-key-v1' || project !== projectId || !id) throw new Error('Invalid demo KMS context');
  // The emulator runs separate Functions processes. Only this local fixture
  // shares the same synthetic wrapping key across those processes.
  const key = createHash('sha256').update('household-e2e-only:' + projectId).digest();
  if (url === kmsKeyUrl + ':encrypt') {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([iv, cipher.update(body.plaintext, 'base64'), cipher.final(), cipher.getAuthTag()]);
    return Response.json({ ciphertext: encrypted.toString('base64') });
  }
  if (url === kmsKeyUrl + ':decrypt') {
    const data = Buffer.from(body.ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
    return Response.json({ plaintext: plaintext.toString('base64') });
  }
  throw new Error('Demo KMS request outside the local test key');
}

globalThis.fetch = async function (input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url !== loggingUrl && !url.startsWith(kmsOrigin)) return originalFetch.call(this, input, init);
  assertLocalDemo();
  if (init?.method !== 'POST') throw new Error('E2E Google Cloud transport only supports POST');
  const headers = new Headers(init.headers);
  if (headers.get('authorization') !== `Bearer ${accessToken}`) {
    throw new Error('E2E Google Cloud request must use the synthetic provider credential');
  }
  const body = JSON.parse(init.body);
  if (getApp().options.projectId !== projectId) {
    throw new Error('E2E Google Cloud fixture cannot use a non-demo Firestore app');
  }
  if (url.startsWith(kmsOrigin)) return kmsResponse(url, body);
  if (!Array.isArray(body.resourceNames) || body.resourceNames.length !== 1
      || body.resourceNames[0] !== `projects/${projectId}`) {
    throw new Error('E2E Cloud Logging transport rejects non-demo project resources');
  }
  if (body.pageToken !== undefined) throw new Error('E2E Cloud Logging fixture does not define another page');
  const snapshot = await getFirestore().doc('e2eGoogleCloudTransport/interactiveLatency').get();
  const fixture = snapshot.data();
  // Persist only the non-secret query so the E2E verifies the actual provider
  // request contract without recording any token or credential.
  await getFirestore().doc('e2eGoogleCloudTransport/lastLoggingRequest').set(body);
  return new Response(JSON.stringify(fixture ?? { entries: [] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
};
