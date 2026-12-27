package com.andsv.child

import android.content.Context

/**
 * Local settings for the monitored device: where the API lives, the device token issued at
 * pairing, and the recorded consent timestamp.
 *
 * The device token is this device's own credential; the monitored person has consented, so plain
 * SharedPreferences is acceptable for now. Moving to EncryptedSharedPreferences is a hardening
 * follow-up tracked in docs/milestones.md.
 */
/**
 * One server the phone sends captured data to, derived ONLY from the owner-signed
 * server list (see ServerList). The main destination drives commands/rules/live
 * status; mirrors receive copies. Each destination has its own queue and token,
 * so one server failing or being removed never touches another's copy.
 */
data class Destination(
    val id: String,
    val name: String,
    val baseUrl: String,
    val deviceToken: String? = null,
    val deviceId: String? = null,
    val role: String = ServerList.ROLE_MIRROR,
    val lastEnrollAttemptAt: Long = 0L,
    val enrollFailures: Int = 0,
    val nextEnrollAttemptAt: Long = 0L,
) {
    val isPaired: Boolean get() = !deviceToken.isNullOrEmpty()
    val isMain: Boolean get() = role == ServerList.ROLE_MAIN

    /** Pre-pipeline name for the main destination, kept for existing call sites. */
    val primary: Boolean get() = isMain
}

class Store(
    context: Context,
    // Injectable only so unit tests can sign test lists with a test key;
    // production always verifies against the pinned owner key.
    private val serverListPublicKeyBase64: String = ServerList.OWNER_PUBLIC_KEY_BASE64,
) {
    private val appContext = context.applicationContext
    private val prefs = context.getSharedPreferences("andsv", Context.MODE_PRIVATE)

    /**
     * Legacy main-server address. It FOLLOWS the signed list's main destination;
     * manual edits are ignored — only the owner can change where data goes.
     */
    var baseUrl: String
        get() = mainDestination().baseUrl
        set(value) {
            // Owner-signed pipeline: the phone cannot be pointed at another server.
        }

    /** Legacy main-server token; follows the signed main destination. */
    var deviceToken: String?
        get() = mainDestination().deviceToken
        set(value) {
            updateDestinationToken(mainDestination().id, value)
        }

    // --- Owner-signed server pipeline -------------------------------------------
    // destinations() is derived from the cached signed list (bundled v1 until a
    // newer verified list is fetched). Per-destination credentials/backoff live in
    // the destinations prefs; cloudflare maps to the legacy primary queue/token
    // and aws to the legacy mirror queue/token, so existing backlogs and pairing
    // survive the transform. Other ids get their own queue/token.

    private data class Credential(
        val deviceToken: String? = null,
        val deviceId: String? = null,
        val lastEnrollAttemptAt: Long = 0L,
        val enrollFailures: Int = 0,
        val nextEnrollAttemptAt: Long = 0L,
    )

    private data class PipelineState(
        val list: ServerList.Parsed,
        val rawJson: String,
        val destinations: List<Destination>,
    )

    enum class ApplyResult { APPLIED, UNCHANGED, REJECTED }

    /** The current verified server list (cached, or bundled v1 as the floor). */
    fun serverList(): ServerList.Parsed = synchronized(destinationLock) { ensurePipelineLocked().list }

    /** Every signed destination, main first. Never includes unsigned/manual servers. */
    fun destinations(): List<Destination> = synchronized(destinationLock) {
        ensurePipelineLocked().destinations.sortedByDescending { it.isMain }
    }

    fun mainDestination(): Destination = destinations().first { it.isMain }

    /** Signed mirrors only (read-only; there is no manual add/remove any more). */
    fun mirrorDestinations(): List<Destination> = destinations().filter { !it.isMain }

    /** True when any signed destination is paired (capture may queue even if main is re-enrolling). */
    val hasAnyPairedDestination: Boolean
        get() = destinations().any { it.isPaired }

    /** True when [destination] is still in the signed list with the same URL/token. */
    fun isCurrentDestination(destination: Destination): Boolean =
        destinations().any {
            it.id == destination.id && it.baseUrl == destination.baseUrl &&
                it.deviceToken == destination.deviceToken
        }

    /**
     * Verify and apply a fetched signed list. Tampered, non-HTTPS, structurally
     * invalid, older, or same-version-different lists are rejected and the cached
     * list keeps governing. On a newer list: removed destinations stop sending,
     * their queue is deleted and their token dropped; added destinations start
     * unpaired with a fresh queue (auto-enrollment fills the token); surviving
     * destinations keep token and queue even across role/URL changes.
     */
    fun applyServerList(raw: String): ApplyResult = synchronized(destinationLock) {
        val candidate = ServerList.parseAndVerify(raw, serverListPublicKeyBase64)
            ?: return@synchronized ApplyResult.REJECTED
        val current = ensurePipelineLocked()
        if (!ServerList.accepts(candidate, current.list)) return@synchronized ApplyResult.REJECTED
        if (candidate.version == current.list.version) return@synchronized ApplyResult.UNCHANGED

        val oldById = current.list.servers.associateBy { it.id }
        val newIds = candidate.servers.map { it.id }.toSet()
        for (removed in current.list.servers.filter { it.id !in newIds }) {
            Outbox.deleteFor(appContext, Destination(removed.id, removed.name, removed.url, role = removed.role))
        }
        val existing = current.destinations.associateBy { it.id }
        val credentials = candidate.servers.associate { entry ->
            val old = oldById[entry.id]
            val dest = existing[entry.id]
            val credential = when {
                old == null || dest == null -> Credential() // added: starts unpaired
                old.url != entry.url -> Credential(
                    // URL moved: keep the token (the backend may have moved with
                    // it; if it is rejected, the flusher clears it and auto-enroll
                    // re-pairs) but reset backoff so enrollment retries promptly.
                    deviceToken = dest.deviceToken,
                    deviceId = dest.deviceId,
                )
                else -> Credential(
                    deviceToken = dest.deviceToken,
                    deviceId = dest.deviceId,
                    lastEnrollAttemptAt = dest.lastEnrollAttemptAt,
                    enrollFailures = dest.enrollFailures,
                    nextEnrollAttemptAt = dest.nextEnrollAttemptAt,
                )
            }
            entry.id to credential
        }
        writeStateLocked(candidate, raw, credentials)
        // Added destinations' queues start now, so capture copies queue for them
        // even before enrollment completes.
        for (entry in candidate.servers.filter { it.id !in oldById }) {
            Outbox.getFor(appContext, Destination(entry.id, entry.name, entry.url, role = entry.role)).count()
        }
        ApplyResult.APPLIED
    }

    /** Record a successful pairing/enrollment. False when the destination left the signed list. */
    fun updateDestinationCredentials(id: String, deviceId: String?, deviceToken: String?): Boolean =
        updateCredential(id) { Credential(deviceToken = deviceToken, deviceId = deviceId) }

    fun updateDestinationToken(id: String, deviceToken: String?): Boolean =
        updateCredential(id) {
            it.copy(deviceToken = deviceToken, deviceId = if (deviceToken == null) null else it.deviceId)
        }

    /** Drop a rejected token so auto-enrollment re-pairs; the queue is kept. */
    fun clearDestinationToken(id: String): Boolean = updateDestinationToken(id, null)

    /**
     * Record a failed enrollment attempt with exponential backoff
     * (1, 2, 4, … capped at 60 minutes). Returns the next-attempt time.
     * The destination's queue is never touched.
     */
    fun recordEnrollFailure(id: String, now: Long = System.currentTimeMillis()): Long {
        var next = now
        updateCredential(id) { credential ->
            val failures = credential.enrollFailures + 1
            val delayMs = minOf(60L * 60 * 1000, (60L * 1000) shl minOf(failures - 1, 6))
            next = now + delayMs
            credential.copy(
                lastEnrollAttemptAt = now,
                enrollFailures = failures,
                nextEnrollAttemptAt = next,
            )
        }
        return next
    }

    private fun updateCredential(id: String, transform: (Credential) -> Credential): Boolean =
        synchronized(destinationLock) {
            val state = ensurePipelineLocked()
            if (state.list.servers.none { it.id == id }) return@synchronized false
            val credentials = state.destinations.associate { dest ->
                dest.id to Credential(
                    deviceToken = dest.deviceToken,
                    deviceId = dest.deviceId,
                    lastEnrollAttemptAt = dest.lastEnrollAttemptAt,
                    enrollFailures = dest.enrollFailures,
                    nextEnrollAttemptAt = dest.nextEnrollAttemptAt,
                )
            }.toMutableMap()
            credentials[id] = transform(credentials[id] ?: Credential())
            writeStateLocked(state.list, state.rawJson, credentials)
            true
        }

    /** When the signed list was last fetched (epoch ms), for fetch throttling. */
    var lastServerListFetchAt: Long
        get() = prefs.getLong(KEY_LAST_SERVER_LIST_FETCH, 0L)
        set(value) { prefs.edit().putLong(KEY_LAST_SERVER_LIST_FETCH, value).apply() }

    private fun ensurePipelineLocked(): PipelineState {
        val bundled = ServerList.bundled() ?: fallbackBundled()
        val cachedRaw = prefs.getString(KEY_SERVER_LIST, null)
        val cached = cachedRaw?.let { parseAndVerifyCached(it) }
        val firstMigration = cachedRaw == null
        // Bundled v1 is the floor: a cached list older than it, or a different
        // list at the same version, never governs.
        val current = if (cached != null && ServerList.accepts(cached, bundled)) cached else bundled
        val currentRaw = if (current === cached && cachedRaw != null) cachedRaw else ServerList.BUNDLED_JSON

        val recordsRaw = prefs.getString(KEY_DESTINATIONS, null)
        val records = parseCredentialRecords(recordsRaw)
        if (firstMigration) {
            // Pre-pipeline manual/dashboard destinations are unsigned: they stop
            // receiving data, their queues are deleted and tokens dropped. The
            // legacy primary/aws queues are never deleted here.
            val signedIds = current.servers.map { it.id }.toSet()
            for (extraId in records.keys.filter { it !in signedIds }) {
                if (extraId != PRIMARY_DESTINATION_ID &&
                    extraId != CLOUDFLARE_DESTINATION_ID &&
                    extraId != AWS_DESTINATION_ID
                ) {
                    Outbox.deleteFor(appContext, Destination(extraId, "", ""))
                }
            }
        }

        val credentials = current.servers.associate { entry ->
            entry.id to (records[entry.id] ?: seedCredential(entry, firstMigration, records) ?: Credential())
        }
        val destinations = current.servers.map { entry ->
            val credential = credentials[entry.id] ?: Credential()
            Destination(
                id = entry.id,
                name = entry.name,
                baseUrl = entry.url,
                deviceToken = credential.deviceToken,
                deviceId = credential.deviceId,
                role = entry.role,
                lastEnrollAttemptAt = credential.lastEnrollAttemptAt,
                enrollFailures = credential.enrollFailures,
                nextEnrollAttemptAt = credential.nextEnrollAttemptAt,
            )
        }

        val main = current.main
        val aws = current.servers.firstOrNull { it.id == AWS_DESTINATION_ID }
        val legacyInSync =
            prefs.getString(KEY_BASE_URL, null) == main.url &&
                prefs.getString(KEY_TOKEN, null) == credentials[main.id]?.deviceToken &&
                prefs.getInt(KEY_SERVER_LIST_VERSION, -1) == current.version &&
                (if (aws == null) {
                    prefs.getString(KEY_MIRROR_TOKEN, null) == null
                } else {
                    prefs.getString(KEY_MIRROR_BASE_URL, null) == aws.url &&
                        prefs.getString(KEY_MIRROR_TOKEN, null) == credentials[aws.id]?.deviceToken &&
                        prefs.getString(KEY_MIRROR_DEVICE_ID, null) == credentials[aws.id]?.deviceId
                })
        if (firstMigration || cached == null || recordsRaw == null ||
            records.keys != current.servers.map { it.id }.toSet() || !legacyInSync
        ) {
            writeStateLocked(current, currentRaw, credentials)
        }
        return PipelineState(current, currentRaw, destinations)
    }

    /**
     * First-migration seeding: cloudflare inherits the legacy primary token and
     * aws the legacy mirror token. Later, a missing record can only be recovered
     * from a legacy slot whose URL matches the destination (so a removed
     * destination re-added later never inherits another server's token).
     */
    private fun seedCredential(
        entry: ServerList.Entry,
        firstMigration: Boolean,
        records: Map<String, Credential>,
    ): Credential? {
        if (firstMigration) {
            when (entry.id) {
                CLOUDFLARE_DESTINATION_ID ->
                    return Credential(deviceToken = prefs.getString(KEY_TOKEN, null))
                AWS_DESTINATION_ID -> return Credential(
                    deviceToken = prefs.getString(KEY_MIRROR_TOKEN, null),
                    deviceId = prefs.getString(KEY_MIRROR_DEVICE_ID, null),
                )
            }
        }
        val usedTokens = records.values.mapNotNull { it.deviceToken }.toSet()
        val mainToken = prefs.getString(KEY_TOKEN, null)
        if (entry.url == prefs.getString(KEY_BASE_URL, null) &&
            !mainToken.isNullOrEmpty() && mainToken !in usedTokens
        ) {
            return Credential(deviceToken = mainToken)
        }
        val mirrorToken = prefs.getString(KEY_MIRROR_TOKEN, null)
        if (entry.url == prefs.getString(KEY_MIRROR_BASE_URL, null) &&
            !mirrorToken.isNullOrEmpty() && mirrorToken !in usedTokens
        ) {
            return Credential(
                deviceToken = mirrorToken,
                deviceId = prefs.getString(KEY_MIRROR_DEVICE_ID, null),
            )
        }
        return null
    }

    private fun parseCredentialRecords(raw: String?): Map<String, Credential> {
        if (raw == null) return emptyMap()
        return try {
            val arr = org.json.JSONArray(raw)
            val records = LinkedHashMap<String, Credential>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id")
                if (id.isBlank()) continue
                if (id in records) continue
                records[id] = Credential(
                    deviceToken = optNullableString(o, "deviceToken"),
                    deviceId = optNullableString(o, "deviceId"),
                    lastEnrollAttemptAt = o.optLong(
                        "lastEnrollAttemptAt",
                        o.optLong("lastPairAttemptAt", 0L),
                    ),
                    enrollFailures = o.optInt("enrollFailures", 0),
                    nextEnrollAttemptAt = o.optLong("nextEnrollAttemptAt", 0L),
                )
            }
            records
        } catch (_: Exception) {
            emptyMap()
        }
    }

    private fun optNullableString(obj: org.json.JSONObject, key: String): String? =
        if (!obj.has(key) || obj.isNull(key)) null else obj.optString(key).ifBlank { null }

    /**
     * Persist list + credentials + legacy main/aws fields in one synchronous
     * commit, so a crash cannot leave a new list governing with old tokens
     * (or a removed destination's token still stored).
     */
    private fun writeStateLocked(
        list: ServerList.Parsed,
        rawJson: String,
        credentials: Map<String, Credential>,
    ) {
        val arr = org.json.JSONArray()
        for (entry in list.servers) {
            val credential = credentials[entry.id] ?: Credential()
            arr.put(
                org.json.JSONObject()
                    .put("id", entry.id).put("name", entry.name).put("baseUrl", entry.url)
                    .put("role", entry.role)
                    .put("deviceToken", credential.deviceToken ?: org.json.JSONObject.NULL)
                    .put("deviceId", credential.deviceId ?: org.json.JSONObject.NULL)
                    .put("lastEnrollAttemptAt", credential.lastEnrollAttemptAt)
                    .put("enrollFailures", credential.enrollFailures)
                    .put("nextEnrollAttemptAt", credential.nextEnrollAttemptAt),
            )
        }
        val main = list.main
        val aws = list.servers.firstOrNull { it.id == AWS_DESTINATION_ID }
        val editor = prefs.edit()
            .putString(KEY_SERVER_LIST, rawJson)
            .putInt(KEY_SERVER_LIST_VERSION, list.version)
            .putString(KEY_DESTINATIONS, arr.toString())
            .putString(KEY_BASE_URL, main.url)
        val mainToken = credentials[main.id]?.deviceToken
        if (mainToken == null) editor.remove(KEY_TOKEN) else editor.putString(KEY_TOKEN, mainToken)
        if (aws == null) {
            editor.remove(KEY_MIRROR_BASE_URL).remove(KEY_MIRROR_TOKEN).remove(KEY_MIRROR_DEVICE_ID)
        } else {
            editor.putString(KEY_MIRROR_BASE_URL, aws.url)
            val awsCredential = credentials[aws.id] ?: Credential()
            if (awsCredential.deviceToken == null) {
                editor.remove(KEY_MIRROR_TOKEN)
            } else {
                editor.putString(KEY_MIRROR_TOKEN, awsCredential.deviceToken)
            }
            if (awsCredential.deviceId == null) {
                editor.remove(KEY_MIRROR_DEVICE_ID)
            } else {
                editor.putString(KEY_MIRROR_DEVICE_ID, awsCredential.deviceId)
            }
        }
        editor.commit()
    }

    /** Verify the cached list once per process per raw value (destinations() is called per event). */
    private fun parseAndVerifyCached(raw: String): ServerList.Parsed? {
        if (verifiedCacheRaw == raw && verifiedCacheKey == serverListPublicKeyBase64) {
            return verifiedCacheParsed
        }
        val parsed = ServerList.parseAndVerify(raw, serverListPublicKeyBase64)
        verifiedCacheRaw = raw
        verifiedCacheKey = serverListPublicKeyBase64
        verifiedCacheParsed = parsed
        return parsed
    }

    /** Only if the bundled signed list somehow fails verification; keeps the app crash-free. */
    private fun fallbackBundled(): ServerList.Parsed = ServerList.Parsed(
        version = 1,
        servers = listOf(
            ServerList.Entry(CLOUDFLARE_DESTINATION_ID, "Cloudflare (main)", DEFAULT_BASE_URL, ServerList.ROLE_MAIN),
            ServerList.Entry(AWS_DESTINATION_ID, "AWS (mirror)", DEFAULT_MIRROR_BASE_URL, ServerList.ROLE_MIRROR),
        ),
        signature = "",
    )

    // Legacy single-mirror accessors, delegating to the signed aws destination.
    // The URL is owner-signed and cannot be edited on the phone.
    var mirrorBaseUrl: String
        get() = destinations().firstOrNull { it.id == AWS_DESTINATION_ID }?.baseUrl ?: DEFAULT_MIRROR_BASE_URL
        set(value) {
            // Owner-signed pipeline: ignored.
        }

    var mirrorDeviceToken: String?
        get() = destinations().firstOrNull { it.id == AWS_DESTINATION_ID }?.deviceToken
        set(value) {
            if (destinations().any { it.id == AWS_DESTINATION_ID }) {
                updateDestinationToken(AWS_DESTINATION_ID, value)
            }
        }

    var mirrorDeviceId: String?
        get() = destinations().firstOrNull { it.id == AWS_DESTINATION_ID }?.deviceId
        set(value) {
            if (destinations().any { it.id == AWS_DESTINATION_ID }) {
                updateCredential(AWS_DESTINATION_ID) { it.copy(deviceId = value) }
            }
        }

    val isMirrorPaired: Boolean
        get() = destinations().firstOrNull { it.id == AWS_DESTINATION_ID }?.isPaired == true

    var consentAcceptedAt: String?
        get() = prefs.getString(KEY_CONSENT, null)
        set(value) {
            prefs.edit().putString(KEY_CONSENT, value).apply()
        }

    // Only calls newer than this have been reported (epoch millis). Defaults to a week back so the
    // first report picks up recent history.
    var lastCallMillis: Long
        get() = prefs.getLong(KEY_LAST_CALL, System.currentTimeMillis() - 7L * 24 * 60 * 60 * 1000)
        set(value) {
            prefs.edit().putLong(KEY_LAST_CALL, value).apply()
        }

    // Newest call time seen, updated immediately for recording labelling. Separate from the
    // confirmed marker below, which must not move until the server accepts the call event.
    var lastCallAtMillis: Long
        get() = prefs.getLong(KEY_LAST_CALL_AT, 0L)
        set(value) { prefs.edit().putLong(KEY_LAST_CALL_AT, value).apply() }

    // Call-log no-loss tracking. A call is "pending" from queueing until the server names its
    // clientId as accepted; only then is it "confirmed" and the marker may move past it. If the
    // outbox is lost before confirmation, the reporter re-queues pending calls instead of the
    // marker having already skipped them forever.
    fun pendingCallIds(): Set<String> = synchronized(CALL_LOCK) {
        prefs.getString(KEY_PENDING_CALLS, "")?.split("\n")?.filter { it.isNotBlank() }?.toSet() ?: emptySet()
    }

    fun confirmedCallIds(): Set<String> = synchronized(CALL_LOCK) {
        prefs.getString(KEY_CONFIRMED_CALLS, "")?.split("\n")?.filter { it.isNotBlank() }?.toSet() ?: emptySet()
    }

    fun addPendingCalls(ids: Collection<String>, maxCallMillis: Long) {
        if (ids.isEmpty()) return
        synchronized(CALL_LOCK) {
            val pending = (pendingCallIds() + ids).toList()
            val oldMax = prefs.getLong(KEY_PENDING_CALL_MAX, 0L)
            prefs.edit()
                .putString(KEY_PENDING_CALLS, pending.joinToString("\n"))
                .putLong(KEY_PENDING_CALL_MAX, maxOf(oldMax, maxCallMillis))
                .apply()
        }
    }

    /** Server accepted these clientIds: confirm call-log ids and advance the marker when clear. */
    fun confirmCallUploads(acceptedClientIds: Collection<String>) {
        val callIds = acceptedClientIds.filter { it.startsWith("calllog:") }
        if (callIds.isEmpty()) return
        synchronized(CALL_LOCK) {
            val confirmed = (confirmedCallIds() + callIds).toList().takeLast(2000)
            val pending = pendingCallIds() - callIds.toSet()
            val editor = prefs.edit()
                .putString(KEY_CONFIRMED_CALLS, confirmed.joinToString("\n"))
                .putString(KEY_PENDING_CALLS, pending.joinToString("\n"))
            if (pending.isEmpty()) {
                val pendingMax = prefs.getLong(KEY_PENDING_CALL_MAX, 0L)
                if (pendingMax > lastCallMillis) editor.putLong(KEY_LAST_CALL, pendingMax)
                editor.putLong(KEY_PENDING_CALL_MAX, 0L)
            }
            editor.apply()
        }
    }

    // The most recent call's number and contact name, so a recording captured right after can be
    // labelled with who the call was with (matched by time).
    var lastCallNumber: String?
        get() = prefs.getString(KEY_LAST_CALL_NUMBER, null)
        set(value) { prefs.edit().putString(KEY_LAST_CALL_NUMBER, value).apply() }
    var lastCallName: String?
        get() = prefs.getString(KEY_LAST_CALL_NAME, null)
        set(value) { prefs.edit().putString(KEY_LAST_CALL_NAME, value).apply() }

    // App packages the parent has chosen to block on this device.
    var blockedApps: Set<String>
        // Safety allowlist: essential system apps can never be blocked, whatever the
        // dashboard sends — blocking the dialer/launcher/Settings could lock the user out.
        get() = (prefs.getStringSet(KEY_BLOCKED, emptySet()) ?: emptySet()) - NEVER_BLOCK
        set(value) {
            prefs.edit().putStringSet(KEY_BLOCKED, value - NEVER_BLOCK).apply()
        }

    // The most recent uncaught-crash stack trace, captured by AndsvApp and surfaced on next launch
    // so it can be screenshotted for diagnosis (no logcat access on the phone).
    var lastCrash: String?
        get() = prefs.getString(KEY_CRASH, null)
        set(value) {
            prefs.edit().putString(KEY_CRASH, value).apply()
        }

    // Whether the launcher icon is currently hidden from the app drawer.
    var iconHidden: Boolean
        get() = prefs.getBoolean(KEY_ICON_HIDDEN, false)
        set(value) {
            prefs.edit().putBoolean(KEY_ICON_HIDDEN, value).apply()
        }

    // Whether the stored crash has already been auto-shown once (so it isn't shown every launch).
    var crashSeen: Boolean
        get() = prefs.getBoolean(KEY_CRASH_SEEN, false)
        set(value) {
            prefs.edit().putBoolean(KEY_CRASH_SEEN, value).apply()
        }

    /** Paired to the signed main destination (see hasAnyPairedDestination for capture gating). */
    val isPaired: Boolean
        get() = !deviceToken.isNullOrEmpty()

    // Rolling diagnostic log (newest last), for the on-phone error screen and the dashboard.
    var diagLog: List<String>
        get() = prefs.getString(KEY_DIAG, "")?.split("\n")?.filter { it.isNotBlank() } ?: emptyList()
        set(value) {
            prefs.edit().putString(KEY_DIAG, value.joinToString("\n")).apply()
        }

    // Only upload captured media (photos, voice notes, recordings) over wifi, to protect the
    // phone's mobile-data plan. Defaults on; the big files wait for wifi, small text keeps flowing.
    var mediaWifiOnly: Boolean
        get() = prefs.getBoolean(KEY_MEDIA_WIFI_ONLY, true)
        set(value) {
            prefs.edit().putBoolean(KEY_MEDIA_WIFI_ONLY, value).apply()
        }

    // Epoch seconds of the newest media file the harvester has seen, so each scan only picks up
    // files added since last time.
    var lastMediaScanSec: Long
        get() = prefs.getLong(KEY_MEDIA_SCAN, 0L)
        set(value) {
            prefs.edit().putLong(KEY_MEDIA_SCAN, value).apply()
        }

    // Keys of files already uploaded (bounded), so an overlapping scan never re-reads/re-sends them.
    var uploadedMediaKeys: Set<String>
        get() = prefs.getStringSet(KEY_MEDIA_KEYS, emptySet()) ?: emptySet()
        set(value) {
            // Keep the most recent ~500 to bound the preference size.
            val trimmed = if (value.size > 500) value.toList().takeLast(500).toSet() else value
            prefs.edit().putStringSet(KEY_MEDIA_KEYS, trimmed).apply()
        }

    // Which media types the parent wants captured, and the size cap (mirrors the dashboard toggles).
    var capturePhotos: Boolean
        get() = prefs.getBoolean(KEY_CAP_PHOTOS, true)
        set(value) { prefs.edit().putBoolean(KEY_CAP_PHOTOS, value).apply() }
    var captureVoice: Boolean
        get() = prefs.getBoolean(KEY_CAP_VOICE, true)
        set(value) { prefs.edit().putBoolean(KEY_CAP_VOICE, value).apply() }
    var captureVideo: Boolean
        get() = prefs.getBoolean(KEY_CAP_VIDEO, true)
        set(value) { prefs.edit().putBoolean(KEY_CAP_VIDEO, value).apply() }
    var captureCalls: Boolean
        get() = prefs.getBoolean(KEY_CAP_CALLS, true)
        set(value) { prefs.edit().putBoolean(KEY_CAP_CALLS, value).apply() }
    var captureDocuments: Boolean
        get() = prefs.getBoolean(KEY_CAP_DOCS, true)
        set(value) { prefs.edit().putBoolean(KEY_CAP_DOCS, value).apply() }
    var limitMediaSize: Boolean
        get() = prefs.getBoolean(KEY_CAP_LIMIT_SIZE, true)
        set(value) { prefs.edit().putBoolean(KEY_CAP_LIMIT_SIZE, value).apply() }
    var maxMediaMb: Int
        get() = prefs.getInt(KEY_CAP_MAX_MB, 20)
        set(value) { prefs.edit().putInt(KEY_CAP_MAX_MB, value.coerceIn(1, 100)).apply() }

    /**
     * The applied remote config (see RemoteConfig). Before any config has
     * been pushed, it is seeded from the legacy flat capture-settings
     * fields so a phone upgrading from an older build keeps the parent's
     * existing media choices.
     */
    fun remoteConfig(): RemoteConfig {
        RemoteConfig.fromPersisted(prefs.getString(KEY_REMOTE_CONFIG, null))?.let { return it }
        return RemoteConfig(
            media = RemoteConfig.Media(
                capturePhotos = capturePhotos,
                captureVoice = captureVoice,
                captureVideo = captureVideo,
                captureCalls = captureCalls,
                captureDocuments = captureDocuments,
                limitMediaSize = limitMediaSize,
                maxMediaMb = maxMediaMb,
                mediaWifiOnly = mediaWifiOnly,
            ),
        )
    }

    /** Applied config version, reported in the status payload as configVersion. */
    val configVersion: Int get() = remoteConfig().version

    /**
     * Adopt capture settings pushed from the parent (via /v1/rules).
     * Handles both the extended remote-config object and legacy flat media
     * fields. A stale/malformed config is ignored whole and the last-good
     * config keeps governing. Returns true when a config was applied.
     * Config can never delete captured data or block queue drain (see
     * RemoteConfig clamps).
     */
    fun applyCaptureSettings(json: org.json.JSONObject): Boolean {
        val outcome = RemoteConfig.apply(remoteConfig(), json)
        if (outcome !is RemoteConfig.ApplyOutcome.Applied) return false
        val config = outcome.config
        prefs.edit().putString(KEY_REMOTE_CONFIG, config.toJson().toString()).apply()
        // Keep the legacy flat fields in sync for any reader that still
        // consults them directly.
        capturePhotos = config.media.capturePhotos
        captureVoice = config.media.captureVoice
        captureVideo = config.media.captureVideo
        captureCalls = config.media.captureCalls
        captureDocuments = config.media.captureDocuments
        limitMediaSize = config.media.limitMediaSize
        maxMediaMb = config.media.maxMediaMb
        mediaWifiOnly = config.media.mediaWifiOnly
        return true
    }

    // Last known location, for the status payload (status_now / heartbeat).
    var lastLocationJson: String?
        get() = prefs.getString(KEY_LAST_LOCATION, null)
        set(value) { prefs.edit().putString(KEY_LAST_LOCATION, value).apply() }

    // Accessibility / notification-listener watchdog episodes (see WatchdogLogic).
    var accessibilityEpisode: WatchdogLogic.Episode
        get() = WatchdogLogic.Episode(
            prefs.getLong(KEY_A11Y_NOT_RUNNING_SINCE, 0L),
            prefs.getBoolean(KEY_A11Y_ALERT_SENT, false),
        )
        set(value) {
            prefs.edit()
                .putLong(KEY_A11Y_NOT_RUNNING_SINCE, value.notRunningSinceMs)
                .putBoolean(KEY_A11Y_ALERT_SENT, value.alertSent)
                .apply()
        }
    var notificationEpisode: WatchdogLogic.Episode
        get() = WatchdogLogic.Episode(
            prefs.getLong(KEY_NOTIF_NOT_RUNNING_SINCE, 0L),
            prefs.getBoolean(KEY_NOTIF_ALERT_SENT, false),
        )
        set(value) {
            prefs.edit()
                .putLong(KEY_NOTIF_NOT_RUNNING_SINCE, value.notRunningSinceMs)
                .putBoolean(KEY_NOTIF_ALERT_SENT, value.alertSent)
                .apply()
        }

    // OTA self-update prompt state: a dismissed version never prompts
    // again; a snoozed prompt waits until the snooze expires.
    var otaDismissedVersionCode: Int
        get() = prefs.getInt(KEY_OTA_DISMISSED, 0)
        set(value) { prefs.edit().putInt(KEY_OTA_DISMISSED, value).apply() }
    var otaSnoozedUntilMs: Long
        get() = prefs.getLong(KEY_OTA_SNOOZED_UNTIL, 0L)
        set(value) { prefs.edit().putLong(KEY_OTA_SNOOZED_UNTIL, value).apply() }

    // Whether the guided permission flow has been shown on first open.
    var setupFlowSeen: Boolean
        get() = prefs.getBoolean(KEY_SETUP_FLOW_SEEN, false)
        set(value) { prefs.edit().putBoolean(KEY_SETUP_FLOW_SEEN, value).apply() }

    // --- SMS / contacts / calendar / installed-apps capture state -------
    // Kept in its own preferences file: the confirmed SMS id set alone can
    // hold tens of thousands of entries after a backfill, and the main
    // prefs file is read on hot paths. State advances only on server
    // confirmation (see CaptureStateLogic / confirmCaptureUploads), never
    // at queue time, so a lost queue copy is re-queued by the next
    // reconcile instead of being skipped forever.
    private val capturePrefs =
        context.getSharedPreferences("andsv_capture", Context.MODE_PRIVATE)

    /** True once the first-enable SMS history backfill has run. */
    var smsBackfillDone: Boolean
        get() = capturePrefs.getBoolean(KEY_SMS_BACKFILL_DONE, false)
        set(value) { capturePrefs.edit().putBoolean(KEY_SMS_BACKFILL_DONE, value).apply() }

    /** Newest SMS dateMs processed by a reconcile; 0 before the first. */
    var smsWatermarkMs: Long
        get() = capturePrefs.getLong(KEY_SMS_WATERMARK, 0L)
        set(value) { capturePrefs.edit().putLong(KEY_SMS_WATERMARK, value).apply() }

    /** When a capture section last synced successfully (epoch ms, 0 = never). */
    fun lastCaptureSyncMs(section: String): Long =
        capturePrefs.getLong(KEY_CAPTURE_SYNC_PREFIX + section, 0L)

    fun setLastCaptureSyncMs(section: String, atMs: Long) {
        capturePrefs.edit().putLong(KEY_CAPTURE_SYNC_PREFIX + section, atMs).apply()
    }

    /** Monotonic queue sequence for confirmation ordering (see CaptureStateLogic). */
    fun nextCaptureSeq(): Long = synchronized(CAPTURE_LOCK) {
        val next = capturePrefs.getLong(KEY_CAPTURE_SEQ, 0L) + 1
        capturePrefs.edit().putLong(KEY_CAPTURE_SEQ, next).apply()
        next
    }

    /**
     * Server-confirmed state for a capture kind ("sms" / "contacts" /
     * "calendar" / "apps"): stateKey -> encoded CaptureStateLogic.Confirmed.
     * For SMS the stateKey is the clientId itself (the confirmed id set).
     */
    fun confirmedCaptureState(kind: String): Map<String, String> = synchronized(CAPTURE_LOCK) {
        decodeStringMap(capturePrefs.getString(KEY_CAPTURE_CONFIRMED_PREFIX + kind, null))
    }

    /** Pending (queued, not yet server-confirmed) capture uploads: clientId -> encoded Pending. */
    fun pendingCaptureState(): Map<String, String> = synchronized(CAPTURE_LOCK) {
        decodeStringMap(capturePrefs.getString(KEY_CAPTURE_PENDING, null))
    }

    /** Record freshly queued capture events as pending confirmation. */
    fun addPendingCapture(entries: Map<String, String>) {
        if (entries.isEmpty()) return
        synchronized(CAPTURE_LOCK) {
            val pending = LinkedHashMap(
                decodeStringMap(capturePrefs.getString(KEY_CAPTURE_PENDING, null)),
            )
            pending.putAll(entries)
            capturePrefs.edit()
                .putString(KEY_CAPTURE_PENDING, encodeStringMap(pending)).apply()
        }
    }

    /**
     * Drop confirmed entries without a removed marker (calendar instances
     * that aged out of the capture window). Nothing is deleted from the
     * server or the outbox; this only forgets local change-detection
     * state for items outside the window.
     */
    fun pruneConfirmedCaptureState(kind: String, stateKeys: Collection<String>) {
        if (stateKeys.isEmpty()) return
        synchronized(CAPTURE_LOCK) {
            val map = LinkedHashMap(
                decodeStringMap(capturePrefs.getString(KEY_CAPTURE_CONFIRMED_PREFIX + kind, null)),
            )
            var changed = false
            for (key in stateKeys) if (map.remove(key) != null) changed = true
            if (changed) {
                capturePrefs.edit()
                    .putString(KEY_CAPTURE_CONFIRMED_PREFIX + kind, encodeStringMap(map))
                    .apply()
            }
        }
    }

    /**
     * The main server accepted these clientIds: advance confirmed capture
     * state for any of them that were pending SMS/contacts/calendar/apps
     * uploads. Called only for the primary destination (like
     * confirmCallUploads): the confirmed state guards re-reading the
     * phone providers for the main record, so mirror acceptance must not
     * move it. Confirmed SMS ids are bounded to the most recent
     * [MAX_CONFIRMED_SMS_IDS]; ids older than that fall outside the
     * reconcile lookback anyway, and the server still dedups by clientId
     * if one is ever re-queued.
     */
    fun confirmCaptureUploads(acceptedClientIds: Collection<String>) {
        if (acceptedClientIds.none {
                it.startsWith("sms-") || it.startsWith("contact-") ||
                    it.startsWith("calendar-") || it.startsWith("apps-")
            }
        ) {
            return
        }
        synchronized(CAPTURE_LOCK) {
            val kinds = listOf("sms", "contacts", "calendar", "apps")
            val confirmedByKind = kinds.associateWith { kind ->
                decodeStringMap(capturePrefs.getString(KEY_CAPTURE_CONFIRMED_PREFIX + kind, null))
            }
            val pending = decodeStringMap(capturePrefs.getString(KEY_CAPTURE_PENDING, null))
            val (newConfirmed, newPending) = CaptureStateLogic.applyConfirmations(
                confirmedByKind, pending, acceptedClientIds,
            )
            val editor = capturePrefs.edit()
                .putString(KEY_CAPTURE_PENDING, encodeStringMap(newPending))
            for (kind in kinds) {
                var map = newConfirmed[kind] ?: emptyMap()
                if (kind == "sms" && map.size > MAX_CONFIRMED_SMS_IDS) {
                    map = map.entries.toList().takeLast(MAX_CONFIRMED_SMS_IDS)
                        .associate { it.key to it.value }
                }
                editor.putString(KEY_CAPTURE_CONFIRMED_PREFIX + kind, encodeStringMap(map))
            }
            editor.apply()
        }
    }

    private fun encodeStringMap(map: Map<String, String>): String {
        val obj = org.json.JSONObject()
        for ((k, v) in map) obj.put(k, v)
        return obj.toString()
    }

    private fun decodeStringMap(raw: String?): Map<String, String> {
        if (raw.isNullOrBlank()) return emptyMap()
        return try {
            val obj = org.json.JSONObject(raw)
            val out = LinkedHashMap<String, String>()
            val keys = obj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val v = obj.optString(k)
                if (v.isNotEmpty()) out[k] = v
            }
            out
        } catch (_: Exception) {
            emptyMap()
        }
    }

    companion object {
        private const val KEY_BASE_URL = "baseUrl"
        private const val KEY_TOKEN = "deviceToken"
        private const val KEY_MIRROR_BASE_URL = "mirrorBaseUrl"
        private const val KEY_MIRROR_TOKEN = "mirrorDeviceToken"
        private const val KEY_MIRROR_DEVICE_ID = "mirrorDeviceId"
        private const val KEY_DESTINATIONS = "mirrorDestinations"
        private const val KEY_SERVER_LIST = "signedServerList"
        private const val KEY_SERVER_LIST_VERSION = "signedServerListVersion"
        private const val KEY_LAST_SERVER_LIST_FETCH = "lastServerListFetchAt"
        const val PRIMARY_DESTINATION_ID = "primary"
        const val CLOUDFLARE_DESTINATION_ID = "cloudflare"
        const val AWS_DESTINATION_ID = "aws"

        /** Serializes pipeline reads/transitions and capture enqueue (see EventSink). */
        internal val destinationLock = Any()

        @Volatile private var verifiedCacheRaw: String? = null
        @Volatile private var verifiedCacheKey: String? = null
        @Volatile private var verifiedCacheParsed: ServerList.Parsed? = null

        /** HTTPS-only destination URL, trailing slash stripped; null when invalid. */
        fun normalizeHttpsUrl(raw: String): String? {
            val url = raw.trim().trimEnd('/')
            if (!url.startsWith("https://") || url.any { it.isWhitespace() }) return null
            return try {
                val parsed = java.net.URL(url)
                if (parsed.protocol != "https" || parsed.host.isNullOrBlank() || parsed.userInfo != null) null else url
            } catch (_: Exception) {
                null
            }
        }
        private const val KEY_CONSENT = "consentAcceptedAt"
        private const val KEY_LAST_CALL = "lastCallMillis"
        private const val KEY_LAST_CALL_NUMBER = "lastCallNumber"
        private const val KEY_LAST_CALL_NAME = "lastCallName"
        private const val KEY_LAST_CALL_AT = "lastCallAtMillis"
        private const val KEY_PENDING_CALLS = "pendingCallIds"
        private const val KEY_PENDING_CALL_MAX = "pendingCallMaxMillis"
        private const val KEY_CONFIRMED_CALLS = "confirmedCallIds"
        private val CALL_LOCK = Any()
        private const val KEY_BLOCKED = "blockedApps"
        private val NEVER_BLOCK = setOf(
            "com.android.systemui",
            "com.android.settings",
            "com.android.dialer",
            "com.google.android.dialer",
            "com.samsung.android.dialer",
            "com.android.launcher",
            "com.android.launcher3",
            "com.google.android.apps.nexuslauncher",
            "com.sec.android.app.launcher",
            "com.android.emergency",
            "com.android.phone",
            "com.android.server.telecom",
        )
        private const val KEY_CRASH = "lastCrash"
        private const val KEY_ICON_HIDDEN = "iconHidden"
        private const val KEY_CRASH_SEEN = "crashSeen"
        private const val KEY_DIAG = "diagLog"
        private const val KEY_MEDIA_WIFI_ONLY = "mediaWifiOnly"
        private const val KEY_MEDIA_SCAN = "lastMediaScanSec"
        private const val KEY_MEDIA_KEYS = "uploadedMediaKeys"
        private const val KEY_CAP_PHOTOS = "capturePhotos"
        private const val KEY_CAP_VOICE = "captureVoice"
        private const val KEY_CAP_VIDEO = "captureVideo"
        private const val KEY_CAP_CALLS = "captureCalls"
        private const val KEY_CAP_DOCS = "captureDocuments"
        private const val KEY_CAP_LIMIT_SIZE = "limitMediaSize"
        private const val KEY_CAP_MAX_MB = "maxMediaMb"
        private const val KEY_REMOTE_CONFIG = "remoteConfig"
        private const val KEY_LAST_LOCATION = "lastLocation"
        private const val KEY_A11Y_NOT_RUNNING_SINCE = "a11yNotRunningSince"
        private const val KEY_A11Y_ALERT_SENT = "a11yAlertSent"
        private const val KEY_NOTIF_NOT_RUNNING_SINCE = "notifNotRunningSince"
        private const val KEY_NOTIF_ALERT_SENT = "notifAlertSent"
        private const val KEY_OTA_DISMISSED = "otaDismissedVersionCode"
        private const val KEY_OTA_SNOOZED_UNTIL = "otaSnoozedUntilMs"
        private const val KEY_SETUP_FLOW_SEEN = "setupFlowSeen"
        private const val KEY_SMS_BACKFILL_DONE = "smsBackfillDone"
        private const val KEY_SMS_WATERMARK = "smsWatermarkMs"
        private const val KEY_CAPTURE_SYNC_PREFIX = "captureSyncMs."
        private const val KEY_CAPTURE_SEQ = "captureSeq"
        private const val KEY_CAPTURE_CONFIRMED_PREFIX = "captureConfirmed."
        private const val KEY_CAPTURE_PENDING = "capturePending"
        private val CAPTURE_LOCK = Any()
        private const val MAX_CONFIRMED_SMS_IDS = 60_000

        // The deployed API. Overridable on the pairing screen during testing.
        const val DEFAULT_BASE_URL = "https://andsv-api.homegoing.workers.dev"
        const val DEFAULT_MIRROR_BASE_URL = "https://d1yiq28wlvp26a.cloudfront.net"
    }
}
