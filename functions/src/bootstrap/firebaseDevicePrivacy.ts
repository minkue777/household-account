import { getAuth } from "firebase-admin/auth";
import * as functions from "firebase-functions/v1";
import { db, REGION } from "../config";
import { accessDevicePilot, DeviceRequestError } from "../adapters/firebase/privacy/devicePilotStore";
import { settleRecurringOnDeviceVisit } from "../operations/scheduling/recurringScheduledPages";
import { isDeviceOnlyHousehold } from "../adapters/firebase/privacy/deviceOnly";
import { receiveDeviceAnswer, withDeviceOperation } from "./deviceOperation";

function logKeyStep(action: unknown, success: boolean) {
  if (action === "enroll" || action === "probe" || action === "prepare" || action === "confirm") {
    functions.logger.info("device-privacy-step", { action, success });
  }
}

export const syncDevicePrivacy = functions.region(REGION).runWith({ memory: "512MB", timeoutSeconds: 90 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError("unauthenticated", "LOGIN_REQUIRED");
    try {
      const uid = context.auth.uid;
      if (data?.action === "enroll" || data?.action === "pair") {
        // 장기 보관할 키를 내릴 때만 로그인 취소와 계정 사용 중지를 추가로 확인합니다.
        const token = context.auth.rawToken;
        const verified = token && await getAuth().verifyIdToken(token, true).catch(() => undefined);
        if (!verified || verified.uid !== uid || verified.firebase.sign_in_provider === "anonymous") {
          throw new DeviceRequestError("permission-denied");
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
            const { settleDeviceVisit } = await import("../operations/scheduling/deviceVisit");
            return { action: result.action, settled: await settleDeviceVisit(db, result.householdId, undefined, result.captureFieldVersion) };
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
          .then(() => true, () => false);
        functions.logger.info("device-privacy-step", {
          action: "visit", settled, autoEnroll: !deviceInbox && result.autoEnroll === true, deviceInbox,
        });
        if (deviceInbox) return { action: result.action, deviceInbox: true, settled: false };
        return { action: result.action, settled, ...(result.autoEnroll ? { autoEnroll: true } : {}) };
      });
    } catch (error) {
      logKeyStep(data?.action, false);
      const code = error instanceof DeviceRequestError ? error.code : "internal";
      throw new functions.https.HttpsError(code, "DEVICE_PRIVACY_UNAVAILABLE");
    }
  });
