package com.andsv.parent

import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.isActive
import kotlinx.coroutines.yield
import kotlin.coroutines.coroutineContext

/**
 * Loads chat messages from one server into the phone's local database, a page at a time.
 * Each finished page is saved before the next one starts, so leaving the app, reloading,
 * or stopping and tapping again never loses what already landed.
 *
 * The saved copy is keyed by server + device, so the Cloudflare copy and the AWS copy
 * never mix: each server can only keep its own list.
 *
 * There is deliberately NO page cap and NO storage cap here. The phone's own storage
 * is the only limit, and nothing else is allowed to stop a load early: "All days"
 * means everything on the server for this device, however many pages that takes.
 *
 * "Refresh newest" ([syncNew]) is a catch-up walk, the way WhatsApp catches up after
 * days offline: it starts at the newest message and keeps paging older until it reaches
 * messages that were already verified on this phone, however many thousands that takes.
 * It never jumps to the newest page and stops, because that leaves a hole between the
 * old copy and the new page — messages that are on the server but never load. The walk
 * knows where the verified copy begins from a saved boundary: the newest event verified
 * by the last completed walk. A walk that stops early or fails does not move the
 * boundary, so the next walk re-checks the same ground and the hole cannot survive it.
 * With no boundary saved (first run, or the first run after upgrading from the old
 * one-page refresh), the walk goes to the end of the list once, closing any hole the
 * old refresh left behind.
 *
 * "Load all" ([loadAll]) catches up first, then walks older history from the saved
 * cursor. It does not restart from the beginning just because new messages arrived.
 * A saved "done" is still never trusted on its own: the catch-up proves the top of
 * the list, and a tail probe asks the server for anything older than the oldest saved
 * event before "done" is believed.
 */
class ChatSync(
    /** Fetches one page of chat messages, newest first. Defaults to the live API. */
    private val fetchPage: suspend (before: String?, beforeId: String?) -> EventPage,
    private val db: LocalDb,
    private val server: String,
    private val deviceId: String,
    /**
     * Which messages this sync owns: "chat" for on-screen chats, "notification" for
     * alerts. The paging cursor is saved under (kind, source), so the two syncs never
     * share a cursor and never mix — each keeps its own list in the same table.
     */
    private val source: String = "chat",
) {
    data class Result(
        val loadedTotal: Long,
        val batches: Int,
        /** True when the server was exhausted — "this is the end of the list". */
        val endReached: Boolean,
        /** True when the parent stopped it part-way (Stop button). */
        val stoppedEarly: Boolean,
        val error: String? = null,
        /** Messages this run saved that were not on the phone before. */
        val newSaved: Long = 0,
    )

    /** Internal catch-up outcome: the public result plus how the walk stopped. */
    private data class CatchUp(
        val result: Result,
        /** The walk reached the end of the server list. */
        val exhausted: Boolean,
        /** The walk stopped at the day bound before proving continuity below it. */
        val reachedDayBound: Boolean,
    )

    companion object {
        const val PAGE_SIZE = 500
        /**
         * How many empty pages in a row (a page with no events that still carries a
         * cursor) are tolerated before the run stops with an error. An empty page
         * with a cursor is not the end of the list — it is a server hiccup — so it
         * must never be saved as "done".
         */
        const val MAX_EMPTY_PAGES = 10

        fun fromApi(api: Api, db: LocalDb, server: String, deviceId: String): ChatSync =
            fromApiForSource(api, db, server, deviceId, "chat")

        /** A sync that owns one message source — "chat" for chats, "notification" for alerts. */
        fun fromApiForSource(
            api: Api,
            db: LocalDb,
            server: String,
            deviceId: String,
            source: String,
        ): ChatSync =
            ChatSync(
                fetchPage = { before, beforeId ->
                    api.eventsPage(deviceId, source = source, limit = PAGE_SIZE, before, beforeId)
                },
                db = db,
                server = server,
                deviceId = deviceId,
                source = source,
            )
    }

    /**
     * Catch up to the newest messages: page from the newest down until the walk
     * reaches the verified copy, saving every page on the way. However many new
     * messages arrived since the last load — ten or ten thousand — all of them
     * land, with no hole left between the old copy and the new ones.
     * Calls [onProgress] after each finished page with (newSavedSoFar, batches).
     */
    suspend fun syncNew(
        onProgress: (newSavedSoFar: Long, batches: Int) -> Unit = { _, _ -> },
    ): Result = catchUp(dayStart = null, onProgress).result

    private suspend fun catchUp(
        dayStart: Instant?,
        onProgress: (newSavedSoFar: Long, batches: Int) -> Unit,
    ): CatchUp {
        val saved = db.getSyncState(server, deviceId, "message", source)
        val boundary = saved?.headBefore?.let { it to (saved.headBeforeId ?: "") }
        var before: String? = null
        var beforeId: String? = null
        var batches = 0
        var newSaved = 0L
        var emptyStreak = 0
        var newestSeen: Pair<String, String>? = null
        var exhausted = false
        var completed = false
        var reachedDayBound = false
        var error: String? = null
        try {
            while (true) {
                if (!coroutineContext.isActive) throw CancellationException()
                val page = fetchPage(before, beforeId)
                batches++
                if (newestSeen == null && page.events.isNotEmpty()) {
                    val first = page.events.first()
                    newestSeen = first.capturedAt to first.id
                }
                val newCount = page.events.count { !db.hasEvent(server, deviceId, it.id) }
                db.upsertEvents(page.events.map { it.toStored(server, deviceId) })
                newSaved += newCount
                onProgress(newSaved, batches)
                // The server sets nextBefore only when more rows exist, so a null
                // cursor is the end of the list. A failed request cannot fake this:
                // Api.eventsPage throws on a non-2xx response.
                if (page.nextBefore == null) {
                    exhausted = true
                    completed = true
                    break
                }
                if (page.events.isEmpty()) {
                    // An empty page that still says "there is more" is a hiccup,
                    // not the end and not proof of overlap. Count them; too many
                    // in a row is an error.
                    emptyStreak++
                    if (emptyStreak > MAX_EMPTY_PAGES) {
                        error = "empty_pages"
                        break
                    }
                } else {
                    emptyStreak = 0
                    // Overlap: a fully saved page that reaches the verified
                    // boundary. Everything at or older than the boundary was
                    // proven continuous by an earlier completed walk, and this
                    // walk just proved continuity from the newest down to here,
                    // so there is no hole anywhere. Stop.
                    if (newCount == 0 && boundary != null) {
                        val oldest = page.events.last()
                        if (oldest.capturedAt < boundary.first ||
                            (oldest.capturedAt == boundary.first && oldest.id <= boundary.second)
                        ) {
                            completed = true
                            break
                        }
                    }
                    // Day bound: stop once a page reaches older than the chosen
                    // first day. Continuity below is not proven, so the boundary
                    // does not move.
                    val oldestAt = page.events.mapNotNull { parseOrNull(it.capturedAt) }.minOrNull()
                    if (dayStart != null && oldestAt != null && oldestAt < dayStart) {
                        reachedDayBound = true
                        break
                    }
                }
                // The cursor must move forward every page. If the server hands back
                // the cursor we just used, it is looping — stop with an error
                // instead of paging the same page forever.
                if (page.nextBefore == before && page.nextBeforeId == beforeId) {
                    error = "repeated_cursor"
                    break
                }
                before = page.nextBefore
                beforeId = page.nextBeforeId
                yield()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.message ?: "load_failed"
        }
        if (completed) {
            // Only a completed walk moves the boundary. A walk that failed or
            // was stopped leaves it where it was, so the next walk re-checks
            // the same ground and no hole can hide under saved pages.
            val current = db.getSyncState(server, deviceId, "message", source)
            db.putSyncState(
                server, deviceId, "message", source,
                LocalDb.SyncState(
                    nextBefore = if (exhausted) null else current?.nextBefore,
                    nextBeforeId = if (exhausted) null else current?.nextBeforeId,
                    done = exhausted || current?.done == true,
                    headBefore = newestSeen?.first ?: current?.headBefore,
                    headBeforeId = newestSeen?.second ?: current?.headBeforeId,
                ),
            )
        }
        val total = db.countEvents(server, deviceId, "message", source)
        return CatchUp(
            Result(total, batches, exhausted, stoppedEarly = false, error, newSaved),
            exhausted,
            reachedDayBound,
        )
    }

    /**
     * Load every chat message from the server into the local database: catch up
     * to the newest first, then walk older history from where the last load
     * stopped. [dayStart] is an ISO instant: the walk stops once a page reaches
     * older than it; null means All days — everything on the server, no cap.
     * The walk pages across all apps (the server pages newest-first across
     * apps), so loading with one app picked still saves the other apps'
     * messages in those pages — nothing is lost by loading one app first, and
     * the app filter only decides what is shown, not what is saved.
     * Calls [onProgress] after each finished page with (savedSoFar, batches, endReached).
     */
    suspend fun loadAll(
        dayStart: Instant?,
        onProgress: (savedSoFar: Long, batches: Int, endReached: Boolean) -> Unit = { _, _, _ -> },
    ): Result {
        // Catch up to the newest first. This closes the gap at the top without
        // restarting the older-history walk from the beginning.
        val caught = catchUp(dayStart) { _, batches ->
            onProgress(db.countEvents(server, deviceId, "message", source), batches, false)
        }
        if (caught.result.error != null) return caught.result
        val batches = caught.result.batches
        val newSaved = caught.result.newSaved
        if (caught.reachedDayBound) {
            val total = db.countEvents(server, deviceId, "message", source)
            return Result(total, batches, endReached = false, stoppedEarly = false, newSaved = newSaved)
        }
        val saved = db.getSyncState(server, deviceId, "message", source)
        if (saved?.done == true && !caught.exhausted) {
            // The top is proven by the catch-up. Before believing "done", probe
            // the tail: anything older than the oldest saved event means older
            // history exists that was never saved.
            val tailClean = try {
                tailProbe()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                return Result(
                    db.countEvents(server, deviceId, "message", source),
                    batches, endReached = false, stoppedEarly = false,
                    error = e.message ?: "load_failed", newSaved = newSaved,
                )
            }
            if (tailClean) {
                val total = db.countEvents(server, deviceId, "message", source)
                onProgress(total, batches, true)
                return Result(total, batches, endReached = true, stoppedEarly = false, newSaved = newSaved)
            }
            // Older history exists below the saved copy: walk down from the
            // oldest saved event instead of starting over from the newest.
            val oldest = db.oldestSavedEvent(server, deviceId, "message", source)
            return walkOlder(dayStart, oldest?.first, oldest?.second, batches, newSaved, onProgress)
        }
        if (caught.exhausted) {
            val total = db.countEvents(server, deviceId, "message", source)
            onProgress(total, batches, true)
            return Result(total, batches, endReached = true, stoppedEarly = false, newSaved = newSaved)
        }
        return walkOlder(dayStart, saved?.nextBefore, saved?.nextBeforeId, batches, newSaved, onProgress)
    }

    /** Walk older history page by page from [startBefore] until the end or the day bound. */
    private suspend fun walkOlder(
        dayStart: Instant?,
        startBefore: String?,
        startBeforeId: String?,
        startBatches: Int,
        startNewSaved: Long,
        onProgress: (savedSoFar: Long, batches: Int, endReached: Boolean) -> Unit,
    ): Result {
        var before = startBefore
        var beforeId = startBeforeId
        var batches = startBatches
        var newSaved = startNewSaved
        var endReached = false
        var stoppedEarly = false
        var error: String? = null
        var emptyStreak = 0
        try {
            while (true) {
                if (!coroutineContext.isActive) {
                    stoppedEarly = true
                    break
                }
                val page = fetchPage(before, beforeId)
                val newCount = page.events.count { !db.hasEvent(server, deviceId, it.id) }
                db.upsertEvents(page.events.map { it.toStored(server, deviceId) })
                newSaved += newCount
                batches++
                if (page.events.isEmpty() && page.nextBefore != null) {
                    // An empty page that still says "there is more" is a hiccup,
                    // not the end. Count them; too many in a row is an error.
                    emptyStreak++
                    if (emptyStreak > MAX_EMPTY_PAGES) {
                        error = "empty_pages"
                        break
                    }
                } else {
                    emptyStreak = 0
                }
                // Day bound: stop once a page reaches older than the chosen first day.
                val oldest = page.events.mapNotNull { parseOrNull(it.capturedAt) }.minOrNull()
                val pastDay = dayStart != null && oldest != null && oldest < dayStart
                val exhausted = page.nextBefore == null
                if (exhausted) endReached = true
                // Keep the catch-up boundary exactly as saved; only a completed
                // catch-up or this walk reaching the end may move it.
                val current = db.getSyncState(server, deviceId, "message", source)
                val newest = if (exhausted) {
                    db.newestSavedEvent(server, deviceId, "message", source)
                } else {
                    null
                }
                db.putSyncState(
                    server, deviceId, "message", source,
                    LocalDb.SyncState(
                        nextBefore = page.nextBefore,
                        nextBeforeId = page.nextBeforeId,
                        done = exhausted,
                        headBefore = newest?.first ?: current?.headBefore,
                        headBeforeId = newest?.second ?: current?.headBeforeId,
                    ),
                )
                onProgress(db.countEvents(server, deviceId, "message", source), batches, endReached)
                if (exhausted || pastDay) break
                // The cursor must move forward every page. If the server hands back
                // the cursor we just used, it is looping — stop with an error
                // instead of paging the same page forever.
                if (page.nextBefore == before && page.nextBeforeId == beforeId) {
                    error = "repeated_cursor"
                    break
                }
                before = page.nextBefore
                beforeId = page.nextBeforeId
                yield()
            }
        } catch (e: CancellationException) {
            stoppedEarly = true
            throw e
        } catch (e: Exception) {
            error = e.message ?: "load_failed"
        }
        val total = db.countEvents(server, deviceId, "message", source)
        return Result(total, batches, endReached, stoppedEarly, error, newSaved)
    }

    /** One page from where the last load stopped — the native "Load more messages". */
    suspend fun loadMore(): Result {
        val saved = db.getSyncState(server, deviceId, "message", source)
        if (saved?.done == true) {
            // Catch up to the newest, then probe the tail. Only if older
            // history exists below the saved copy is there a page to load —
            // and it comes from below the oldest saved event, not from a
            // restart at the newest page.
            val caught = catchUp(dayStart = null) { _, _ -> }
            if (caught.result.error != null) return caught.result
            if (caught.exhausted) return caught.result
            val tailClean = tailProbe()
            if (tailClean) {
                return Result(
                    db.countEvents(server, deviceId, "message", source),
                    caught.result.batches, endReached = true, stoppedEarly = false,
                    newSaved = caught.result.newSaved,
                )
            }
            val oldest = db.oldestSavedEvent(server, deviceId, "message", source)
            val page = fetchPage(oldest?.first, oldest?.second)
            val newCount = page.events.count { !db.hasEvent(server, deviceId, it.id) }
            db.upsertEvents(page.events.map { it.toStored(server, deviceId) })
            val exhausted = page.nextBefore == null
            val current = db.getSyncState(server, deviceId, "message", source)
            db.putSyncState(
                server, deviceId, "message", source,
                LocalDb.SyncState(
                    page.nextBefore, page.nextBeforeId, exhausted,
                    headBefore = current?.headBefore,
                    headBeforeId = current?.headBeforeId,
                ),
            )
            return Result(
                db.countEvents(server, deviceId, "message", source),
                caught.result.batches + 1, exhausted, false,
                newSaved = caught.result.newSaved + newCount,
            )
        }
        val page = fetchPage(saved?.nextBefore, saved?.nextBeforeId)
        val newCount = page.events.count { !db.hasEvent(server, deviceId, it.id) }
        db.upsertEvents(page.events.map { it.toStored(server, deviceId) })
        val exhausted = page.nextBefore == null
        val newest = if (exhausted) db.newestSavedEvent(server, deviceId, "message", source) else null
        db.putSyncState(
            server, deviceId, "message", source,
            LocalDb.SyncState(
                page.nextBefore, page.nextBeforeId, exhausted,
                headBefore = newest?.first ?: saved?.headBefore,
                headBeforeId = newest?.second ?: saved?.headBeforeId,
            ),
        )
        return Result(
            db.countEvents(server, deviceId, "message", source),
            1, exhausted, false, newSaved = newCount.toLong(),
        )
    }

    /**
     * Is there anything on the server older than the oldest saved event? The
     * server's `before` cursor is strictly older, so any event coming back
     * means older history exists that was never saved. An empty page with no
     * cursor means the server really is exhausted below the saved copy; an
     * empty page that still carries a cursor is a hiccup, not proof, so it is
     * not believed. Throws on a failed request, so the caller can report the
     * error instead of guessing.
     */
    private suspend fun tailProbe(): Boolean {
        val oldest = db.oldestSavedEvent(server, deviceId, "message", source) ?: return true
        val tail = fetchPage(oldest.first, oldest.second)
        if (tail.events.isNotEmpty()) return false
        return tail.nextBefore == null
    }

    /** Forget where loading got to, so the next Load all walks from the newest page. */
    fun resetSync() {
        db.clearSyncState(server, deviceId, "message", source)
    }

    private fun parseOrNull(text: String): Instant? =
        try {
            Instant.parse(text)
        } catch (e: Exception) {
            null
        }
}

private fun MessageItem.toStored(server: String, deviceId: String): LocalDb.StoredEvent =
    LocalDb.StoredEvent(
        server = server,
        deviceId = deviceId,
        id = id,
        kind = "message",
        source = source ?: "chat",
        app = app,
        conversation = conversation ?: sender ?: "Unknown",
        sender = sender,
        text = text,
        direction = direction,
        capturedAt = capturedAt,
        receivedAt = receivedAt,
    )
