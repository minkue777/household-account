import type { Firestore } from "firebase-admin/firestore";
import { expect, it, vi } from "vitest";
import { FirebaseShortcutIngressGateAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutHttpInfrastructure";
import { FirebaseShortcutCredentialAccessAdapter } from "../../../src/adapters/firebase/payment-capture/firebaseShortcutCredentialInfrastructure";
import { InMemoryFirestore } from "../../support/in-memory-firestore";

it("단축어 소속은 한 번에 조회하고 탈퇴 직후부터 거부한다", async () => {
  const memory = new InMemoryFirestore();
  memory.seed("households/h", { lifecycleState: "active" });
  memory.seed("households/h/memberships/u", { householdId: "h", principalUid: "u", memberId: "m", lifecycleState: "active" });
  memory.seed("households/h/members/m", { lifecycleState: "active" });
  const adapter = new FirebaseShortcutCredentialAccessAdapter(memory as unknown as Firestore);
  const reads = vi.spyOn(memory, "getAll");
  const subject = { householdId: "h", subjectUid: "u", memberId: "m" };
  expect(await adapter.resolveClaims(subject)).toEqual({ kind: "active" });
  memory.remove("households/h/members/m");
  expect(await adapter.resolveClaims(subject)).toEqual({ kind: "forbidden" });
  expect(reads.mock.calls.map(batch => batch.length)).toEqual([3, 3]);
});

it("단축어 분당·일일 한도 중 하나가 소진되면 두 카운터를 모두 유지한다", async () => {
  const memory = new InMemoryFirestore();
  let now = Date.parse("2026-12-16T03:00:00Z");
  const gate = new FirebaseShortcutIngressGateAdapter(memory as unknown as Firestore, {
    maxIpRequestsPerMinute: 10, maxCredentialRequestsPerMinute: 1, maxCredentialRequestsPerDay: 2,
  }, () => new Date(now));
  expect(await gate.evaluate("key")).toEqual({ kind: "allowed" });
  expect(await gate.evaluate("key")).toEqual({ kind: "rate-limited" });
  now += 60_000;
  expect(await gate.evaluate("key")).toEqual({ kind: "allowed" });
  now += 60_000;
  expect(await gate.evaluate("key")).toEqual({ kind: "quota-exceeded" });
  const counters = memory.documentsInCollection("shortcutIngressCounters").map(row => row.value);
  expect(counters.map(counter => counter.count).sort()).toEqual([1, 1, 2]);
  expect(counters.find(counter => counter.scope === "credential-day")?.count).toBe(2);
});
