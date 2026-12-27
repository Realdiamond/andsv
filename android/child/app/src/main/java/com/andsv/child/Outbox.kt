package com.andsv.child

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/**
 * On-device buffer of captured events waiting to reach the server. Everything is written here first
 * and only removed once the server confirms receipt, so a dropped connection never loses data.
 */
class Outbox private constructor(context: Context, dbName: String) :
    SQLiteOpenHelper(context.applicationContext, dbName, null, 1) {

    data class Row(
        val id: Long,
        val clientId: String,
        val kind: String,
        val capturedAt: String,
        val payload: String,
    )

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE outbox (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "client_id TEXT NOT NULL, " +
                "kind TEXT NOT NULL, " +
                "captured_at TEXT NOT NULL, " +
                "payload TEXT NOT NULL, " +
                "created_at INTEGER NOT NULL)",
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // v1 only so far.
    }

    @Synchronized
    fun enqueue(clientId: String, kind: String, capturedAt: String, payload: String) {
        val values = ContentValues().apply {
            put("client_id", clientId)
            put("kind", kind)
            put("captured_at", capturedAt)
            put("payload", payload)
            put("created_at", System.currentTimeMillis())
        }
        writableDatabase.insert("outbox", null, values)
    }

    /**
     * The OLDEST buffered events first, up to [limit]. Oldest-first is the no-loss rule: with only
     * brief connection windows, newest-first starved older offline events indefinitely.
     */
    @Synchronized
    fun peek(limit: Int): List<Row> {
        val rows = ArrayList<Row>()
        readableDatabase.query(
            "outbox",
            arrayOf("id", "client_id", "kind", "captured_at", "payload"),
            null, null, null, null, "id ASC", limit.toString(),
        ).use { c ->
            while (c.moveToNext()) {
                rows.add(Row(c.getLong(0), c.getString(1), c.getString(2), c.getString(3), c.getString(4)))
            }
        }
        return rows
    }

    @Synchronized
    fun hasClientId(clientId: String): Boolean =
        readableDatabase.rawQuery("SELECT 1 FROM outbox WHERE client_id = ? LIMIT 1", arrayOf(clientId)).use {
            it.moveToFirst()
        }

    /** All queued clientIds starting with [prefix] (capture dedup checks in one query). */
    @Synchronized
    fun clientIdsWithPrefix(prefix: String): Set<String> {
        val out = HashSet<String>()
        readableDatabase.rawQuery(
            "SELECT client_id FROM outbox WHERE client_id LIKE ? ESCAPE '\\'",
            arrayOf(prefix.replace("%", "\\%").replace("_", "\\_") + "%"),
        ).use { c ->
            while (c.moveToNext()) c.getString(0)?.let { out.add(it) }
        }
        return out
    }

    @Synchronized
    fun delete(ids: List<Long>) {
        if (ids.isEmpty()) return
        writableDatabase.execSQL("DELETE FROM outbox WHERE id IN (${ids.joinToString(",")})")
    }

    /** When the oldest waiting event was queued (epoch ms), or null when empty. */
    @Synchronized
    fun oldestCreatedAt(): Long? =
        readableDatabase.rawQuery("SELECT MIN(created_at) FROM outbox", null).use {
            if (it.moveToFirst() && !it.isNull(0)) it.getLong(0) else null
        }

    private fun ensureDeadLetter(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS dead_letter (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, kind TEXT NOT NULL, " +
                "captured_at TEXT NOT NULL, payload TEXT NOT NULL, reason TEXT, quarantined_at INTEGER NOT NULL)",
        )
    }

    /**
     * Move rows the server permanently rejected (validation) out of the live
     * queue into dead_letter, retained on the phone — never silently deleted.
     * One poison event must not block every event behind it forever.
     */
    @Synchronized
    fun quarantine(rows: List<Row>, reason: String) {
        if (rows.isEmpty()) return
        val db = writableDatabase
        ensureDeadLetter(db)
        db.beginTransaction()
        try {
            for (r in rows) {
                val v = ContentValues().apply {
                    put("client_id", r.clientId); put("kind", r.kind)
                    put("captured_at", r.capturedAt); put("payload", r.payload)
                    put("reason", reason.take(300)); put("quarantined_at", System.currentTimeMillis())
                }
                db.insert("dead_letter", null, v)
            }
            db.execSQL("DELETE FROM outbox WHERE id IN (${rows.joinToString(",") { it.id.toString() }})")
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    @Synchronized
    fun quarantinedCount(): Int {
        val db = readableDatabase
        ensureDeadLetter(db)
        return db.rawQuery("SELECT COUNT(*) FROM dead_letter", null).use {
            if (it.moveToFirst()) it.getInt(0) else 0
        }
    }

    @Synchronized
    fun count(): Int =
        readableDatabase.rawQuery("SELECT COUNT(*) FROM outbox", null).use {
            if (it.moveToFirst()) it.getInt(0) else 0
        }

    /**
     * Copy-only snapshot of this queue's database file into [out]. Nothing is
     * deleted or cleared — the queue keeps uploading exactly as before.
     * Holding this instance lock means no enqueue/delete can interleave, and
     * the journal mode is the default (delete), so the file is consistent
     * once the lock is held. Used by the on-device queue export.
     */
    @Synchronized
    fun copyTo(out: java.io.OutputStream) {
        val file = java.io.File(readableDatabase.path)
        java.io.FileInputStream(file).use { it.copyTo(out) }
    }

    companion object {
        private val instances = HashMap<String, Outbox>()

        /**
         * Queue database per signed destination. Cloudflare keeps the legacy
         * primary file and AWS the legacy mirror file, so existing backlogs
         * survive the owner-signed transform; other ids get their own file.
         * Signed ids are restricted to [A-Za-z0-9_-], so names cannot collide.
         */
        fun dbNameFor(destination: Destination): String = when (destination.id) {
            Store.PRIMARY_DESTINATION_ID, Store.CLOUDFLARE_DESTINATION_ID -> "andsv_outbox.db"
            Store.AWS_DESTINATION_ID -> "andsv_mirror_outbox.db"
            else -> "andsv_dest_" + destination.id.replace(Regex("[^A-Za-z0-9_-]"), "_").take(100) + ".db"
        }

        fun getFor(context: Context, destination: Destination): Outbox {
            val name = dbNameFor(destination)
            return synchronized(instances) {
                instances[name] ?: Outbox(context, name).also { instances[name] = it }
            }
        }

        /** Explicit destination removal: close and delete only that queue. */
        fun deleteFor(context: Context, destination: Destination) {
            val name = dbNameFor(destination)
            synchronized(instances) { instances.remove(name)?.close() }
            context.applicationContext.deleteDatabase(name)
        }

        /** The legacy primary queue, now the cloudflare destination's queue. */
        fun get(context: Context): Outbox =
            getFor(context, Destination(Store.CLOUDFLARE_DESTINATION_ID, "Cloudflare (main)", "", role = ServerList.ROLE_MAIN))

        /** The AWS mirror queue (legacy accessor). */
        fun getMirror(context: Context): Outbox =
            getFor(context, Destination(Store.AWS_DESTINATION_ID, "AWS (mirror)", ""))
    }
}
