import { hasScheduledJobRecovered } from "../../../platform/external-operations/application/scheduledJobIncidentRecovery";
import { readScheduledJobStatusSummary } from '../operations/scheduledJobStatusSummary';
import type * as firestore from "firebase-admin/firestore";

import type {
  AdminDashboardDailyAccess,
  AdminDashboardBillingCost,
  AdminDashboardHealth,
  AdminDashboardHouseholdActivity,
  AdminDashboardMemberActivity,
  AdminDashboardProviderHealth,
  AdminDashboardScheduledJob,
  AdminFunctionLatencyReaderPort,
  AdminOperationsDashboard,
} from "../../../platform/admin-operations/application/adminOperationsDashboard";
import { BILLING_COST_SNAPSHOT_PATH } from "./firebaseBillingCostSummaryStore";
import { loadScheduledJobDefinitions } from "../../../operations/scheduling/scheduledJobDefinitions";
import { seoulCalendarDate } from "../../../platform/usage-observability/public";
import { memberCapabilities, principalClaimId } from "../access/firebaseAccessPersistence";
import { resolveFirebaseSignedInUser } from "../access/firebaseSignedInUserResolver";

interface DashboardRead {
  readonly generatedAt: string;
  readonly rangeDays: number;
  readonly administratorUid?: string;
}

// 관리자 권한만으로는 보호 가구의 사용자별 접속을 열 수 없습니다.
async function ownHousehold(database: firestore.Firestore, uid?: string) {
  if (!uid) return;
  try {
    const [session, claimDoc] = await Promise.all([
      resolveFirebaseSignedInUser(database, uid),
      database.collection("principalMembershipClaims").doc(principalClaimId(uid)).get(),
    ]);
    if (session.kind !== "membership-found" || !session.membership.capabilities.includes("household.read")) return;
    const { householdId, memberId } = session.membership;
    // 전역 소속 도입 전의 계정은 로그인과 같은 활성 소속·가구원 검증을 거칩니다.
    const claim = claimDoc.data();
    if (claim && (claim.principalUid !== uid || claim.householdId !== householdId || claim.memberId !== memberId
      || claim.lifecycleState !== "active" || claim.deletedAt !== undefined
      || (claim.householdLifecycleState !== undefined && claim.householdLifecycleState !== "active")
      || !memberCapabilities(claim).includes("household.read"))) return;
    return householdId;
  } catch {
    // 소속이 불분명하면 가구 합계만 제공합니다.
    return;
  }
}

const OPERATIONS_DOCUMENT = "runtime";
// Runtime provider-operation routes supported by the Portfolio and Dividend adapters.
export const EXPECTED_PROVIDER_OPERATIONS = [
  { provider: "naver-domestic", operation: "market-quote" },
  { provider: "nasdaq-us", operation: "market-quote" },
  { provider: "frankfurter-v2", operation: "exchange-rate" },
  { provider: "upbit", operation: "market-quote" },
  { provider: "miraeasset-fund-nav", operation: "fund-nav" },
  { provider: "naver-krx-gold-market", operation: "market-quote" },
  { provider: "KIND", operation: "dividend-disclosure" },
] as const;
const VALID_JOB_STATUS = new Set([
  "EXPECTED",
  "RUNNING",
  "MISSING",
  "OVERDUE",
  "COMPLETE",
  "PARTIAL_FAILURE",
  "FAILED",
]);

function operationsCollection(
  database: firestore.Firestore,
  name: string,
): firestore.CollectionReference {
  return database.collection("operations").doc(OPERATIONS_DOCUMENT).collection(name);
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : 0;
}

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function instant(value: unknown): string | undefined {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "toDate" in value &&
    typeof (value as { toDate?: unknown }).toDate === "function"
  ) {
    const date = (value as { toDate(): Date }).toDate();
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return undefined;
}

function countMap(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, candidate]) => {
      const parsed = count(candidate);
      return parsed > 0 ? [[key, parsed]] : [];
    }),
  );
}

function recentDates(generatedAt: string, rangeDays: number): readonly string[] {
  const today = seoulCalendarDate(generatedAt);
  const todayTimestamp = Date.parse(`${today}T00:00:00.000Z`);
  return Array.from({ length: rangeDays }, (_, index) =>
    new Date(todayTimestamp - (rangeDays - index - 1) * 24 * 60 * 60 * 1_000)
      .toISOString()
      .slice(0, 10),
  );
}

function latest(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function totals(value: unknown): AdminDashboardScheduledJob["totals"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const data = value as Record<string, unknown>;
  return {
    target: count(data.target),
    succeeded: count(data.succeeded),
    skipped: count(data.skipped),
    failed: count(data.failed),
  };
}

export function parseAdminDashboardBillingCost(
  value: unknown,
  generatedAt: string,
): AdminDashboardBillingCost {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { status: "unavailable" };
  }
  const data = value as Record<string, unknown>;
  const billingMonth = string(data.billingMonth);
  const currency = string(data.currency);
  const monthToDateAmount = amount(data.monthToDateAmount);
  const estimatedMonthEndAmount = amount(data.estimatedMonthEndAmount);
  const calculatedAt = instant(data.calculatedAt);
  const dataUpdatedAt = instant(data.dataUpdatedAt);
  if (
    data.schemaVersion !== 1 ||
    data.status !== "available" ||
    billingMonth === undefined ||
    !/^\d{4}-\d{2}$/u.test(billingMonth) ||
    billingMonth !== seoulCalendarDate(generatedAt).slice(0, 7) ||
    currency === undefined ||
    monthToDateAmount === undefined ||
    estimatedMonthEndAmount === undefined ||
    calculatedAt === undefined ||
    dataUpdatedAt === undefined ||
    !Array.isArray(data.serviceAmounts)
  ) {
    return { status: "unavailable" };
  }
  const serviceAmounts = data.serviceAmounts.flatMap((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return [];
    }
    const service = value as Record<string, unknown>;
    const serviceId = string(service.serviceId);
    const serviceName = string(service.serviceName);
    const serviceAmount = amount(service.amount);
    return serviceId === undefined ||
      serviceName === undefined ||
      serviceAmount === undefined
      ? []
      : [{ serviceId, serviceName, amount: serviceAmount }];
  });
  return {
    status: "available",
    billingMonth,
    currency,
    monthToDateAmount,
    estimatedMonthEndAmount,
    calculatedAt,
    dataUpdatedAt,
    serviceAmounts,
  };
}

export class FirebaseAdminDashboardReader {
  constructor(
    private readonly database: firestore.Firestore,
    private readonly runtime: {
      readonly serviceName: string;
      readonly revision: string;
      readonly region: string;
    },
    private readonly functionLatencyReader?: AdminFunctionLatencyReaderPort,
  ) {}

  async read(input: DashboardRead): Promise<AdminOperationsDashboard> {
    const [overview, functionLatency] = await Promise.all([
      this.readOverview(input),
      this.readFunctionLatency(input.generatedAt),
    ]);
    return { ...overview, functionLatency };
  }

  async readFunctionLatency(generatedAt: string): Promise<AdminOperationsDashboard["functionLatency"]> {
    try {
      if (this.functionLatencyReader) {
        return await this.functionLatencyReader.read({ generatedAt, windowHours: 24 });
      }
    } catch {
      // Logging failure must not hide the operational dashboard.
    }
    return { status: "unavailable", windowHours: 24, operations: [] };
  }

  async readOverview(input: DashboardRead): Promise<Omit<AdminOperationsDashboard, "functionLatency">> {
    const definitions = loadScheduledJobDefinitions();
    const [
      householdSnapshot,
      memberSnapshot,
      statsSnapshot,
      jobStatusSnapshot,
      providerSnapshot,
      incidentSnapshot,
      billingCostSnapshot,
      androidEndpointsSnapshot,
      ownHouseholdId,
    ] =
      await Promise.all([
        this.database.collection("households")
          .select("name", "createdAt", "lifecycleState", "deletedAt", "aggregateVersion", "encryptionVersion").get(),
        this.database.collectionGroup("members")
          .select("displayName", "lifecycleState", "linkedPrincipalUid").get(),
        operationsCollection(this.database, "memberAccessStats")
          .select("householdId", "memberId", "dailyAccessCounts", "totalAccessCount", "lastAccessAt", "lastAndroidAppVersion").get(),
        operationsCollection(this.database, "scheduledJobStatuses").get(),
        operationsCollection(this.database, "providerHealth").get(),
        operationsCollection(this.database, "scheduledJobIncidents")
          .where("state", "==", "OPEN")
          .select("incidentId", "occurrenceId", "reason", "openedAt")
          .get(),
        this.database.doc(BILLING_COST_SNAPSHOT_PATH).get(),
        this.database.collection("notificationEndpoints")
          .where("platform", "==", "android")
          .where("status", "==", "active")
          .select("householdId", "memberId", "status", "deviceInfo.appVersion", "lastConfirmedAt", "expiresAt")
          .get(),
        ownHousehold(this.database, input.administratorUid),
      ]);

    const dates = recentDates(input.generatedAt, input.rangeDays);
    const today = dates.at(-1) ?? seoulCalendarDate(input.generatedAt);

    type AndroidAppVersion = NonNullable<AdminDashboardMemberActivity["androidAppVersions"]>[number];
    const androidVersionsByScope = new Map<string, Map<string, AndroidAppVersion>>();
    function rememberVersion(scope: string, version: string | undefined, lastConfirmedAt: string | undefined) {
      const versions = androidVersionsByScope.get(scope) ?? new Map<string, AndroidAppVersion>();
      const previous = versions.get(version ?? "");
      if (!previous || (lastConfirmedAt ?? "") > (previous.lastConfirmedAt ?? "")) {
        versions.set(version ?? "", {
          ...(version === undefined ? {} : { version }),
          ...(lastConfirmedAt === undefined ? {} : { lastConfirmedAt }),
        });
      }
      androidVersionsByScope.set(scope, versions);
    }
    for (const endpoint of androidEndpointsSnapshot.docs) {
      const data = endpoint.data();
      const householdId = string(data.householdId);
      const memberId = string(data.memberId);
      const expiresAt = instant(data.expiresAt);
      if (data.status !== "active" || !householdId || !memberId
        || (expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(input.generatedAt))) continue;
      rememberVersion(`${householdId}\u0000${memberId}`, string(data.deviceInfo?.appVersion), instant(data.lastConfirmedAt));
    }

    const statsByScope = new Map<string, firestore.DocumentData>();
    for (const document of statsSnapshot.docs) {
      const data = document.data();
      const householdId = string(data.householdId);
      const memberId = string(data.memberId);
      if (!householdId || !memberId) continue;
      const scope = `${householdId}\u0000${memberId}`;
      statsByScope.set(scope, data);
      const version = string(data.lastAndroidAppVersion?.version);
      const confirmedAt = instant(data.lastAndroidAppVersion?.lastConfirmedAt);
      if (version && confirmedAt) rememberVersion(scope, version, confirmedAt);
    }

    // 전체 경로로 연결해야 다른 위치의 동명 컬렉션이나 삭제된 부모의 멤버가 섞이지 않습니다.
    const membersByParent = new Map<string, firestore.QueryDocumentSnapshot[]>();
    for (const member of memberSnapshot.docs) {
      const parent = member.ref.parent.parent;
      if (!parent) continue;
      const members = membersByParent.get(parent.path) ?? [];
      members.push(member);
      membersByParent.set(parent.path, members);
    }
    const households: AdminDashboardHouseholdActivity[] =
      householdSnapshot.docs.flatMap((household) => {
        const data = household.data();
        const name = string(data.name);
        if (name === undefined) return [];
        const members: AdminDashboardMemberActivity[] =
          (membersByParent.get(household.ref.path) ?? []).flatMap((member) => {
            const memberData = member.data();
            const displayName = string(memberData.displayName);
            if (displayName === undefined) return [];
            const stats = statsByScope.get(`${household.id}\u0000${member.id}`);
            const dailyCounts = countMap(stats?.dailyAccessCounts);
            return [{
              memberId: member.id,
              displayName,
              lifecycleState:
                memberData.lifecycleState === "removed" ? "removed" : "active",
              linkedPrincipal: string(memberData.linkedPrincipalUid) !== undefined,
              androidAppVersions: [...(androidVersionsByScope.get(`${household.id}\u0000${member.id}`)?.values() ?? [])]
                .sort((left, right) => (right.lastConfirmedAt ?? "").localeCompare(left.lastConfirmedAt ?? "")
                  || (left.version ?? "").localeCompare(right.version ?? "")),
              totalAccessCount: count(stats?.totalAccessCount),
              todayAccessCount: dailyCounts[today] ?? 0,
              ...(instant(stats?.lastAccessAt) === undefined
                ? {}
                : { lastAccessAt: instant(stats?.lastAccessAt) }),
              dailyAccess: dates.map((date) => ({
                date,
                count: dailyCounts[date] ?? 0,
              })),
            }];
          });
        members.sort((left, right) =>
          left.displayName.localeCompare(right.displayName, "ko"),
        );
        const householdLastAccessAt = members.reduce<string | undefined>(
          (value, member) => latest(value, member.lastAccessAt),
          undefined,
        );
        return [{
          householdId: household.id,
          name,
          ...(data.encryptionVersion !== undefined ? { protectedHome: true } : {}),
          createdAt:
            instant(data.createdAt) ??
            new Date(0).toISOString(),
          lifecycleState:
            data.lifecycleState === "deleted" || data.deletedAt !== undefined
              ? "deleted"
              : "active",
          aggregateVersion: Math.max(1, count(data.aggregateVersion)),
          memberCount: members.filter(
            ({ lifecycleState }) => lifecycleState === "active",
          ).length,
          totalAccessCount: members.reduce(
            (sum, member) => sum + member.totalAccessCount,
            0,
          ),
          todayAccessCount: members.reduce(
            (sum, member) => sum + member.todayAccessCount,
            0,
          ),
          ...(householdLastAccessAt === undefined
            ? {}
            : { lastAccessAt: householdLastAccessAt }),
          members,
        }];
      });
    households.sort((left, right) =>
      left.lifecycleState.localeCompare(right.lifecycleState) ||
      right.createdAt.localeCompare(left.createdAt) ||
      left.name.localeCompare(right.name, "ko"),
    );

    const jobStatuses = jobStatusSnapshot.docs.map(document => readScheduledJobStatusSummary(document.data())!);
    const latestRunByName = new Map(jobStatuses.map(summary => [summary.jobName, summary.latestRun]));
    const scheduledJobs: AdminDashboardScheduledJob[] =
      definitions.definitions.map((definition) => {
        const data = latestRunByName.get(definition.jobName);
        const rawStatus = string(data?.status);
        const latestStatus =
          rawStatus !== undefined && VALID_JOB_STATUS.has(rawStatus)
            ? rawStatus as AdminDashboardScheduledJob["latestStatus"]
            : "UNKNOWN";
        const scheduledFor = instant(data?.scheduledFor);
        const lastUpdatedAt =
          instant(data?.lastUpdatedAt);
        const runTotals = totals(data?.totals);
        return {
          jobName: definition.jobName,
          cron: definition.cron,
          latestStatus,
          ...(scheduledFor === undefined ? {} : { scheduledFor }),
          ...(lastUpdatedAt === undefined ? {} : { lastUpdatedAt }),
          ...(runTotals === undefined ? {} : { totals: runTotals }),
        };
      });

    const providerHealth: AdminDashboardProviderHealth[] =
      providerSnapshot.docs.flatMap((document) => {
        const data = document.data();
        const provider = string(data.provider);
        const operation = string(data.operation);
        const lastAttemptAt = instant(data.lastAttemptAt);
        const status =
          data.status === "healthy" ||
          data.status === "degraded" ||
          data.status === "outage"
            ? data.status
            : undefined;
        if (
          provider === undefined ||
          operation === undefined ||
          lastAttemptAt === undefined ||
          status === undefined
        ) {
          return [];
        }
        return [{
          provider,
          operation,
          status,
          lastAttemptAt,
          ...(instant(data.lastSuccessAt) === undefined
            ? {}
            : { lastSuccessAt: instant(data.lastSuccessAt) }),
          consecutiveFailedRuns: count(data.consecutiveFailedRuns),
          lastResultKind: string(data.lastResultKind) ?? "UNKNOWN",
          ...(string(data.lastErrorCode) === undefined
            ? {}
            : { lastErrorCode: string(data.lastErrorCode) }),
          alertState: data.alertState === "open" ? "open" : "closed",
        }];
      });
    for (const expected of EXPECTED_PROVIDER_OPERATIONS) {
      if (!providerHealth.some(row => row.provider === expected.provider && row.operation === expected.operation)) {
        providerHealth.push({ ...expected, status: "unknown", consecutiveFailedRuns: 0, lastResultKind: "NOT_OBSERVED", alertState: "closed" });
      }
    }
    providerHealth.sort((left, right) =>
      left.status.localeCompare(right.status) ||
      left.provider.localeCompare(right.provider),
    );

    const pendingIncidents = incidentSnapshot.docs.flatMap((document) => {
      const data = document.data();
      const occurrenceId = string(data.occurrenceId);
      const reason = string(data.reason);
      const openedAt = instant(data.openedAt);
      if (occurrenceId !== undefined && openedAt !== undefined && jobStatuses.some(summary =>
        summary.latestSuccessfulRun && hasScheduledJobRecovered({ occurrenceId, openedAt }, summary.latestSuccessfulRun),
      )) return [];
      return occurrenceId === undefined ||
        reason === undefined ||
        openedAt === undefined
        ? []
        : [{
            incidentId: string(data.incidentId) ?? document.id,
            occurrenceId,
            reason,
            openedAt,
          }];
    });
    // A historical occurrence may terminate after a newer one started. Read only
    // still-open incident owners, preserving exact recovery without scanning history.
    const ids = new Set(pendingIncidents.map(incident => incident.occurrenceId));
    const runs = operationsCollection(this.database, "scheduledJobRuns");
    const incidentRuns = ids.size === 0 ? [] : await this.database.getAll(
      ...Array.from(ids, id => runs.doc(id)), { fieldMask: ["status"] },
    );
    const runStatus = new Map(incidentRuns.map(run => [run.id, run.data()?.status]));
    const incidents = pendingIncidents.filter(incident => !hasScheduledJobRecovered(incident, {
      occurrenceId: incident.occurrenceId, status: runStatus.get(incident.occurrenceId),
    }));

    const dailyAccess: AdminDashboardDailyAccess[] = dates.map((date, index) => ({
      date,
      count: households.reduce(
        (householdSum, household) =>
          householdSum +
          household.members.reduce(
            (memberSum, member) =>
              memberSum +
              member.dailyAccess[index].count,
            0,
          ),
        0,
      ),
    }));
    const failedJob = scheduledJobs.some(({ latestStatus }) =>
      latestStatus === "MISSING" ||
      latestStatus === "OVERDUE" ||
      latestStatus === "FAILED" ||
      latestStatus === "PARTIAL_FAILURE",
    );
    const unknownJob = scheduledJobs.some(
      ({ latestStatus }) => latestStatus === "UNKNOWN",
    );
    const providerOutage = providerHealth.some(({ status }) => status === "outage");
    const providerDegraded = providerHealth.some(
      ({ status }) => status === "degraded" || status === "unknown",
    );
    const health: AdminDashboardHealth =
      incidents.length > 0 || providerOutage
        ? "critical"
        : failedJob || unknownJob || providerDegraded || providerHealth.length === 0
          ? "degraded"
          : "healthy";

    return {
      generatedAt: input.generatedAt,
      service: {
        apiStatus: "online",
        health,
        ...this.runtime,
      },
      summary: {
        activeHouseholds: households.filter(
          ({ lifecycleState }) => lifecycleState === "active",
        ).length,
        deletedHouseholds: households.filter(
          ({ lifecycleState }) => lifecycleState === "deleted",
        ).length,
        activeMembers: households.reduce(
          (sum, household) => sum + household.memberCount,
          0,
        ),
        todayAccessCount: households.reduce(
          (sum, household) => sum + household.todayAccessCount,
          0,
        ),
        totalAccessCount: households.reduce(
          (sum, household) => sum + household.totalAccessCount,
          0,
        ),
        unhealthyProviders: providerHealth.filter(
          ({ status }) => status !== "healthy",
        ).length,
        openIncidents: incidents.length,
      },
      dailyAccess,
      households: households.map(household => {
        if (!household.protectedHome) return household;
        const members = household.householdId === ownHouseholdId && household.lifecycleState === "active"
          ? household.members.filter(member => member.lifecycleState === "active" && member.linkedPrincipal)
            .map(member => ({ ...member, dailyAccess: [], androidAppVersions: member.androidAppVersions?.slice(0, 1) }))
          : [];
        return { ...household, members };
      }),
      scheduledJobs,
      providerHealth,
      incidents,
      billingCost: parseAdminDashboardBillingCost(
        billingCostSnapshot.data(),
        input.generatedAt,
      ),
    };
  }
}
