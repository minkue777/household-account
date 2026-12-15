// 저장소 루트에서 Functions를 빌드한 뒤 실행합니다. 결제 접수와 진단 저장은 호출하지 않습니다.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const require = createRequire(resolve('functions/package.json'));
const { applicationDefault, initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { readProjectConfig, requireOperationsProject } = require('./scripts/project-config.cjs');
const capture = './lib/contexts/payment-capture/';
const android = capture + 'android-payment-ingestion/';
const { createAndroidProviderParser, containsSensitiveNotificationContent } = require(android + 'public.js');
const { resolveActivePaymentSource } = require(android + 'domain/model/defaultPaymentSourceRegistry.js');
const { createDiagnosticRetentionApplication } = require(android + 'application/diagnosticRetentionApplication.js');
const { createShortcutCardMessageParser } = require(capture + 'shortcut-ingestion/public.js');

const shortcut = createShortcutCardMessageParser();
// 실제 보존 정책을 통과한 경우 코드만 돌려주는 메모리 대역입니다.
const diagnostic = createDiagnosticRetentionApplication({
  async write({ notification }) {
    return { kind: 'Written', diagnosticId: notification.parserRejectionCode };
  },
}, createAndroidProviderParser());

// 형식 확인용 어휘입니다. 결제 여부 판정에는 쓰지 않습니다.
const tokens = /카드알림|Web발신|KB|NH|BC|Pay|국민|신한|삼성|롯데|농협|현대|하나|우리|비씨|기업|토스|네이버|카카오|페이|지역화폐|온누리|카드|신용|체크|일시불|개월|할부|승인|거절|거부|취소|부분|환불|실패|완료|미승인|예정|결제|이용|사용|가맹점|금액|일시|잔액|누적|한도|할인|적립|캐시백|충전|입금|출금|송금|이체|청구|납부|광고|안내|이벤트|혜택|포인트|원|엔|JPY|KRW|USD|[0-9０-９]|[xX*＊]|[\s:.,/+\-()[\]₩¥]|(.)/giu;
function shape(value) {
  return value.replace(tokens, (word, other) => {
    if (other) return '·';
    if (/^[0-9０-９]$/u.test(word)) return '#';
    if (/^[xX*＊]$/u.test(word)) return '*';
    return word;
  }).replace(/·+/gu, '…').replace(/[^\S\r\n]+/gu, ' ');
}

const incomplete = { status: 'incomplete' };
const excluded = { status: 'excluded' };
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

async function replay(row) {
  if (row.packageName === 'ios-shortcut') {
    const message = row.normalizedText ?? row.text;
    if (typeof message !== 'string' || !message.trim() || !validTime(row.requestedAt)) return incomplete;
    if (containsSensitiveNotificationContent([row.fullText, message].join('\n'))) return excluded;
    const result = shortcut.parse({ message, receivedAt: row.requestedAt, zoneId: 'Asia/Seoul' });
    if (result.kind !== 'Rejected') return { status: 'parsed', source: 'ios-shortcut' };
    return { status: 'review', source: 'ios-shortcut', code: result.code, message: shape(message) };
  }
  const source = resolveActivePaymentSource(row.packageName);
  if (!source) return { status: 'unknown-source' };
  const { title, text, bigText, textLines, postedAtMillis, collectedAt } = row;
  if (!Array.isArray(textLines) || ![title, text, bigText, ...textLines].every(v => typeof v === 'string') ||
      !Number.isSafeInteger(postedAtMillis) || !Number.isFinite(new Date(postedAtMillis).getTime()) ||
      !validTime(collectedAt)) return incomplete;
  const result = await diagnostic.collect({
    actor: { householdId: 'local', memberId: 'local' },
    notification: { packageName: source.packageName, title, text, bigText, textLines, postedAtMillis, collectedAt },
    businessOutcome: 'Ignored',
  });
  if (result.kind === 'Skipped') {
    return result.reason === 'PARSED' ? { status: 'parsed', source: source.packageName } : excluded;
  }
  if (result.kind !== 'Collected') throw new Error('REPLAY_FAILED');
  return { status: 'review', source: source.packageName, code: result.diagnosticId,
    deliveryFailure: Boolean(row.captureFailure), title: shape(title), text: shape(text),
    bigText: shape(bigText), textLines: textLines.map(shape) };
}

function dayStart(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new Error('INVALID_DATE');
  const utc = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) throw new Error('INVALID_DATE');
  return utc - 9 * 3600000;
}

async function main() {
  const { values: { live, emulator, household, from, to, trace } } = parseArgs({ options: {
    live: { type: 'boolean' }, emulator: { type: 'boolean' },
    trace: { type: 'boolean' },
    household: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
  } });
  if (!!live === !!emulator || (household !== undefined && !household.trim())) throw new Error('INVALID_SCOPE');
  const start = from === undefined ? -Infinity : dayStart(from);
  const end = to === undefined ? Infinity : dayStart(to) + 86400000;
  if (start >= end) throw new Error('INVALID_DATE');
  if (emulator && !/^(127\.0\.0\.1|localhost):\d+$/u.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')) {
    throw new Error('LOCAL_EMULATOR_REQUIRED');
  }
  const projectId = live ? readProjectConfig().projectId : 'demo-household-parser-review';
  requireOperationsProject(projectId);
  const app = initializeApp(live ? { projectId, credential: applicationDefault() } : { projectId });
  try {
    let query = getFirestore(app).collection('notification_debug_logs');
    const dated = from !== undefined || to !== undefined;
    if (household !== undefined) {
      query = query.where('householdId', '==', household);
      // 가구+시각 복합 인덱스 없이 범위 밖 원문은 가져오지 않습니다.
      if (dated) query = query.select('createdAt', 'parserOutcome');
    } else if (dated) {
      if (from !== undefined) query = query.where('createdAt', '>=', new Date(start));
      if (to !== undefined) query = query.where('createdAt', '<', new Date(end));
    } else {
      query = query.where('parserOutcome', '==', 'rejected');
    }
    function inScope(data) {
      if (data?.parserOutcome !== 'rejected') return false;
      if (!dated) return true;
      const created = data.createdAt?.toMillis?.();
      return created >= start && created < end;
    }
    const groups = new Map();
    const counts = { review: 0, parsed: 0, excluded: 0, incomplete: 0, 'unknown-source': 0 };
    for await (const row of query.stream()) {
      if (!inScope(row.data())) continue;
      const doc = household !== undefined && dated ? await row.ref.get() : row;
      const data = doc.data();
      if (!inScope(data) || (household !== undefined && data.householdId !== household)) continue;
      const item = await replay(data);
      counts[item.status]++;
      if (trace) {
        // 같은 문서가 다시 수신돼 덮어써지면 별도 표본으로 구분합니다.
        const sample = createHash('sha256').update(doc.id).update(doc.updateTime.valueOf()).digest('hex').slice(0, 20);
        console.log(JSON.stringify({ sample, ...item }));
        continue;
      }
      if (item.status !== 'review') continue;
      const key = JSON.stringify(item);
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    console.log(JSON.stringify(trace ? { counts } : { counts, formats: groups.size }));
    for (const [key, documents] of groups) console.log(JSON.stringify({ documents, ...JSON.parse(key) }));
  } finally {
    await deleteApp(app);
  }
}

// SDK 오류에 문서 경로, 인증 정보 또는 원문이 포함될 수 있습니다.
main().catch(error => {
  const code = String(error.code ?? error.message?.split(':')[0]);
  console.error('진단 조회가 완료되지 않았습니다.', /^[A-Z0-9_]{1,64}$/u.test(code) ? code : 'CHECK_BUILD_PROJECT_ADC');
  process.exitCode = 1;
});
