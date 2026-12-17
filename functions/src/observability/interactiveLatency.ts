import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { logger } from "firebase-functions";
import { normalizeClientStartupDiagnostics, type ClientStartupDiagnostics } from "./clientStartupDiagnostics";

export const INTERACTIVE_LATENCY_LOG_NAME = "interactive-latency";
export const INTERACTIVE_LATENCY_SCHEMA_VERSION =
  "interactive-latency.v1" as const;

export type InteractiveLatencyEndpoint =
  | "executeHouseholdCommand"
  | "executeHouseholdQuery"
  | "submitAndroidRawNotification"
  | "addExpenseFromMessage"
  | "consumeNotificationOutbox"
  | "clientStartup";

export type InteractiveLatencyStage =
  | "actor-membership"
  | "external-query-quota"
  | "command-receipt-claim"
  | "command-receipt-complete"
  | "command-receipt-abandon"
  | "handler"
  | "capture-membership"
  | "capture-receipt-claim"
  | "capture-receipt-save"
  | "capture-configuration"
  | "capture-configuration-rebuild"
  | "capture-persistence"
  | "privacy-key-open"
  | "privacy-field-open"
  | "privacy-field-seal"
  | "portfolio-lease-acquire"
  | "portfolio-state-read"
  | "portfolio-quote"
  | "portfolio-persistence"
  | "portfolio-provider-health"
  | "portfolio-lease-release";

export type InteractiveLatencyStatus =
  | "succeeded"
  | "rejected"
  | "failed";

export interface InteractiveLatencyLogEntry {
  readonly schemaVersion: typeof INTERACTIVE_LATENCY_SCHEMA_VERSION;
  readonly correlationId: string;
  readonly endpoint: InteractiveLatencyEndpoint;
  readonly operation: string;
  readonly revision: string;
  readonly processBootId: string;
  readonly invocationSequence: number;
  readonly stage: InteractiveLatencyStage | "total";
  readonly elapsedMs: number;
  readonly status: InteractiveLatencyStatus;
  readonly clientStartupDiagnostics?: ClientStartupDiagnostics;
}

export interface InteractiveLatencyLogSink {
  write(entry: InteractiveLatencyLogEntry): void;
}

interface MonotonicClock {
  now(): number;
}

interface InteractiveLatencyContext {
  readonly fieldWork: Map<"privacy-field-open" | "privacy-field-seal", { ms: number; failed: boolean }>;
  readonly correlationId: string;
  readonly endpoint: InteractiveLatencyEndpoint;
  readonly revision: string;
  readonly processBootId: string;
  readonly invocationSequence: number;
  readonly startedAt: number;
  readonly elapsedBeforeInvocationMs: number;
  readonly clock: MonotonicClock;
  readonly sink: InteractiveLatencyLogSink;
  operation: string;
  completed: boolean;
}

export interface InteractiveLatencyInvocation {
  readonly correlationId: string;
  run<T>(task: () => Promise<T>): Promise<T>;
  complete(status: InteractiveLatencyStatus): void;
}

const contexts = new AsyncLocalStorage<InteractiveLatencyContext>();
const PROCESS_BOOT_ID = randomUUID();
const CORRELATION_HASH_PATTERN = /^[a-f0-9]{16}$/u;
const OPERATION_PATTERN =
  /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\.v[1-9][0-9]*$/u;
let invocationSequence = 0;

const defaultClock: MonotonicClock = {
  now: () => performance.now(),
};

const defaultSink: InteractiveLatencyLogSink = {
  write(entry) {
    // Firebase logger keeps this payload structured in Cloud Logging and renders
    // the same allowlisted fields in the local Functions emulator.
    logger.info(INTERACTIVE_LATENCY_LOG_NAME, entry);
  },
};

function safeRevision(candidate: string | undefined): string | undefined {
  const normalized = candidate?.trim();
  return normalized !== undefined &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(normalized)
    ? normalized
    : undefined;
}

function processRevision(): string {
  return (
    safeRevision(process.env.K_REVISION) ??
    safeRevision(process.env.FUNCTION_VERSION) ??
    safeRevision(process.env.GAE_VERSION) ??
    safeRevision(process.env.GIT_REVISION) ??
    (process.env.FUNCTIONS_EMULATOR === "true"
      ? "local-emulator"
      : "unknown")
  );
}

const PROCESS_REVISION = processRevision();

export function recordCompletedInteractiveLatency(input: {
  readonly endpoint: InteractiveLatencyEndpoint;
  readonly operation: string;
  readonly elapsedMs: number;
  readonly status: InteractiveLatencyStatus;
  readonly clientStartupDiagnostics?: ClientStartupDiagnostics;
  readonly sink?: InteractiveLatencyLogSink;
}): void {
  if (
    input.operation.length > 120 ||
    !OPERATION_PATTERN.test(input.operation) ||
    !Number.isFinite(input.elapsedMs) ||
    input.elapsedMs < 0
  ) {
    return;
  }
  const startupPlatform = input.operation === "client.ios-pwa-first-home-complete-paint.v1" ? "ios-pwa"
    : input.operation === "client.android-app-first-home-complete-paint.v1" ? "android" : undefined;
  const diagnostics = input.endpoint === "clientStartup" && startupPlatform
    ? normalizeClientStartupDiagnostics(input.clientStartupDiagnostics, input.elapsedMs, startupPlatform)
    : undefined;
  const entry: InteractiveLatencyLogEntry = {
    schemaVersion: INTERACTIVE_LATENCY_SCHEMA_VERSION,
    correlationId: randomUUID(),
    endpoint: input.endpoint,
    operation: input.operation,
    revision: PROCESS_REVISION,
    processBootId: PROCESS_BOOT_ID,
    invocationSequence: ++invocationSequence,
    stage: "total",
    elapsedMs: Math.round(input.elapsedMs * 1_000) / 1_000,
    status: input.status,
    ...(diagnostics === undefined ? {} : { clientStartupDiagnostics: diagnostics }),
  };
  try {
    (input.sink ?? defaultSink).write(entry);
  } catch {
    // Client telemetry must never change a completed user operation.
  }
}

function elapsedMilliseconds(context: InteractiveLatencyContext, start: number) {
  const elapsed = Math.max(0, context.clock.now() - start);
  return Math.round(elapsed * 1_000) / 1_000;
}

function emit(
  context: InteractiveLatencyContext,
  stage: InteractiveLatencyStage | "total",
  elapsed: number,
  status: InteractiveLatencyStatus,
): void {
  const entry: InteractiveLatencyLogEntry = {
    schemaVersion: INTERACTIVE_LATENCY_SCHEMA_VERSION,
    correlationId: context.correlationId,
    endpoint: context.endpoint,
    operation: context.operation,
    revision: context.revision,
    processBootId: context.processBootId,
    invocationSequence: context.invocationSequence,
    stage,
    elapsedMs:
      elapsed +
      (stage === "total" ? context.elapsedBeforeInvocationMs : 0),
    status,
  };
  try {
    context.sink.write(entry);
  } catch {
    // Telemetry must never change an interactive request outcome.
  }
}

export function startInteractiveLatencyInvocation(
  endpoint: InteractiveLatencyEndpoint,
  options: {
    readonly clock?: MonotonicClock;
    readonly correlationId?: string;
    /**
     * 이벤트 큐 대기처럼 Function handler가 시작되기 전에 이미 경과한 시간입니다.
     * 단계별 시간에는 더하지 않고 사용자 관점의 total에만 포함합니다.
     */
    readonly elapsedBeforeInvocationMs?: number;
    readonly sink?: InteractiveLatencyLogSink;
  } = {},
): InteractiveLatencyInvocation {
  const clock = options.clock ?? defaultClock;
  const elapsedBeforeInvocationMs =
    typeof options.elapsedBeforeInvocationMs === "number" &&
    Number.isFinite(options.elapsedBeforeInvocationMs) &&
    options.elapsedBeforeInvocationMs >= 0
      ? Math.round(options.elapsedBeforeInvocationMs * 1_000) / 1_000
      : 0;
  const context: InteractiveLatencyContext = {
    fieldWork: new Map(),
    correlationId:
      options.correlationId !== undefined &&
      CORRELATION_HASH_PATTERN.test(options.correlationId)
        ? options.correlationId
        : randomUUID(),
    endpoint,
    operation: endpoint,
    revision: PROCESS_REVISION,
    processBootId: PROCESS_BOOT_ID,
    invocationSequence: ++invocationSequence,
    startedAt: clock.now(),
    elapsedBeforeInvocationMs,
    clock,
    sink: options.sink ?? defaultSink,
    completed: false,
  };
  return {
    correlationId: context.correlationId,
    run: (task) => contexts.run(context, task),
    complete(status) {
      if (context.completed) return;
      context.completed = true;
      emit(context, "total", elapsedMilliseconds(context, context.startedAt), status);
      for (const [stage, work] of context.fieldWork) {
        emit(context, stage, Math.round(work.ms * 1000) / 1000, work.failed ? "failed" : "succeeded");
      }
    },
  };
}

// 필드별 로그를 남기지 않고 동기 암호화·복호화 시간만 각각 한 번 합산합니다.
export function measurePrivateFieldWork<T>(stage: "privacy-field-open" | "privacy-field-seal", task: () => T): T {
  const context = contexts.getStore();
  if (!context || context.completed) return task();
  let work = context.fieldWork.get(stage);
  if (!work) {
    work = { ms: 0, failed: false };
    context.fieldWork.set(stage, work);
  }
  const start = context.clock.now();
  try {
    return task();
  } catch (error) {
    work.failed = true;
    throw error;
  } finally {
    work.ms += Math.max(0, context.clock.now() - start);
  }
}

export function correlationIdFromOpaqueValue(value: string): string {
  return createHash("sha256")
    .update(value, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function setCurrentInteractiveLatencyOperation(operation: string): void {
  const context = contexts.getStore();
  if (
    context !== undefined &&
    operation.length <= 120 &&
    OPERATION_PATTERN.test(operation)
  ) {
    context.operation = operation;
  }
}

export async function measureCurrentInteractiveLatency<T>(
  stage: InteractiveLatencyStage,
  task: () => T | Promise<T>,
): Promise<T> {
  const context = contexts.getStore();
  if (context === undefined) return task();

  const startedAt = context.clock.now();
  try {
    const value = await task();
    emit(context, stage, elapsedMilliseconds(context, startedAt), "succeeded");
    return value;
  } catch (error) {
    emit(context, stage, elapsedMilliseconds(context, startedAt), "failed");
    throw error;
  }
}

export function measureCurrentInteractiveLatencySync<T>(
  stage: InteractiveLatencyStage,
  task: () => T,
): T {
  const context = contexts.getStore();
  if (context === undefined) return task();

  const startedAt = context.clock.now();
  try {
    const value = task();
    emit(context, stage, elapsedMilliseconds(context, startedAt), "succeeded");
    return value;
  } catch (error) {
    emit(context, stage, elapsedMilliseconds(context, startedAt), "failed");
    throw error;
  }
}
