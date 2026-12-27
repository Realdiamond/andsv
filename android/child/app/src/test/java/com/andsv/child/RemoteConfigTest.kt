package com.andsv.child

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class RemoteConfigTest {

    private fun applied(current: RemoteConfig, json: String): RemoteConfig {
        val outcome = RemoteConfig.apply(current, JSONObject(json))
        assertTrue(outcome is RemoteConfig.ApplyOutcome.Applied)
        return (outcome as RemoteConfig.ApplyOutcome.Applied).config
    }

    @Test
    fun defaultsCaptureEverything() {
        val c = RemoteConfig()
        assertFalse(c.notifications.filteringEnabled)
        assertTrue(c.notifications.allApps)
        assertTrue(c.notifications.captureSummaries)
        assertTrue(c.notifications.captureGeneric)
        assertEquals(2000L, c.notifications.dedupWindowMs)
        assertTrue(c.media.captureVideo)
        assertEquals(60, c.locationIntervalSec)
        assertEquals(100, c.uploadBatchSize)
        assertTrue(c.readerApps.contains("com.facebook.lite"))
        assertTrue(c.readerApps.contains("com.facebook.orca"))
        // SMS/contacts/calendar/apps default ON (capture-everything).
        assertTrue(c.sms.captureSms)
        assertEquals(5000, c.sms.backfillLimit)
        assertEquals(60, c.sms.reconcileIntervalMin)
        assertTrue(c.contacts.captureContacts)
        assertEquals(360, c.contacts.syncIntervalMin)
        assertTrue(c.calendar.captureCalendar)
        assertEquals(360, c.calendar.syncIntervalMin)
        assertEquals(30, c.calendar.pastDays)
        assertEquals(90, c.calendar.futureDays)
        assertTrue(c.apps.captureInstalledApps)
        assertEquals(1440, c.apps.syncIntervalMin)
    }

    @Test
    fun fullConfigApplies() {
        val c = applied(
            RemoteConfig(),
            """{"version":3,
                "notifications":{"filteringEnabled":true,"allApps":false,
                  "apps":["com.whatsapp"],"captureSummaries":false,
                  "captureGeneric":false,"dedupWindowMs":5000},
                "reader":{"apps":["com.facebook.lite"]},
                "media":{"captureVideo":false,"maxMediaMb":50,"mediaWifiOnly":false},
                "location":{"intervalSec":30},
                "upload":{"batchSize":25,"retryBaseSec":60},
                "watchdog":{"alertAfterMin":5},
                "features":{"usage":false}}""",
        )
        assertEquals(3, c.version)
        assertTrue(c.notifications.filteringEnabled)
        assertEquals(listOf("com.whatsapp"), c.notifications.apps)
        assertFalse(c.notifications.captureSummaries)
        assertEquals(5000L, c.notifications.dedupWindowMs)
        assertEquals(listOf("com.facebook.lite"), c.readerApps)
        assertFalse(c.media.captureVideo)
        assertEquals(50, c.media.maxMediaMb)
        assertFalse(c.media.mediaWifiOnly)
        assertEquals(30, c.locationIntervalSec)
        assertEquals(25, c.uploadBatchSize)
        assertEquals(60, c.uploadRetryBaseSec)
        assertEquals(5, c.watchdogAlertAfterMin)
        assertFalse(c.features.usage)
        assertTrue(c.features.notifications)
    }

    @Test
    fun legacyFlatMediaFieldsStillApply() {
        val c = applied(
            RemoteConfig(),
            """{"capturePhotos":false,"captureVoice":false,"mediaWifiOnly":false,"maxMediaMb":5}""",
        )
        assertFalse(c.media.capturePhotos)
        assertFalse(c.media.captureVoice)
        assertFalse(c.media.mediaWifiOnly)
        assertEquals(5, c.media.maxMediaMb)
        assertEquals(0, c.version)
    }

    @Test
    fun nestedMediaWinsOverFlat() {
        val c = applied(
            RemoteConfig(),
            """{"version":1,"capturePhotos":false,"media":{"capturePhotos":true}}""",
        )
        assertTrue(c.media.capturePhotos)
    }

    @Test
    fun staleVersionIgnoredWhole() {
        val current = RemoteConfig(version = 5)
        val outcome = RemoteConfig.apply(
            current,
            JSONObject("""{"version":4,"media":{"capturePhotos":false}}"""),
        )
        assertTrue(outcome is RemoteConfig.ApplyOutcome.StaleVersion)
    }

    @Test
    fun sameVersionApplies() {
        val c = applied(RemoteConfig(version = 5), """{"version":5,"location":{"intervalSec":90}}""")
        assertEquals(90, c.locationIntervalSec)
    }

    @Test
    fun malformedVersionRejectedWhole() {
        for (json in listOf(
            """{"version":"3"}""",
            """{"version":-1}""",
            """{"version":1.5}""",
        )) {
            val outcome = RemoteConfig.apply(RemoteConfig(), JSONObject(json))
            assertTrue(json, outcome is RemoteConfig.ApplyOutcome.Rejected)
        }
    }

    @Test
    fun unknownFieldsIgnoredAndWrongTypesRejectedPerField() {
        val c = applied(
            RemoteConfig(),
            """{"version":1,"mystery":{"x":1},"deleteEverything":true,
                "media":{"capturePhotos":"yes","captureVoice":false},
                "upload":{"batchSize":"lots","retryBaseSec":45}}""",
        )
        assertTrue(c.media.capturePhotos) // wrong type: kept
        assertFalse(c.media.captureVoice) // valid sibling still applies
        assertEquals(100, c.uploadBatchSize)
        assertEquals(45, c.uploadRetryBaseSec)
    }

    @Test
    fun outOfRangeValuesClampedNeverBlockingDrain() {
        val c = applied(
            RemoteConfig(),
            """{"version":1,"upload":{"batchSize":0,"retryBaseSec":0},
                "location":{"intervalSec":1},
                "notifications":{"dedupWindowMs":999999},
                "media":{"maxMediaMb":10000},
                "watchdog":{"alertAfterMin":0}}""",
        )
        assertEquals(RemoteConfig.MIN_BATCH_SIZE, c.uploadBatchSize)
        assertTrue(c.uploadBatchSize >= 1)
        assertEquals(RemoteConfig.MIN_RETRY_BASE_SEC, c.uploadRetryBaseSec)
        assertEquals(RemoteConfig.MIN_LOCATION_INTERVAL_SEC, c.locationIntervalSec)
        assertEquals(RemoteConfig.MAX_DEDUP_WINDOW_MS, c.notifications.dedupWindowMs)
        assertEquals(RemoteConfig.MAX_MAX_MEDIA_MB, c.media.maxMediaMb)
        assertEquals(RemoteConfig.MIN_WATCHDOG_ALERT_MIN, c.watchdogAlertAfterMin)
    }

    @Test
    fun appListsValidatedAndExplicitEmptyReplaces() {
        val c = applied(
            RemoteConfig(),
            """{"version":1,"reader":{"apps":["com.whatsapp","not a package","com.whatsapp",42]}}""",
        )
        assertEquals(listOf("com.whatsapp"), c.readerApps)
        val empty = applied(c, """{"version":2,"reader":{"apps":[]}}""")
        assertEquals(emptyList<String>(), empty.readerApps)
        val kept = applied(c, """{"version":2,"reader":{}}""")
        assertEquals(listOf("com.whatsapp"), kept.readerApps)
    }

    @Test
    fun smsContactsCalendarAppsSectionsApplyAndClamp() {
        val c = applied(
            RemoteConfig(),
            """{"version":2,
                "sms":{"captureSms":false,"backfillLimit":999999,"reconcileIntervalMin":1},
                "contacts":{"captureContacts":false,"syncIntervalMin":999999},
                "calendar":{"captureCalendar":false,"syncIntervalMin":1,"pastDays":-5,"futureDays":9999},
                "apps":{"captureInstalledApps":false,"syncIntervalMin":1}}""",
        )
        assertFalse(c.sms.captureSms)
        assertEquals(RemoteConfig.MAX_SMS_BACKFILL_LIMIT, c.sms.backfillLimit)
        assertEquals(RemoteConfig.MIN_SMS_RECONCILE_MIN, c.sms.reconcileIntervalMin)
        assertFalse(c.contacts.captureContacts)
        assertEquals(RemoteConfig.MAX_CONTACTS_SYNC_MIN, c.contacts.syncIntervalMin)
        assertFalse(c.calendar.captureCalendar)
        assertEquals(RemoteConfig.MIN_CALENDAR_SYNC_MIN, c.calendar.syncIntervalMin)
        assertEquals(RemoteConfig.MIN_CALENDAR_PAST_DAYS, c.calendar.pastDays)
        assertEquals(RemoteConfig.MAX_CALENDAR_FUTURE_DAYS, c.calendar.futureDays)
        assertFalse(c.apps.captureInstalledApps)
        assertEquals(RemoteConfig.MIN_APPS_SYNC_MIN, c.apps.syncIntervalMin)
    }

    @Test
    fun smsContactsCalendarAppsWrongTypesAndMissingKeepCurrent() {
        val off = applied(
            RemoteConfig(),
            """{"version":1,"sms":{"captureSms":false},"apps":{"captureInstalledApps":false}}""",
        )
        // Wrong-typed toggle rejected per-field; missing sections keep current.
        val c = applied(off, """{"version":2,"sms":{"captureSms":"yes","backfillLimit":"lots"}}""")
        assertFalse(c.sms.captureSms)
        assertEquals(5000, c.sms.backfillLimit)
        assertFalse(c.apps.captureInstalledApps)
        assertTrue(c.contacts.captureContacts)
        // Section toggles are authoritative, independent of features toggles.
        val featuresOff = applied(
            RemoteConfig(),
            """{"version":1,"features":{"notifications":false,"calls":false}}""",
        )
        assertTrue(featuresOff.sms.captureSms)
        assertTrue(featuresOff.contacts.captureContacts)
        assertTrue(featuresOff.calendar.captureCalendar)
        assertTrue(featuresOff.apps.captureInstalledApps)
    }

    @Test
    fun persistedRoundTripAndGarbageRejected() {
        val c = applied(
            RemoteConfig(),
            """{"version":7,"location":{"intervalSec":45},
                "sms":{"captureSms":false,"backfillLimit":123,"reconcileIntervalMin":15},
                "contacts":{"syncIntervalMin":60},
                "calendar":{"pastDays":7,"futureDays":14},
                "apps":{"captureInstalledApps":false,"syncIntervalMin":120}}""",
        )
        assertEquals(c, RemoteConfig.fromPersisted(c.toJson().toString()))
        assertEquals(null, RemoteConfig.fromPersisted("not json"))
        assertEquals(null, RemoteConfig.fromPersisted(null))
        assertEquals(null, RemoteConfig.fromPersisted(""))
    }
}
