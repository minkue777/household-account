package com.household.account.auth

import android.app.Activity
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.GoogleAuthProvider
import com.household.account.BuildConfig
import com.household.account.server.FirebaseAuthenticatedCallableGateway
import com.household.account.server.UnauthenticatedCommandException
import com.household.account.session.NativeMembershipResolution
import com.household.account.session.NativeMembershipResolver
import com.household.account.session.NativeSession
import com.household.account.util.FidEndpointManager
import com.household.account.util.HouseholdPreferences
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext

sealed interface NativeAuthResult {
    data class SignedIn(
        val customToken: String,
        val principalUid: String? = null,
        val signedInUserResolution: Map<String, Any?>? = null
    ) : NativeAuthResult
    data object SignedOut : NativeAuthResult
    data class Rejected(val code: String) : NativeAuthResult
}

class NativeAuthCoordinator(
    private val activity: Activity,
    private val firebaseAuth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val credentialManager: CredentialManager = CredentialManager.create(activity),
    private val callableGateway: FirebaseAuthenticatedCallableGateway =
        FirebaseAuthenticatedCallableGateway()
) {
    @Volatile
    private var bootstrappedMembership: NativeMembershipResolution.Ready? = null
    suspend fun signIn(): NativeAuthResult {
        val firstAttempt = signInAndExchange(retryExpired = true)
        if (
            firstAttempt is NativeAuthResult.Rejected &&
            firstAttempt.code == WEBVIEW_SESSION_AUTH_EXPIRED
        ) {
            // Android FirebaseAuth 객체만 남고 refresh token이 폐기된 경우 같은
            // currentUser로 callable을 무한 재시도하지 않습니다. 로컬 세션을 한 번
            // 재인증한 뒤 새 ID token으로 WebView custom token을 다시 교환합니다.
            return signInAndExchange(retryExpired = false)
        }
        return firstAttempt
    }

    private suspend fun signInAndExchange(retryExpired: Boolean): NativeAuthResult {
        if (firebaseAuth.currentUser == null) {
            val expected = NativeSession.current(activity)
            val webClientId = BuildConfig.GOOGLE_WEB_CLIENT_ID.trim()
            if (webClientId.isEmpty()) {
                return NativeAuthResult.Rejected("GOOGLE_WEB_CLIENT_ID_REQUIRED")
            }
            val idToken = try {
                googleIdToken(webClientId, filterAuthorizedAccounts = true)
            } catch (_: NoCredentialException) {
                try {
                    googleIdToken(webClientId, filterAuthorizedAccounts = false)
                } catch (_: GetCredentialCancellationException) {
                    return NativeAuthResult.Rejected("SIGN_IN_CANCELLED")
                } catch (_: Exception) {
                    return NativeAuthResult.Rejected("GOOGLE_CREDENTIAL_FAILED")
                }
            } catch (_: GetCredentialCancellationException) {
                return NativeAuthResult.Rejected("SIGN_IN_CANCELLED")
            } catch (_: Exception) {
                return NativeAuthResult.Rejected("GOOGLE_CREDENTIAL_FAILED")
            }

            try {
                val firebaseCredential = GoogleAuthProvider.getCredential(idToken, null)
                authChanges.withLock {
                    if (expected != NativeSession.current(activity)) return NativeAuthResult.Rejected("SESSION_SCOPE_MISMATCH")
                    firebaseAuth.signInWithCredential(firebaseCredential).await()
                }
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                return NativeAuthResult.Rejected("FIREBASE_SIGN_IN_FAILED")
            }
        }

        return exchangeCurrentSignedInSession(retryExpired)
    }

    private suspend fun exchangeCurrentSignedInSession(retryExpired: Boolean): NativeAuthResult {
        val expected = NativeSession.current(activity)
        if (expected.uid == null) {
            return NativeAuthResult.Rejected("NATIVE_AUTH_REQUIRED")
        }
        val response = try {
            callableGateway.call(WEBVIEW_SESSION_FUNCTION, emptyMap())
        } catch (_: UnauthenticatedCommandException) {
            authChanges.withLock {
                if (expected != NativeSession.current(activity)) return NativeAuthResult.Rejected("SESSION_SCOPE_MISMATCH")
                if (retryExpired) firebaseAuth.signOut()
            }
            return NativeAuthResult.Rejected(WEBVIEW_SESSION_AUTH_EXPIRED)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return NativeAuthResult.Rejected("WEBVIEW_SESSION_TOKEN_FAILED")
        }
        if (expected != NativeSession.current(activity)) return NativeAuthResult.Rejected("SESSION_SCOPE_MISMATCH")
        if (response["contractVersion"] != WEBVIEW_SESSION_CONTRACT) {
            return NativeAuthResult.Rejected("WEBVIEW_SESSION_CONTRACT_INVALID")
        }
        val customToken = response["customToken"]?.toString().orEmpty()
        val nativeCustomToken = response["nativeCustomToken"]?.toString().orEmpty()
        if (customToken.isBlank() || nativeCustomToken.isBlank()) {
            return NativeAuthResult.Rejected("WEBVIEW_SESSION_TOKEN_INVALID")
        }

        val principalUid = response["principalUid"]?.toString()
        val rawResolution = response["signedInUserResolution"]
        if (principalUid == null && rawResolution == null) {
            // 구버전 Function과의 롤링 배포 호환: Web이 기존 Membership Command로 fallback합니다.
            bootstrappedMembership = null
            return NativeAuthResult.SignedIn(customToken)
        }
        val resolution = stringKeyedMap(rawResolution)
        if (
            principalUid.isNullOrBlank() ||
            principalUid != firebaseAuth.currentUser?.uid ||
            resolution == null
        ) {
            return NativeAuthResult.Rejected("WEBVIEW_SESSION_MEMBERSHIP_INVALID")
        }
        val nativeResolution = NativeMembershipResolver.acceptAuthoritative(activity.applicationContext, resolution, expected)
        if (nativeResolution is NativeMembershipResolution.Failed) return NativeAuthResult.Rejected(nativeResolution.code)
        // 서버가 검증한 가구·가구원 claim이 포함된 세션으로 Native Auth도
        // 교체합니다. 이후 결제 알림 수집은 매번 Firestore membership을 다시
        // 읽지 않고 검증된 ID token만으로 바로 처리할 수 있습니다.
        try {
            authChanges.withLock {
                val current = NativeSession.current(activity)
                if (current.uid != principalUid ||
                    (nativeResolution is NativeMembershipResolution.Ready && current.scope != nativeResolution.scope) ||
                    (nativeResolution == NativeMembershipResolution.FirstVisit && current.scope.isUsable)
                ) return NativeAuthResult.Rejected("SESSION_SCOPE_MISMATCH")
                firebaseAuth.signInWithCustomToken(nativeCustomToken).await()
                bootstrappedMembership = nativeResolution as? NativeMembershipResolution.Ready
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return NativeAuthResult.Rejected("NATIVE_CAPTURE_SESSION_FAILED")
        }
        return NativeAuthResult.SignedIn(customToken, principalUid, resolution)
    }

    suspend fun signOut(): NativeAuthResult {
        val context = activity.applicationContext
        val session = HouseholdPreferences.snapshot(context)
        val householdId = session?.householdId.orEmpty()
        val memberId = session?.memberId.orEmpty()
        // 원격 endpoint 삭제가 실패해도 FcmService component를 먼저 끄고 로컬
        // unregister를 별도로 시도하여 로그아웃 설치의 OS 자동 표시 경로를 닫습니다.
        try {
            withContext(Dispatchers.IO) {
                FidEndpointManager.detachCurrentInstallationForLogout(context, householdId, memberId)
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            // component gate 실패를 포함한 로컬 FCM 오류가 로그아웃 자체를 막지 않는다.
        }

        try {
            withContext(Dispatchers.IO) {
                authChanges.withLock {
                    NativeMembershipResolver.clearForLogout {
                        HouseholdPreferences.clearHouseholdKey(context)
                        bootstrappedMembership = null
                        firebaseAuth.signOut()
                    }
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return NativeAuthResult.Rejected("SESSION_PURGE_FAILED")
        }
        runCatching {
            credentialManager.clearCredentialState(ClearCredentialStateRequest())
        }
        return NativeAuthResult.SignedOut
    }

    suspend fun refreshMembership(): NativeMembershipResolution {
        val bootstrapped = bootstrappedMembership
        bootstrappedMembership = null
        return bootstrapped?.takeIf { it.scope == HouseholdPreferences.currentScope(activity) }
            ?: NativeMembershipResolver.refresh(activity.applicationContext)
    }

    private suspend fun googleIdToken(
        webClientId: String,
        filterAuthorizedAccounts: Boolean
    ): String {
        val option = GetGoogleIdOption.Builder()
            .setServerClientId(webClientId)
            .setFilterByAuthorizedAccounts(filterAuthorizedAccounts)
            .setAutoSelectEnabled(filterAuthorizedAccounts)
            .build()
        val request = GetCredentialRequest.Builder()
            .addCredentialOption(option)
            .build()
        val credential = credentialManager.getCredential(
            context = activity,
            request = request
        ).credential
        require(
            credential is CustomCredential &&
                credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
        )
        return GoogleIdTokenCredential.createFrom(credential.data).idToken
    }

    private fun stringKeyedMap(value: Any?): Map<String, Any?>? {
        val raw = value as? Map<*, *> ?: return null
        if (raw.keys.any { it !is String }) return null
        return raw.entries.associate { (key, entryValue) -> key as String to entryValue }
    }

    companion object {
        private val authChanges = Mutex()
        const val WEBVIEW_SESSION_FUNCTION = "createWebViewSessionToken"
        const val WEBVIEW_SESSION_CONTRACT = "webview-session-token.v1"
        const val WEBVIEW_SESSION_AUTH_EXPIRED = "WEBVIEW_SESSION_AUTH_EXPIRED"
    }
}
