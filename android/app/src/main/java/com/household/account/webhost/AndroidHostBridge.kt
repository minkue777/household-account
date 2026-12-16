package com.household.account.webhost

import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import com.household.account.auth.NativeAuthCoordinator
import com.household.account.auth.NativeAuthResult
import com.household.account.paymentcapture.AndroidCaptureDelivery
import com.household.account.session.NativeMembershipResolution
import com.household.account.util.FidEndpointManager
import com.household.account.util.HouseholdPreferences
import com.google.firebase.auth.FirebaseAuth
import com.household.account.quickedit.QuickEditCommandDelivery
import com.household.account.quickedit.QuickEditUpdateFeedbackBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** 정확한 허용 origin에서만 노출되는 versioned Android host contract입니다. */
class AndroidHostBridge(
    private val context: Activity,
    createAuthCoordinator: () -> NativeAuthCoordinator = { NativeAuthCoordinator(context) },
    private val consumeAppLaunchDurationMillis: () -> Long?,
    private val readAppLaunchTimings: () -> Map<String, Long> = { emptyMap() }
) {
    // A restored Web Auth session does not need Native authentication at startup.
    private val authCoordinator by lazy(createAuthCoordinator)
    private val updateFeedbackBridge by lazy {
        QuickEditUpdateFeedbackBridge(
            currentPrincipalUid = { FirebaseAuth.getInstance().currentUser?.uid },
            currentScope = { HouseholdPreferences.currentScope(context) },
            readFeedback = { QuickEditCommandDelivery.updateFeedback(context.applicationContext, it) },
            acknowledge = { scope, ids -> QuickEditCommandDelivery.acknowledgeUpdateFeedback(context.applicationContext, scope, ids) }
        )
    }

    suspend fun handle(rawMessage: String, onStartupContentReady: (() -> Unit)? = null): String {
        val request = runCatching { JSONObject(rawMessage) }.getOrNull()
            ?: return rejected("invalid-request", "INVALID_JSON")
        val requestId = request.optString("requestId")
        if (request.optString("contractVersion") != REQUEST_VERSION || requestId.isBlank()) {
            return rejected(requestId.ifBlank { "invalid-request" }, "INVALID_CONTRACT")
        }
        val payload = request.optJSONObject("payload")
            ?: return rejected(requestId, "PAYLOAD_REQUIRED")

        return when (request.optString("operation")) {
            "startup.content-ready" -> when {
                onStartupContentReady == null -> rejected(requestId, "UNKNOWN_OPERATION")
                payload.length() != 0 -> rejected(requestId, "INVALID_PAYLOAD")
                else -> {
                    onStartupContentReady()
                    succeeded(requestId, JSONObject())
                }
            }
            QuickEditUpdateFeedbackBridge.GET_OPERATION, QuickEditUpdateFeedbackBridge.ACK_OPERATION -> try {
                succeeded(requestId, updateFeedbackBridge.handle(request.getString("operation"), payload))
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                rejected(requestId, if (error.message == "SESSION_SCOPE_MISMATCH") "SESSION_SCOPE_MISMATCH" else "UPDATE_FEEDBACK_UNAVAILABLE")
            }
            "app.get-version" -> succeeded(
                requestId,
                JSONObject().put("version", appVersion() ?: JSONObject.NULL)
            )
            "performance.get-app-launch-duration" -> {
                val duration = consumeAppLaunchDurationMillis()
                val result = JSONObject().put("durationMs", duration ?: JSONObject.NULL)
                if (duration != null) {
                    result.put("startupTimingsMs", JSONObject(readAppLaunchTimings()))
                }
                succeeded(requestId, result)
            }
            "quick-edit.get-overlay-enabled" -> scoped(requestId, payload) { householdId, memberId ->
                JSONObject().put(
                    "enabled",
                    HouseholdPreferences.isQuickEditOverlayEnabled(context, householdId, memberId)
                )
            }
            "quick-edit.set-overlay-enabled" -> scoped(requestId, payload) { householdId, memberId ->
                if (!payload.has("enabled")) return@scoped null
                HouseholdPreferences.setQuickEditOverlayEnabled(
                    context,
                    householdId,
                    memberId,
                    payload.getBoolean("enabled")
                )
                JSONObject()
            }
            "auth.sign-in" -> when (val result = authCoordinator.signIn()) {
                is NativeAuthResult.SignedIn -> {
                    val value = JSONObject().put("customToken", result.customToken)
                    if (
                        result.principalUid != null &&
                        result.signedInUserResolution != null
                    ) {
                        value
                            .put("principalUid", result.principalUid)
                            .put(
                                "signedInUserResolution",
                                JSONObject(result.signedInUserResolution)
                            )
                    }
                    succeeded(requestId, value)
                }
                is NativeAuthResult.Rejected -> rejected(requestId, result.code)
                NativeAuthResult.SignedOut -> rejected(requestId, "AUTH_RESULT_INVALID")
            }
            "auth.sign-out" -> when (val result = authCoordinator.signOut()) {
                NativeAuthResult.SignedOut -> succeeded(requestId, JSONObject())
                is NativeAuthResult.Rejected -> rejected(requestId, result.code)
                is NativeAuthResult.SignedIn -> rejected(requestId, "AUTH_RESULT_INVALID")
            }
            "session.refresh" -> when (val result = authCoordinator.refreshMembership()) {
                is NativeMembershipResolution.Ready -> {
                    FidEndpointManager.registerCurrentInstallation(context.applicationContext)
                    AndroidCaptureDelivery.scheduleRetry(context.applicationContext)
                    succeeded(
                        requestId,
                        JSONObject()
                            .put("householdId", result.scope.householdId)
                            .put("memberId", result.scope.memberId)
                            .put("sessionGeneration", result.scope.sessionGeneration)
                    )
                }
                NativeMembershipResolution.FirstVisit -> rejected(requestId, "FIRST_VISIT_REQUIRED")
                is NativeMembershipResolution.Failed -> rejected(requestId, result.code)
            }
            else -> rejected(requestId, "UNKNOWN_OPERATION")
        }
    }

    private suspend fun scoped(
        requestId: String,
        payload: JSONObject,
        block: (householdId: String, memberId: String) -> JSONObject?
    ): String = withContext(Dispatchers.IO) {
        val householdId = payload.optString("householdId")
        val memberId = payload.optString("memberId")
        val session = HouseholdPreferences.snapshot(context)
        if (
            householdId.isBlank() || memberId.isBlank() ||
            session?.householdId != householdId || session.memberId != memberId
        ) {
            return@withContext rejected(requestId, "SESSION_SCOPE_MISMATCH")
        }
        val value = runCatching { block(householdId, memberId) }.getOrNull()
            ?: return@withContext rejected(requestId, "INVALID_PAYLOAD")
        succeeded(requestId, value)
    }

    private fun succeeded(requestId: String, value: JSONObject): String = JSONObject()
        .put("contractVersion", RESPONSE_VERSION)
        .put("requestId", requestId)
        .put(
            "result",
            JSONObject().put("kind", "succeeded").put("value", value)
        )
        .toString()

    private fun rejected(requestId: String, code: String): String = JSONObject()
        .put("contractVersion", RESPONSE_VERSION)
        .put("requestId", requestId)
        .put(
            "result",
            JSONObject().put("kind", "rejected").put(
                "error",
                JSONObject().put("code", code)
            )
        )
        .toString()

    private fun appVersion(): String? = try {
        val packageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageInfo(
                context.packageName,
                PackageManager.PackageInfoFlags.of(0)
            )
        } else {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, 0)
        }
        packageInfo.versionName
    } catch (_: Exception) {
        null
    }

    companion object {
        const val OBJECT_NAME = "HouseholdNativeBridge"
        const val REQUEST_VERSION = "android-bridge.v1"
        const val RESPONSE_VERSION = "android-bridge-response.v1"
    }
}
