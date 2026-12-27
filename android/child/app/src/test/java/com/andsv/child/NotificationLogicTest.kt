package com.andsv.child

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationLogicTest {

    private val own = "com.andsv.child"

    @Test
    fun defaultConfigCapturesEveryAppSummaryAndGeneric() {
        val config = RemoteConfig()
        for (pkg in listOf("com.whatsapp", "com.snapchat.android", "com.example.anything")) {
            assertEquals(
                NotificationLogic.Decision.CAPTURE,
                NotificationLogic.decide(config, own, pkg, isSummary = false, isGeneric = false),
            )
            assertEquals(
                NotificationLogic.Decision.CAPTURE,
                NotificationLogic.decide(config, own, pkg, isSummary = true, isGeneric = false),
            )
            assertEquals(
                NotificationLogic.Decision.CAPTURE,
                NotificationLogic.decide(config, own, pkg, isSummary = true, isGeneric = true),
            )
        }
    }

    @Test
    fun ownNoticeNeverCapturedAndFeatureToggleIsMasterOff() {
        assertEquals(
            NotificationLogic.Decision.DROP_OWN_APP,
            NotificationLogic.decide(RemoteConfig(), own, own, false, false),
        )
        val off = RemoteConfig(features = RemoteConfig.Features(notifications = false))
        assertEquals(
            NotificationLogic.Decision.DROP_FEATURE_OFF,
            NotificationLogic.decide(off, own, "com.whatsapp", false, false),
        )
    }

    @Test
    fun filteringAppliesAppListSummaryAndGenericRules() {
        val config = RemoteConfig(
            notifications = RemoteConfig.Notifications(
                filteringEnabled = true,
                allApps = false,
                apps = listOf("com.whatsapp"),
                captureSummaries = false,
                captureGeneric = false,
            ),
        )
        assertEquals(
            NotificationLogic.Decision.CAPTURE,
            NotificationLogic.decide(config, own, "com.whatsapp", false, false),
        )
        assertEquals(
            NotificationLogic.Decision.DROP_APP_FILTER,
            NotificationLogic.decide(config, own, "com.snapchat.android", false, false),
        )
        assertEquals(
            NotificationLogic.Decision.DROP_SUMMARY,
            NotificationLogic.decide(config, own, "com.whatsapp", true, false),
        )
        assertEquals(
            NotificationLogic.Decision.DROP_GENERIC,
            NotificationLogic.decide(config, own, "com.whatsapp", false, true),
        )
        // allApps=true wins over the list even while filtering summaries.
        val allApps = config.copy(
            notifications = config.notifications.copy(allApps = true),
        )
        assertEquals(
            NotificationLogic.Decision.CAPTURE,
            NotificationLogic.decide(allApps, own, "com.snapchat.android", false, false),
        )
    }

    @Test
    fun genericDetection() {
        assertTrue(NotificationLogic.isGeneric(null, null, null, null, emptyList()))
        assertTrue(NotificationLogic.isGeneric("WhatsApp", "3 new messages", null, null, emptyList())
            .not()) // a real title makes it specific enough to tag non-generic
        assertTrue(NotificationLogic.isGeneric(null, "3 new messages", null, null, emptyList()))
        assertTrue(NotificationLogic.isGeneric(null, "New message", null, null, emptyList()))
        assertFalse(NotificationLogic.isGeneric("Ada", "hello", null, null, emptyList()))
        assertFalse(NotificationLogic.isGeneric(null, null, null, null, listOf("hello")))
    }

    @Test
    fun repeatAfterWindowIsCapturedIdenticalRedeliveryInsideWindowIsNot() {
        val dedup = NotificationDedup()
        val fp = NotificationDedup.fingerprint("key1", "com.snapchat.android", 1000L, "Ada", "hi")
        assertTrue(dedup.shouldCapture(fp, arrivalMs = 10_000, windowMs = 2000))
        // Identical redelivery inside the window: suppressed.
        assertFalse(dedup.shouldCapture(fp, arrivalMs = 11_000, windowMs = 2000))
        assertFalse(dedup.shouldCapture(fp, arrivalMs = 12_000, windowMs = 2000))
        // Same sender/text/original postTime arriving later: a legitimate
        // repeat (the missed second Snapchat alert) — captured.
        assertTrue(dedup.shouldCapture(fp, arrivalMs = 12_001, windowMs = 2000))
        // An update with new text is a different fingerprint: captured at once.
        val updated = NotificationDedup.fingerprint("key1", "com.snapchat.android", 1000L, "Ada", "hi again")
        assertTrue(dedup.shouldCapture(updated, arrivalMs = 12_100, windowMs = 2000))
        // Zero window disables suppression.
        assertTrue(dedup.shouldCapture(fp, arrivalMs = 12_200, windowMs = 0))
        assertTrue(dedup.shouldCapture(fp, arrivalMs = 12_200, windowMs = 0))
    }

    @Test
    fun styledRepeatAfterWindowCaptured() {
        val dedup = NotificationDedup()
        val fp = NotificationDedup.styledFingerprint("k", "com.facebook.orca", "Ada", "ok", 5000L)
        assertTrue(dedup.shouldCapture(fp, 100_000, 2000))
        assertFalse(dedup.shouldCapture(fp, 101_000, 2000))
        assertTrue(dedup.shouldCapture(fp, 200_000, 2000))
    }

    @Test
    fun voipCallDetectionStillWorks() {
        assertEquals(
            "missed",
            NotificationLogic.callDirection("com.whatsapp", "call", "Missed voice call"),
        )
        assertEquals(
            "incoming",
            NotificationLogic.callDirection("com.whatsapp", "call", "Ongoing voice call"),
        )
        assertEquals(
            "outgoing",
            NotificationLogic.callDirection("com.facebook.orca", null, "Outgoing video call"),
        )
        // Ringing: wait for the terminal state.
        assertNull(NotificationLogic.callDirection("com.whatsapp", "call", "Incoming voice call"))
        // Ordinary message: not a call.
        assertNull(NotificationLogic.callDirection("com.whatsapp", "msg", "hello"))
        // System dialer: call log already records it, never double-log.
        assertNull(
            NotificationLogic.callDirection("com.google.android.dialer", "call", "Ongoing call"),
        )
    }
}
