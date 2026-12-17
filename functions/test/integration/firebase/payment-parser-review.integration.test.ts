import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { expect, it } from "vitest";

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)("검토한 실패 알림만 정리하고 재수신·범위 밖 알림과 원장을 보존한다", async () => {
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^(127\.0\.0\.1|localhost):\d+$/u);
  const projectId = "demo-household-parser-review";
  const app = initializeApp({ projectId }, projectId);
  const db = getFirestore(app);
  const householdId = randomUUID();
  const logs = db.collection("notification_debug_logs");
  const ledger = db.doc("households/" + householdId + "/expenses/keep");
  const at = "2026-06-01T15:00:00.000Z";
  const base = {
    householdId, createdAt: Timestamp.fromDate(new Date(at)), requestedAt: at, parserOutcome: "rejected",
    packageName: "ios-shortcut", normalizedText: "예시카드 새 형식 승인 9,800원",
  };
  const invoke = (mode: string, input?: string) => spawnSync(process.execPath, [
    ".agents/skills/household-payment-parser/scripts/review.mjs", "--emulator", mode,
    "--household", householdId, "--from", "2026-06-02", "--to", "2026-06-02",
  ], { cwd: resolve(__dirname, "../../../.."), encoding: "utf8", input });
  const refs = Array.from({ length: 10 }, () => logs.doc());
  const [review, parsed, excluded, incomplete, unknown, changed, added, other, expired, previous] = refs;
  try {
    await Promise.all([
      review.set(base),
      parsed.set({ ...base, normalizedText: "[삼성카드]3210\n5월접수 후불교통\n(버스+지하철+통행료)\n합계 6,500원" }),
      excluded.set({ ...base, normalizedText: "[카드알림]\nKB Pay\n새 형식" }),
      incomplete.set({ ...base, normalizedText: "" }),
      unknown.set({ ...base, packageName: "example.unknown" }),
      changed.set(base),
      other.set({ ...base, householdId: randomUUID() }),
      expired.set({ ...base, privacyExpiresAt: Timestamp.fromMillis(1) }),
      previous.set({ ...base, createdAt: Timestamp.fromMillis(Date.parse(at) - 1) }),
      ledger.set({ amount: 6500 }),
    ]);
    const trace = invoke("--trace");
    expect(trace.status, trace.stderr).toBe(0);
    const lines = trace.stdout.trim().split("\n");
    expect(JSON.parse(lines.at(-1)!)).toEqual({
      counts: { review: 2, parsed: 1, excluded: 1, incomplete: 1, "unknown-source": 1 },
    });
    expect(trace.stdout).not.toContain(householdId);
    expect(trace.stdout).not.toContain("9,800");
    expect(invoke("--delete-reviewed", lines.slice(1).join("\n")).status).not.toBe(0);
    expect((await review.get()).exists).toBe(true);
    await Promise.all([changed.update({ normalizedText: "다시 받은 알림" }), added.set(base)]);
    const cleanup = invoke("--delete-reviewed", trace.stdout);
    expect(cleanup.status, cleanup.stderr).toBe(0);
    expect(JSON.parse(cleanup.stdout)).toEqual({ reviewed: 6, deleted: 5, skipped: 1 });
    expect(JSON.parse(invoke("--delete-reviewed", trace.stdout).stdout)).toEqual({ reviewed: 6, deleted: 0, skipped: 6 });
    expect((await db.getAll(...refs)).map(doc => doc.exists)).toEqual([
      false, false, false, false, false, true, true, true, true, true,
    ]);
    expect((await ledger.get()).data()).toEqual({ amount: 6500 });
  } finally {
    await Promise.all([...refs, ledger].map(ref => ref.delete()));
    await deleteApp(app);
  }
}, 30_000);
