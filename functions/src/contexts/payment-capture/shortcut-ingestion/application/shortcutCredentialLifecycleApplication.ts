import type { ShortcutCredentialLifecycleInputPort } from "./ports/in/shortcutCredentialLifecycleInputPort";
import type {
  ShortcutCredentialAccessPort,
  ShortcutCredentialSecretPort,
  ShortcutCredentialStorePort,
} from "./ports/out/shortcutCredentialLifecyclePorts";
import { recordSubject } from "../domain/policies/shortcutCredentialAccess";

export interface ShortcutCredentialLifecycleDependencies {
  readonly access: ShortcutCredentialAccessPort;
  readonly secrets: ShortcutCredentialSecretPort;
  readonly store: ShortcutCredentialStorePort;
}

export function createShortcutCredentialLifecycleApplication(
  dependencies: ShortcutCredentialLifecycleDependencies,
): ShortcutCredentialLifecycleInputPort {
  async function issue(
    input: Parameters<ShortcutCredentialLifecycleInputPort["issue"]>[0]
      | Parameters<ShortcutCredentialLifecycleInputPort["reissue"]>[0],
  ): ReturnType<ShortcutCredentialLifecycleInputPort["issue"]> {
    const access = await dependencies.access.resolveSession(input.session);
    if (access.kind === "forbidden") {
      return { kind: "forbidden", code: "HOUSEHOLD_FORBIDDEN" };
    }

    const installUrl = dependencies.secrets.installUrl();
    const generated = dependencies.secrets.generate();
    const committed = await dependencies.store.issueAndRotate({
      subject: access.subject,
      idempotencyKey: input.idempotencyKey,
      requestedAt: input.requestedAt,
      credentialId: generated.credentialId,
      secretHash: generated.secretHash,
      keyVersion: dependencies.secrets.activeKeyVersion(),
      condition: "currentCredentialId" in input
        ? { mode: "reissue", currentCredentialId: input.currentCredentialId, expectedVersion: input.expectedVersion }
        : { mode: input.issuanceMode ?? "rotate" },
    });

    if (committed.kind === "unavailable") {
      return {
        kind: "retryableFailure",
        code: "CREDENTIAL_COMMIT_UNAVAILABLE",
      };
    }
    if (committed.kind === "already-issued") {
      return {
        kind: "alreadyIssued",
        credentialId: committed.credentialId,
        credentialVersion: committed.credentialVersion,
      };
    }

    return {
      kind: "issued",
      credentialId: committed.credentialId,
      credentialVersion: committed.credentialVersion,
      rawCredential: generated.rawCredential,
      installUrl,
      issuedAt: input.requestedAt,
    };
  }

  return {
    async prepareConnection({ session, requestedAt, replace }) {
      const access = await dependencies.access.resolveSession(session);
      if (access.kind === "forbidden") return { kind: "forbidden" };
      const code = dependencies.secrets.generateConnectionCode();
      const expiresAt = new Date(Date.parse(requestedAt) + 5 * 60_000).toISOString();
      const status = await dependencies.store.prepareConnection({
        subject: access.subject,
        codeHash: dependencies.secrets.hash(code),
        expiresAt,
        ...(replace ? { replace } : {}),
      });
      return status === "prepared" ? { kind: "prepared", code, expiresAt } : { kind: "conflict" };
    },

    async exchangeConnection({ code, requestedAt }) {
      if (!/^hca-link\.v1\.[A-Za-z0-9_-]{43}$/u.test(code)) return { kind: "invalid" };
      try {
        const { credentialId, rawCredential, secretHash } = dependencies.secrets.generate();
        const status = await dependencies.store.exchangeConnection({
          codeHash: dependencies.secrets.hash(code),
          credentialId,
          secretHash,
          requestedAt,
          keyVersion: dependencies.secrets.activeKeyVersion(),
        });
        return status === "connected" ? { kind: "connected", rawCredential } : { kind: "invalid" };
      } catch {
        return { kind: "retryableFailure" };
      }
    },

    issue,
    reissue: issue,

    async authorize(input) {
      if (input.bearerCredential === null || input.bearerCredential === "") {
        return {
          kind: "unauthenticated",
          httpStatus: 401,
          code: "AUTH_REQUIRED",
        };
      }

      const credential = await dependencies.store.findBySecretHash(
        dependencies.secrets.hash(input.bearerCredential),
      );
      if (credential === undefined) {
        return {
          kind: "unauthenticated",
          httpStatus: 401,
          code: "AUTH_REQUIRED",
        };
      }
      if (credential.status === "revoked") {
        return {
          kind: "unauthenticated",
          httpStatus: 401,
          code:
            input.distinguishReplacement === true &&
            credential.replacedByCredentialId !== undefined
              ? "CREDENTIAL_REPLACED"
              : "CREDENTIAL_REVOKED",
        };
      }
      const acceptedKeyVersions =
        input.acceptedKeyVersions ?? [dependencies.secrets.activeKeyVersion()];
      if (!acceptedKeyVersions.includes(credential.keyVersion)) {
        return {
          kind: "unauthenticated",
          httpStatus: 401,
          code: "CREDENTIAL_KEY_VERSION_INVALID",
        };
      }

      const subject = recordSubject(credential);
      if ((await dependencies.access.resolveClaims(subject)).kind === "forbidden") {
        return {
          kind: "forbidden",
          httpStatus: 403,
          code: "HOUSEHOLD_FORBIDDEN",
        };
      }

      await dependencies.store.markUsed({
        credentialId: credential.credentialId,
        householdId: credential.householdId,
        requestedAt: input.requestedAt,
      });
      return {
        kind: "authorized",
        actor: {
          principalUid: credential.subjectUid,
          householdId: credential.householdId,
          actingMemberId: credential.memberId,
          capabilities: ["paymentCapture:submit"],
        },
      };
    },

    async getStatus(input) {
      const access = await dependencies.access.resolveSession(input.session);
      if (access.kind === "forbidden") {
        return { kind: "forbidden", code: "HOUSEHOLD_FORBIDDEN" };
      }
      const credential = await dependencies.store.findLatestForSubject(
        access.subject,
      );
      if (credential === undefined) return { kind: "notFound" };

      return {
        kind: "found",
        credential: {
          credentialId: credential.credentialId,
          credentialVersion: credential.credentialVersion,
          status: credential.status,
          masked: true,
          issuedAt: credential.issuedAt,
          ...(credential.lastUsedAt === undefined
            ? {}
            : { lastUsedAt: credential.lastUsedAt }),
          ...(credential.cardNotificationStatus === undefined
            ? {}
            : { cardNotificationStatus: credential.cardNotificationStatus,
                cardNotificationAt: credential.cardNotificationAt }),
        },
      };
    },

    async revoke(input) {
      const access = await dependencies.access.resolveSession(input.session);
      if (access.kind === "forbidden") {
        return { kind: "forbidden", code: "HOUSEHOLD_FORBIDDEN" };
      }
      return dependencies.store.revokeOwned({
        subject: access.subject,
        credentialId: input.credentialId,
        expectedVersion: input.expectedVersion,
        requestedAt: input.requestedAt,
        idempotencyKey: input.idempotencyKey,
      });
    },
  };
}
