import { httpsCallable } from 'firebase/functions';
import type { HouseholdQueryTransport } from './householdQueryClient';
import {
  type HouseholdQueryEnvelope,
  type HouseholdQueryName,
  type HouseholdQueryOutcome,
  type HouseholdQueryResults,
  parseHouseholdQueryWireResponse,
} from './householdQueryContract';
import { getFidSafeFirebaseFunctions } from './fidSafeFirebaseFunctions';
import { withFirebaseCallableRecovery } from './firebaseCallableRecovery';

export class FirebaseCallableQueryTransport implements HouseholdQueryTransport {
  async send<Name extends HouseholdQueryName>(
    envelope: HouseholdQueryEnvelope<Name>
  ): Promise<HouseholdQueryOutcome<HouseholdQueryResults[Name]>> {
    const callable = httpsCallable<HouseholdQueryEnvelope<Name>, unknown>(
      getFidSafeFirebaseFunctions(),
      'executeHouseholdQuery'
    );
    // 성능 보고 실패가 앱의 인증 복구나 조회 재시도를 유발하지 않게 합니다.
    const response = envelope.query === 'ledger.report-read-timing.v1'
      ? await callable(envelope)
      : await withFirebaseCallableRecovery(() => callable(envelope));
    return parseHouseholdQueryWireResponse<HouseholdQueryResults[Name]>(
      response.data,
      envelope.queryId
    );
  }
}
