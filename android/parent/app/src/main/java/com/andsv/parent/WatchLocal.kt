package com.andsv.parent

import java.time.Duration
import java.time.Instant

/** One watchlist match saved on the phone. */
data class LocalWatchMatch(
    val term: String,
    val eventId: String,
    val kind: String,
    val source: String?,
    val app: String?,
    val conversation: String?,
    val sender: String?,
    val text: String?,
    val number: String?,
    val name: String?,
    val direction: String?,
    val capturedAt: String,
)

/**
 * The watchlist search that runs on the phone's saved copy instead of the
 * server. The saved copy already holds the messages, so searching it is
 * instant, has no 5,000-message limit, and one pass checks every keyword
 * at once — 200 keywords never means 200 server searches.
 *
 * Matches are saved on the phone per keyword. The first scan reads the
 * whole saved copy; after that, only messages saved since the last scan
 * are checked and their matches added, so the list grows by itself as new
 * messages sync in. The server is only asked to fill what the phone copy
 * is missing, and those matches are saved here too.
 *
 * The matching rule is exactly the server's: a keyword matches as a
 * case-insensitive substring of the message text, sender, conversation or
 * app, even inside a word.
 */
object WatchLocal {

    private const val SCAN_BATCH = 2000

    /** Does this saved message match the keyword? Same rule as the server. */
    fun matches(event: LocalDb.StoredEvent, term: String): Boolean {
        val needle = term.trim().lowercase()
        if (needle.isEmpty()) return false
        return listOf(event.text, event.sender, event.conversation, event.app)
            .any { it != null && it.lowercase().contains(needle) }
    }

    /**
     * Bring the saved matches up to date for [terms]: scan only the saved
     * messages each keyword has not checked yet, save any new matches, and
     * remember how far each keyword got. Returns how many new matches were
     * added. Calls [onProgress] with (messagesChecked, matchesAdded) as it
     * goes, so a first full scan can show it is working.
     */
    fun scan(
        db: LocalDb,
        server: String,
        deviceId: String,
        terms: List<String>,
        onProgress: (checked: Long, added: Long) -> Unit = { _, _ -> },
    ): Long {
        var added = 0L
        var checked = 0L
        for (term in terms) {
            var afterRowId = db.watchScanRowId(server, deviceId, term)
            while (true) {
                val batch = db.messageEventsAfterRowId(
                    server, deviceId, afterRowId, SCAN_BATCH,
                )
                if (batch.isEmpty()) break
                val found = batch.mapNotNull { (_, event) ->
                    if (!matches(event, term)) {
                        null
                    } else {
                        LocalWatchMatch(
                            term = term,
                            eventId = event.id,
                            kind = event.kind,
                            source = event.source,
                            app = event.app,
                            conversation = event.conversation,
                            sender = event.sender,
                            text = event.text,
                            number = null,
                            name = null,
                            direction = event.direction,
                            capturedAt = event.capturedAt,
                        )
                    }
                }
                if (found.isNotEmpty()) {
                    db.insertWatchMatches(server, deviceId, found)
                    added += found.size
                }
                checked += batch.size
                afterRowId = batch.last().first
                db.putWatchScan(server, deviceId, term, afterRowId)
                onProgress(checked, added)
                if (batch.size < SCAN_BATCH) break
            }
            // Remember the keyword even when nothing was scanned, so the
            // phone knows it is being watched.
            db.putWatchScan(server, deviceId, term, afterRowId)
        }
        return added
    }

    /**
     * Merge matches a server search returned (including calls, which are
     * not saved on the phone as events) into the saved matches.
     */
    fun mergeServerMatches(
        db: LocalDb,
        server: String,
        deviceId: String,
        matches: WatchMatches,
    ) {
        val local = matches.groups.flatMap { group ->
            group.matches.map { match ->
                LocalWatchMatch(
                    term = match.term,
                    eventId = match.id,
                    kind = match.kind,
                    source = match.source,
                    app = match.app ?: group.app,
                    conversation = group.title,
                    sender = null,
                    text = match.text,
                    number = match.number,
                    name = match.name,
                    direction = match.direction,
                    capturedAt = match.capturedAt,
                )
            }
        }
        db.insertWatchMatches(server, deviceId, local)
    }

    /**
     * Group saved matches by chat or contact, newest first, in the shape
     * the results page renders — the same grouping the web uses.
     */
    fun grouped(matches: List<LocalWatchMatch>, total: Long): WatchMatches {
        val groups = LinkedHashMap<String, MutableList<LocalWatchMatch>>()
        val titles = HashMap<String, Pair<String, String>>()
        for (match in matches) {
            val (key, title, app) = if (match.kind == "call") {
                val name = match.name?.takeIf { it.isNotBlank() }
                val number = match.number?.takeIf { it.isNotBlank() }
                Triple(
                    "call:${name ?: number ?: "unknown"}",
                    name ?: number ?: "Unknown",
                    "Calls",
                )
            } else {
                val app = match.app ?: "App"
                val conversation = match.conversation?.takeIf { it.isNotBlank() }
                    ?: match.sender?.takeIf { it.isNotBlank() }
                    ?: app
                Triple("msg:$app:$conversation", conversation, app)
            }
            groups.getOrPut(key) { mutableListOf() }.add(match)
            titles[key] = title to app
        }
        val out = groups.entries.map { (key, list) ->
            val (title, app) = titles.getValue(key)
            WatchGroup(
                key = key,
                title = title,
                app = app,
                count = list.size,
                firstText = list.firstOrNull()?.text,
                firstCapturedAt = list.firstOrNull()?.capturedAt,
                matches = list.map { match ->
                    WatchMatch(
                        id = match.eventId,
                        capturedAt = match.capturedAt,
                        kind = match.kind,
                        term = match.term,
                        source = match.source,
                        text = match.text,
                        number = match.number,
                        name = match.name,
                        app = match.app,
                        direction = match.direction,
                    )
                },
            )
        }.sortedByDescending { it.firstCapturedAt ?: "" }
        return WatchMatches(total.toInt(), out)
    }
}

/**
 * How current the phone's saved copy is, compared with the server. The
 * phone remembers the last arrival it received from the server (its
 * arrival cursor); the server's checkpoint is its newest arrival. Equal
 * means nothing new has arrived since the last refresh. Behind means the
 * difference between those two arrival times is exactly how far behind
 * the phone copy is. Separately, the copy is only verified complete when
 * a full load reached the end of the list; until then older history may
 * be missing even when the newest side is current.
 */
object Freshness {

    data class State(
        /** Nothing new has arrived on the server since the last refresh. */
        val current: Boolean,
        /** How far behind, when behind and both times are known. */
        val behindBy: Duration?,
        /** A full load verified the copy to the end of the list. */
        val verifiedComplete: Boolean,
        /** The phone has never completed a refresh against this server. */
        val neverSynced: Boolean,
    )

    fun evaluate(
        cursorAfter: String?,
        cursorAfterId: String?,
        checkpointAfter: String?,
        checkpointAfterId: String?,
        verifiedComplete: Boolean,
    ): State {
        if (cursorAfter == null) {
            return State(
                current = false, behindBy = null,
                verifiedComplete = verifiedComplete, neverSynced = true,
            )
        }
        val current = cursorAfter == checkpointAfter && cursorAfterId == checkpointAfterId
        val behindBy = if (current) {
            null
        } else {
            val cursorTime = parseOrNull(cursorAfter)
            val checkpointTime = parseOrNull(checkpointAfter)
            if (cursorTime != null && checkpointTime != null &&
                checkpointTime.isAfter(cursorTime)
            ) {
                Duration.between(cursorTime, checkpointTime)
            } else {
                null
            }
        }
        return State(
            current = current, behindBy = behindBy,
            verifiedComplete = verifiedComplete, neverSynced = false,
        )
    }

    /** "3 days 2 hours", "24 hours", "45 minutes" — plain words for the line. */
    fun describe(duration: Duration): String {
        val days = duration.toDays()
        val hours = duration.toHours() % 24
        val minutes = duration.toMinutes() % 60
        val parts = mutableListOf<String>()
        if (days > 0) parts.add(if (days == 1L) "1 day" else "$days days")
        if (hours > 0) parts.add(if (hours == 1L) "1 hour" else "$hours hours")
        if (parts.isEmpty() && minutes > 0) {
            parts.add(if (minutes == 1L) "1 minute" else "$minutes minutes")
        }
        return if (parts.isEmpty()) "less than a minute" else parts.joinToString(" ")
    }

    /**
     * Ask the server for its newest arrival and compare it with the last
     * arrival this phone received. Throws when the server cannot be
     * reached, so the caller can say the check failed instead of guessing.
     */
    suspend fun check(
        api: Api,
        db: LocalDb,
        server: String,
        deviceId: String,
    ): State {
        val cursor = db.getSyncState(server, deviceId, "sync", "chat")
            ?.takeIf { it.done }
        val messageState = db.getSyncState(server, deviceId, "message", "chat")
        val verified = messageState?.done == true && messageState.headBefore != null
        val checkpoint = api.syncPage(deviceId, checkpoint = true)
        return evaluate(
            cursorAfter = cursor?.nextBefore,
            cursorAfterId = cursor?.nextBeforeId,
            checkpointAfter = checkpoint.nextAfter,
            checkpointAfterId = checkpoint.nextAfterId,
            verifiedComplete = verified,
        )
    }

    private fun parseOrNull(text: String?): Instant? =
        try {
            text?.let { Instant.parse(it) }
        } catch (e: Exception) {
            null
        }
}
