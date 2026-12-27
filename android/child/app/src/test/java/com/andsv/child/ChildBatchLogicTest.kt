package com.andsv.child

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChildBatchLogicTest {

    // --- Command dispatch ---------------------------------------------------

    @Test
    fun commandDispatch() {
        assertEquals(CommandLogic.Action.LOCK, CommandLogic.actionFor("lock"))
        assertEquals(CommandLogic.Action.UNLOCK, CommandLogic.actionFor("unlock"))
        assertEquals(CommandLogic.Action.CAPTURE_NOW, CommandLogic.actionFor("capture_now"))
        assertEquals(CommandLogic.Action.STATUS_NOW, CommandLogic.actionFor("status_now"))
        assertEquals(CommandLogic.Action.SYNC_NOW, CommandLogic.actionFor("sync_now"))
        assertEquals(CommandLogic.Action.IGNORE, CommandLogic.actionFor("wipe_everything"))
        assertEquals(CommandLogic.Action.IGNORE, CommandLogic.actionFor(null))
        assertEquals(CommandLogic.Action.IGNORE, CommandLogic.actionFor(""))
    }

    @Test
    fun commandAckSemantics() {
        // Lock/unlock: failure stays pending for retry.
        assertFalse(CommandLogic.shouldAck("lock", handlerSucceeded = false))
        assertTrue(CommandLogic.shouldAck("lock", handlerSucceeded = true))
        // Capture/status/sync ack once attempted; unknown always acked so
        // it can never wedge the queue.
        assertTrue(CommandLogic.shouldAck("capture_now", handlerSucceeded = false))
        assertTrue(CommandLogic.shouldAck("status_now", handlerSucceeded = false))
        assertTrue(CommandLogic.shouldAck("sync_now", handlerSucceeded = false))
        assertTrue(CommandLogic.shouldAck("future_command", handlerSucceeded = false))
    }

    // --- Reader naming --------------------------------------------------------

    @Test
    fun facebookLiteInDefaultReaderApps() {
        assertTrue(ReaderLogic.DEFAULT_READER_APPS.contains("com.facebook.lite"))
        assertTrue(ReaderLogic.TITLE_IDS.containsKey("com.facebook.orca"))
        assertTrue(ReaderLogic.TITLE_IDS.containsKey("com.facebook.lite"))
    }

    @Test
    fun messengerJunkTitlesRejected() {
        for (junk in listOf(
            "Close conversation", "Thread details", "Active now",
            "Active 5m ago", "Messenger", "", "  ", null,
        )) {
            assertNull(junk, ReaderLogic.cleanTitle(junk))
        }
        assertEquals("Ada Lovelace", ReaderLogic.cleanTitle("  Ada Lovelace "))
        // Falls back to the first usable candidate, never merges under junk.
        assertEquals(
            "Ada Lovelace",
            ReaderLogic.chooseTitle(listOf("Close conversation", null, "Ada Lovelace")),
        )
        assertNull(ReaderLogic.chooseTitle(listOf("Thread details", "Back")))
    }

    // --- Permission flow state ------------------------------------------------

    @Test
    fun permissionFlowStateAndNextStep() {
        val steps = PermissionFlow.applicableSteps(
            sdkInt = 34, directCallRecordingSupported = false,
        )
        assertFalse(steps.contains(PermissionFlow.Step.PHONE_AND_MIC))
        assertTrue(steps.contains(PermissionFlow.Step.INSTALL_UPDATES))
        assertTrue(steps.contains(PermissionFlow.Step.BACKGROUND_LOCATION))

        val none = PermissionFlow.state(steps, emptyMap())
        assertEquals(0, none.grantedCount)
        assertFalse(none.allGranted)
        assertTrue(none.bannerVisible)
        assertEquals(steps.first(), none.nextStep)

        val partial = PermissionFlow.state(
            steps,
            mapOf(steps.first() to true, steps[1] to true),
        )
        assertEquals(2, partial.grantedCount)
        assertEquals(steps[2], partial.nextStep)

        val all = PermissionFlow.state(steps, steps.associateWith { true })
        assertTrue(all.allGranted)
        assertFalse(all.bannerVisible)
        assertNull(all.nextStep)
    }

    @Test
    fun permissionFlowApplicabilityBySdk() {
        val old = PermissionFlow.applicableSteps(
            sdkInt = 27, directCallRecordingSupported = true,
        )
        assertTrue(old.contains(PermissionFlow.Step.PHONE_AND_MIC))
        assertFalse(old.contains(PermissionFlow.Step.NOTIFICATIONS_RUNTIME))
        assertFalse(old.contains(PermissionFlow.Step.BACKGROUND_LOCATION))
        assertFalse(old.contains(PermissionFlow.Step.ALL_FILES))
    }

    // --- Watchdog ---------------------------------------------------------------

    @Test
    fun watchdogEpisodeLifecycle() {
        val healthy = WatchdogLogic.evaluate(
            permissionOn = true, running = true,
            episode = WatchdogLogic.Episode(1000, true),
            nowMs = 2000, alertAfterMin = 15,
        )
        assertFalse(healthy.degraded)
        assertEquals(0L, healthy.episode.notRunningSinceMs)

        // Permission honestly off: not degraded (checklist surfaces it).
        val off = WatchdogLogic.evaluate(
            permissionOn = false, running = false,
            episode = WatchdogLogic.Episode(), nowMs = 2000, alertAfterMin = 15,
        )
        assertFalse(off.degraded)
        assertFalse(off.shouldAlert)

        // Degraded: episode starts, rebind requested, no alert yet.
        val start = WatchdogLogic.evaluate(
            permissionOn = true, running = false,
            episode = WatchdogLogic.Episode(), nowMs = 10_000, alertAfterMin = 15,
        )
        assertTrue(start.degraded)
        assertTrue(start.shouldRequestRebind)
        assertFalse(start.shouldAlert)
        assertEquals(10_000L, start.episode.notRunningSinceMs)

        // Past threshold: exactly one alert per episode.
        val later = 10_000L + 16 * 60_000L
        val alert = WatchdogLogic.evaluate(
            permissionOn = true, running = false,
            episode = start.episode, nowMs = later, alertAfterMin = 15,
        )
        assertTrue(alert.shouldAlert)
        val again = WatchdogLogic.evaluate(
            permissionOn = true, running = false,
            episode = alert.episode, nowMs = later + 60_000, alertAfterMin = 15,
        )
        assertFalse(again.shouldAlert)
        assertTrue(again.degraded)
    }
}
