import type * as firestore from "firebase-admin/firestore";
import { describe, expect, it } from "vitest";

import { principalClaimId } from "../../../src/adapters/firebase/access/firebasePrincipalMembershipClaim";
import { FirebaseHouseholdCommandMembershipAdapter } from "../../../src/adapters/firebase/commands/firebaseHouseholdCommandInfrastructure";

function databaseWith(
  documents: Readonly<Record<string, Record<string, unknown>>>,
) {
  const reads: string[] = [];

  const document = (path: string): unknown => ({
    collection(name: string) {
      return collection(`${path}/${name}`);
    },
    async get() {
      reads.push(path);
      const data = documents[path];
      return {
        exists: data !== undefined,
        data: () => data,
      };
    },
  });
  const collection = (path: string): unknown => ({
    doc(id: string) {
      return document(`${path}/${id}`);
    },
  });
  const database = {
    collection,
    getAll: (...references: firestore.DocumentReference[]) =>
      Promise.all(references.map(reference => reference.get())),
  } as unknown as firestore.Firestore;

  return { database, reads };
}

describe("Firebase household command membership fast path", () => {
  it("활성 principal claim 한 문서만으로 actor와 가구 lifecycle을 확인한다", async () => {
    const principalUid = "uid-member-1";
    const claimPath = `principalMembershipClaims/${principalClaimId(principalUid)}`;
    const fixture = databaseWith({
      [claimPath]: {
        principalUid,
        householdId: "household-1",
        memberId: "member-1",
        lifecycleState: "active",
        householdLifecycleState: "active",
      },
    });

    await expect(
      new FirebaseHouseholdCommandMembershipAdapter(
        fixture.database,
      ).resolveActor({
        principalUid,
        householdId: "household-1",
      }),
    ).resolves.toMatchObject({
      kind: "active",
      actor: {
        householdId: "household-1",
        actingMemberId: "member-1",
        capabilities: expect.arrayContaining(["household.write"]),
      },
    });
    expect(fixture.reads).toEqual([claimPath]);
  });

  it("claim에 반영된 가구 삭제 상태를 추가 household read 없이 거부한다", async () => {
    const principalUid = "uid-member-1";
    const claimPath = `principalMembershipClaims/${principalClaimId(principalUid)}`;
    const fixture = databaseWith({
      [claimPath]: {
        principalUid,
        householdId: "household-1",
        memberId: "member-1",
        lifecycleState: "active",
        householdLifecycleState: "deleted",
      },
    });

    await expect(
      new FirebaseHouseholdCommandMembershipAdapter(
        fixture.database,
      ).resolveActor({
        principalUid,
        householdId: "household-1",
      }),
    ).resolves.toEqual({ kind: "household-not-active" });
    expect(fixture.reads).toEqual([claimPath]);
  });
});

describe("가구 이동·탈퇴 후 명령 권한", () => {
  const request = { principalUid: "uid-a", householdId: "house-a" };
  const claimPath = `principalMembershipClaims/${principalClaimId(request.principalUid)}`;
  const claim = {
    ...request,
    memberId: "new-member",
    lifecycleState: "active",
    householdLifecycleState: "active",
    capabilities: ["household.read"],
  };
  const membership = {
    householdId: request.householdId,
    memberId: "old-member",
    status: "active",
    capabilities: ["household.write"],
  };
  const legacy = {
    "households/house-a": { lifecycleState: "active" },
    "households/house-a/memberships/uid-a": membership,
  };

  function resolve(documents: Parameters<typeof databaseWith>[0]) {
    const { database } = databaseWith(documents);
    return new FirebaseHouseholdCommandMembershipAdapter(database).resolveActor(request);
  }

  it("새 소속의 구성원과 권한만 사용하며 이전 쓰기 권한을 합치지 않는다", async () => {
    await expect(resolve({ ...legacy, [claimPath]: claim })).resolves.toEqual({
      kind: "active",
      actor: { ...request, actingMemberId: "new-member", capabilities: ["household.read"] },
    });
  });

  it.each([
    { householdId: "house-b" },
    { principalUid: "uid-b" },
    { lifecycleState: "removed" },
    { memberId: " " },
  ])("현재 소속이 유효하지 않으면 예전 소속이 남아 있어도 거부한다 %j", async (change) => {
    await expect(resolve({ ...legacy, [claimPath]: { ...claim, ...change } }))
      .resolves.toEqual({ kind: "forbidden" });
  });

  it("전역 소속을 이관하기 전에도 기존 소속의 탈퇴 상태를 존중한다", async () => {
    await expect(resolve(legacy)).resolves.toEqual({
      kind: "active",
      actor: { ...request, actingMemberId: "old-member", capabilities: ["household.write"] },
    });
    await expect(resolve({
      ...legacy,
      "households/house-a/memberships/uid-a": { ...membership, status: "removed" },
    })).resolves.toEqual({ kind: "forbidden" });
  });

  it("이관 전후 모두 삭제 시각이 남은 가구는 활성 표시와 관계없이 거부한다", async () => {
    const deletedAt = "2026-11-01T01:00:00Z";
    await expect(resolve({
      ...legacy,
      "households/house-a": { lifecycleState: "active", deletedAt },
    })).resolves.toEqual({ kind: "household-not-active" });
    await expect(resolve({ ...legacy, [claimPath]: { ...claim, deletedAt } }))
      .resolves.toEqual({ kind: "household-not-active" });
  });
});
