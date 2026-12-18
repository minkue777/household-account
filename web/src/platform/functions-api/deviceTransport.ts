import { getClientSessionScope } from '@/composition/clientSessionScope';
import { preparingDevice, deviceBindings } from '@/platform/privacy/deviceBinding';
import { recoveryEnabled } from '@/platform/privacy/recoveryMarker';

export async function sendWithDevice<T>(
  request: { householdId?: string }, execute: (payload: unknown) => Promise<T>
): Promise<T> {
  const scope = getClientSessionScope();
  if (!scope || scope.accessMode !== 'member' || scope.householdId !== request.householdId ||
      (!preparingDevice(scope) && !deviceBindings.has(scope)) || !await recoveryEnabled(scope)) return execute(request);
  const { withDeviceOperation } = await import('@/platform/privacy/deviceOperation');
  return withDeviceOperation(scope, request, execute);
}
