import type {
  IssueShortcutCredentialResult,
  RevokeShortcutCredentialResult,
  ShortcutCredentialAuthorizationResult,
  ShortcutCredentialSession,
  ShortcutCredentialStatusResult,
} from "../../../domain/model/shortcutCredentialLifecycle";

export interface ShortcutCredentialLifecycleInputPort {
  prepareConnection(input: {
    readonly session: ShortcutCredentialSession;
    readonly requestedAt: string;
    readonly replace?: { readonly currentCredentialId: string; readonly expectedVersion: number };
  }): Promise<
    | { kind: "prepared"; code: string; expiresAt: string }
    | { kind: "conflict" | "forbidden" }
  >;

  exchangeConnection(input: { readonly code: string; readonly requestedAt: string }): Promise<
    | { kind: "connected"; rawCredential: string }
    | { kind: "invalid" | "retryableFailure" }
  >;

  issue(input: {
    readonly session: ShortcutCredentialSession;
    readonly requestedAt: string;
    readonly idempotencyKey: string;
    readonly issuanceMode?: "rotate" | "if-absent";
  }): Promise<IssueShortcutCredentialResult>;

  reissue(input: {
    readonly session: ShortcutCredentialSession;
    readonly currentCredentialId: string;
    readonly expectedVersion: number;
    readonly requestedAt: string;
    readonly idempotencyKey: string;
  }): Promise<IssueShortcutCredentialResult>;

  authorize(input: {
    readonly bearerCredential: string | null;
    readonly requestedAt: string;
    readonly acceptedKeyVersions?: readonly string[];
    readonly distinguishReplacement?: boolean;
  }): Promise<ShortcutCredentialAuthorizationResult>;

  getStatus(input: {
    readonly session: ShortcutCredentialSession;
  }): Promise<ShortcutCredentialStatusResult>;

  revoke(input: {
    readonly session: ShortcutCredentialSession;
    readonly credentialId: string;
    readonly expectedVersion: number;
    readonly requestedAt: string;
    readonly idempotencyKey: string;
  }): Promise<RevokeShortcutCredentialResult>;
}
