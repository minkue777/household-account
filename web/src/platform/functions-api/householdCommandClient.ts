import {
  getClientSessionScope,
  isClientSessionWriteBlocked,
  type ClientSessionScope,
} from '@/composition/clientSessionScope';
import {
  HOUSEHOLD_COMMAND_CONTRACT_VERSION,
  HouseholdCommandEnvelope,
  HouseholdCommandName,
  HouseholdCommandPayloads,
  HouseholdCommandOutcome,
  HouseholdCommandResults,
  isTenantlessCommand,
} from './householdCommandContract';
import { COMMAND_UPDATE_REQUIRED_EVENT, COMMAND_UPDATE_REQUIRED_MESSAGE } from './commandUpdateRequired';

export interface HouseholdCommandTransport {
  send<Name extends HouseholdCommandName>(
    envelope: HouseholdCommandEnvelope<Name>
  ): Promise<HouseholdCommandOutcome<HouseholdCommandResults[Name]>>;
}

export interface ExecuteHouseholdCommandOptions {
  householdId?: string;
  commandId?: string;
  idempotencyKey?: string;
}

export class HouseholdCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false
  ) {
    super(message);
    this.name = 'HouseholdCommandError';
  }
}

export function assertSessionCommandAllowed(
  command: HouseholdCommandName,
  scope: ClientSessionScope | undefined
): void {
  if (
    !isTenantlessCommand(command)
    && command !== 'access.retry-household-initialization.v1'
    && command !== 'notifications.remove-endpoint.v1'
    && isClientSessionWriteBlocked(scope)
  ) {
    throw new HouseholdCommandError(
      'SESSION_NOT_VERIFIED',
      '가계부 연결을 다시 확인한 뒤 변경해 주세요.',
      true
    );
  }
}

export function createHouseholdCommandId(prefix = 'web-command'): string {
  const id = globalThis.crypto?.randomUUID?.();
  if (id) return `${prefix}-${id}`;

  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function assertTenant(command: HouseholdCommandName, householdId: string | undefined): void {
  if (!isTenantlessCommand(command) && !householdId?.trim()) {
    throw new HouseholdCommandError(
      'HOUSEHOLD_ID_REQUIRED',
      `${command} 명령에는 householdId가 필요합니다.`
    );
  }
}

export class HouseholdCommandClient {
  constructor(
    private readonly transport: HouseholdCommandTransport,
    private readonly resolveSessionHouseholdId?: () => string | undefined,
    private readonly resolveSessionAccessMode?: () => 'member' | 'administrator-readonly' | undefined
  ) {}

  async execute<Name extends HouseholdCommandName>(
    command: Name,
    payload: HouseholdCommandPayloads[Name],
    options: ExecuteHouseholdCommandOptions = {}
  ): Promise<HouseholdCommandResults[Name]> {
    assertSessionCommandAllowed(command, getClientSessionScope());
    if (
      !isTenantlessCommand(command)
      && this.resolveSessionAccessMode?.() === 'administrator-readonly'
      && command !== 'portfolio.refresh-market-values.v1'
    ) {
      throw new HouseholdCommandError(
        'ADMIN_VIEW_READ_ONLY',
        '관리자 가계부 조회에서는 데이터를 변경할 수 없습니다.'
      );
    }
    const sessionHouseholdId = this.resolveSessionHouseholdId?.();
    if (
      !isTenantlessCommand(command) &&
      sessionHouseholdId &&
      options.householdId &&
      options.householdId !== sessionHouseholdId
    ) {
      throw new HouseholdCommandError(
        'HOUSEHOLD_SCOPE_MISMATCH',
        '명령의 가구 범위가 현재 인증 세션과 일치하지 않습니다.'
      );
    }
    const householdId = isTenantlessCommand(command)
      ? undefined
      : sessionHouseholdId ?? options.householdId;
    assertTenant(command, householdId);

    const commandId = options.commandId ?? createHouseholdCommandId();
    const envelope: HouseholdCommandEnvelope<Name> = {
      contractVersion: HOUSEHOLD_COMMAND_CONTRACT_VERSION,
      readModelVersion: 'privateFieldsV1',
      commandId,
      idempotencyKey: options.idempotencyKey ?? commandId,
      ...(householdId ? { householdId } : {}),
      command,
      payload,
    };

    const result = await this.transport.send(envelope);
    if (result.kind === 'rejected') {
      if (result.error.code === 'UPDATE_REQUIRED') {
        if (typeof window !== 'undefined') window.dispatchEvent(new Event(COMMAND_UPDATE_REQUIRED_EVENT));
        throw new HouseholdCommandError(result.error.code, COMMAND_UPDATE_REQUIRED_MESSAGE);
      }
      throw new HouseholdCommandError(
        result.error.code,
        `명령이 거부되었습니다: ${result.error.code}`,
        result.error.retryable
      );
    }

    return result.value;
  }
}
