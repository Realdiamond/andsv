package com.andsv.parent

import androidx.test.core.app.ApplicationProvider
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class WatchLocalTest {
    private lateinit var db: LocalDb

    private fun event(
        id: String,
        text: String,
        conversation: String = "Preshy",
        source: String = "chat",
        capturedAt: String = "2026-12-10T10:00:00Z",
    ) = LocalDb.StoredEvent(
        server = "aws", deviceId = "device-g", id = id, kind = "message",
        source = source, app = "com.whatsapp", conversation = conversation,
        sender = conversation, text = text, direction = "in",
        capturedAt = capturedAt, receivedAt = capturedAt,
    )

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        context.deleteDatabase("andsv_parent.db")
        db = LocalDb(context)
    }

    @Test
    fun scanFindsMatchesAcrossWholeSavedCopy() {
        // No 5,000 limit and no server: the whole saved copy is searched,
        // case-insensitively, even inside a word.
        db.upsertEvents(
            listOf(
                event("1", "Send the MONEY today"),
                event("2", "moneybags are ready", capturedAt = "2026-12-09T10:00:00Z"),
                event("3", "nothing here"),
                event("4", "alert about money", source = "notification", capturedAt = "2026-12-10T11:00:00Z"),
            ),
        )
        val added = WatchLocal.scan(db, "aws", "device-g", listOf("money"))
        assertEquals(3L, added)
        assertEquals(3L, db.countWatchMatches("aws", "device-g", "money"))
        val matches = db.watchMatches("aws", "device-g", "money")
        assertEquals(listOf("4", "1", "2"), matches.map { it.eventId })
    }

    @Test
    fun scanOnlyChecksNewMessagesNextTime() {
        db.upsertEvents(listOf(event("1", "money one")))
        WatchLocal.scan(db, "aws", "device-g", listOf("money"))
        // Nothing new saved: a second scan adds nothing and does not
        // duplicate the saved match.
        assertEquals(0L, WatchLocal.scan(db, "aws", "device-g", listOf("money")))
        assertEquals(1L, db.countWatchMatches("aws", "device-g", "money"))
        // A new message syncs in: only it is checked, its match is added.
        db.upsertEvents(listOf(event("2", "more money", capturedAt = "2026-12-11T10:00:00Z")))
        assertEquals(1L, WatchLocal.scan(db, "aws", "device-g", listOf("money")))
        assertEquals(2L, db.countWatchMatches("aws", "device-g", "money"))
    }

    @Test
    fun manyTermsOnePassAndAllView() {
        db.upsertEvents(
            listOf(
                event("1", "money and bank"),
                event("2", "bank only"),
                event("3", "neither word"),
            ),
        )
        WatchLocal.scan(db, "aws", "device-g", listOf("money", "bank"))
        assertEquals(1L, db.countWatchMatches("aws", "device-g", "money"))
        assertEquals(2L, db.countWatchMatches("aws", "device-g", "bank"))
        assertEquals(3L, db.countWatchMatches("aws", "device-g", null))
        assertEquals(listOf("bank", "money"), db.knownWatchTerms("aws", "device-g"))
    }

    @Test
    fun removingTermForgetsItsMatches() {
        db.upsertEvents(listOf(event("1", "money here")))
        WatchLocal.scan(db, "aws", "device-g", listOf("money"))
        db.deleteWatchTermLocal("aws", "device-g", "money")
        assertEquals(0L, db.countWatchMatches("aws", "device-g", "money"))
        assertTrue(db.knownWatchTerms("aws", "device-g").isEmpty())
    }

    @Test
    fun serverMatchesMergeAndDedupe() {
        db.upsertEvents(listOf(event("1", "money here")))
        WatchLocal.scan(db, "aws", "device-g", listOf("money"))
        val fromServer = WatchMatches(
            totalMatches = 2,
            groups = listOf(
                WatchGroup(
                    key = "msg:com.whatsapp:Preshy", title = "Preshy",
                    app = "com.whatsapp", count = 1, firstText = "money here",
                    firstCapturedAt = "2026-12-10T10:00:00Z",
                    matches = listOf(
                        WatchMatch(
                            id = "1", capturedAt = "2026-12-10T10:00:00Z",
                            kind = "message", term = "money", source = "chat",
                            text = "money here", number = null, name = null,
                            app = "com.whatsapp",
                        ),
                    ),
                ),
                WatchGroup(
                    key = "call:Ada", title = "Ada", app = "Calls", count = 1,
                    firstText = null, firstCapturedAt = "2026-12-10T11:00:00Z",
                    matches = listOf(
                        WatchMatch(
                            id = "c1", capturedAt = "2026-12-10T11:00:00Z",
                            kind = "call", term = "money", source = null,
                            text = null, number = "0803", name = "Ada",
                            app = null, direction = "in",
                        ),
                    ),
                ),
            ),
        )
        WatchLocal.mergeServerMatches(db, "aws", "device-g", fromServer)
        // The message match was already saved; only the call is new.
        assertEquals(2L, db.countWatchMatches("aws", "device-g", "money"))
        val grouped = WatchLocal.grouped(
            db.watchMatches("aws", "device-g", "money"), total = 2,
        )
        assertEquals(2, grouped.groups.size)
        assertEquals("Ada", grouped.groups[0].title)
    }

    @Test
    fun freshnessCurrentWhenCursorMatchesCheckpoint() {
        val state = Freshness.evaluate(
            cursorAfter = "2026-12-14T10:00:00Z", cursorAfterId = "x",
            checkpointAfter = "2026-12-14T10:00:00Z", checkpointAfterId = "x",
            verifiedComplete = true,
        )
        assertTrue(state.current)
        assertNull(state.behindBy)
        assertTrue(state.verifiedComplete)
        assertFalse(state.neverSynced)
    }

    @Test
    fun freshnessBehindByExactTime() {
        val state = Freshness.evaluate(
            cursorAfter = "2026-12-11T08:00:00Z", cursorAfterId = "x",
            checkpointAfter = "2026-12-14T10:00:00Z", checkpointAfterId = "y",
            verifiedComplete = false,
        )
        assertFalse(state.current)
        assertEquals("3 days 2 hours", Freshness.describe(state.behindBy!!))
        assertEquals("1 day", Freshness.describe(Duration.ofHours(24)))
        assertEquals("1 day 2 hours", Freshness.describe(Duration.ofHours(26)))
        assertEquals("45 minutes", Freshness.describe(Duration.ofMinutes(45)))
    }

    @Test
    fun freshnessNeverSyncedWithoutCursor() {
        val state = Freshness.evaluate(
            cursorAfter = null, cursorAfterId = null,
            checkpointAfter = "2026-12-14T10:00:00Z", checkpointAfterId = "y",
            verifiedComplete = false,
        )
        assertTrue(state.neverSynced)
        assertFalse(state.current)
    }

    @Test
    fun scanHandlesABigSavedCopy() {
        // The phone copy can hold half a million messages. The scan must
        // find matches anywhere in it, oldest included, in one pass.
        val events = (1..20_000).map { i ->
            event(
                id = "m$i",
                text = if (i == 1 || i == 20_000) "the money is here" else "ordinary chat $i",
                capturedAt = "2026-12-10T10:00:00Z",
            )
        }
        events.chunked(1000).forEach { db.upsertEvents(it) }
        val added = WatchLocal.scan(db, "aws", "device-g", listOf("money"))
        assertEquals(2L, added)
        assertEquals(2L, db.countWatchMatches("aws", "device-g", "money"))
        // Second scan checks nothing new and adds nothing.
        assertEquals(0L, WatchLocal.scan(db, "aws", "device-g", listOf("money")))
    }
}
