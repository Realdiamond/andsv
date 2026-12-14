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
        val sync = ChatSync(
            fetchPage = { _, _ -> pages[calls++] },
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
            fetchPage = { _, _ -> same },
            db = db, server = "aws", deviceId = "device-g",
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
        val failing = ChatSync(
            fetchPage = { _, _ ->
                firstRunCalls++
                if (firstRunCalls == 1) {
                    page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                } else {
                    throw RuntimeException("network down")
                }
            },
            db = db, server = "aws", deviceId = "device-g",
        )
        val first = failing.loadAll(dayStart = null)
        assertEquals("network down", first.error)
        assertEquals(1L, db.countEvents("aws", "device-g", "message"))
        // Second run: the walk starts at the newest page again, finds page one
        // already saved, keeps going, and lands page two. Nothing is lost and
        // no hole is left under the page saved by the failed run.
        var secondRunCalls = 0
        val resuming = ChatSync(
            fetchPage = { _, _ ->
                secondRunCalls++
                if (secondRunCalls == 1) {
                    page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                } else {
                    page(listOf(item("2")), null, null)
                }
            },
            db = db, server = "aws", deviceId = "device-g",
        )
        val second = resuming.loadAll(dayStart = null)
        assertTrue(second.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun stopsAtDayBound() = runBlocking {
        var calls = 0
        val sync = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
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
        val hanging = ChatSync(
            fetchPage = { _, _ ->
                delay(50)
                page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
            },
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
            fetchPage = { _, _ ->
                calls++
                val id = "m$calls"
                val next = if (calls < totalPages) "2026-12-10T10:00:00Z" else null
                val nextId = if (calls < totalPages) id else null
                page(listOf(item(id)), next, nextId)
            },
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
        )
        val result = sync.loadAll(dayStart = null)
        // The catch-up walk reaches the end of the list in one fetch, which
        // proves both the top and the tail, so no second probe is needed.
        assertEquals(1, calls)
        assertTrue(result.endReached)
        assertEquals(1L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun poisonedDoneWithHoleAtOldEndIsRecoveredByTailProbe() = runBlocking {
        // The case the head-only probe missed: the newest pages are all saved,
        // so the newest page holds nothing new — but older pages were never
        // walked, and the server still has them. The tail probe asks the
        // server for anything older than the oldest saved event, finds one,
        // and the load walks from the start instead of believing "done".
        db.upsertEvents(
            listOf(
                item("1", "2026-12-10T10:00:00Z"),
                item("2", "2026-12-10T09:00:00Z"),
            ).map {
                LocalDb.StoredEvent(
                    server = "aws", deviceId = "device-g", id = it.id, kind = "message",
                    source = "chat", app = it.app, conversation = "Preshy", sender = "Preshy",
                    text = it.text, direction = "in",
                    capturedAt = it.capturedAt, receivedAt = it.receivedAt,
                )
            },
        )
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = ChatSync(
            fetchPage = { before, _ ->
                calls++
                when (calls) {
                    1 -> page(
                        // Head probe: newest page, everything already saved.
                        listOf(item("1", "2026-12-10T10:00:00Z"), item("2", "2026-12-10T09:00:00Z")),
                        "2026-12-10T09:00:00Z", "2",
                    )
                    2 -> {
                        // Tail probe: older than the oldest saved event.
                        check(before == "2026-12-10T09:00:00Z") {
                            "tail probe asked before $before, not the oldest saved event"
                        }
                        page(listOf(item("3", "2026-12-10T08:00:00Z")), null, null)
                    }
                    else -> page(
                        // The walk from the start: everything, then the end.
                        listOf(
                            item("1", "2026-12-10T10:00:00Z"),
                            item("2", "2026-12-10T09:00:00Z"),
                            item("3", "2026-12-10T08:00:00Z"),
                        ),
                        null, null,
                    )
                }
            },
            db = db, server = "aws", deviceId = "device-g",
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        assertTrue(db.getSyncState("aws", "device-g", "message", "chat")!!.done)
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
        val sync = ChatSync(
            fetchPage = { _, _ ->
                calls++
                if (calls == 1) {
                    page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                } else {
                    page(listOf(item("2", "2026-12-10T09:00:00Z")), null, null)
                }
            },
            db = db, server = "aws", deviceId = "device-g",
        )
        val result = sync.loadMore()
        assertTrue(result.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
    }

    @Test
    fun emptyPageWithCursorDoesNotEndLoad() = runBlocking {
        var calls = 0
        val sync = ChatSync(
            fetchPage = { _, _ ->
                calls++
                when (calls) {
                    1 -> page(listOf(item("1")), "2026-12-10T10:00:00Z", "1")
                    2 -> page(emptyList(), "2026-12-09T10:00:00Z", "2")
                    else -> page(listOf(item("2")), null, null)
                }
            },
            db = db, server = "aws", deviceId = "device-g",
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(2L, db.countEvents("aws", "device-g", "message"))
        assertEquals(3, result.batches)
    }

    @Test
    fun tooManyEmptyPagesStopsWithErrorNotDone() = runBlocking {
        var calls = 0
        val sync = ChatSync(
            fetchPage = { _, _ ->
                calls++
                page(emptyList(), "2026-12-10T10:00:00Z", "e$calls")
            },
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
            fetchPage = { _, _ ->
                page(listOf(item("2", "2026-12-10T11:00:00Z"), item("1")), null, null)
            },
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
            fetchPage = { _, _ -> page(listOf(item("1")), null, null) },
            db = db, server = "aws", deviceId = "device-g",
        )
        sync.resetSync()
        assertNull(db.getSyncState("aws", "device-g", "message", "chat"))
    }

    @Test
    fun notificationSyncKeepsSeparateStateFromChat() = runBlocking {
        val chatSync = ChatSync(
            fetchPage = { _, _ -> page(listOf(item("c1")), null, null) },
            db = db, server = "aws", deviceId = "device-g",
        )
        val alertSync = ChatSync(
            fetchPage = { _, _ ->
                page(listOf(item("a1").copy(source = "notification")), null, null)
            },
            db = db, server = "aws", deviceId = "device-g", source = "notification",
        )
        chatSync.loadAll(dayStart = null)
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
        val sync = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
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
    fun syncNewFirstRunClosesExistingHole() = runBlocking {
        // The hole the old one-page refresh already left: the newest page is
        // saved, the old copy is saved, and the messages between them are on
        // the server but not on the phone. With no boundary saved, the first
        // catch-up walk goes to the end of the list once and fills the hole.
        seed(
            item("jump", "2026-12-11T09:24:00Z"),
            item("old", "2026-12-10T07:04:00Z"),
        )
        db.putSyncState(
            "aws", "device-g", "message", "chat",
            LocalDb.SyncState(null, null, true),
        )
        var calls = 0
        val sync = ChatSync(
            fetchPage = { _, _ ->
                calls++
                when (calls) {
                    1 -> page(
                        listOf(item("jump", "2026-12-11T09:24:00Z")),
                        "2026-12-11T09:24:00Z", "jump",
                    )
                    2 -> page(
                        listOf(item("hole", "2026-12-10T20:00:00Z")),
                        "2026-12-10T20:00:00Z", "hole",
                    )
                    else -> page(listOf(item("old", "2026-12-10T07:04:00Z")), null, null)
                }
            },
            db = db, server = "aws", deviceId = "device-g",
        )
        val result = sync.syncNew()
        assertNull(result.error)
        assertEquals(1L, result.newSaved)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        assertTrue(result.endReached)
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
        val sync = ChatSync(
            fetchPage = { _, _ ->
                calls++
                page(
                    listOf(item("1", "2026-12-10T10:00:00Z")),
                    "2026-12-10T10:00:00Z", "1",
                )
            },
            db = db, server = "aws", deviceId = "device-g",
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
        val failing = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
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
        val resuming = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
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
        val sync = ChatSync(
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
            db = db, server = "aws", deviceId = "device-g",
        )
        val result = sync.loadAll(dayStart = null)
        assertTrue(result.endReached)
        assertEquals(1L, result.newSaved)
        assertEquals(3L, db.countEvents("aws", "device-g", "message"))
        // Two fetches — not a walk of the whole history.
        assertEquals(2, calls)
    }
}
