import { createHash, randomUUID } from "node:crypto";

import type * as firestore from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";

import type { MobileNotificationEndpoint } from "../../../contexts/notifications/domain/model/mobileNotificationEndpoint";
import type {
  MobileEndpointIdentityPort,
  MobileEndpointRegistrationStore,
} from "../../../contexts/notifications/application/ports/outbound/mobileEndpointRegistrationStore";
import {
  firestoreInstantAsIso,
  firestoreTtlMergeField,
} from "../shared/firestoreTtl";

/** 수신 대상 선택과 제거 이벤트 정리가 같은 등록 시각을 비교해야 합니다. */
export function endpointLastConfirmedAt(data: firestore.DocumentData): string {
  const value = data.lastConfirmedAt ?? data.registeredAt;
  return typeof value === "string" ? value : firestoreInstantAsIso(value) ?? "";
}

export function mapFirebaseMobileEndpoint(
  snapshot: firestore.DocumentSnapshot,
): MobileNotificationEndpoint | null {
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (
    data === undefined ||
    typeof data.fid !== "string" ||
    typeof data.householdId !== "string" ||
    typeof data.memberId !== "string" ||
    (data.platform !== "android" && data.platform !== "ios-pwa")
  ) {
    throw new Error("Invalid notification endpoint document");
  }
  const expiresAt = firestoreInstantAsIso(data.expiresAt);
  // 기존 등록의 새 예약은 문서 생성 시각으로 삭제 후 재생성을 구별합니다.
  const created = snapshot.createTime;
  const registrationId = data.registrationId === undefined && created
    ? `legacy:${created.seconds}:${created.nanoseconds}`
    : typeof data.registrationId === "string" ? data.registrationId.trim() : "";
  return {
    endpointId: snapshot.id,
    registrationId,
    fid: data.fid,
    householdId: data.householdId,
    memberId: data.memberId,
    platform: data.platform,
    status: data.status === "inactive" ? "inactive" : "active",
    registrationVersion: Number(data.registrationVersion ?? 1),
    bindingVersion: Number(data.bindingVersion ?? 1),
    deviceInfo:
      typeof data.deviceInfo === "object" && data.deviceInfo !== null
        ? data.deviceInfo
        : {},
    registeredAt: String(data.registeredAt ?? data.lastConfirmedAt ?? ""),
    lastConfirmedAt: endpointLastConfirmedAt(data),
    ...(typeof data.inactiveAt === "string"
      ? { inactiveAt: data.inactiveAt }
      : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

export class Sha256MobileEndpointIdentityAdapter
  implements MobileEndpointIdentityPort
{
  endpointIdFor(fid: string): string {
    return createHash("sha256").update(fid, "utf8").digest("hex");
  }

  newRegistrationId(): string {
    return randomUUID();
  }
}

export class FirebaseMobileEndpointRegistrationStore
  implements MobileEndpointRegistrationStore
{
  constructor(private readonly database: firestore.Firestore) {}

  runForEndpoint<T>(
    endpointId: string,
    operation: Parameters<MobileEndpointRegistrationStore["runForEndpoint"]>[1],
  ): Promise<T> {
    const reference = this.database
      .collection("notificationEndpoints")
      .doc(endpointId);
    return this.database.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      return operation({
        read: async () => mapFirebaseMobileEndpoint(snapshot),
        save: async (endpoint) => {
          const { expiresAt, inactiveAt, ...activeFields } = endpoint;
          transaction.set(
            reference,
            {
              ...activeFields,
              ...(inactiveAt === undefined
                ? { inactiveAt: FieldValue.delete() }
                : { inactiveAt }),
              ...firestoreTtlMergeField(expiresAt),
              schemaVersion: 1,
              updatedAt: FieldValue.serverTimestamp(),
              ...(snapshot.exists
                ? {}
                : { createdAt: FieldValue.serverTimestamp() }),
            },
            { merge: true },
          );
        },
        remove: async () => {
          transaction.delete(reference);
        },
      }) as Promise<T>;
    });
  }
}
