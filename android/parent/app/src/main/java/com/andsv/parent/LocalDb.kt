package com.andsv.parent

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/**
 * Phone-local storage for the parent app: every message the parent loads from a server is
 * saved in this SQLite database on the phone, keyed by server + device, so it survives
 * signing out, switching apps, reloading, and leaving the app — and it is not limited by
 * the web browser's storage the way the dashboard's IndexedDB copy is. The limit is the
 * phone's own free storage, not a per-site browser quota.
 *
 * Signing out deliberately does NOT touch this database (see Store.signOut): the saved copy
 * is only read after a fresh sign-in, so the password still protects it. The copy is erased
 * only when the parent explicitly asks, via [erase].
 *
 * Search uses an FTS5 index when the phone's SQLite has it; on phones (or test runners)
 * without FTS5 it falls back to LIKE, so search always works, just slower on very large
 * histories.
 */
class LocalDb(context: Context) :
    SQLiteOpenHelper(context.applicationContext, "andsv_parent.db", null, 4) {

    companion object {
        /**
         * Messenger chats are captured on screen, but the reader never learns
         * the contact's name, so they land under screen labels like
         * "Close conversation" and "Thread details" instead of the person's
         * name. The "All Messenger messages" row groups every Messenger chat
         * together in one thread, exactly like the web dashboard does — the
         * messages themselves are left exactly as saved, in their own
         * conversations underneath; this row is only an extra listing.
         */
        val MESSENGER_APPS = listOf("com.facebook.orca", "messenger", "orca")
        const val ALL_MESSENGER_CONVERSATION = "All Messenger messages"
    }

    /** True once the FTS5 table was created; false when this SQLite has no FTS5. */
    var ftsAvailable: Boolean = false
        private set

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE events (" +
                "server TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "id TEXT NOT NULL, " +
                "kind TEXT NOT NULL, " +
                "source TEXT, " +
                "app TEXT, " +
                "conversation TEXT, " +
                "sender TEXT, " +
                "text TEXT, " +
                "direction TEXT, " +
                "captured_at TEXT NOT NULL, " +
                "received_at TEXT, " +
                "key TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, id))",
        )
        db.execSQL(
            "CREATE INDEX idx_events_list ON events " +
                "(server, device_id, kind, app, captured_at DESC, id DESC)",
        )
        db.execSQL(
            "CREATE INDEX idx_events_conv ON events " +
                "(server, device_id, app, conversation, captured_at DESC, id DESC)",
        )
        db.execSQL(
            "CREATE TABLE sync_state (" +
                "server TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "kind TEXT NOT NULL, " +
                "source TEXT NOT NULL, " +
                "next_before TEXT, " +
                "next_before_id TEXT, " +
                "head_before TEXT, " +
                "head_before_id TEXT, " +
                "done INTEGER NOT NULL DEFAULT 0, " +
                "updated_at INTEGER NOT NULL, " +
                "PRIMARY KEY (server, device_id, kind, source))",
        )
        // One search word per app, so switching from WhatsApp to TikTok and back brings the
        // WhatsApp word back instead of wiping it.
        db.execSQL(
            "CREATE TABLE search_words (" +
                "server TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "app TEXT NOT NULL, " +
                "query TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, app))",
        )
        // Watchlist results fetched from the server, saved on the phone: when the
        // parent opens a watchlist result again, the saved copy shows at once and
        // a fresh server search then updates it, so the list is never empty
        // while the server is being asked.
        db.execSQL(
            "CREATE TABLE watch_results (" +
                "server TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "term TEXT NOT NULL, " +
                "fetched_at INTEGER NOT NULL, " +
                "json TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, term))",
        )

        // Watchlist matches found on this phone, saved per keyword. The local
        // search fills this from the saved copy once, then only new messages
        // are checked and their matches added, so opening a keyword never
        // re-searches the whole history or the server.
        db.execSQL(
            "CREATE TABLE watch_matches (" +
                "server TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "term TEXT NOT NULL, " +
                "event_id TEXT NOT NULL, " +
                "kind TEXT NOT NULL, " +
                "source TEXT, " +
                "app TEXT, " +
                "conversation TEXT, " +
                "sender TEXT, " +
                "text TEXT, " +
                "number TEXT, " +
                "name TEXT, " +
                "direction TEXT, " +
                "captured_at TEXT NOT NULL, " +
                "PRIMARY KEY (server, device_id, term, event_id))",
        )
        // How far the local watchlist search has scanned the saved copy for
        // each keyword (events rowid). New messages land with higher rowids,
        // so the next scan only checks those.
        db.execSQL(
            "CREATE TABLE watch_scan (" +
                "server TEXT NOT NULL, " +
                "device_id TEXT NOT NULL, " +
                "term TEXT NOT NULL, " +
                "scanned_rowid INTEGER NOT NULL DEFAULT 0, " +
                "PRIMARY KEY (server, device_id, term))",
        )
        ftsAvailable = try {
            db.execSQL(
                "CREATE VIRTUAL TABLE events_fts USING fts5(" +
                    "key UNINDEXED, conversation, sender, text)",
            )
            true
        } catch (e: Exception) {
            false
        }
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Version 4 adds the on-phone watchlist matches and scan progress.
        // Existing messages and sync state are kept exactly as they are; the
        // first watchlist open after upgrading scans the saved copy once.
        if (oldVersion < 4) {
            db.execSQL(
                "CREATE TABLE IF NOT EXISTS watch_matches (" +
                    "server TEXT NOT NULL, device_id TEXT NOT NULL, term TEXT NOT NULL, " +
                    "event_id TEXT NOT NULL, kind TEXT NOT NULL, source TEXT, app TEXT, " +
                    "conversation TEXT, sender TEXT, text TEXT, number TEXT, name TEXT, " +
                    "direction TEXT, captured_at TEXT NOT NULL, " +
                    "PRIMARY KEY (server, device_id, term, event_id))",
            )
            db.execSQL(
                "CREATE TABLE IF NOT EXISTS watch_scan (" +
                    "server TEXT NOT NULL, device_id TEXT NOT NULL, term TEXT NOT NULL, " +
                    "scanned_rowid INTEGER NOT NULL DEFAULT 0, " +
                    "PRIMARY KEY (server, device_id, term))",
            )
        }
        // Version 3 adds the catch-up boundary to sync_state: the newest event
        // verified by the last completed "Refresh newest" walk, so the next
        // walk knows where the already-verified copy begins and can stop
        // there instead of leaving a hole. Existing rows keep a null
        // boundary, which means the first walk after upgrading goes to the
        // end of the list once, closing any hole the old one-page refresh
        // left behind.
        if (oldVersion < 3) {
            db.execSQL("ALTER TABLE sync_state ADD COLUMN head_before TEXT")
            db.execSQL("ALTER TABLE sync_state ADD COLUMN head_before_id TEXT")
        }
        // Version 2 adds the watch_results cache; existing messages, sync state
        // and search words are kept exactly as they are.
        if (oldVersion < 2) {
            db.execSQL(
                "CREATE TABLE IF NOT EXISTS watch_results (" +
                    "server TEXT NOT NULL, " +
                    "device_id TEXT NOT NULL, " +
                    "term TEXT NOT NULL, " +
                    "fetched_at INTEGER NOT NULL, " +
                    "json TEXT NOT NULL, " +
                    "PRIMARY KEY (server, device_id, term))",
            )
        }
    }

    override fun onOpen(db: SQLiteDatabase) {
        super.onOpen(db)
        // Readers and writers must not lock each other out: a watchlist scan
        // writing matches must never stall chats loading, and the other way
        // round. WAL lets reads continue during a write, and the busy
        // timeout makes a writer wait its turn instead of failing.
        try {
            db.execSQL("PRAGMA journal_mode=WAL")
            db.execSQL("PRAGMA busy_timeout=10000")
        } catch (e: Exception) {
            // Older SQLite without WAL still works, just with more locking.
        }
        // onCreate only runs for a fresh database; re-detect the FTS table on every open
        // so an existing copy keeps using it instead of silently falling back to LIKE.
        ftsAvailable = try {
            db.rawQuery(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'events_fts'",
                null,
            ).use { c -> c.moveToFirst() && c.getLong(0) > 0 }
        } catch (e: Exception) {
            false
        }
    }

    /** One stored event row. `key` is server|device|id, the join key for the FTS index. */
    data class StoredEvent(
        val server: String,
        val deviceId: String,
        val id: String,
        val kind: String,
        val source: String?,
        val app: String?,
        val conversation: String?,
        val sender: String?,
        val text: String?,
        val direction: String?,
        val capturedAt: String,
        val receivedAt: String?,
    ) {
        val key: String get() = "$server|$deviceId|$id"
    }

    data class ConversationRow(
        val app: String,
        val conversation: String,
        val count: Long,
        val lastCapturedAt: String,
        val lastText: String?,
        val lastSender: String?,
    )

    data class SyncState(
        val nextBefore: String?,
        val nextBeforeId: String?,
        val done: Boolean,
        /**
         * Catch-up boundary: (capturedAt, id) of the newest event verified by
         * the last completed "Refresh newest" walk or full load. Everything at
         * or older than it was proven continuous then, so a later walk stops
         * when it reaches a fully saved page that old. Null means no walk has
         * completed yet, so the next one goes to the end of the list.
         */
        val headBefore: String? = null,
        val headBeforeId: String? = null,
    )

    /** Insert a page of events. Re-sending the same event stores it once (INSERT OR IGNORE). */
    fun upsertEvents(events: List<StoredEvent>) {
        if (events.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (e in events) {
                val values = ContentValues().apply {
                    put("server", e.server)
                    put("device_id", e.deviceId)
                    put("id", e.id)
                    put("kind", e.kind)
                    put("source", e.source)
                    put("app", e.app)
                    put("conversation", e.conversation)
                    put("sender", e.sender)
                    put("text", e.text)
                    put("direction", e.direction)
                    put("captured_at", e.capturedAt)
                    put("received_at", e.receivedAt)
                    put("key", e.key)
                }
                val rowId = db.insertWithOnConflict(
                    "events", null, values, SQLiteDatabase.CONFLICT_IGNORE,
                )
                if (rowId != -1L && ftsAvailable) {
                    val fts = ContentValues().apply {
                        put("key", e.key)
                        put("conversation", e.conversation)
                        put("sender", e.sender)
                        put("text", e.text)
                    }
                    db.insertWithOnConflict(
                        "events_fts", null, fts, SQLiteDatabase.CONFLICT_IGNORE,
                    )
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun countEvents(
        server: String,
        deviceId: String,
        kind: String? = null,
        source: String? = null,
    ): Long {
        val db = readableDatabase
        val where = StringBuilder("server = ? AND device_id = ?")
        val args = mutableListOf(server, deviceId)
        if (kind != null) {
            where.append(" AND kind = ?")
            args.add(kind)
        }
        if (source != null) {
            where.append(" AND source = ?")
            args.add(source)
        }
        db.rawQuery("SELECT COUNT(*) FROM events WHERE $where", args.toTypedArray()).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else 0L
        }
    }

    /** Events of one kind + source captured at or after [dayStart] (an ISO instant). */
    fun countSince(
        server: String,
        deviceId: String,
        kind: String,
        source: String,
        dayStart: String,
    ): Long {
        val db = readableDatabase
        db.rawQuery(
            "SELECT COUNT(*) FROM events WHERE server = ? AND device_id = ? " +
                "AND kind = ? AND source = ? AND captured_at >= ?",
            arrayOf(server, deviceId, kind, source, dayStart),
        ).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else 0L
        }
    }

    /**
     * Conversations for one app (or all apps when [app] is null), newest first.
     * [dayStart] is an ISO instant; only messages captured at or after it count.
     * [query] searches conversation names, senders, and message text — and, unlike the web
     * dashboard, it searches the whole saved history, not only what is on screen.
     */
    fun conversations(
        server: String,
        deviceId: String,
        app: String?,
        dayStart: String?,
        query: String?,
        limit: Int = 500,
        offset: Int = 0,
    ): List<ConversationRow> = conversationsForApps(
        server, deviceId,
        apps = if (app == null) null else listOf(app),
        dayStart, query, limit, offset,
    )

    /**
     * Conversations for any of [apps] (or all apps when [apps] is null), newest first.
     * A list is needed because one app can be stored under more than one value —
     * TikTok as "com.zhiliaoapp.musically" and as "musically" — and picking TikTok
     * must show both, not only the one the picker value happens to match.
     * Named differently from conversations() on purpose: a null third argument
     * would be ambiguous between one app (String?) and many (List<String>?).
     *
     * The list is paged with [limit]/[offset]: there used to be a hard cap of 500
     * conversations with no way past it, so a conversation whose last message was
     * older than the 500th row — Sister Ada — was cut off even though its messages
     * were already saved on the phone. The Chats tab now loads the next page with
     * "Load more conversations" instead of silently hiding the rest.
     */
    fun conversationsForApps(
        server: String,
        deviceId: String,
        apps: List<String>?,
        dayStart: String?,
        query: String?,
        limit: Int = 500,
        offset: Int = 0,
    ): List<ConversationRow> {
        val db = readableDatabase
        // The combined Messenger row is an extra first row, not a real
        // conversation, so it must not push a real conversation off the page
        // or shift the paging: the SQL page is one row shorter on the first
        // page, and later pages start one real row earlier.
        val allMessenger = if (messengerIncluded(apps)) {
            messengerAllRow(db, server, deviceId, dayStart, query)
        } else {
            null
        }
        val sqlLimit = if (allMessenger != null && offset == 0) maxOf(limit - 1, 0) else limit
        val sqlOffset = if (allMessenger != null && offset > 0) offset - 1 else offset
        val args = mutableListOf<String>()
        val where = conversationWhere(server, deviceId, apps, dayStart, query, args)
        val sql =
            "SELECT app, conversation, COUNT(*) AS c, MAX(captured_at) AS last " +
                "FROM events WHERE $where GROUP BY app, conversation " +
                "ORDER BY last DESC, conversation ASC LIMIT ? OFFSET ?"
        args.add(sqlLimit.toString())
        args.add(sqlOffset.toString())
        val rows = mutableListOf<ConversationRow>()
        db.rawQuery(sql, args.toTypedArray()).use { c ->
            while (c.moveToNext()) {
                val convApp = c.getString(0) ?: ""
                val conv = c.getString(1) ?: "Unknown"
                val count = c.getLong(2)
                val last = c.getString(3) ?: ""
                val (lastText, lastSender) =
                    lastMessage(db, server, deviceId, convApp, conv, dayStart, query)
                rows.add(ConversationRow(convApp, conv, count, last, lastText, lastSender))
            }
        }
        if (allMessenger != null && offset == 0) rows.add(0, allMessenger)
        return rows
    }

    /** True when the app filter can include Messenger chats at all. */
    private fun messengerIncluded(apps: List<String>?): Boolean {
        if (apps == null) return true
        return apps.any { it in MESSENGER_APPS || AppLabel.label(it) == "Messenger" }
    }

    /**
     * The combined "All Messenger messages" row: every Messenger on-screen
     * chat message together, under the same day/search filters as the list.
     * Null when no Messenger chat message matches those filters. The messages
     * themselves are not merged — they stay in their own conversations, and
     * this row is only an extra way to open them all at once.
     */
    private fun messengerAllRow(
        db: SQLiteDatabase,
        server: String,
        deviceId: String,
        dayStart: String?,
        query: String?,
    ): ConversationRow? {
        val trimmed = query?.trim().orEmpty()
        // Searching for the row's own name finds it, even though no saved
        // message carries that name.
        val nameMatches = trimmed.isNotEmpty() &&
            ALL_MESSENGER_CONVERSATION.lowercase().contains(trimmed.lowercase())
        val args = mutableListOf<String>()
        val where = StringBuilder(
            "server = ? AND device_id = ? AND kind = 'message' AND source = 'chat' " +
                "AND app IN (${MESSENGER_APPS.joinToString(",") { "?" }})",
        )
        args.add(server)
        args.add(deviceId)
        args.addAll(MESSENGER_APPS)
        if (dayStart != null) {
            where.append(" AND captured_at >= ?")
            args.add(dayStart)
        }
        if (!nameMatches) {
            val match = matchClause(trimmed, args, "events")
            if (match != null) where.append(" AND ($match)")
        }
        var count = 0L
        var last = ""
        db.rawQuery(
            "SELECT COUNT(*), MAX(captured_at) FROM events WHERE $where",
            args.toTypedArray(),
        ).use { c ->
            if (c.moveToFirst()) {
                count = c.getLong(0)
                last = c.getString(1) ?: ""
            }
        }
        if (count == 0L) return null
        // Newest Messenger message under the same filters, for the row's
        // time and preview — same message the list would show for it.
        val previewArgs = args.toMutableList()
        var lastText: String? = null
        var lastSender: String? = null
        db.rawQuery(
            "SELECT text, sender FROM events WHERE $where " +
                "ORDER BY captured_at DESC, id DESC LIMIT 1",
            previewArgs.toTypedArray(),
        ).use { c ->
            if (c.moveToFirst()) {
                lastText = if (c.isNull(0)) null else c.getString(0)
                lastSender = if (c.isNull(1)) null else c.getString(1)
            }
        }
        return ConversationRow(
            MESSENGER_APPS[0], ALL_MESSENGER_CONVERSATION, count, last, lastText, lastSender,
        )
    }

    /** How many conversations match the same filters as [conversationsForApps]. */
    fun countConversationsForApps(
        server: String,
        deviceId: String,
        apps: List<String>?,
        dayStart: String?,
        query: String?,
    ): Long {
        val db = readableDatabase
        val args = mutableListOf<String>()
        val where = conversationWhere(server, deviceId, apps, dayStart, query, args)
        val base = db.rawQuery(
            "SELECT COUNT(*) FROM " +
                "(SELECT 1 FROM events WHERE $where GROUP BY app, conversation)",
            args.toTypedArray(),
        ).use { c ->
            if (c.moveToFirst()) c.getLong(0) else 0L
        }
        // The combined Messenger row is one extra conversation in the list.
        val extra = if (messengerIncluded(apps) &&
            messengerAllRow(db, server, deviceId, dayStart, query) != null
        ) {
            1L
        } else {
            0L
        }
        return base + extra
    }

    /** The WHERE clause shared by [conversationsForApps] and [countConversationsForApps]. */
    private fun conversationWhere(
        server: String,
        deviceId: String,
        apps: List<String>?,
        dayStart: String?,
        query: String?,
        args: MutableList<String>,
    ): String {
        // No app values at all means nothing can match — return a where clause
        // with no placeholders, and add no arguments, so the bound-argument
        // count always matches the SQL.
        if (apps != null && apps.isEmpty()) return "1 = 0"
        val where = StringBuilder(
            "server = ? AND device_id = ? AND kind = 'message' AND source = 'chat'",
        )
        args.add(server)
        args.add(deviceId)
        if (apps != null) {
            where.append(" AND app IN (${apps.joinToString(",") { "?" }})")
            args.addAll(apps)
        }
        if (dayStart != null) {
            where.append(" AND captured_at >= ?")
            args.add(dayStart)
        }
        val trimmed = query?.trim().orEmpty()
        val match = matchClause(trimmed, args, "events")
        if (match != null) where.append(" AND ($match)")
        return where.toString()
    }

    /**
     * The newest message of one conversation — and it must be the newest message
     * *under the same filters the list row was built from*. It used to ignore
     * [dayStart] and [query] entirely, so with a day filter or a search word the
     * row's time and preview could come from a different message than the row's
     * count and time, and the list could show a time that did not match its own
     * preview. Now the time and the preview always come from the same message.
     */
    private fun lastMessage(
        db: SQLiteDatabase,
        server: String,
        deviceId: String,
        app: String,
        conversation: String,
        dayStart: String?,
        query: String?,
    ): Pair<String?, String?> {
        val args = mutableListOf(server, deviceId, app, conversation)
        val where = StringBuilder(
            "server = ? AND device_id = ? AND kind = 'message' AND source = 'chat' " +
                "AND app = ? AND conversation = ?",
        )
        if (dayStart != null) {
            where.append(" AND captured_at >= ?")
            args.add(dayStart)
        }
        val trimmed = query?.trim().orEmpty()
        val match = matchClause(trimmed, args, "events")
        if (match != null) where.append(" AND ($match)")
        db.rawQuery(
            "SELECT text, sender FROM events WHERE $where " +
                "ORDER BY captured_at DESC, id DESC LIMIT 1",
            args.toTypedArray(),
        ).use { c ->
            return if (c.moveToFirst()) {
                Pair(if (c.isNull(0)) null else c.getString(0), if (c.isNull(1)) null else c.getString(1))
            } else {
                Pair(null, null)
            }
        }
    }

    /**
     * The newest saved event of one kind + source — its captured time and id, or
     * null when nothing is saved yet. The sync records it as the catch-up
     * boundary after a full load, so the next "Refresh newest" knows where the
     * verified copy begins.
     */
    fun newestSavedEvent(
        server: String,
        deviceId: String,
        kind: String,
        source: String,
    ): Pair<String, String>? {
        val db = readableDatabase
        db.rawQuery(
            "SELECT captured_at, id FROM events WHERE server = ? AND device_id = ? " +
                "AND kind = ? AND source = ? ORDER BY captured_at DESC, id DESC LIMIT 1",
            arrayOf(server, deviceId, kind, source),
        ).use { c ->
            return if (c.moveToFirst()) {
                Pair(c.getString(0), c.getString(1))
            } else {
                null
            }
        }
    }

    /**
     * The oldest saved event of one kind + source — its captured time and id, or
     * null when nothing is saved yet. The sync uses it for its tail probe: if the
     * server still has events older than this one, a saved "done" cannot be true.
     */
    fun oldestSavedEvent(
        server: String,
        deviceId: String,
        kind: String,
        source: String,
    ): Pair<String, String>? {
        val db = readableDatabase
        db.rawQuery(
            "SELECT captured_at, id FROM events WHERE server = ? AND device_id = ? " +
                "AND kind = ? AND source = ? ORDER BY captured_at ASC, id ASC LIMIT 1",
            arrayOf(server, deviceId, kind, source),
        ).use { c ->
            return if (c.moveToFirst()) {
                Pair(c.getString(0) ?: "", c.getString(1) ?: "")
            } else {
                null
            }
        }
    }

    /**
     * Messages of one conversation, newest first, paged by captured time — the same keyset
     * paging the server uses, so "Load older messages" walks the whole saved history without
     * ever skipping or repeating a row. The caller reverses a page for display (oldest on
     * top) and passes the oldest shown row as "captured_at|id" in [before] to page further
     * back. Returns at most [limit] rows; fewer means the end of the saved history.
     * [query] is the in-chat search: it matches text/sender anywhere in the saved history
     * and deliberately ignores [dayStart], so a search finds older matches too.
     */
    fun messages(
        server: String,
        deviceId: String,
        app: String,
        conversation: String,
        dayStart: String?,
        query: String?,
        before: String?,
        limit: Int = 500,
    ): List<StoredEvent> {
        val db = readableDatabase
        val args = mutableListOf<String>()
        val where = StringBuilder(
            "server = ? AND device_id = ? AND kind = 'message' AND source = 'chat' ",
        )
        args.addAll(listOf(server, deviceId))
        if (conversation == ALL_MESSENGER_CONVERSATION) {
            // The combined Messenger thread: every Messenger chat message,
            // whatever screen label it was saved under — not one conversation.
            where.append("AND app IN (${MESSENGER_APPS.joinToString(",") { "?" }})")
            args.addAll(MESSENGER_APPS)
        } else {
            where.append("AND app = ? AND conversation = ?")
            args.addAll(listOf(app, conversation))
        }
        val trimmed = query?.trim().orEmpty()
        if (trimmed.isEmpty() && dayStart != null) {
            where.append(" AND captured_at >= ?")
            args.add(dayStart)
        }
        if (trimmed.isNotEmpty()) {
            val match = matchClause(trimmed, args, "events")
            if (match != null) where.append(" AND ($match)")
        }
        if (before != null) {
            val parts = before.split("|", limit = 2)
            if (parts.size == 2) {
                where.append(" AND (captured_at < ? OR (captured_at = ? AND id < ?))")
                args.add(parts[0])
                args.add(parts[0])
                args.add(parts[1])
            }
        }
        val sql = "SELECT * FROM events WHERE $where " +
            "ORDER BY captured_at DESC, id DESC LIMIT ?"
        args.add(limit.toString())
        val out = mutableListOf<StoredEvent>()
        db.rawQuery(sql, args.toTypedArray()).use { c ->
            while (c.moveToNext()) out.add(rowToEvent(c))
        }
        return out
    }

    /**
     * Notification messages (alerts), newest first, paged by captured time — the Alerts tab
     * feed. Unlike [messages], alerts are a flat feed, not grouped into conversations, and
     * they live in the same table as chats but under source = 'notification', so the two
     * never mix. [query] searches sender/app/text; [before] is "captured_at|id" of the
     * oldest row shown, for paging further back.
     */
    fun alertMessages(
        server: String,
        deviceId: String,
        query: String?,
        before: String?,
        limit: Int = 500,
        dayStart: String? = null,
    ): List<StoredEvent> {
        val db = readableDatabase
        val args = mutableListOf<String>()
        val where = StringBuilder(
            "server = ? AND device_id = ? AND kind = 'message' AND source = 'notification'",
        )
        args.addAll(listOf(server, deviceId))
        val trimmed = query?.trim().orEmpty()
        if (trimmed.isNotEmpty()) {
            val match = matchClause(trimmed, args, "events")
            if (match != null) where.append(" AND ($match)")
        }
        if (dayStart != null) {
            where.append(" AND captured_at >= ?")
            args.add(dayStart)
        }
        if (before != null) {
            val parts = before.split("|", limit = 2)
            if (parts.size == 2) {
                where.append(" AND (captured_at < ? OR (captured_at = ? AND id < ?))")
                args.add(parts[0])
                args.add(parts[0])
                args.add(parts[1])
            }
        }
        val sql = "SELECT * FROM events WHERE $where " +
            "ORDER BY captured_at DESC, id DESC LIMIT ?"
        args.add(limit.toString())
        val out = mutableListOf<StoredEvent>()
        db.rawQuery(sql, args.toTypedArray()).use { c ->
            while (c.moveToNext()) out.add(rowToEvent(c))
        }
        return out
    }

    /** Apps that have saved chat messages for this device, for the app picker. */
    fun savedApps(server: String, deviceId: String): List<String> {
        val db = readableDatabase
        val out = mutableListOf<String>()
        db.rawQuery(
            "SELECT DISTINCT app FROM events WHERE server = ? AND device_id = ? " +
                "AND kind = 'message' AND source = 'chat' AND app IS NOT NULL ORDER BY app ASC",
            arrayOf(server, deviceId),
        ).use { c ->
            while (c.moveToNext()) c.getString(0)?.let { out.add(it) }
        }
        return out
    }

    /** True when an event with this id is already saved for this server + device. */
    /**
     * Which of [ids] are already saved — one chunked IN query instead of a
     * query per message, so a 3,000-message page does not stall on 3,000
     * round-trips into a several-hundred-MB database.
     */
    fun existingIds(server: String, deviceId: String, ids: List<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        val db = readableDatabase
        val found = HashSet<String>()
        for (chunk in ids.chunked(400)) {
            val marks = chunk.joinToString(",") { "?" }
            db.rawQuery(
                "SELECT id FROM events WHERE server = ? AND device_id = ? AND id IN ($marks)",
                (listOf(server, deviceId) + chunk).toTypedArray(),
            ).use { c -> while (c.moveToNext()) found.add(c.getString(0)) }
        }
        return found
    }

    fun hasEvent(server: String, deviceId: String, id: String): Boolean {
        val db = readableDatabase
        db.rawQuery(
            "SELECT COUNT(*) FROM events WHERE server = ? AND device_id = ? AND id = ?",
            arrayOf(server, deviceId, id),
        ).use { c ->
            return c.moveToFirst() && c.getLong(0) > 0
        }
    }

    /**
     * Forget the saved paging cursor and "done" for one kind + source, so the next
     * Load all walks from the newest page again. Used by "Reload from start" in the
     * Menu. It deletes only the sync state — never the saved messages.
     */
    fun clearSyncState(server: String, deviceId: String, kind: String, source: String) {
        writableDatabase.delete(
            "sync_state",
            "server = ? AND device_id = ? AND kind = ? AND source = ?",
            arrayOf(server, deviceId, kind, source),
        )
    }

    /** Forget the saved paging state for every source of one kind (chat + alerts). */
    fun clearSyncStateForKind(server: String, deviceId: String, kind: String) {
        writableDatabase.delete(
            "sync_state",
            "server = ? AND device_id = ? AND kind = ?",
            arrayOf(server, deviceId, kind),
        )
    }

    fun getSyncState(server: String, deviceId: String, kind: String, source: String): SyncState? {
        val db = readableDatabase
        db.rawQuery(
            "SELECT next_before, next_before_id, done, head_before, head_before_id FROM sync_state " +
                "WHERE server = ? AND device_id = ? AND kind = ? AND source = ?",
            arrayOf(server, deviceId, kind, source),
        ).use { c ->
            if (!c.moveToFirst()) return null
            return SyncState(
                nextBefore = if (c.isNull(0)) null else c.getString(0),
                nextBeforeId = if (c.isNull(1)) null else c.getString(1),
                done = c.getInt(2) != 0,
                headBefore = if (c.isNull(3)) null else c.getString(3),
                headBeforeId = if (c.isNull(4)) null else c.getString(4),
            )
        }
    }

    fun putSyncState(
        server: String,
        deviceId: String,
        kind: String,
        source: String,
        state: SyncState,
    ) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("server", server)
            put("device_id", deviceId)
            put("kind", kind)
            put("source", source)
            put("next_before", state.nextBefore)
            put("next_before_id", state.nextBeforeId)
            put("head_before", state.headBefore)
            put("head_before_id", state.headBeforeId)
            put("done", if (state.done) 1 else 0)
            put("updated_at", System.currentTimeMillis())
        }
        db.insertWithOnConflict("sync_state", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /**
     * Save a watchlist search result (the raw /watch-matches JSON) on the phone,
     * under the term that was searched — "" means "all terms". The results page
     * shows this saved copy at once, then a fresh server search replaces it,
     * so the list updates itself for the latest every time it is opened.
     */
    fun putWatchResults(server: String, deviceId: String, term: String, json: String) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("server", server)
            put("device_id", deviceId)
            put("term", term)
            put("fetched_at", System.currentTimeMillis())
            put("json", json)
        }
        db.insertWithOnConflict("watch_results", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /** The saved watchlist result for a term, or null when it was never searched. */
    fun getWatchResults(server: String, deviceId: String, term: String): String? {
        val db = readableDatabase
        db.rawQuery(
            "SELECT json FROM watch_results WHERE server = ? AND device_id = ? AND term = ?",
            arrayOf(server, deviceId, term),
        ).use { c ->
            return if (c.moveToFirst()) c.getString(0) else null
        }
    }

    /** When a watchlist result was last saved, or null when never searched. */
    fun watchResultsFetchedAt(server: String, deviceId: String, term: String): Long? {
        val db = readableDatabase
        db.rawQuery(
            "SELECT fetched_at FROM watch_results WHERE server = ? AND device_id = ? AND term = ?",
            arrayOf(server, deviceId, term),
        ).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else null
        }
    }


    /** Keywords the phone has watchlist matches or scan progress for. */
    fun knownWatchTerms(server: String, deviceId: String): List<String> {
        val db = readableDatabase
        db.rawQuery(
            "SELECT term FROM watch_scan WHERE server = ? AND device_id = ? ORDER BY term",
            arrayOf(server, deviceId),
        ).use { c ->
            val out = mutableListOf<String>()
            while (c.moveToNext()) out.add(c.getString(0))
            return out
        }
    }

    /** How far the local watchlist search scanned for [term] (events rowid). */
    fun watchScanRowId(server: String, deviceId: String, term: String): Long {
        val db = readableDatabase
        db.rawQuery(
            "SELECT scanned_rowid FROM watch_scan " +
                "WHERE server = ? AND device_id = ? AND term = ?",
            arrayOf(server, deviceId, term),
        ).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else 0L
        }
    }

    fun putWatchScan(server: String, deviceId: String, term: String, scannedRowId: Long) {
        val values = ContentValues().apply {
            put("server", server)
            put("device_id", deviceId)
            put("term", term)
            put("scanned_rowid", scannedRowId)
        }
        writableDatabase.insertWithOnConflict(
            "watch_scan", null, values, SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    /** Forget one keyword's saved matches and scan progress (term removed). */
    fun deleteWatchTermLocal(server: String, deviceId: String, term: String) {
        val db = writableDatabase
        db.delete(
            "watch_matches", "server = ? AND device_id = ? AND term = ?",
            arrayOf(server, deviceId, term),
        )
        db.delete(
            "watch_scan", "server = ? AND device_id = ? AND term = ?",
            arrayOf(server, deviceId, term),
        )
    }

    /** Save watchlist matches found on the phone or merged from the server. */
    fun insertWatchMatches(server: String, deviceId: String, matches: List<LocalWatchMatch>) {
        if (matches.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (m in matches) {
                val values = ContentValues().apply {
                    put("server", server)
                    put("device_id", deviceId)
                    put("term", m.term)
                    put("event_id", m.eventId)
                    put("kind", m.kind)
                    put("source", m.source)
                    put("app", m.app)
                    put("conversation", m.conversation)
                    put("sender", m.sender)
                    put("text", m.text)
                    put("number", m.number)
                    put("name", m.name)
                    put("direction", m.direction)
                    put("captured_at", m.capturedAt)
                }
                db.insertWithOnConflict(
                    "watch_matches", null, values, SQLiteDatabase.CONFLICT_IGNORE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    /**
     * Saved watchlist matches, newest first. [term] null means every keyword
     * (the All matches view); each match carries the keyword it matched.
     */
    fun watchMatches(
        server: String,
        deviceId: String,
        term: String?,
        limit: Int = 5000,
    ): List<LocalWatchMatch> {
        val db = readableDatabase
        val where = if (term == null) {
            "server = ? AND device_id = ?"
        } else {
            "server = ? AND device_id = ? AND term = ?"
        }
        val args = if (term == null) {
            arrayOf(server, deviceId, limit.toString())
        } else {
            arrayOf(server, deviceId, term, limit.toString())
        }
        db.rawQuery(
            "SELECT term, event_id, kind, source, app, conversation, sender, text, " +
                "number, name, direction, captured_at FROM watch_matches " +
                "WHERE $where ORDER BY captured_at DESC, event_id DESC LIMIT ?",
            args,
        ).use { c ->
            val out = mutableListOf<LocalWatchMatch>()
            while (c.moveToNext()) {
                out.add(
                    LocalWatchMatch(
                        term = c.getString(0),
                        eventId = c.getString(1),
                        kind = c.getString(2),
                        source = c.getString(3),
                        app = c.getString(4),
                        conversation = c.getString(5),
                        sender = c.getString(6),
                        text = c.getString(7),
                        number = c.getString(8),
                        name = c.getString(9),
                        direction = c.getString(10),
                        capturedAt = c.getString(11),
                    ),
                )
            }
            return out
        }
    }

    fun countWatchMatches(server: String, deviceId: String, term: String?): Long {
        val db = readableDatabase
        val where = if (term == null) {
            "server = ? AND device_id = ?"
        } else {
            "server = ? AND device_id = ? AND term = ?"
        }
        val args = if (term == null) arrayOf(server, deviceId) else arrayOf(server, deviceId, term)
        db.rawQuery("SELECT COUNT(*) FROM watch_matches WHERE $where", args).use { c ->
            return if (c.moveToFirst()) c.getLong(0) else 0L
        }
    }

    /**
     * Saved messages after [afterRowId], oldest-saved first, for the local
     * watchlist scan. Returns (rowid, event) pairs so the scan can remember
     * exactly how far it got.
     */
    fun messageEventsAfterRowId(
        server: String,
        deviceId: String,
        afterRowId: Long,
        limit: Int,
    ): List<Pair<Long, StoredEvent>> {
        val db = readableDatabase
        db.rawQuery(
            "SELECT rowid, id, kind, source, app, conversation, sender, text, " +
                "direction, captured_at, received_at FROM events " +
                "WHERE server = ? AND device_id = ? AND kind = 'message' AND rowid > ? " +
                "ORDER BY rowid ASC LIMIT ?",
            arrayOf(server, deviceId, afterRowId.toString(), limit.toString()),
        ).use { c ->
            val out = mutableListOf<Pair<Long, StoredEvent>>()
            while (c.moveToNext()) {
                out.add(
                    c.getLong(0) to StoredEvent(
                        server = server,
                        deviceId = deviceId,
                        id = c.getString(1),
                        kind = c.getString(2),
                        source = c.getString(3),
                        app = c.getString(4),
                        conversation = c.getString(5),
                        sender = c.getString(6),
                        text = c.getString(7),
                        direction = c.getString(8),
                        capturedAt = c.getString(9),
                        receivedAt = c.getString(10),
                    ),
                )
            }
            return out
        }
    }


    /**
     * Scan the saved copy for one keyword in a single database statement:
     * every saved message not yet checked for this keyword whose text,
     * sender, conversation or app contains it, case-insensitively, even
     * inside a word — the same rule the server uses. Doing it inside
     * SQLite is what makes searching half a million messages fast; reading
     * them row by row in app code is not. Returns new matches saved.
     */
    fun scanWatchTerm(server: String, deviceId: String, term: String): Long {
        val db = writableDatabase
        val before = countWatchMatches(server, deviceId, term)
        val afterRowId = watchScanRowId(server, deviceId, term)
        db.beginTransaction()
        try {
            db.execSQL(
                "INSERT OR IGNORE INTO watch_matches " +
                    "(server, device_id, term, event_id, kind, source, app, conversation, " +
                    "sender, text, number, name, direction, captured_at) " +
                    "SELECT server, device_id, ?, id, kind, source, app, conversation, " +
                    "sender, text, NULL, NULL, direction, captured_at FROM events " +
                    "WHERE server = ? AND device_id = ? AND kind = 'message' AND rowid > ? " +
                    "AND (instr(lower(coalesce(text, '')), lower(?)) > 0 " +
                    "OR instr(lower(coalesce(sender, '')), lower(?)) > 0 " +
                    "OR instr(lower(coalesce(conversation, '')), lower(?)) > 0 " +
                    "OR instr(lower(coalesce(app, '')), lower(?)) > 0)",
                arrayOf(
                    term, server, deviceId, afterRowId.toString(),
                    term, term, term, term,
                ),
            )
            db.execSQL(
                "INSERT OR REPLACE INTO watch_scan " +
                    "(server, device_id, term, scanned_rowid) VALUES (?, ?, ?, " +
                    "coalesce((SELECT MAX(rowid) FROM events " +
                    "WHERE server = ? AND device_id = ? AND kind = 'message'), 0))",
                arrayOf(server, deviceId, term, server, deviceId),
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return countWatchMatches(server, deviceId, term) - before
    }

    fun searchWordFor(server: String, deviceId: String, app: String): String {
        val db = readableDatabase
        db.rawQuery(
            "SELECT query FROM search_words WHERE server = ? AND device_id = ? AND app = ?",
            arrayOf(server, deviceId, app),
        ).use { c ->
            return if (c.moveToFirst()) c.getString(0) ?: "" else ""
        }
    }

    fun putSearchWord(server: String, deviceId: String, app: String, query: String) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("server", server)
            put("device_id", deviceId)
            put("app", app)
            put("query", query)
        }
        db.insertWithOnConflict("search_words", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    /**
     * Erase the saved copy for one server + device. This is the ONLY way the saved copy is
     * deleted, and only the parent's explicit "erase saved copy" button calls it — never
     * sign-out, never a server switch, never a reload.
     */
    fun erase(server: String, deviceId: String) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (ftsAvailable) {
                db.execSQL(
                    "DELETE FROM events_fts WHERE key IN " +
                        "(SELECT key FROM events WHERE server = ? AND device_id = ?)",
                    arrayOf(server, deviceId),
                )
            }
            db.delete("events", "server = ? AND device_id = ?", arrayOf(server, deviceId))
            db.delete("sync_state", "server = ? AND device_id = ?", arrayOf(server, deviceId))
            db.delete("search_words", "server = ? AND device_id = ?", arrayOf(server, deviceId))
            db.delete("watch_results", "server = ? AND device_id = ?", arrayOf(server, deviceId))
            db.delete("watch_matches", "server = ? AND device_id = ?", arrayOf(server, deviceId))
            db.delete("watch_scan", "server = ? AND device_id = ?", arrayOf(server, deviceId))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    /** Size of the saved copy on disk, for the "saved on this phone" line. */
    fun storedBytes(context: Context): Long {
        val file = context.getDatabasePath("andsv_parent.db")
        var total = if (file.exists()) file.length() else 0L
        val wal = context.getDatabasePath("andsv_parent.db-wal")
        if (wal.exists()) total += wal.length()
        return total
    }

    /**
     * A match clause for [query] against conversation/sender/text. Uses FTS5 when available,
     * LIKE otherwise. Appends any bound arguments to [args] and returns the SQL fragment,
     * or null when the query is blank.
     */
    private fun matchClause(query: String, args: MutableList<String>, tableAlias: String): String? {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return null
        return if (ftsAvailable) {
            args.add(ftsQuery(trimmed))
            "EXISTS (SELECT 1 FROM events_fts WHERE events_fts.key = $tableAlias.key " +
                "AND events_fts MATCH ?)"
        } else {
            val like = "%" + trimmed.replace("\\", "\\\\").replace("%", "\\%")
                .replace("_", "\\_") + "%"
            args.add(like)
            args.add(like)
            args.add(like)
            "($tableAlias.conversation LIKE ? ESCAPE '\\' " +
                "OR $tableAlias.sender LIKE ? ESCAPE '\\' " +
                "OR $tableAlias.text LIKE ? ESCAPE '\\')"
        }
    }

    /** Turn free text into a safe FTS5 query: each word double-quoted, quotes doubled. */
    internal fun ftsQuery(query: String): String =
        query.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
            .joinToString(" ") { "\"" + it.replace("\"", "\"\"") + "\"" }

    private fun rowToEvent(c: android.database.Cursor): StoredEvent {
        fun s(name: String): String? {
            val i = c.getColumnIndex(name)
            return if (i < 0 || c.isNull(i)) null else c.getString(i)
        }
        return StoredEvent(
            server = s("server") ?: "",
            deviceId = s("device_id") ?: "",
            id = s("id") ?: "",
            kind = s("kind") ?: "",
            source = s("source"),
            app = s("app"),
            conversation = s("conversation"),
            sender = s("sender"),
            text = s("text"),
            direction = s("direction"),
            capturedAt = s("captured_at") ?: "",
            receivedAt = s("received_at"),
        )
    }
}
