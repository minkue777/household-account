import { getAuth } from "firebase-admin/auth";
import * as functions from "firebase-functions/v1";
import { db, REGION } from "../config";
import { accessDevicePilot, DeviceRequestError } from "../adapters/firebase/privacy/devicePilotStore";
import { requestInvitation } from "../adapters/firebase/privacy/devicePairing";
import { settleRecurringOnDeviceVisit } from "../operations/scheduling/recurringScheduledPages";
import { isDeviceOnlyHousehold } from "../adapters/firebase/privacy/deviceOnly";
import { receiveDeviceAnswer, withDeviceOperation } from "./deviceOperation";

function logKeyStep(action: unknown, success: boolean) {
  if (action === "enroll" || action === "prepare" || action === "confirm") {
    functions.logger.info("device-privacy-step", { action, success });
  }
}

// 예외 전문에는 문서 경로나 거래 정보가 섞일 수 있어 정해진 진단 코드만 남깁니다.
const syncReasons = new Set([
  "DEVICE_WORK_UNAVAILABLE", "DEVICE_VISIT_REQUIRED", "DEVICE_INBOX_INVALID", "DEVICE_DISCLOSURE_UNAVAILABLE",
  "DEVICE_DIVIDEND_SETTLEMENT_INCOMPLETE", "DEVICE_MARKET_SETTLEMENT_INCOMPLETE", "DEVICE_MARKET_CODE_MISSING",
  "DEVICE_MARKET_DATE_MISMATCH", "DEVICE_MARKET_PRICE_MISSING", "RECURRING_VISIT_INCOMPLETE",
  "RECURRING_TARGET_PROCESS_FAILED", "RECURRING_PLAN_REPOSITORY_UNAVAILABLE", "RECURRING_UOW_COMMIT_FAILED",
  "RECURRING_LEDGER_ID_COLLISION", "CATEGORY_NOT_USABLE", "CATEGORY_REPOSITORY_UNAVAILABLE",
  "AUTOMATION_PLAN_CHANGED", "AUTOMATION_TARGET_INVALID", "AUTOMATION_UOW_COMMIT_FAILED",
  "MERCHANT_RULE_INVALID", "MERCHANT_RULE_SCOPE_INVALID", "CATEGORY_CATALOG_INVALID", "PRIVACY_HOUSEHOLD_MISMATCH",
  "PRIVATE_DEVICE_KEY_REQUIRED", "PRIVATE_FIELD_CONFLICT", "PRIVATE_FIELDS_INVALID", "PRIVATE_FIELD_INVALID",
  "PRIVATE_FIELD_INVALID_TIMESTAMP", "PRIVATE_FIELD_NAME_INVALID", "PRIVATE_FIELD_UNSUPPORTED_TYPE",
]);

function logSyncFailure(action: unknown, stage: string, error: unknown) {
  if (action !== "settle" && action !== "apply" && action !== "inbox" && action !== "answer" && action !== "visit") return;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const reason = error instanceof DeviceRequestError ? error.code
    : error instanceof Error && syncReasons.has(error.message) ? error.message
    : typeof code === "number" && Number.isInteger(code) && code > 0 && code <= 16 ? "grpc-" + code : "internal";
  functions.logger.warn("device-sync-failed", { action, stage, reason });
}

export const syncDevicePrivacy = functions.region(REGION).runWith({ memory: "512MB", timeoutSeconds: 90 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError("unauthenticated", "LOGIN_REQUIRED");
    let reported = false;
    try {
      const uid = context.auth.uid;
      if (data?.action === "enroll" || data?.action === "pair" || data?.action === "invitation") {
        // 장기 보관할 키를 내릴 때만 로그인 취소와 계정 사용 중지를 추가로 확인합니다.
        const token = context.auth.rawToken;
        const verified = token && await getAuth().verifyIdToken(token, true).catch(() => undefined);
        if (!verified || verified.uid !== uid || verified.firebase.sign_in_provider === "anonymous") {
          throw new DeviceRequestError("permission-denied");
        }
        if (data.action === "invitation") {
          return await requestInvitation(db, uid, data, verified.email_verified ? verified.email : undefined);
        }
        // 기기 작업용 추가 필드도 허용하지 않도록 원래 요청을 그대로 검사합니다.
        const result = await accessDevicePilot(db, uid, data);
        logKeyStep(result.action, true);
        return result;
      }
      if (data?.action === "answer") return await receiveDeviceAnswer(db, uid, data);
      return await withDeviceOperation(db, uid, data, async request => {
        const result = await accessDevicePilot(db, uid, request);
        if (result.action === "apply" || result.action === "settle") {
          if (!data?.deviceOperation) throw new DeviceRequestError("failed-precondition");
          if (result.action === "settle") {
            const { retryDeviceCaptureNotifications } = await import("./firebaseNotificationOutbox");
            if (result.notificationsOnly) return {
              action: result.action, settled: await retryDeviceCaptureNotifications(result.householdId),
            };
            const { settleDeviceVisit } = await import("../operations/scheduling/deviceVisit");
            // 한쪽이 실패하더라도 두 작업이 끝날 때까지 기기 연결을 유지합니다.
            const [visit, notifications] = await Promise.allSettled([
              settleDeviceVisit(db, result.householdId, undefined, result.captureFieldVersion, (stage, cause) => {
                logSyncFailure("settle", stage, cause);
                reported = true;
              }),
              retryDeviceCaptureNotifications(result.householdId),
            ]);
            if (notifications.status === "rejected") {
              logSyncFailure("settle", "notifications", notifications.reason);
              reported = true;
              throw notifications.reason;
            }
            if (visit.status === "rejected") throw visit.reason;
            return { action: result.action, settled: visit.value && notifications.value };
          }
          const { replayDeviceCapture } = await import("./firebaseCaptureSubmission");
          const processed = await replayDeviceCapture({
            principalUid: uid, householdId: result.householdId, actingMemberId: result.memberId,
          }, { messageId: result.messageId, payload: result.body });
          if (processed.status === "retryable") throw new DeviceRequestError("failed-precondition");
          return { action: result.action, applied: processed.status === "applied",
            ...("transactionId" in processed && processed.transactionId ? { transactionId: processed.transactionId } : {}) };
        }
        if (result.action !== "visit") {
          logKeyStep(result.action, true);
          return result;
        }
        // 기존 방식의 회원이 방문해도 가구 전체 정산은 등록된 기기만 시작합니다.
        if (result.kmsAccount) return { action: result.action, settled: true };
        const deviceInbox = isDeviceOnlyHousehold(result.householdId);
        const settled = !deviceInbox && await settleRecurringOnDeviceVisit(db, result.householdId)
          .then(() => true, error => { logSyncFailure("visit", "recurring", error); return false; });
        functions.logger.info("device-privacy-step", {
          action: "visit", settled, autoEnroll: !deviceInbox && result.autoEnroll === true, deviceInbox,
        });
        if (deviceInbox) return { action: result.action, deviceInbox: true, settled: false };
        return { action: result.action, settled, ...(result.autoEnroll ? { autoEnroll: true } : {}) };
      });
    } catch (error) {
      logKeyStep(data?.action, false);
      if (!reported) logSyncFailure(data?.action, "request", error);
      const code = error instanceof DeviceRequestError ? error.code : "internal";
      throw new functions.https.HttpsError(code, "DEVICE_PRIVACY_UNAVAILABLE");
    }
  });
