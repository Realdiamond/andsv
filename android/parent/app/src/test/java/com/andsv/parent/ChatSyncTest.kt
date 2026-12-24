package com.andsv.parent

import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant

@RunWith(RobolectricTestRunner::class)
class ChatSyncTest {
    private lateinit var db: LocalDb

    private fun item(
        id: String,
        capturedAt: String = "2026-12-10T10:00:00Z",
        app: String = "com.whatsapp",
    ) = MessageItem(
        id = id,
        app = app,
        conversation = "Preshy",
        sender = "Preshy",
        text = "msg $id",
        source = "chat",
        direction = "in",
        capturedAt = capturedAt,
        receivedAt = "2026-12-10T10:00:01Z",
    )

    private fun page(events: List<MessageItem>, nextBefore: String?, nextBeforeId: String?) =
        EventPage(events, nextBefore, nextBeforeId)

    /**
     * A ChatSync wired to fakes. The default arrival stream answers the
     * checkpoint with a fixed cursor and reports no new arrivals, so tests
     * about the downward walk are not disturbed by the cursor path.
     */
    private fun chatSync(
        fetchPage: suspend (String?, String?) -> EventPage,
        source: String = "chat",
        apps: List<String> = emptyList(),
        fetchSync: suspend (String?, String?, Boolean) -> SyncPage =
            { _, _, checkpoint ->
                if (checkpoint) {
                    SyncPage(emptyList(), "2026-12-10T10:00:01Z", "checkpoint")
                } else {
                    SyncPage(emptyList(), null, null)
                }
            },
    ) = ChatSync(
        fetchPage = fetchPage,
        fetchSync = fetchSync,
        db = db, server = "aws", deviceId = "device-g",
        source = source,
        apps = apps,
        retryBaseDelayMs = 0,
    )

    /** Save messages straight into the local copy, as an earlier load would have. */
    private fun seed(vararg items: MessageItem) {
        db.upsertEvents(items.map {
            LocalDb.StoredEvent(
                server = "aws", deviceId = "device-g", id = it.id, kind = "message",
                source = "chat", app = it.app, conversation = "Preshy", sender = "Preshy",
                text = it.text, direction = "in",
                capturedAt = it.capturedAt, receivedAt = it.receivedAt,
            )
        })
    }

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        context.deleteDatabase("andsv_parent.db")
        db = LocalDb(context)
    }

    @Test
    fun loadAllStoresEveryPageAndReachesEnd() = runBlocking {
        val pages = listOf(
            page(listOf(item("1"), item("2")), "2026-12-10T10:00:00Z", "2"),
            page(listOf(item("3")), null, null),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ -> pages[calls++] },
        )
        val result = sync.loadAll(dayStart = null)
        assertEquals(3L, result.loadedTotal)
        assertEquals(2, result.batches)
        assertTrue(result.endReached)
        assertFalse(result.stoppedEarly)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun samePageTwiceStoresOnce() = runBlocking {
        val same = page(listOf(item("1"), item("2")), null, null)
        val sync = chatSync(
            fetchPage = { _, _ -> same },
        )
        sync.loadAll(dayStart = null)
        sync.loadAll(dayStart = null)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun resumesAfterErrorWithoutLosingSavedPage() = runBlocking {
        // First run: page one lands, page two fails. The saved page stays, and
        // the catch-up boundary does not move, so the next run re-checks the
        // same ground instead of trusting the partial walk.
        var firstRunCalls = 0
        val failing = chatSync(
            fetchPage = { _, _ ->
                firstRunCalls++
                if (firstRunCalls == 1) {
                    page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                } else {
                    throw RuntimeException("network down")
                }
            },
        )
        val first = failing.loadAll(dayStart = null)
        assertEquals("network down", first.error)
        assertEquals(1L, db.countEvents("aws", "device-g", "message"))
        // Second run: the walk starts at the newest page again, finds page one
        // already saved, keeps going, and lands page two. Nothing is lost and
        // no hole is left under the page saved by the failed run.
        var secondRunCalls = 0
        val resuming = chatSync(
            fetchPage = { _, _ ->
                secondRunCalls++
                if (secondRunCalls == 1) {
                    page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                } else {
                    page(listOf(item("2")), null, null)
                }
            },
        )
        val second = resuming.loadAll(dayStart = null)
        assertTrue(second.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun stopsAtDayBound() = runBlocking {
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                if (calls == 1) {
                    page(
                        listOf(
                            item("1", "2026-12-10T10:00:00Z"),
                            item("2", "2026-12-09T23:00:00Z"),
                        ),
                        "2026-12-09T23:00:00Z", "2",
                    )
                } else {
                    page(listOf(item("3", "2026-12-08T10:00:00Z")), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = Instant.parse("2026-12-10T00:00:00Z"))
        assertEquals(1, calls)
        assertFalse(result.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun cancelledMidRunKeepsWhatWasSaved() = runBlocking {
        // A fetcher that keeps returning the same page: cancelling must keep page one.
        // Wait for the first page to actually be saved (via onProgress) before
        // cancelling — a fixed wall-clock delay is not proof a page was saved,
        // and on a slow runner the first fetch can still be in flight.
        val firstPageSaved = CompletableDeferred<Unit>()
        val hanging = chatSync(
            fetchPage = { _, _ ->
                delay(50)
                page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
            },
        )
        val job = launch {
            hanging.loadAll(dayStart = null) { _, batches, _ ->
                if (batches >= 1) firstPageSaved.complete(Unit)
            }
        }
        withTimeout(10_000) { firstPageSaved.await() }
        job.cancel()
        job.join()
        assertEquals(1L, db.countEvents("aws", "device-g", "message"))
        // The catch-up walk was cancelled before completing, so it must not
        // claim "done" or move the boundary: the next walk re-checks the
        // same ground and the saved page is simply found already there.
        val state = db.getSyncState("aws", "device-g", "message", "chat")
        assertTrue(state == null || !state.done)
        assertTrue(state == null || state.headBefore == null)
    }

    @Test
    fun loadAllPast250PagesLoadsEverything() = runBlocking {
        // The old 250-page cap stopped a big load part-way and called it done.
        // All days means everything on the server: 300 pages must all land.
        val totalPages = 300
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                val id = "m$calls"
                val next = if (calls < totalPages) "2026-12-10T10:00:00Z" else null
                val nextId = if (calls < totalPages) id else null
                page(listOf(item(id)), next, nextId)
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertEquals(totalPages, calls)
        assertEquals(totalPages, result.batches)
        assertEquals(totalPages.toLong(), result.loadedTotal)
        assertTrue(result.endReached)
        assertEquals(totalPages.toLong(), db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun poisonedDoneIsRecoveredByProbe() = runBlocking {
        // The old bug: one failed page saved done = true at 11,500 messages, and
        // every later Load all trusted it and stopped at once. A saved "done" must
        // be probed: if the newest page holds anything new, walk from the start.
        db.upsertEvents(listOf(item("1"), item("2")).map {
            LocalDb.StoredEvent(
                server = "aws", deviceId = "device-g", id = it.id, kind = "message",
                source = "chat", app = it.app, conversation = "Preshy", sender = "Preshy",
                text = it.text, direction = "in",
                capturedAt = it.capturedAt, receivedAt = it.receivedAt,
            )
        })
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                if (calls == 1) {
                    // Probe: the newest page holds a message we do not have.
                    page(listOf(item("3")), "2026-12-10T10:00:00Z", "3")
                } else {
                    // The walk from the start: everything, then the end.
                    page(listOf(item("1"), item("2"), item("3")), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        assertTrue(db.getSyncState("aws", "device-g", "message", "chat")!!.done)
    }

    @Test
    fun doneIsBelievedWhenProbeFindsNothingNew() = runBlocking {
        db.upsertEvents(listOf(item("1")).map {
            LocalDb.StoredEvent(
                server = "aws", deviceId = "device-g", id = it.id, kind = "message",
                source = "chat", app = it.app, conversation = "Preshy", sender = "Preshy",
                text = it.text, direction = "in",
                capturedAt = it.capturedAt, receivedAt = it.receivedAt,
            )
        })
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { before, _ ->
                calls++
                if (before == null) {
                    // Head probe: the newest page holds only what we have.
                    page(listOf(item("1")), null, null)
                } else {
                    // The catch-up continues below the boundary and reaches
                    // the end of the list.
                    page(emptyList(), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = null)
        // The catch-up walk reaches the end of the list in one fetch, which
        // proves both the top and the tail, so no second probe is needed.
        assertEquals(1, calls)
        assertTrue(result.endReached)
        assertEquals(1L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun poisonedDoneWithHoleAtOldEndIsRecoveredByVerificationWalk() = runBlocking {
        // The case a head-only probe missed: the newest pages are all saved,
        // so the newest page holds nothing new — but older pages were never
        // walked, and the server still has them. "Done" without a verified
        // boundary is not believed: Load all walks the whole list once and
        // lands the missing older message.
        seed(
            item("1", "2026-12-10T10:00:00Z"),
            item("2", "2026-12-10T09:00:00Z"),
        )
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                when (calls) {
                    // Catch-up: newest page, everything already saved, stop.
                    1 -> page(
                        listOf(item("1", "2026-12-10T10:00:00Z"), item("2", "2026-12-10T09:00:00Z")),
                        "2026-12-10T09:00:00Z", "2",
                    )
                    // Verification walk from the newest page down.
                    2 -> page(
                        listOf(item("1", "2026-12-10T10:00:00Z"), item("2", "2026-12-10T09:00:00Z")),
                        "2026-12-10T09:00:00Z", "2",
                    )
                    else -> page(listOf(item("3", "2026-12-10T08:00:00Z")), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        val state = db.getSyncState("aws", "device-g", "message", "chat")!!
        assertTrue(state.done)
        // The copy is verified now, so this walk never has to happen again.
        assertEquals("2026-12-10T10:00:00Z", state.headBefore)
    }

    @Test
    fun loadMoreRecoversPoisonedDoneByCatchingUp() = runBlocking {
        // "Done" was saved while older history still exists on the server.
        // Load more catches up from the newest page down instead of believing
        // "done", and lands the missing older message.
        seed(item("1"))
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                if (calls == 1) {
                    page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                } else {
                    page(listOf(item("2", "2026-12-10T09:00:00Z")), null, null)
                }
            },
        )
        val result = sync.loadMore()
        assertTrue(result.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun emptyPageWithCursorDoesNotEndLoad() = runBlocking {
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                when (calls) {
                    1 -> page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                    2 -> page(emptyList(), "2026-12-09T10:00:00Z", "2")
                    else -> page(listOf(item("2")), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
        assertEquals(3, result.batches)
    }

    @Test
    fun tooManyEmptyPagesStopsWithErrorNotDone() = runBlocking {
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                page(emptyList(), "2026-12-10T10:00:00Z", "e$calls")
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertEquals("empty_pages", result.error)
        assertFalse(result.endReached)
        val state = db.getSyncState("aws", "device-g", "message", "chat")
        assertTrue(state == null || !state.done)
    }

    @Test
    fun syncNewClosesGapAndKeepsDone() = runBlocking {
        // The copy was complete ("done") and a new message arrived. Refresh
        // newest loads it and the copy is complete again — "done" stays true
        // and the catch-up boundary moves to the new message, instead of the
        // old behaviour of clearing "done" and forcing a full re-walk.
        seed(item("1"))
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        val sync = chatSync(
            fetchPage = { _, _ ->
                page(listOf(item("2", "2026-12-10T11:00:00Z"), item("1")), null, null)
            },
        )
        val result = sync.syncNew()
        assertEquals(1L, result.newSaved)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
        val state = db.getSyncState("aws", "device-g", "message", "chat")!!
        assertTrue(state.done)
        assertEquals("2026-12-10T11:00:00Z", state.headBefore)
        assertEquals("2", state.headBeforeId)
    }

    @Test
    fun resetSyncForgetsCursorAndDone() = runBlocking {
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState("2026-12-10T10:00:00Z", "1", true),
        )
        db.putSyncState(
            "aws", "device-g", "sync", "chat",
            LocalDb.SyncState("2026-12-10T10:00:01Z", "1", true),
        )
        val sync = chatSync(
            fetchPage = { _, _ -> page(listOf(item("1")), null, null) },
        )
        sync.resetSync()
        assertNull(db.getSyncState("aws", "device-g", "message", "chat"))
        // The arrival cursor goes too, or the next refresh would skip
        // everything received before it.
        assertNull(db.getSyncState("aws", "device-g", "sync", "chat"))
    }

    @Test
    fun notificationSyncKeepsSeparateStateFromChat() = runBlocking {
        val chats = chatSync(
            fetchPage = { _, _ -> page(listOf(item("c1")), null, null) },
        )
        val alertSync = chatSync(
            fetchPage = { _, _ ->
                page(listOf(item("a1").copy(source = "notification")), null, null)
            },
            source = "notification",
        )
        chats.loadAll(dayStart = null)
        alertSync.loadAll(dayStart = null)
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "chat"))
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "notification"))
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
        // The Chats list still shows only the chat; the Alerts feed only the alert.
        assertEquals(1, db.conversations("aws", "device-g", null, null, null).size)
        val alerts = db.alertMessages("aws", "device-g", null, null)
        assertEquals(1, alerts.size)
        assertEquals("a1", alerts[0].id)
        // Each sync has its own saved cursor.
        assertTrue(db.getSyncState("aws", "device-g", "message", "chat")!!.done)
        assertTrue(db.getSyncState("aws", "device-g", "message", "notification")!!.done)
    }

    @Test
    fun syncNewLoadsEverythingSinceLastStop() = runBlocking {
        // The reported bug: the copy stopped yesterday, thousands arrived, and
        // Refresh newest jumped to the newest page only, leaving everything in
        // between missing. The catch-up walk must load every page down to the
        // verified copy, however many that takes.
        seed(item("old", "2026-12-10T07:04:00Z"))
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(
                null, null, true,
                headBefore = "2026-12-10T07:04:00Z", headBeforeId = "old",
            ),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                when (calls) {
                    1 -> page(
                        listOf(item("n3", "2026-12-11T09:24:00Z"), item("n2", "2026-12-11T08:00:00Z")),
                        "2026-12-11T08:00:00Z", "n2",
                    )
                    2 -> page(
                        listOf(item("n1", "2026-12-10T20:00:00Z")),
                        "2026-12-10T20:00:00Z", "n1",
                    )
                    else -> page(
                        listOf(item("old", "2026-12-10T07:04:00Z")),
                        "2026-12-10T07:04:00Z", "old",
                    )
                }
            },
        )
        val result = sync.syncNew()
        assertNull(result.error)
        assertEquals(3L, result.newSaved)
        assertEquals(4L, db.countEvents("aws", "device-g", "message"))
        // Stopped at the overlap page, without walking the whole history.
        assertEquals(3, calls)
        val state = db.getSyncState("aws", "device-g", "message", "chat")!!
        assertTrue(state.done)
        assertEquals("2026-12-11T09:24:00Z", state.headBefore)
    }

    @Test
    fun syncNewFirstRunStopsAtOverlapAndLoadAllFillsHole() = runBlocking {
        // The hole the old one-page refresh left: the newest page is saved,
        // the old copy is saved, and the messages between them are on the
        // server but not on the phone. The first refresh must stop at the
        // saved page instead of paging through the whole saved history —
        // that endless walk is what made Refresh newest look stuck. It
        // marks the arrival cursor, and Load all then walks the list once
        // and fills the hole.
        seed(
            item("jump", "2026-12-11T09:24:00Z"),
            item("old", "2026-12-10T07:04:00Z"),
        )
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                when (calls) {
                    // Refresh and the verification walk both start here.
                    1, 2 -> page(
                        listOf(item("jump", "2026-12-11T09:24:00Z")),
                        "2026-12-11T09:24:00Z", "jump",
                    )
                    3 -> page(
                        listOf(item("hole", "2026-12-10T20:00:00Z")),
                        "2026-12-10T20:00:00Z", "hole",
                    )
                    else -> page(listOf(item("old", "2026-12-10T07:04:00Z")), null, null)
                }
            },
        )
        val refreshed = sync.syncNew()
        assertNull(refreshed.error)
        // One page fetched, then it stopped: no paging through saved history.
        assertEquals(1, calls)
        assertEquals(0L, refreshed.newSaved)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
        // The arrival cursor is marked, so later refreshes are exact.
        val cursor = db.getSyncState("aws", "device-g", "sync", "chat")!!
        assertTrue(cursor.done)
        // Load all walks the list once and fills the hole.
        val loaded = sync.loadAll(dayStart = null)
        assertTrue(loaded.endReached)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        val state = db.getSyncState("aws", "device-g", "message", "chat")!!
        assertTrue(state.done)
        assertEquals("2026-12-11T09:24:00Z", state.headBefore)
    }

    @Test
    fun syncNewStopsAtOverlapWhenCurrent() = runBlocking {
        // Nothing new arrived: one page proves the copy is current.
        seed(item("1", "2026-12-10T10:00:00Z"))
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(
                null, null, true,
                headBefore = "2026-12-10T10:00:00Z", headBeforeId = "1",
            ),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                calls++
                page(
                    listOf(item("1", "2026-12-10T10:00:00Z")),
                    "2026-12-10T10:00:00Z", "1",
                )
            },
        )
        val result = sync.syncNew()
        assertEquals(1, calls)
        assertEquals(0L, result.newSaved)
        assertNull(result.error)
    }

    @Test
    fun syncNewErrorMidWalkDoesNotMoveBoundary() = runBlocking {
        // A walk that fails part-way saves what landed but must not move the
        // boundary: the next walk re-checks the same ground, so the messages
        // below the failed page cannot be skipped forever.
        seed(item("old", "2026-12-10T07:04:00Z"))
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(
                null, null, true,
                headBefore = "2026-12-10T07:04:00Z", headBeforeId = "old",
            ),
        )
        var calls = 0
        val failing = chatSync(
            fetchPage = { _, _ ->
                calls++
                if (calls == 1) {
                    page(
                        listOf(item("n2", "2026-12-11T09:24:00Z")),
                        "2026-12-11T09:24:00Z", "n2",
                    )
                } else {
                    throw RuntimeException("network down")
                }
            },
        )
        val first = failing.syncNew()
        assertEquals("network down", first.error)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
        assertEquals(
            "2026-12-10T07:04:00Z",
            db.getSyncState("aws", "device-g", "message", "chat")!!.headBefore,
        )
        // Second walk: page one is already saved but sits above the boundary,
        // so the walk keeps going and lands the message below it.
        var secondCalls = 0
        val resuming = chatSync(
            fetchPage = { _, _ ->
                secondCalls++
                when (secondCalls) {
                    1 -> page(
                        listOf(item("n2", "2026-12-11T09:24:00Z")),
                        "2026-12-11T09:24:00Z", "n2",
                    )
                    2 -> page(
                        listOf(item("n1", "2026-12-10T20:00:00Z")),
                        "2026-12-10T20:00:00Z", "n1",
                    )
                    else -> page(
                        listOf(item("old", "2026-12-10T07:04:00Z")),
                        "2026-12-10T07:04:00Z", "old",
                    )
                }
            },
        )
        val second = resuming.syncNew()
        assertNull(second.error)
        assertEquals(1L, second.newSaved)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun loadAllDoesNotRestartWhenNewMessagesArrived() = runBlocking {
        // Load all after new arrivals catches up the gap and stops. It does
        // not re-walk the whole history from the beginning.
        seed(
            item("2", "2026-12-10T09:00:00Z"),
            item("1", "2026-12-10T08:00:00Z"),
        )
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(
                null, null, true,
                headBefore = "2026-12-10T09:00:00Z", headBeforeId = "2",
            ),
        )
        var calls = 0
        val sync = chatSync(
            fetchPage = { before, _ ->
                calls++
                if (before == null) {
                    // Catch-up: one new message above the verified copy.
                    page(
                        listOf(
                            item("3", "2026-12-11T09:24:00Z"),
                            item("2", "2026-12-10T09:00:00Z"),
                        ),
                        "2026-12-10T09:00:00Z", "2",
                    )
                } else {
                    // The catch-up continues below the boundary and reaches
                    // the end of the list.
                    page(emptyList(), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(1L, result.newSaved)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        // Two fetches — not a walk of the whole history.
        assertEquals(2, calls)
    }

    @Test
    fun cursorSyncLoadsOnlyNewArrivalsAndStops() = runBlocking {
        // With an arrival cursor saved, Refresh newest loads only what
        // arrived after it — across as many pages as that takes — and stops
        // when the server says there is no more. It never pages through
        // messages already saved on the phone.
        seed(item("old", "2026-12-10T07:04:00Z"))
        db.putSyncState(
            "aws", "device-g", "sync", "chat",
            LocalDb.SyncState("2026-12-10T07:04:01Z", "old", true),
        )
        var pageCalls = 0
        var syncCalls = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                pageCalls++
                page(emptyList(), null, null)
            },
            fetchSync = { after, _, checkpoint ->
                syncCalls++
                check(!checkpoint) { "cursor exists, checkpoint must not be asked" }
                when (after) {
                    "2026-12-10T07:04:01Z" -> SyncPage(
                        listOf(
                            item("n1", "2026-12-10T20:00:00Z")
                                .copy(receivedAt = "2026-12-10T20:00:01Z"),
                            // Other kinds ride the same stream and are skipped.
                            item("loc", "2026-12-10T20:05:00Z")
                                .copy(kind = "location", receivedAt = "2026-12-10T20:05:01Z"),
                        ),
                        "2026-12-10T20:05:01Z", "loc",
                    )
                    else -> SyncPage(
                        listOf(
                            item("n2", "2026-12-11T09:24:00Z")
                                .copy(receivedAt = "2026-12-11T09:24:01Z"),
                        ),
                        null, null,
                    )
                }
            },
        )
        val result = sync.syncNew()
        assertNull(result.error)
        assertEquals(2L, result.newSaved)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        // No downward paging at all, and it stopped at the server's word.
        assertEquals(0, pageCalls)
        assertEquals(2, syncCalls)
        val cursor = db.getSyncState("aws", "device-g", "sync", "chat")!!
        assertEquals("2026-12-11T09:24:01Z", cursor.nextBefore)
        assertEquals("n2", cursor.nextBeforeId)
    }

    @Test
    fun cursorSyncResumesAfterError() = runBlocking {
        // A refresh that fails part-way keeps the pages that landed and the
        // cursor where it stopped, so the next refresh resumes there instead
        // of starting over or skipping ahead.
        db.putSyncState(
            "aws", "device-g", "sync", "chat",
            LocalDb.SyncState("2026-12-10T07:04:01Z", "old", true),
        )
        var syncCalls = 0
        val failing = chatSync(
            fetchPage = { _, _ -> page(emptyList(), null, null) },
            fetchSync = { _, _, _ ->
                syncCalls++
                if (syncCalls == 1) {
                    SyncPage(
                        listOf(
                            item("n1", "2026-12-10T20:00:00Z")
                                .copy(receivedAt = "2026-12-10T20:00:01Z"),
                        ),
                        "2026-12-10T20:00:01Z", "n1",
                    )
                } else {
                    throw RuntimeException("network down")
                }
            },
        )
        val first = failing.syncNew()
        assertEquals("network down", first.error)
        assertEquals(1L, first.newSaved)
        val cursor = db.getSyncState("aws", "device-g", "sync", "chat")!!
        assertEquals("2026-12-10T20:00:01Z", cursor.nextBefore)
        assertEquals("n1", cursor.nextBeforeId)
        // Next refresh resumes after n1 and lands n2.
        val resuming = chatSync(
            fetchPage = { _, _ -> page(emptyList(), null, null) },
            fetchSync = { after, _, _ ->
                check(after == "2026-12-10T20:00:01Z") { "resumed after $after, not n1" }
                SyncPage(
                    listOf(
                        item("n2", "2026-12-11T09:24:00Z")
                            .copy(receivedAt = "2026-12-11T09:24:01Z"),
                    ),
                    null, null,
                )
            },
        )
        val second = resuming.syncNew()
        assertNull(second.error)
        assertEquals(1L, second.newSaved)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun chatAndAlertCursorsAreIndependent() = runBlocking {
        // Chat and alerts scan the same arrival stream with separate
        // cursors: the chat refresh advancing its cursor must not make the
        // alerts refresh skip alerts that arrived before it.
        db.putSyncState(
            "aws", "device-g", "sync", "chat",
            LocalDb.SyncState("2026-12-10T07:04:01Z", "old", true),
        )
        db.putSyncState(
            "aws", "device-g", "sync", "notification",
            LocalDb.SyncState("2026-12-10T07:04:01Z", "old", true),
        )
        val stream: suspend (String?, String?, Boolean) -> SyncPage = { _, _, _ ->
            SyncPage(
                listOf(
                    item("c1", "2026-12-10T20:00:00Z")
                        .copy(receivedAt = "2026-12-10T20:00:01Z"),
                    item("a1", "2026-12-10T20:01:00Z")
                        .copy(source = "notification", receivedAt = "2026-12-10T20:01:01Z"),
                ),
                null, null,
            )
        }
        val chats = chatSync(
            fetchPage = { _, _ -> page(emptyList(), null, null) },
            fetchSync = stream,
        )
        val alerts = chatSync(
            fetchPage = { _, _ -> page(emptyList(), null, null) },
            source = "notification",
            fetchSync = stream,
        )
        assertEquals(1L, chats.syncNew().newSaved)
        assertEquals(1L, alerts.syncNew().newSaved)
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "chat"))
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "notification"))
    }

    @Test
    fun transientPageFailureRetriesAndLoadCompletes() = runBlocking {
        // Page two times out twice, then lands: the load must retry the page
        // instead of aborting with everything after it unloaded.
        var pageTwoAttempts = 0
        val sync = chatSync(
            fetchPage = { before, _ ->
                if (before == null) {
                    page(listOf(item("1"), item("2")), "2026-12-10T10:00:00Z", "2")
                } else {
                    pageTwoAttempts++
                    if (pageTwoAttempts < 3) throw java.io.IOException("timeout")
                    page(listOf(item("3")), null, null)
                }
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertEquals(3, pageTwoAttempts)
        assertEquals(3L, result.loadedTotal)
        assertTrue(result.endReached)
        assertNull(result.error)
    }

    @Test
    fun retriesExhaustedKeepsSavedAndResumeCompletes() = runBlocking {
        // Every attempt at page two fails with a server 5xx: the load stops,
        // page one stays saved, and a later Load all resumes and finishes
        // without duplicating page one.
        var failing = true
        var attempts = 0
        val sync = chatSync(
            fetchPage = { before, _ ->
                if (before == null) {
                    page(listOf(item("1"), item("2")), "2026-12-10T10:00:00Z", "2")
                } else {
                    attempts++
                    if (failing) throw java.io.IOException("server_error_503")
                    page(listOf(item("3")), null, null)
                }
            },
        )
        val first = sync.loadAll(dayStart = null)
        assertEquals(5, attempts)
        assertEquals("server_error_503", first.error)
        assertEquals(2L, db.countEvents("aws", "device-g", "message", "chat"))
        failing = false
        val second = sync.loadAll(dayStart = null)
        assertNull(second.error)
        assertTrue(second.endReached)
        assertEquals(3L, db.countEvents("aws", "device-g", "message", "chat"))
    }

    @Test
    fun nonTransientFailureIsNotRetried() = runBlocking {
        var attempts = 0
        val sync = chatSync(
            fetchPage = { _, _ ->
                attempts++
                throw java.io.IOException("server_error_401")
            },
        )
        val result = sync.loadAll(dayStart = null)
        assertEquals(1, attempts)
        assertEquals("server_error_401", result.error)
    }

    @Test
    fun appFilteredLoadKeepsOwnCursorsAndSavesOnlyThatApp() = runBlocking {
        // WhatsApp-only load: its sync state lives under its own key, so the
        // all-apps load afterwards still walks everything (no hole where
        // other apps' messages were skipped), and vice versa.
        val waPages = listOf(
            page(listOf(item("w1", app = "com.whatsapp")), null, null),
        )
        var waCalls = 0
        val wa = chatSync(
            fetchPage = { _, _ -> waPages[waCalls++] },
            apps = listOf("com.whatsapp"),
        )
        val waResult = wa.loadAll(dayStart = null)
        assertTrue(waResult.endReached)
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "chat"))
        // All-apps state untouched by the filtered load.
        assertNull(db.getSyncState("aws", "device-g", "message", "chat"))
        assertNull(db.getSyncState("aws", "device-g", "sync", "chat"))
        // Filtered state exists under its own key.
        assertTrue(
            db.getSyncState("aws", "device-g", "message", "chat|app=com.whatsapp")?.done == true,
        )
    }

    @Test
    fun filteredArrivalStreamSavesOnlyMatchingApp() = runBlocking {
        // Even if a server ignores the filter params and sends a mixed page,
        // an app-filtered catch-up saves only that app's messages.
        db.putSyncState(
            "aws", "device-g", "sync", "chat|app=com.whatsapp",
            LocalDb.SyncState("2026-12-10T07:04:01Z", "old", true),
        )
        val wa = chatSync(
            fetchPage = { _, _ -> page(emptyList(), null, null) },
            apps = listOf("com.whatsapp"),
            fetchSync = { _, _, _ ->
                SyncPage(
                    listOf(
                        item("w1", app = "com.whatsapp")
                            .copy(receivedAt = "2026-12-10T20:00:01Z"),
                        item("b1", app = "com.whatsapp.w4b")
                            .copy(receivedAt = "2026-12-10T20:01:01Z"),
                    ),
                    null, null,
                )
            },
        )
        assertEquals(1L, wa.syncNew().newSaved)
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "chat"))
    }
}
