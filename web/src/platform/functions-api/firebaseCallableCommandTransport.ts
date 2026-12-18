import { httpsCallable } from 'firebase/functions';
import {
  HouseholdCommandEnvelope,
  HouseholdCommandName,
  HouseholdCommandOutcome,
  HouseholdCommandResults,
  parseHouseholdCommandWireResponse,
} from './householdCommandContract';
import { getClientSessionScope } from '@/composition/clientSessionScope';
import { assertSessionCommandAllowed, type HouseholdCommandTransport } from './householdCommandClient';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';
import { withFirebaseCallableRecovery } from './firebaseCallableRecovery';
import { sendWithDevice } from './deviceTransport';

const ENDPOINT = 'executeHouseholdCommand';

export class FirebaseCallableCommandTransport implements HouseholdCommandTransport {
  async send<Name extends HouseholdCommandName>(
    envelope: HouseholdCommandEnvelope<Name>
  ): Promise<HouseholdCommandOutcome<HouseholdCommandResults[Name]>> {
    const callable = httpsCallable<
      unknown,
      unknown
    >(getFidSafeFirebaseFunctions(), ENDPOINT);
    const response = await withFirebaseCallableRecovery(() => {
      assertSessionCommandAllowed(envelope.command, getClientSessionScope());
      return sendWithDevice(envelope, payload => callable(payload));
    });
    return parseHouseholdCommandWireResponse<HouseholdCommandResults[Name]>(
      response.data,
      envelope.commandId
    );
  }
}
