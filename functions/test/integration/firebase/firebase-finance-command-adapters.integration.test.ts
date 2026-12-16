import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { actor, HOUSEHOLD_ID } from "./finance-commands/commandFixture";
import * as capture from "./finance-commands/capture";
import * as ledgerWrites from "./finance-commands/ledgerWrites";
import * as ledgerReads from "./finance-commands/ledgerReads";
import * as categories from "./finance-commands/categories";
import * as recurring from "./finance-commands/recurring";
import * as mergeLineage from "./finance-commands/mergeLineage";

const PROJECT_ID = "demo-household-account-finance-command-adapters";
const describeWithFirestoreEmulator = process.env.FIRESTORE_EMULATOR_HOST
  ? describe
  : describe.skip;

let app: App;
let database: Firestore;

async function clearEmulator(): Promise<void> {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (host === undefined) return;
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!response.ok) throw new Error(`Firestore emulator clear failed: ${response.status}`);
}

describeWithFirestoreEmulator("Firebase finance command adapters", () => {
  beforeAll(() => {
    app = initializeApp({ projectId: PROJECT_ID }, `finance-commands-${Date.now()}`);
    database = getFirestore(app);
  });

  beforeEach(async () => {
    await clearEmulator();
    await database.collection("principalMembershipClaims").doc(principalClaimId(actor.principalUid)).set({
      principalUid: actor.principalUid, memberId: actor.actingMemberId, householdId: HOUSEHOLD_ID,
      lifecycleState: "active", capabilities: actor.capabilities,
    });
    await database.collection("households").doc(HOUSEHOLD_ID).set({
      lifecycleState: "active",
      aggregateVersion: 1,
    });
  });

  afterAll(async () => {
    if (app !== undefined) await deleteApp(app);
  });

  it("[CAN-003][CAN-007] 지정 계보 취소 복구는 같은 금액의 과거 결제와 최신 잔액을 보존한다",
    () => capture.cancelSelectedLineage(database));

  it("긴 명령의 공통 접두사가 같아도 두 거래를 보존하며 구형 거래의 재전송은 중복 생성하지 않는다",
    () => ledgerWrites.preserveLongCommandIds(database));

  it.each(["update", "split"] as const)("[T-LED-002] 같은 version의 Update/Split 경합은 %s가 먼저 저장하면 나머지 쓰기를 전부 거절한다",
    (winner) => ledgerWrites.raceUpdateAndSplit(database, winner));

  it("[T-LED-011][LED-011] 지출 태그는 저장·재조회되며 구버전 수정 요청은 보존하고 명시한 빈 배열은 제거한다",
    () => ledgerWrites.editExpenseTags(database));

  it("[T-LED-012][LED-012] 항목 분할은 생략한 태그를 상속하고 개별 태그와 원본 복원 태그를 보존한다",
    () => ledgerWrites.restoreItemSplitTags(database));

  it("[T-LED-012][LED-012] 신규 및 기존 월 분할·개월 재구성·분할 해제는 태그를 보존한다",
    () => ledgerWrites.restoreMonthlySplitTags(database));

  it("[T-LED-012][LED-012] 합친 거래는 중복 없는 태그를 반환하고 합치기 해제는 각 원본의 태그를 복원한다",
    () => ledgerWrites.restoreMergedTags(database));

  it("[T-LED-012][LED-012] 태그 합계가 한도를 넘는 합치기는 태그를 자르지 않고 원본 전체를 보존한다",
    () => ledgerWrites.rejectTagOverflow(database));

  it.each([
    { transformation: "edit", gross: 10_000, cashback: 500 },
    { transformation: "monthly-split", gross: 10_000, cashback: 500 },
    { transformation: "monthly-split", gross: 10_001, cashback: 0 },
  ])("[PARSE-TOSS-001][CAN-003][T-CAN-006][T-CAN-LINEAGE-001] $gross원 승인·$cashback원 캐시백을 $transformation한 뒤에도 원본·모든 파생을 취소한다",
    (approval) => capture.cancelTransformedApproval(database, approval));

  it("수동 거래의 카드 표시를 canonical에만 수동으로 기록한다",
    () => ledgerReads.readManualCardDisplay(database));

  it("지역화폐 거래 수정은 응답과 canonical 문서에 지역화폐 유형을 보존한다",
    () => ledgerReads.preserveLocalCurrencyType(database));

  it("최초 메모 수정·삭제·알림 요청은 catalog를 읽지 않고 명시적 분류 변경만 실제 catalog를 검증한다",
    () => ledgerReads.limitCategoryReads(database));

  it("월 분할은 대량 원장에서도 변경 항목만 저장하고 보이는 파생 version만으로 취소한다",
    () => ledgerReads.limitMonthlySplitReads(database));

  it("지출 나누기는 대량 원장을 읽거나 재저장하지 않고 원본과 파생 항목만 변경한다",
    () => ledgerReads.limitItemSplitReads(database));

  it("카테고리 6개 command가 단일 catalog 원본을 원자적으로 갱신한다",
    () => categories.updateCategoryCatalog(database));

  it("이관한 물리 ID 별칭은 단일 catalog의 stable category를 수정하며 legacy 원본은 변경하지 않는다",
    () => categories.editMigratedCategory(database));

  it("정기지출 create/update/delete가 creator, version, tombstone, Outbox를 보존한다",
    () => recurring.manageRecurringPlan(database));

  it("병합과 원복은 원본 lineage를 보존하고 version을 낙관적으로 증가시킨다",
    () => mergeLineage.restoreMergeLineage(database));

  it("병합 원본 32건을 검색할 때 구형 지문과 두 묶음에 걸친 병합 결과를 중복 없이 읽는다",
    () => mergeLineage.readWideMerge(database));

  it("연속 병합은 leaf ID와 표시 snapshot을 평탄화하고 최종 병합 해제에서 원본을 복원한다",
    () => mergeLineage.flattenRepeatedMerge(database));

  it("자기 자신을 leaf로 가진 비정상 병합은 MERGE_ANCESTRY_CYCLE로 쓰기 전에 거절한다",
    () => mergeLineage.rejectAncestryCycle(database));

  it("이관한 mergedFrom에 mergeLeafIds가 없으면 재병합을 무변경으로 거절한다",
    () => mergeLineage.rejectMissingMergeLeaves(database));

  it("이관한 split leaf는 병합과 해제 후 canonical 구조 metadata를 보존하고 stale legacy 원본은 변경하지 않는다",
    () => mergeLineage.restoreMigratedSplitLeaf(database));

  it("00:00 정기지출 UoW는 planId:YYYY-MM 단위로 원장·checkpoint·receipt·Outbox를 한 번만 commit한다",
    () => recurring.processRecurringMonth(database));
});
