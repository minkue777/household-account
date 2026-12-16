package com.household.account.session

import android.content.Context
import com.google.firebase.auth.FirebaseAuth
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.util.HouseholdPreferences

/** 소속 확인 전에도 로그아웃 전후를 구분할 수 있도록 마지막 세대를 보존합니다. */
internal data class NativeSession(
    val uid: String?,
    val scope: CaptureSessionScope,
    val transitioning: Boolean = false
) {
    fun canDeliverTo(current: NativeSession): Boolean {
        if (transitioning || uid.isNullOrBlank() || uid != current.uid || !current.scope.isUsable) return false
        // 수신 직후 같은 계정의 최초 소속 확인만 허용합니다. 로그아웃도 세대를 증가시킵니다.
        return scope == current.scope || (!scope.isUsable &&
            current.scope.sessionGeneration == scope.sessionGeneration + 1)
    }

    companion object {
        fun current(context: Context): NativeSession =
            HouseholdPreferences.sessionFor(context, FirebaseAuth.getInstance().currentUser?.uid)
    }
}
