import * as functions from "firebase-functions/v1";
import { db, REGION } from "../config";
import { accessDevicePilot, DeviceRequestError } from "../adapters/firebase/privacy/devicePilotStore";
import { settleRecurringOnDeviceVisit } from "../operations/scheduling/recurringScheduledPages";
import { isDeviceOnlyHousehold } from "../adapters/firebase/privacy/deviceOnly";

export const syncDevicePrivacy = functions.region(REGION).runWith({ memory: "512MB", timeoutSeconds: 90 })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError("unauthenticated", "LOGIN_REQUIRED");
    try {
      const result = await accessDevicePilot(db, context.auth.uid, data);
      if (result.action !== "visit") return result;
      if (isDeviceOnlyHousehold(result.householdId)) return { action: result.action, settled: false };
      const settled = await settleRecurringOnDeviceVisit(db, result.householdId)
        .then(() => true, () => false);
      return { action: result.action, settled };
    } catch (error) {
      const code = error instanceof DeviceRequestError ? error.code : "internal";
      throw new functions.https.HttpsError(code, "DEVICE_PRIVACY_UNAVAILABLE");
    }
  });
