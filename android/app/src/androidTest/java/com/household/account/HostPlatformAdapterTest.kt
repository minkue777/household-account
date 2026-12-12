package com.household.account

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.ApplicationInfo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.household.account.service.NotificationMessageExtractor
import com.household.account.service.FcmService
import com.household.account.paymentcapture.CaptureDeliveryQueue
import kotlinx.coroutines.runBlocking
import com.household.account.notifications.FcmServiceComponentGate
import com.household.account.session.AndroidSessionMirrorStore
import com.household.account.session.SessionMirrorSnapshot
import com.household.account.session.SessionMirrorState
import com.household.account.webhost.NotificationListenerAccess
import com.household.account.paymentcapture.AndroidKeystoreCaptureQueueStore
import com.household.account.paymentcapture.CaptureBranchReceipt
import com.household.account.paymentcapture.CaptureDeliveryEnvelope
import com.household.account.paymentcapture.CaptureSessionScope
import com.household.account.paymentcapture.CaptureSubmissionClient
import com.household.account.paymentcapture.CaptureSubmissionReceipt
import com.household.account.paymentcapture.QueuedCapture
import com.household.account.paymentcapture.RawNotificationEnvelopeV1
import org.xmlpull.v1.XmlPullParser
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HostPlatformAdapterTest {
    @Test fun encryptedJournalReopenRetriesBalanceWithoutRepeatingQuickEdit() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val store = AndroidKeystoreCaptureQueueStore(context)
        val scope = CaptureSessionScope("test-house", "test-member", 1L)
        val payment = RawNotificationEnvelopeV1.create(
            "com.kbcard.cxh.appcard", 1_783_000_000_000L, "", "payment", "", emptyList(), "test-partial"
        )
        val submitted = mutableListOf<CaptureDeliveryEnvelope>()
        val client = object : CaptureSubmissionClient {
            override suspend fun submit(envelope: CaptureDeliveryEnvelope): CaptureSubmissionReceipt {
                submitted += envelope
                val first = submitted.size == 1
                return CaptureSubmissionReceipt(
                    if (first) "partial-retryable" else "terminal",
                    CaptureBranchReceipt("created", "transaction-1", 1),
                    if (first) CaptureBranchReceipt("retryableFailure", retryable = true)
                    else CaptureBranchReceipt("recorded", "balance-1")
                )
            }
        }
        try {
            store.clear()
            val queue = CaptureDeliveryQueue(store)
            queue.enqueueAll(scope, listOf(payment))
            val partial = queue.flush(scope, client)
            assertEquals(listOf("transaction-1"), partial.followUps.map { it.transactionId })
            assertEquals(1, partial.retainedCount)

            val reopened = CaptureDeliveryQueue(AndroidKeystoreCaptureQueueStore(context))
            val completed = reopened.flush(scope, client)
            assertTrue(completed.followUps.isEmpty())
            assertEquals(listOf(payment, payment), submitted)
            assertTrue(store.load().isEmpty())
        } finally {
            store.clear()
        }
    }

    @Test fun duplicateWindowStartsOnlyAfterTheEncryptedJournalAcceptsTheNotification() = runBlocking {
        val store = AndroidKeystoreCaptureQueueStore(ApplicationProvider.getApplicationContext())
        val scope = CaptureSessionScope("test-house", "test-member", 1)
        var now = 1_000L
        var queue = CaptureDeliveryQueue(store) { now }
        suspend fun deliver(id: String, session: CaptureSessionScope = scope, key: String = "package_body") {
            val envelope = RawNotificationEnvelopeV1.create("com.kbcard.cxh.appcard", now, "", "payment", "", emptyList(), id)
            queue.enqueueAll(session, listOf(envelope), mapOf(id to key))
        }
        try {
            store.clear()
            deliver("failed-scope", scope.copy(memberId = ""))
            assertTrue(store.load().isEmpty())
            deliver("first")
            for (elapsed in listOf(29_999L, 30_000L, 30_001L)) {
                now = 1_000L + elapsed
                deliver("repeat-$elapsed")
            }
            deliver("other", key = "different_body")
            queue = CaptureDeliveryQueue(store) { now }
            deliver("new-process")
            assertEquals(listOf("first", "repeat-30001", "other", "new-process"), store.load().map { it.envelope.observationId })
        } finally {
            store.clear()
        }
    }

    @Test fun installedBackupPolicyExcludesEveryPrivateStorageDomain() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        assertEquals(0, context.applicationInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP)
        val expectedDomains = setOf("root", "file", "database", "sharedpref", "external")
        val expectedSections = mapOf(
            R.xml.backup_rules to setOf("full-backup-content"),
            R.xml.data_extraction_rules to setOf("cloud-backup", "device-transfer")
        )
        expectedSections.forEach { (resourceId, sections) ->
            val actual = mutableMapOf<String, MutableSet<String>>()
            context.resources.getXml(resourceId).use { parser ->
                var section: String? = null
                while (parser.eventType != XmlPullParser.END_DOCUMENT) {
                    if (parser.eventType == XmlPullParser.START_TAG) {
                        if (parser.name in sections) section = parser.name
                        assertFalse("Private storage must not be opted into backup", parser.name == "include")
                        if (parser.name == "exclude") {
                            assertEquals(".", parser.getAttributeValue(null, "path"))
                            actual.getOrPut(checkNotNull(section)) { mutableSetOf() }
                                .add(parser.getAttributeValue(null, "domain"))
                        }
                    }
                    parser.next()
                }
            }
            assertEquals(sections, actual.keys)
            actual.forEach { (_, domains) -> assertEquals(expectedDomains, domains) }
        }
    }

    @Test fun captureJournalReloadRunsTheActualKotlinCodecAndKeystoreWithoutPlaintext() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val store = AndroidKeystoreCaptureQueueStore(context)
        val preferences = context.getSharedPreferences("capture_delivery_queue.v1", Context.MODE_PRIVATE)
        try {
            store.clear()
            val envelope = RawNotificationEnvelopeV1.create(
                packageName = "com.kbcard.cxh.appcard",
                postedAtMillis = 1_783_000_000_000L,
                title = "private-title-sentinel",
                text = "private-payment-sentinel", bigText = "", textLines = emptyList(),
                observationId = "observation.android.keystore-journal-test"
            )
            val entry = QueuedCapture(CaptureSessionScope("private-house-sentinel", "member", 3L), envelope, 123L)
            store.replace(listOf(entry))
            val persisted = preferences.all.toString()
            assertFalse(persisted.contains("private-title-sentinel"))
            assertFalse(persisted.contains("private-payment-sentinel"))
            assertFalse(persisted.contains("private-house-sentinel"))
            assertEquals(setOf("ciphertext"), preferences.all.keys)
            assertEquals(listOf(entry), AndroidKeystoreCaptureQueueStore(context).load())
        } finally {
            store.clear()
        }
    }

    @Test fun damagedPaymentJournalIsDiscardedAndTheNextPaymentCanStillBeRecovered() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val preferences = context.getSharedPreferences("capture_delivery_queue.v1", Context.MODE_PRIVATE)
        val store = AndroidKeystoreCaptureQueueStore(context)
        fun entry(id: String) = QueuedCapture(
            CaptureSessionScope("test-house", "test-member", 1L),
            RawNotificationEnvelopeV1.create("com.kbcard.cxh.appcard", 1_783_000_000_000L, "", "payment", "", emptyList(), id),
            1_000L
        )
        try {
            store.replace(listOf(entry("damaged")))
            val ciphertext = requireNotNull(preferences.getString("ciphertext", null))
            val corrupted = (if (ciphertext.first() == 'A') "B" else "A") + ciphertext.drop(1)
            assertTrue(preferences.edit().putString("ciphertext", corrupted).commit())
            val reopened = AndroidKeystoreCaptureQueueStore(context)
            assertTrue(reopened.load().isEmpty())
            assertFalse(preferences.contains("ciphertext"))

            val next = entry("new-payment")
            reopened.replace(listOf(next))
            assertEquals(listOf(next), AndroidKeystoreCaptureQueueStore(context).load())
        } finally {
            store.clear()
        }
    }

    @Test fun logoutGateDisablesTheActualFcmServiceAndRegistrationCanReenableIt() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val component = ComponentName(context, FcmService::class.java)
        val manager = context.packageManager
        val original = manager.getComponentEnabledSetting(component)
        try {
            assertTrue(FcmServiceComponentGate.enableForRegistration(context))
            assertEquals(PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                manager.getComponentEnabledSetting(component))
            assertTrue(FcmServiceComponentGate.disableForLogout(context))
            assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                manager.getComponentEnabledSetting(component))
            // 재시작·중복 로그아웃에서도 이미 닫힌 component를 다시 열지 않습니다.
            assertTrue(FcmServiceComponentGate.disableForLogout(context))
            assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                manager.getComponentEnabledSetting(component))
        } finally {
            manager.setComponentEnabledSetting(component, original, PackageManager.DONT_KILL_APP)
        }
    }

    @Test fun listenerPermissionRequiresTheExactServiceComponent() {
        val expected = ComponentName("com.household.account", "com.household.account.service.CardNotificationListenerService")
        assertFalse(NotificationListenerAccess.isEnabled("com.household.account.fake/.Listener", expected))
        assertFalse(NotificationListenerAccess.isEnabled("com.household.account/.AnotherListener", expected))
        assertTrue(NotificationListenerAccess.isEnabled("unrelated/.Listener:" + expected.flattenToShortString(), expected))
    }

    @Suppress("DEPRECATION")
    @Test fun frameworkMessagingStyleIsExtractedThroughTheApi26CompatibleAdapter() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val notification = Notification.Builder(context, "adapter-test")
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setStyle(Notification.MessagingStyle("self").addMessage("structured payment", 1234L, "sender"))
            .build()
        val messages = NotificationMessageExtractor.extract(notification)
        assertEquals(1, messages.size)
        assertEquals("structured payment", messages.single().text)
        assertEquals(1234L, messages.single().postedAtMillis)
    }

    @Test fun sessionMirrorPersistsAnEncryptedAtomicSnapshot() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val preferences = context.getSharedPreferences("native_session_mirror.v1", Context.MODE_PRIVATE)
        val previous = preferences.getString("ciphertext", null)
        try {
            val expected = SessionMirrorState(generation = 3, snapshot = SessionMirrorSnapshot(
                "private-household-sentinel", "member-stable", "private-name-sentinel", 3,
                updatedAtEpochMillis = 10, householdName = "private-household-name-sentinel"))
            AndroidSessionMirrorStore(context).replace(expected)
            val readStarted = android.os.SystemClock.elapsedRealtimeNanos()
            assertEquals(expected, AndroidSessionMirrorStore(context).load())
            android.util.Log.i("StartupSessionRead", "encryptedReloadMs=${(android.os.SystemClock.elapsedRealtimeNanos() - readStarted) / 1_000_000.0}")
            val persisted = preferences.all.toString()
            assertFalse(persisted.contains("private-household-sentinel"))
            assertFalse(persisted.contains("private-name-sentinel"))
            assertFalse(persisted.contains("private-household-name-sentinel"))
            assertEquals(setOf("ciphertext"), preferences.all.keys)
        } finally {
            val editor = preferences.edit().clear()
            if (previous != null) editor.putString("ciphertext", previous)
            check(editor.commit())
        }
    }
}
