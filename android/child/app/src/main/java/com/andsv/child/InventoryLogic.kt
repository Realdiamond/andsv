package com.andsv.child

import java.security.MessageDigest

/**
 * Pure decision logic for SMS / contacts / calendar / installed-apps
 * capture, split out of the Android capture classes so it can be
 * unit-tested without Android (same pattern as NotificationLogic).
 *
 * No-loss model (mirrors CallLogReporter): an item is only treated as
 * captured once the server names its deterministic clientId as accepted.
 * Until then it stays "pending": the confirmed state in Store does not
 * advance at queue time, so if the queued copy is ever lost before
 * upload the next reconcile re-queues it instead of skipping it forever.
 * Items already sitting in the outbox are not queued twice, and the
 * server de-duplicates by clientId, so re-queueing is always safe.
 */
object CaptureHash {
    /** SHA-256 hex of the parts joined with a unit separator. */
    fun of(vararg parts: String): String {
        val raw = parts.joinToString("\u001F")
        return MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }
}

/** SMS provider-row logic. */
object SmsLogic {

    data class Row(
        val providerId: Long,
        val address: String,
        val body: String,
        /** Telephony.Sms type int (1 inbox, 2 sent, 3 draft, 4 outbox, 5 failed, 6 queued). */
        val typeInt: Int,
        val threadId: Long,
        val dateMs: Long,
    )

    fun typeName(typeInt: Int): String = when (typeInt) {
        1 -> "inbox"
        2 -> "sent"
        3 -> "draft"
        4 -> "outbox"
        5 -> "failed"
        6 -> "queued"
        else -> "other"
    }

    /** Deterministic dedup id (contract): sms-<providerId>-<dateMs>. */
    fun clientId(providerId: Long, dateMs: Long): String = "sms-$providerId-$dateMs"

    fun clientId(row: Row): String = clientId(row.providerId, row.dateMs)

    /**
     * First-enable backfill selection: newest first, at most [limit] rows.
     * A limit of 0 means "no history, only future messages".
     */
    fun selectBackfill(rowsNewestFirst: List<Row>, limit: Int): List<Row> =
        if (limit <= 0) emptyList() else rowsNewestFirst.take(limit)

    /**
     * Reconcile selection from rows at/after the lookback start, oldest
     * first. Capped so one pass cannot queue unboundedly; the caller only
     * advances its watermark past rows actually processed, so anything
     * beyond the cap is picked up by the next pass (oldest-first means
     * the cap can never skip older unprocessed rows).
     */
    fun selectReconcile(rowsOldestFirst: List<Row>, cap: Int): List<Row> =
        if (cap <= 0) emptyList() else rowsOldestFirst.take(cap)

    /**
     * Which of [rows] still need queueing: not server-confirmed and not
     * already waiting in the outbox. Duplicate clientIds inside one batch
     * (same provider row read twice) collapse to one.
     */
    fun toQueue(rows: List<Row>, confirmedIds: Set<String>, queuedIds: Set<String>): List<Row> {
        val seen = HashSet<String>()
        return rows.filter { row ->
            val id = clientId(row)
            seen.add(id) && id !in confirmedIds && id !in queuedIds
        }
    }
}

/** Contacts change detection. */
object ContactsLogic {

    data class Contact(
        val contactId: Long,
        val lookupKey: String,
        val name: String,
        val phones: List<String>,
        val emails: List<String>,
    ) {
        /** Canonical form: trimmed, blanks dropped, de-duplicated, sorted. */
        val canonicalPhones: List<String> get() = canonical(phones)
        val canonicalEmails: List<String> get() = canonical(emails)
        val hash: String
            get() = CaptureHash.of(
                name.trim(),
                canonicalPhones.joinToString(","),
                canonicalEmails.joinToString(","),
            )
        // 32 hex chars of hash: full 64 made clientIds exceed server limits.
        val clientId: String get() = "contact-$contactId-${hash.take(32)}"
    }

    fun canonical(values: List<String>): List<String> =
        values.map { it.trim() }.filter { it.isNotEmpty() }.distinct().sorted()

    fun removedClientId(contactId: Long, lastHash: String): String =
        "contact-$contactId-removed-${lastHash.take(32)}"

    data class Diff(
        /** New or changed contacts to upload (removed=false). */
        val changed: List<Contact>,
        /** Contact ids present in confirmed state but gone now. */
        val removedIds: List<Long>,
    )

    /**
     * Diff current contacts against the server-confirmed id->hash map.
     * Unchanged contacts upload nothing; disappeared ids produce removed
     * markers. A contact created and deleted before any confirmation
     * appears in neither side, so no marker is emitted for it (the server
     * never knew it).
     */
    fun diff(current: List<Contact>, confirmedHashes: Map<Long, String>): Diff {
        val changed = current.filter { confirmedHashes[it.contactId] != it.hash }
        val currentIds = current.mapTo(HashSet()) { it.contactId }
        val removed = confirmedHashes.keys.filter { it !in currentIds }.sorted()
        return Diff(changed, removed)
    }
}

/** Calendar instance change detection. */
object CalendarLogic {

    data class Instance(
        val eventId: Long,
        val calendarId: Long,
        val calendarName: String,
        val title: String,
        val description: String,
        val location: String,
        val beginMs: Long,
        val endMs: Long,
        val allDay: Boolean,
    ) {
        /**
         * Persisted-state key. Recurring events share an eventId, so the
         * instance begin time is part of the key.
         */
        val key: String get() = "$eventId:$beginMs"
        val hash: String
            get() = CaptureHash.of(
                eventId.toString(), calendarId.toString(), calendarName,
                title, description, location,
                beginMs.toString(), endMs.toString(), allDay.toString(),
            )
        val clientId: String get() = "calendar-$eventId-$beginMs-${hash.take(32)}"
    }

    fun removedClientId(key: String, lastHash: String): String =
        "calendar-${key.replace(':', '-')}-removed-${lastHash.take(32)}"

    /** Begin time encoded in a persisted [Instance.key], or null. */
    fun beginMsOfKey(key: String): Long? = key.substringAfter(':', "").toLongOrNull()

    data class Diff(
        val changed: List<Instance>,
        /** Keys deleted while still inside the capture window: emit removed markers. */
        val removedKeys: List<String>,
        /**
         * Keys that merely aged/fell out of the window (or whose key is
         * unreadable): drop from confirmed state silently, no marker —
         * the event was not deleted, it just left the window, and marking
         * it removed would falsify history.
         */
        val pruneKeys: List<String>,
    )

    fun diff(
        current: List<Instance>,
        confirmedHashes: Map<String, String>,
        windowStartMs: Long,
        windowEndMs: Long,
    ): Diff {
        val changed = current.filter { confirmedHashes[it.key] != it.hash }
        val currentKeys = current.mapTo(HashSet()) { it.key }
        val removed = ArrayList<String>()
        val prune = ArrayList<String>()
        for (key in confirmedHashes.keys) {
            if (key in currentKeys) continue
            val begin = beginMsOfKey(key)
            if (begin != null && begin in windowStartMs..windowEndMs) removed.add(key)
            else prune.add(key)
        }
        return Diff(changed, removed.sorted(), prune.sorted())
    }
}

/** Installed-apps snapshot hashing. */
object InstalledAppsLogic {

    data class AppEntry(
        val name: String,
        val packageName: String,
        val versionName: String,
        val versionCode: Long,
        val firstInstallMs: Long,
        val lastUpdateMs: Long,
        val system: Boolean,
    )

    /** Canonical order: by package name, so provider order never fakes a change. */
    fun canonical(apps: List<AppEntry>): List<AppEntry> =
        apps.sortedBy { it.packageName }

    fun hash(apps: List<AppEntry>): String = CaptureHash.of(
        canonical(apps).joinToString("\n") { app ->
            listOf(
                app.packageName, app.name, app.versionName,
                app.versionCode.toString(), app.firstInstallMs.toString(),
                app.lastUpdateMs.toString(), app.system.toString(),
            ).joinToString("\u001F")
        },
    )

    fun clientId(hash: String): String = "apps-${hash.take(32)}"

    /** Upload a snapshot only when the inventory actually changed. */
    fun shouldUpload(currentHash: String, confirmedHash: String?): Boolean =
        currentHash != confirmedHash
}

/**
 * Encoding for persisted capture state (Store): confirmed hashes and
 * pending-upload metadata. Kept pure so the confirmation bookkeeping is
 * testable without Android.
 *
 * Confirmed value: "<hash>\u001F<seq>\u001F<extra>" where seq is a
 * monotonically increasing queue sequence. The seq guards against a
 * stale confirmation regressing newer confirmed state when several
 * versions of one item were queued before any of them was accepted:
 * only a confirmation with seq >= the stored seq may replace it.
 * `extra` carries last-known display fields for removed markers
 * (contacts: name + lookupKey, themselves \u001F-joined by the caller).
 *
 * Pending meta value: "<kind>\u001F<stateKey>\u001F<hash>\u001F<seq>\u001F<extra>"
 * where hash is [REMOVED] for a removed marker.
 */
object CaptureStateLogic {

    const val REMOVED = "removed"
    private const val SEP = "\u001F"

    data class Confirmed(val hash: String, val seq: Long, val extra: String)

    fun encodeConfirmed(hash: String, seq: Long, extra: String = ""): String =
        listOf(hash, seq.toString(), extra).joinToString(SEP)

    fun decodeConfirmed(raw: String?): Confirmed? {
        if (raw.isNullOrEmpty()) return null
        val parts = raw.split(SEP, limit = 3)
        if (parts.size < 2) return null
        val seq = parts[1].toLongOrNull() ?: return null
        return Confirmed(parts[0], seq, parts.getOrElse(2) { "" })
    }

    data class Pending(
        val kind: String,
        val stateKey: String,
        val hash: String,
        val seq: Long,
        val extra: String,
    ) {
        val isRemoved: Boolean get() = hash == REMOVED
    }

    fun encodePending(p: Pending): String =
        listOf(p.kind, p.stateKey, p.hash, p.seq.toString(), p.extra).joinToString(SEP)

    fun decodePending(raw: String?): Pending? {
        if (raw.isNullOrEmpty()) return null
        val parts = raw.split(SEP, limit = 5)
        if (parts.size < 4) return null
        val seq = parts[3].toLongOrNull() ?: return null
        return Pending(parts[0], parts[1], parts[2], seq, parts.getOrElse(4) { "" })
    }

    /**
     * Apply server-accepted clientIds to confirmed state, dispatching by
     * each pending entry's kind ("sms" / "contacts" / "calendar" /
     * "apps"). Returns the new confirmed maps by kind and the pending map
     * with accepted entries removed. Pure: Store persists the results.
     * Accepted ids with no pending entry (other event kinds) are ignored.
     */
    fun applyConfirmations(
        confirmedByKind: Map<String, Map<String, String>>,
        pending: Map<String, String>,
        acceptedClientIds: Collection<String>,
    ): Pair<Map<String, Map<String, String>>, Map<String, String>> {
        val newConfirmed = confirmedByKind.mapValues { LinkedHashMap(it.value) }.toMutableMap()
        val newPending = LinkedHashMap(pending)
        for (clientId in acceptedClientIds) {
            val raw = newPending.remove(clientId) ?: continue
            val p = decodePending(raw) ?: continue
            val map = newConfirmed.getOrPut(p.kind) { LinkedHashMap() }
            val existing = decodeConfirmed(map[p.stateKey])
            if (existing != null && existing.seq > p.seq) continue // stale, newer state stands
            if (p.isRemoved) {
                map.remove(p.stateKey)
            } else {
                map[p.stateKey] = encodeConfirmed(p.hash, p.seq, p.extra)
            }
        }
        return newConfirmed to newPending
    }
}
