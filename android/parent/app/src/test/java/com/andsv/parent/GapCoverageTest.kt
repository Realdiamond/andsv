package com.andsv.parent

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.test.core.app.ApplicationProvider
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * The gaps the first test run missed, found after the watchlist scan hung
 * on a real phone: upgrading over an existing saved copy, scanning while
 * chats load, and a saved copy closer to real size.
 */
@RunWith(RobolectricTestRunner::class)
class GapCoverageTest {
    private lateinit var context: Context
    private lateinit var db: LocalDb

    private fun event(id: String, text: String, capturedAt: String = "2026-12-10T10:00:00Z") =
        LocalDb.StoredEvent(
            server = "aws", deviceId = "device-g", id = id, kind = "message",
            source = "chat", app = "com.whatsapp", conversation = "Preshy",
            sender = "Preshy", text = text, direction = "in",
            capturedAt = capturedAt, receivedAt = capturedAt,
        )

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase("andsv_parent.db")
        db = LocalDb(context)
    }

    @Test
    fun upgradeFromVersion3KeepsSavedCopy() {
        // Build a version 3 database the way 0.8.5 left it: messages and
        // sync state saved, no watchlist tables yet.
        db.close()
        context.deleteDatabase("andsv_parent.db")
        val path = context.getDatabasePath("andsv_parent.db")
        path.parentFile?.mkdirs()
        val old = SQLiteDatabase.openOrCreateDatabase(path, null)
        old.execSQL(
            "CREATE TABLE events (server TEXT NOT NULL, device_id TEXT NOT NULL, " +
                "id TEXT NOT NULL, kind TEXT NOT NULL, source TEXT, app TEXT, " +
                "conversation TEXT, sender TEXT, text TEXT, direction TEXT, " +
                "captured_at TEXT NOT NULL, received_at TEXT, key TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, id))",
        )
        old.execSQL(
            "CREATE TABLE sync_state (server TEXT NOT NULL, device_id TEXT NOT NULL, " +
                "kind TEXT NOT NULL, source TEXT NOT NULL, next_before TEXT, " +
                "next_before_id TEXT, head_before TEXT, head_before_id TEXT, " +
                "done INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, " +
                "PRIMARY KEY (server, device_id, kind, source))",
        )
        old.execSQL(
            "CREATE TABLE search_words (server TEXT NOT NULL, device_id TEXT NOT NULL, " +
                "app TEXT NOT NULL, query TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, app))",
        )
        old.execSQL(
            "CREATE TABLE watch_results (server TEXT NOT NULL, device_id TEXT NOT NULL, " +
                "term TEXT NOT NULL, fetched_at INTEGER NOT NULL, json TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, term))",
        )
        old.execSQL(
            "INSERT INTO events VALUES ('aws','device-g','old1','message','chat'," +
                "'com.whatsapp','Preshy','Preshy','money from before the upgrade','in'," +
                "'2026-12-01T10:00:00Z','2026-12-01T10:00:00Z','k1')",
        )
        old.version = 3
        old.close()

        // Opening with the new version upgrades in place: the saved copy
        // survives and the watchlist scan finds the old message.
        db = LocalDb(context)
        assertEquals(1L, db.countEvents("aws", "device-g", "message", "chat"))
        assertEquals(1L, WatchLocal.scan(db, "aws", "device-g", listOf("money")))
        assertEquals(1L, db.countWatchMatches("aws", "device-g", "money"))
    }

    @Test
    fun chatsLoadWhileWatchlistScans() {
        // The hang: scanning wrote matches while chats tried to read. Both
        // must complete, neither may throw "database is locked".
        val events = (1..30_000).map { i ->
            event("m$i", if (i % 1000 == 0) "money $i" else "chat $i")
        }
        events.chunked(1000).forEach { db.upsertEvents(it) }

        val pool = Executors.newFixedThreadPool(2)
        val scan = pool.submit<Long> {
            WatchLocal.scan(db, "aws", "device-g", listOf("money", "chat"))
        }
        val reads = pool.submit<Int> {
            var total = 0
            repeat(20) {
                total += db.conversations(
                    server = "aws", deviceId = "device-g", app = null,
                    query = null, dayStart = null, limit = 50, offset = 0,
                ).size
            }
            total
        }
        assertTrue(scan.get(120, TimeUnit.SECONDS) > 0)
        assertTrue(reads.get(120, TimeUnit.SECONDS) > 0)
        pool.shutdownNow()
        assertEquals(30L, db.countWatchMatches("aws", "device-g", "money"))
    }

    @Test
    fun scanAtRealisticScale() {
        // Closer to the real saved copy than the 20,000-message test:
        // 150,000 messages, matches at the start, middle and end.
        val total = 150_000
        var inserted = 0
        while (inserted < total) {
            val batch = (inserted + 1..minOf(inserted + 5000, total)).map { i ->
                event(
                    "m$i",
                    if (i == 1 || i == total / 2 || i == total) {
                        "the money is here"
                    } else {
                        "ordinary message number $i about the day"
                    },
                )
            }
            db.upsertEvents(batch)
            inserted += batch.size
        }
        val start = System.currentTimeMillis()
        val added = WatchLocal.scan(db, "aws", "device-g", listOf("money"))
        val elapsed = System.currentTimeMillis() - start
        println("150k scan took ${elapsed}ms")
        assertEquals(3L, added)
        // Generous ceiling: this catches a return to row-by-row scanning,
        // which took minutes, without failing on a slow CI machine.
        assertTrue("scan took ${elapsed}ms", elapsed < 60_000)
    }
}
