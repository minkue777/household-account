import type { Firestore } from "firebase-admin/firestore";
import { accessDevicePilot, DeviceRequestError } from "../adapters/firebase/privacy/devicePilotStore";
import { isDeviceOnlyHousehold, isKmsAccount } from "../adapters/firebase/privacy/deviceOnly";
import { answerDeviceWork, runDeviceWork } from "../adapters/firebase/privacy/deviceWork";

export async function withDeviceOperation<T>(db: Firestore, uid: string | undefined, data: unknown,
  execute: (request: unknown) => Promise<T>): Promise<T> {
  if (!data || typeof data !== "object" || !Object.prototype.hasOwnProperty.call(data, "deviceOperation")) return execute(data);
  const { deviceOperation, ...request } = data as Record<string, unknown>;
  const householdId = request.householdId;
  if (!uid || "nativeQuickEdit" in request || typeof householdId !== "string" || !deviceOperation || typeof deviceOperation !== "object" ||
      Array.isArray(deviceOperation) || Object.keys(deviceOperation).length !== 2) throw new DeviceRequestError("permission-denied");
  const { session, memberId } = deviceOperation as Record<string, unknown>;
  if (typeof session !== "string" || !/^[a-f0-9]{64}$/.test(session) || typeof memberId !== "string" ||
      (request.memberId !== undefined && request.memberId !== memberId)) throw new DeviceRequestError("invalid-argument");
  if (!isDeviceOnlyHousehold(householdId)) return execute(request);
  if (isKmsAccount(householdId, uid, memberId)) {
    await accessDevicePilot(db, uid, { householdId, action: "authorize", memberId });
    return execute(request);
  }
  return runDeviceWork(db, { uid, householdId, memberId, session }, () => execute(request));
}

export async function receiveDeviceAnswer(db: Firestore, uid: string, request: Record<string, unknown>) {
  const { householdId, memberId, messageId, session, answer } = request;
  if (Object.keys(request).length !== 6 || request.action !== "answer" ||
      typeof householdId !== "string" || typeof memberId !== "string" ||
      typeof session !== "string" || typeof messageId !== "string" || typeof answer !== "string" ||
      !isDeviceOnlyHousehold(householdId)) throw new DeviceRequestError("invalid-argument");
  await accessDevicePilot(db, uid, { householdId, action: "authorize", memberId });
  await answerDeviceWork(db, { uid, householdId, memberId, session }, messageId, answer);
  return { action: "answer" } as const;
}
