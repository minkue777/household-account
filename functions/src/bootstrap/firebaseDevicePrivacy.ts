import * as functions from "firebase-functions/v1";
import { db, REGION } from "../config";
import { accessDevicePilot, DeviceRequestError } from "../adapters/firebase/privacy/devicePilotStore";
import { settleRecurringOnDeviceVisit } from "../operations/scheduling/recurringScheduledPages";
import { isDeviceOnlyHousehold } from "../adapters/firebase/privacy/deviceOnly";
import { receiveDeviceAnswer, withDeviceOperation } from "./deviceOperation";

export const syncDevicePrivacy = functions.region(REGION).runWith({ memory: "512MB", timeoutSeconds: 90 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError("unauthenticated", "LOGIN_REQUIRED");
    try {
      const uid = context.auth.uid;
      if (data?.action === "answer") return await receiveDeviceAnswer(db, uid, data);
      return await withDeviceOperation(db, uid, data, async request => {
        const result = await accessDevicePilot(db, uid, request);
        if (result.action === "apply" || result.action === "settle") {
          if (!data?.deviceOperation) throw new DeviceRequestError("failed-precondition");
          if (result.action === "settle") {
            const { settleDeviceVisit } = await import("../operations/scheduling/deviceVisit");
            return { action: result.action, settled: await settleDeviceVisit(db, result.householdId) };
          }
          const { replayDeviceCapture } = await import("./firebaseCaptureSubmission");
          const processed = await replayDeviceCapture({
            principalUid: uid, householdId: result.householdId, actingMemberId: result.memberId,
          }, { messageId: result.messageId, payload: result.body });
          if (processed.status === "retryable") throw new DeviceRequestError("failed-precondition");
          return { action: result.action, applied: processed.status === "applied",
            ...("transactionId" in processed && processed.transactionId ? { transactionId: processed.transactionId } : {}) };
        }
        if (result.action !== "visit") return result;
        if (isDeviceOnlyHousehold(result.householdId)) return { action: result.action, deviceInbox: true, settled: false };
        const settled = await settleRecurringOnDeviceVisit(db, result.householdId)
          .then(() => true, () => false);
        return { action: result.action, settled };
      });
    } catch (error) {
      const code = error instanceof DeviceRequestError ? error.code : "internal";
      throw new functions.https.HttpsError(code, "DEVICE_PRIVACY_UNAVAILABLE");
    }
  });
