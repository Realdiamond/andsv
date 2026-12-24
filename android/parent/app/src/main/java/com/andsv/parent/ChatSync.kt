package com.andsv.parent

import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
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
 * "Refresh newest" ([syncNew]) catches up the way WhatsApp does after days
 * offline, using the server's arrival cursor: the phone remembers the last
 * event it received from the server, and a refresh loads only what arrived
 * after that point, page after page, however many thousands that takes. The
 * server says plainly when there is no more, so a refresh always stops. It
 * never jumps to the newest page and stops, because that leaves a hole
 * between the old copy and the new page — messages that are on the server
 * but never load.
 *
 * The first refresh has no arrival cursor yet. It marks the server's newest
 * arrival as the cursor, then walks down from the newest message until it
 * reaches a page already saved on the phone, filling the recent gap. A hole
 * older than that — left by the old one-page refresh — is not proven away by
 * a refresh; Load all walks the whole list once and fills it, and after that
 * the copy is verified and refreshes stay exact.
 *
 * "Load all" ([loadAll]) catches up first, then walks older history from the saved
 * cursor. It does not restart from the beginning just because new messages arrived.
 * A saved "done" is still never trusted on its own: if the copy was never verified
 * to the end of the list, Load all walks the whole list once to prove it and fill
 * any hole; once verified, a tail probe asks the server for anything older than
 * the oldest saved event before "done" is believed.
 */
class ChatSync(
    /** Fetches one page of chat messages, newest first. Defaults to the live API. */
    private val fetchPage: suspend (before: String?, beforeId: String?) -> EventPage,
    /**
     * Fetches one page of the arrival-ordered sync stream, or the checkpoint
     * cursor when [checkpoint] is true. Refresh newest runs on this.
     */
    private val fetchSync: suspend (
        after: String?,
        afterId: String?,
        checkpoint: Boolean,
    ) -> SyncPage,
    private val db: LocalDb,
    private val server: String,
    private val deviceId: String,
    /**
     * Which messages this sync owns: "chat" for on-screen chats, "notification" for
     * alerts. The paging cursor is saved under (kind, source), so the two syncs never
     * share a cursor and never mix — each keeps its own list in the same table.
     */
    private val source: String = "chat",
    /**
     * App filter values (e.g. WhatsApp's stored values) when loading one app
     * only; empty means every app. An app-filtered load keeps its own sync
     * cursors under a separate key, so it never advances the all-apps cursor
     * past other apps' messages it did not load — no holes either way.
     */
    private val apps: List<String> = emptyList(),
    /** Per-page attempts before a load gives up (transient failures only). */
    private val maxAttempts: Int = 5,
    /** First retry wait; doubles each attempt. Tests pass 0. */
    private val retryBaseDelayMs: Long = 2_000,
) {
    /** Sync-state key: plain source for all-apps, source+apps when filtered. */
    private val sourceKey: String =
        if (apps.isEmpty()) source else source + "|app=" + apps.distinct().sorted().joinToString(",")

    /**
     * Run one page fetch, retrying transient failures (timeout, network
     * drop, server 5xx) with backoff. One slow page must not kill a load
     * that has already saved tens of thousands of messages: the page is
     * retried, and only after every attempt fails does the load stop —
     * with everything saved so far kept and the cursor where it stopped,
     * so tapping Load all again resumes instead of restarting. Stop
     * (cancellation) interrupts the wait immediately.
     */
    private suspend fun <T> withRetry(fetch: suspend () -> T): T {
        var attempt = 0
        while (true) {
            try {
                return fetch()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                attempt++
                if (attempt >= maxAttempts || !isTransient(e)) throw e
                val wait = retryBaseDelayMs shl (attempt - 1)
                if (wait > 0) delay(wait)
            }
        }
    }

    private fun isTransient(e: Exception): Boolean {
        val msg = e.message ?: ""
        val code = Regex("server_error_([0-9]+)").find(msg)?.groupValues?.get(1)?.toIntOrNull()
        if (code != null) return code >= 500 || code == 408 || code == 429
        // Timeouts and network drops surface as IOExceptions without a code.
        return e is java.io.IOException
    }

    private suspend fun fetchPageR(before: String?, beforeId: String?): EventPage =
        withRetry { fetchPage(before, beforeId) }

    private suspend fun fetchSyncR(after: String?, afterId: String?, checkpoint: Boolean): SyncPage =
        withRetry { fetchSync(after, afterId, checkpoint) }

    /** How many of [events] are not saved yet — one batched lookup per page. */
    private fun newCountOf(events: List<MessageItem>): Int {
        if (events.isEmpty()) return 0
        val existing = db.existingIds(server, deviceId, events.map { it.id })
        return events.count { it.id !in existing }
    }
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
        const val PAGE_SIZE = 3000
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
            apps: List<String> = emptyList(),
        ): ChatSync =
            ChatSync(
                fetchPage = { before, beforeId ->
                    api.eventsPage(deviceId, source = source, limit = PAGE_SIZE, before, beforeId, apps = apps)
                },
                fetchSync = { after, afterId, checkpoint ->
                    // Filtered on the server: this tab/filter's events only,
                    // a full page of them per batch.
                    api.syncPage(
                        deviceId, after, afterId, checkpoint, PAGE_SIZE,
                        kind = "message", source = source, apps = apps,
                    )
                },
                db = db,
                server = server,
                deviceId = deviceId,
                source = source,
                apps = apps,
            )
    }

    /**
     * Catch up to the newest messages. With an arrival cursor saved, this
     * loads only what arrived on the server since the last refresh, page
     * after page, until the server says there is no more. However many new
     * messages arrived — ten or ten thousand — all of them land, with no
     * hole left between the old copy and the new ones, and the refresh
     * stops as soon as it is caught up.
     * Calls [onProgress] after each finished page with (newSavedSoFar, batches).
     */
    suspend fun syncNew(
        onProgress: (newSavedSoFar: Long, batches: Int) -> Unit = { _, _ -> },
    ): Result = catchUp(dayStart = null, onProgress).result

    /**
     * The arrival cursor for this source, saved under kind "sync" so it never
     * mixes with the older-history paging cursor. Chat and alerts each keep
     * their own, because each scans the same arrival stream for its own
     * messages and must not skip the other's.
     */
    private fun arrivalCursor(): LocalDb.SyncState? =
        db.getSyncState(server, deviceId, "sync", sourceKey)?.takeIf { it.done }

    private fun saveArrivalCursor(after: String, afterId: String) {
        db.putSyncState(
            server, deviceId, "sync", sourceKey,
            LocalDb.SyncState(nextBefore = after, nextBeforeId = afterId, done = true),
        )
    }

    private suspend fun catchUp(
        dayStart: Instant?,
        onProgress: (newSavedSoFar: Long, batches: Int) -> Unit,
    ): CatchUp {
        // With an arrival cursor, catching up is exact and stops when the
        // server runs out of new arrivals. No walking through saved history.
        arrivalCursor()?.let { return cursorSync(it, onProgress) }
        // First refresh: mark the server's newest arrival first, so anything
        // arriving while the walk below runs is picked up by the next
        // refresh instead of falling between the walk and the cursor.
        val checkpoint = try {
            fetchSyncR(null, null, true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val total = db.countEvents(server, deviceId, "message", source)
            return CatchUp(
                Result(total, 0, endReached = false, stoppedEarly = false,
                    error = e.message ?: "load_failed"),
                exhausted = false, reachedDayBound = false,
            )
        }
        val saved = db.getSyncState(server, deviceId, "message", sourceKey)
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
                val page = fetchPageR(before, beforeId)
                batches++
                if (newestSeen == null && page.events.isNotEmpty()) {
                    val first = page.events.first()
                    newestSeen = first.capturedAt to first.id
                }
                val newCount = newCountOf(page.events)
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
                    // Overlap: a fully saved page. With a verified boundary,
                    // the page must reach it — everything at or older than
                    // the boundary was proven continuous by an earlier
                    // completed walk, and this walk just proved continuity
                    // from the newest down to here, so there is no hole
                    // anywhere. Without a boundary (first refresh), the
                    // first fully saved page is where the recent gap ends;
                    // anything older is Load all's job to prove, not a
                    // refresh's job to re-walk through half a million
                    // already-saved messages.
                    if (newCount == 0) {
                        val oldest = page.events.last()
                        if (boundary == null ||
                            oldest.capturedAt < boundary.first ||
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
            // The boundary moves only when continuity was proven: the walk
            // reached the end of the list, or reached the previous boundary.
            // A first-refresh overlap stop proves nothing below it, so the
            // boundary stays unset and Load all still owes the full proof.
            // A walk that failed or was stopped saves nothing here, so the
            // next refresh re-checks the same ground.
            val proven = exhausted || boundary != null
            val current = db.getSyncState(server, deviceId, "message", sourceKey)
            db.putSyncState(
                server, deviceId, "message", sourceKey,
                LocalDb.SyncState(
                    nextBefore = if (exhausted) null else current?.nextBefore,
                    nextBeforeId = if (exhausted) null else current?.nextBeforeId,
                    done = exhausted || current?.done == true,
                    headBefore = if (proven) {
                        newestSeen?.first ?: current?.headBefore
                    } else {
                        current?.headBefore
                    },
                    headBeforeId = if (proven) {
                        newestSeen?.second ?: current?.headBeforeId
                    } else {
                        current?.headBeforeId
                    },
                ),
            )
            // From now on, refreshes run on the arrival cursor.
            val after = checkpoint.nextAfter
            val afterId = checkpoint.nextAfterId
            if (after != null && afterId != null) saveArrivalCursor(after, afterId)
        }
        val total = db.countEvents(server, deviceId, "message", source)
        return CatchUp(
            Result(total, batches, exhausted, stoppedEarly = false, error, newSaved),
            exhausted,
            reachedDayBound,
        )
    }

    /**
     * Catch up on the arrival cursor: page the sync stream forward from the
     * last arrival this phone received, saving this source's messages, until
     * the server says there is no more. The cursor is saved after every
     * page, so stopping or failing part-way loses nothing — the next refresh
     * resumes exactly where this one stopped, the way WhatsApp resumes.
     * The stream carries every kind of event; only this source's messages
     * are saved here, and the other source keeps its own cursor over the
     * same stream so neither skips the other's messages.
     */
    private suspend fun cursorSync(
        cursor: LocalDb.SyncState,
        onProgress: (newSavedSoFar: Long, batches: Int) -> Unit,
    ): CatchUp {
        var after = cursor.nextBefore
        var afterId = cursor.nextBeforeId
        var batches = 0
        var newSaved = 0L
        var emptyStreak = 0
        var error: String? = null
        var caughtUp = false
        try {
            while (true) {
                if (!coroutineContext.isActive) throw CancellationException()
                val page = fetchSyncR(after, afterId, false)
                batches++
                val mine = page.events.filter {
                    it.kind == "message" && (it.source ?: "chat") == source &&
                        (apps.isEmpty() || it.app in apps)
                }
                val newCount = newCountOf(mine)
                db.upsertEvents(mine.map { it.toStored(server, deviceId) })
                newSaved += newCount
                // Advance the cursor past everything the server just sent,
                // saved here or not, and persist it before the next page.
                val last = page.events.lastOrNull()
                val newAfter = page.nextAfter ?: last?.receivedAt
                val newAfterId = page.nextAfterId ?: last?.id
                if (newAfter != null && newAfterId != null &&
                    (newAfter != after || newAfterId != afterId)
                ) {
                    after = newAfter
                    afterId = newAfterId
                    saveArrivalCursor(after, afterId)
                }
                onProgress(newSaved, batches)
                // A null nextAfter is the server saying "no more arrivals".
                // A failed request cannot fake this: Api.syncPage throws.
                if (page.nextAfter == null) {
                    caughtUp = true
                    break
                }
                if (page.events.isEmpty()) {
                    emptyStreak++
                    if (emptyStreak > MAX_EMPTY_PAGES) {
                        error = "empty_pages"
                        break
                    }
                } else {
                    emptyStreak = 0
                }
                yield()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = e.message ?: "load_failed"
        }
        val total = db.countEvents(server, deviceId, "message", source)
        return CatchUp(
            Result(total, batches, endReached = caughtUp, stoppedEarly = false, error, newSaved),
            exhausted = false,
            reachedDayBound = false,
        )
    }

    /**
     * Load every chat message from the server into the local database: catch up
     * to the newest first, then walk older history from where the last load
     * stopped. [dayStart] is an ISO instant: the walk stops once a page reaches
     * older than it; null means All days — everything on the server, no cap.
     * Loading follows the tab and filter: with an app picked, the server
     * pages that app's messages only (its own cursors, see [apps]); with
     * All apps it pages every chat message. Alerts never mix into Chats
     * and chats never mix into Alerts — each source loads its own list.
     * Calls [onProgress] after each finished page with (savedSoFar, batches, endReached).
     */
    suspend fun loadAll(
        dayStart: Instant?,
        onProgress: (savedSoFar: Long, batches: Int, endReached: Boolean) -> Unit = { _, _, _ -> },
    ): Result {
        // Catch up to the newest first. This closes the gap at the top without
        // restarting the older-history walk from the beginning.
        val baseTotal = db.countEvents(server, deviceId, "message", source)
        val caught = catchUp(dayStart) { newSavedSoFar, batches ->
            onProgress(baseTotal + newSavedSoFar, batches, false)
        }
        if (caught.result.error != null) return caught.result
        val batches = caught.result.batches
        val newSaved = caught.result.newSaved
        if (caught.reachedDayBound) {
            val total = db.countEvents(server, deviceId, "message", source)
            return Result(total, batches, endReached = false, stoppedEarly = false, newSaved = newSaved)
        }
        val saved = db.getSyncState(server, deviceId, "message", sourceKey)
        if (saved?.done == true && saved.headBefore == null && !caught.exhausted) {
            // "Done" was saved but the copy was never verified to the end of
            // the list, so a hole can hide in the middle where neither the
            // catch-up nor a tail probe can see it. Walk the whole list once,
            // newest to oldest, filling whatever is missing. This is the one
            // long walk, it only happens on Load all, it shows progress and
            // can be stopped and resumed, and it never has to happen again:
            // reaching the end sets the verified boundary.
            return walkOlder(dayStart, null, null, batches, newSaved, onProgress)
        }
        if (saved?.done == true && !caught.exhausted) {
            // The copy is verified and the top is proven by the catch-up.
            // Before believing "done", probe the tail: anything older than
            // the oldest saved event means older history exists that was
            // never saved.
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
        val baseTotal = db.countEvents(server, deviceId, "message", source)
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
                val page = fetchPageR(before, beforeId)
                val newCount = newCountOf(page.events)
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
                val current = db.getSyncState(server, deviceId, "message", sourceKey)
                val newest = if (exhausted) {
                    db.newestSavedEvent(server, deviceId, "message", source)
                } else {
                    null
                }
                db.putSyncState(
                    server, deviceId, "message", sourceKey,
                    LocalDb.SyncState(
                        nextBefore = page.nextBefore,
                        nextBeforeId = page.nextBeforeId,
                        done = exhausted,
                        headBefore = newest?.first ?: current?.headBefore,
                        headBeforeId = newest?.second ?: current?.headBeforeId,
                    ),
                )
                onProgress(baseTotal + (newSaved - startNewSaved), batches, endReached)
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
        val saved = db.getSyncState(server, deviceId, "message", sourceKey)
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
            val page = fetchPageR(oldest?.first, oldest?.second)
            val newCount = newCountOf(page.events)
            db.upsertEvents(page.events.map { it.toStored(server, deviceId) })
            val exhausted = page.nextBefore == null
            val current = db.getSyncState(server, deviceId, "message", sourceKey)
            db.putSyncState(
                server, deviceId, "message", sourceKey,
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
        val page = fetchPageR(saved?.nextBefore, saved?.nextBeforeId)
        val newCount = newCountOf(page.events)
        db.upsertEvents(page.events.map { it.toStored(server, deviceId) })
        val exhausted = page.nextBefore == null
        val newest = if (exhausted) db.newestSavedEvent(server, deviceId, "message", source) else null
        db.putSyncState(
            server, deviceId, "message", sourceKey,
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
        val tail = fetchPageR(oldest.first, oldest.second)
        if (tail.events.isNotEmpty()) return false
        return tail.nextBefore == null
    }

    /** Forget where loading got to, so the next Load all walks from the newest page. */
    fun resetSync() {
        db.clearSyncState(server, deviceId, "message", sourceKey)
        db.clearSyncState(server, deviceId, "sync", sourceKey)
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
