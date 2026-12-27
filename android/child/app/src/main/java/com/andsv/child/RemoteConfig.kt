package com.andsv.child

import org.json.JSONArray
import org.json.JSONObject

/**
 * Remote capture configuration delivered inside the existing /v1/rules
 * `captureSettings` object (shared contract with the server agents):
 *
 * {
 *   version: Int,
 *   notifications: {filteringEnabled=false, allApps=true, apps:[String],
 *                   captureSummaries=true, captureGeneric=true, dedupWindowMs=2000},
 *   reader: {apps:[String]},
 *   media: {capturePhotos, captureVoice, captureVideo=true, captureCalls,
 *           captureDocuments, limitMediaSize, maxMediaMb, mediaWifiOnly},
 *   location: {intervalSec=60},
 *   upload: {batchSize=100, retryBaseSec},
 *   watchdog: {alertAfterMin},
 *   features: {notifications, chatReader, media, location, usage, calls},
 *   sms: {captureSms=true, backfillLimit=5000, reconcileIntervalMin=60},
 *   contacts: {captureContacts=true, syncIntervalMin=360},
 *   calendar: {captureCalendar=true, syncIntervalMin=360, pastDays=30, futureDays=90},
 *   apps: {captureInstalledApps=true, syncIntervalMin=1440}
 * }
 *
 * The sms/contacts/calendar/apps sections default ON (capture-everything)
 * and their section toggles are authoritative: they are not gated by the
 * older `features` toggles.
 *
 * Legacy flat media fields at the top level of captureSettings
 * (capturePhotos, mediaWifiOnly, maxMediaMb, …) still apply for back-compat;
 * a nested `media` object wins over a flat field for the same setting.
 *
 * Safety rules (all enforced here, in one place):
 *  - unknown fields are ignored;
 *  - a field with the wrong type is rejected on its own, the rest still apply;
 *  - numeric fields are clamped into a sane range, never trusted raw;
 *  - a config whose version is older than the applied version is ignored
 *    whole; a malformed version rejects the whole config;
 *  - nothing here can delete captured data or block queue drain: the smallest
 *    upload batch is 1 and there is no delete/pause field at all.
 * Parse failure therefore always leaves the last-good config in force.
 */
data class RemoteConfig(
    val version: Int = 0,
    val notifications: Notifications = Notifications(),
    val readerApps: List<String> = ReaderLogic.DEFAULT_READER_APPS,
    val media: Media = Media(),
    val locationIntervalSec: Int = 60,
    val uploadBatchSize: Int = 100,
    val uploadRetryBaseSec: Int = 30,
    val watchdogAlertAfterMin: Int = 15,
    val features: Features = Features(),
    val sms: Sms = Sms(),
    val contacts: Contacts = Contacts(),
    val calendar: Calendar = Calendar(),
    val apps: Apps = Apps(),
) {
    data class Notifications(
        val filteringEnabled: Boolean = false,
        val allApps: Boolean = true,
        val apps: List<String> = emptyList(),
        val captureSummaries: Boolean = true,
        val captureGeneric: Boolean = true,
        val dedupWindowMs: Long = 2000L,
    )

    data class Media(
        val capturePhotos: Boolean = true,
        val captureVoice: Boolean = true,
        val captureVideo: Boolean = true,
        val captureCalls: Boolean = true,
        val captureDocuments: Boolean = true,
        val limitMediaSize: Boolean = true,
        val maxMediaMb: Int = 20,
        val mediaWifiOnly: Boolean = true,
    )

    data class Features(
        val notifications: Boolean = true,
        val chatReader: Boolean = true,
        val media: Boolean = true,
        val location: Boolean = true,
        val usage: Boolean = true,
        val calls: Boolean = true,
    )

    data class Sms(
        val captureSms: Boolean = true,
        val backfillLimit: Int = 5000,
        val reconcileIntervalMin: Int = 60,
    )

    data class Contacts(
        val captureContacts: Boolean = true,
        val syncIntervalMin: Int = 360,
    )

    data class Calendar(
        val captureCalendar: Boolean = true,
        val syncIntervalMin: Int = 360,
        val pastDays: Int = 30,
        val futureDays: Int = 90,
    )

    data class Apps(
        val captureInstalledApps: Boolean = true,
        val syncIntervalMin: Int = 1440,
    )

    fun toJson(): JSONObject = JSONObject()
        .put("version", version)
        .put(
            "notifications",
            JSONObject()
                .put("filteringEnabled", notifications.filteringEnabled)
                .put("allApps", notifications.allApps)
                .put("apps", JSONArray(notifications.apps))
                .put("captureSummaries", notifications.captureSummaries)
                .put("captureGeneric", notifications.captureGeneric)
                .put("dedupWindowMs", notifications.dedupWindowMs),
        )
        .put("reader", JSONObject().put("apps", JSONArray(readerApps)))
        .put(
            "media",
            JSONObject()
                .put("capturePhotos", media.capturePhotos)
                .put("captureVoice", media.captureVoice)
                .put("captureVideo", media.captureVideo)
                .put("captureCalls", media.captureCalls)
                .put("captureDocuments", media.captureDocuments)
                .put("limitMediaSize", media.limitMediaSize)
                .put("maxMediaMb", media.maxMediaMb)
                .put("mediaWifiOnly", media.mediaWifiOnly),
        )
        .put("location", JSONObject().put("intervalSec", locationIntervalSec))
        .put(
            "upload",
            JSONObject()
                .put("batchSize", uploadBatchSize)
                .put("retryBaseSec", uploadRetryBaseSec),
        )
        .put("watchdog", JSONObject().put("alertAfterMin", watchdogAlertAfterMin))
        .put(
            "features",
            JSONObject()
                .put("notifications", features.notifications)
                .put("chatReader", features.chatReader)
                .put("media", features.media)
                .put("location", features.location)
                .put("usage", features.usage)
                .put("calls", features.calls),
        )
        .put(
            "sms",
            JSONObject()
                .put("captureSms", sms.captureSms)
                .put("backfillLimit", sms.backfillLimit)
                .put("reconcileIntervalMin", sms.reconcileIntervalMin),
        )
        .put(
            "contacts",
            JSONObject()
                .put("captureContacts", contacts.captureContacts)
                .put("syncIntervalMin", contacts.syncIntervalMin),
        )
        .put(
            "calendar",
            JSONObject()
                .put("captureCalendar", calendar.captureCalendar)
                .put("syncIntervalMin", calendar.syncIntervalMin)
                .put("pastDays", calendar.pastDays)
                .put("futureDays", calendar.futureDays),
        )
        .put(
            "apps",
            JSONObject()
                .put("captureInstalledApps", apps.captureInstalledApps)
                .put("syncIntervalMin", apps.syncIntervalMin),
        )

    sealed class ApplyOutcome {
        data class Applied(val config: RemoteConfig) : ApplyOutcome()
        /** Older than the applied version: ignored whole, last-good kept. */
        object StaleVersion : ApplyOutcome()
        /** Unusable as a whole (e.g. malformed version): last-good kept. */
        object Rejected : ApplyOutcome()
    }

    companion object {
        // Clamp ranges. The floors matter most: batchSize can never be 0
        // (queue drain can never be blocked by config), intervals can never
        // be so small they melt the battery, caps can never exceed the
        // server's hard media ceiling.
        const val MIN_DEDUP_WINDOW_MS = 0L
        const val MAX_DEDUP_WINDOW_MS = 60_000L
        const val MIN_LOCATION_INTERVAL_SEC = 10
        const val MAX_LOCATION_INTERVAL_SEC = 3600
        const val MIN_BATCH_SIZE = 1
        const val MAX_BATCH_SIZE = 500
        const val MIN_RETRY_BASE_SEC = 5
        const val MAX_RETRY_BASE_SEC = 3600
        const val MIN_WATCHDOG_ALERT_MIN = 1
        const val MAX_WATCHDOG_ALERT_MIN = 1440
        const val MIN_MAX_MEDIA_MB = 1
        const val MAX_MAX_MEDIA_MB = 100
        // SMS / contacts / calendar / installed-apps sections (contract).
        const val MIN_SMS_BACKFILL_LIMIT = 0
        const val MAX_SMS_BACKFILL_LIMIT = 50_000
        const val MIN_SMS_RECONCILE_MIN = 5
        const val MAX_SMS_RECONCILE_MIN = 1440
        const val MIN_CONTACTS_SYNC_MIN = 15
        const val MAX_CONTACTS_SYNC_MIN = 10_080
        const val MIN_CALENDAR_SYNC_MIN = 15
        const val MAX_CALENDAR_SYNC_MIN = 10_080
        const val MIN_CALENDAR_PAST_DAYS = 0
        const val MAX_CALENDAR_PAST_DAYS = 365
        const val MIN_CALENDAR_FUTURE_DAYS = 0
        const val MAX_CALENDAR_FUTURE_DAYS = 730
        const val MIN_APPS_SYNC_MIN = 60
        const val MAX_APPS_SYNC_MIN = 10_080
        private const val MAX_APPS = 200
        private val PACKAGE_PATTERN = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")


        /**
         * Merge [json] (a captureSettings object) onto [current].
         * Missing fields keep their current values, so a legacy payload with
         * only flat media fields updates just those. A payload with no
         * `version` is treated as legacy and keeps the applied version.
         */
        fun apply(current: RemoteConfig, json: JSONObject): ApplyOutcome {
            val version = if (json.has("version") && !json.isNull("version")) {
                val raw = json.get("version")
                val parsed = when (raw) {
                    is Int -> raw
                    is Long -> if (raw in 0..Int.MAX_VALUE.toLong()) raw.toInt() else return ApplyOutcome.Rejected
                    else -> return ApplyOutcome.Rejected
                }
                if (parsed < 0) return ApplyOutcome.Rejected
                if (parsed < current.version) return ApplyOutcome.StaleVersion
                parsed
            } else {
                current.version
            }

            var result = current.copy(version = version)

            // Legacy flat media fields first, then the nested media object
            // overrides them field by field.
            result = result.copy(media = parseMedia(json, result.media))
            json.optJSONObject("media")?.let { nested ->
                result = result.copy(media = parseMedia(nested, result.media))
            }

            json.optJSONObject("notifications")?.let { n ->
                val cur = result.notifications
                result = result.copy(
                    notifications = cur.copy(
                        filteringEnabled = boolField(n, "filteringEnabled", cur.filteringEnabled),
                        allApps = boolField(n, "allApps", cur.allApps),
                        apps = appsField(n, "apps", cur.apps),
                        captureSummaries = boolField(n, "captureSummaries", cur.captureSummaries),
                        captureGeneric = boolField(n, "captureGeneric", cur.captureGeneric),
                        dedupWindowMs = longField(
                            n, "dedupWindowMs", cur.dedupWindowMs,
                        ).coerceIn(MIN_DEDUP_WINDOW_MS, MAX_DEDUP_WINDOW_MS),
                    ),
                )
            }

            json.optJSONObject("reader")?.let { r ->
                result = result.copy(readerApps = appsField(r, "apps", result.readerApps))
            }

            json.optJSONObject("location")?.let { l ->
                result = result.copy(
                    locationIntervalSec = intField(l, "intervalSec", result.locationIntervalSec)
                        .coerceIn(MIN_LOCATION_INTERVAL_SEC, MAX_LOCATION_INTERVAL_SEC),
                )
            }

            json.optJSONObject("upload")?.let { u ->
                result = result.copy(
                    uploadBatchSize = intField(u, "batchSize", result.uploadBatchSize)
                        .coerceIn(MIN_BATCH_SIZE, MAX_BATCH_SIZE),
                    uploadRetryBaseSec = intField(u, "retryBaseSec", result.uploadRetryBaseSec)
                        .coerceIn(MIN_RETRY_BASE_SEC, MAX_RETRY_BASE_SEC),
                )
            }

            json.optJSONObject("watchdog")?.let { w ->
                result = result.copy(
                    watchdogAlertAfterMin = intField(w, "alertAfterMin", result.watchdogAlertAfterMin)
                        .coerceIn(MIN_WATCHDOG_ALERT_MIN, MAX_WATCHDOG_ALERT_MIN),
                )
            }

            json.optJSONObject("features")?.let { f ->
                val cur = result.features
                result = result.copy(
                    features = cur.copy(
                        notifications = boolField(f, "notifications", cur.notifications),
                        chatReader = boolField(f, "chatReader", cur.chatReader),
                        media = boolField(f, "media", cur.media),
                        location = boolField(f, "location", cur.location),
                        usage = boolField(f, "usage", cur.usage),
                        calls = boolField(f, "calls", cur.calls),
                    ),
                )
            }

            json.optJSONObject("sms")?.let { s ->
                val cur = result.sms
                result = result.copy(
                    sms = cur.copy(
                        captureSms = boolField(s, "captureSms", cur.captureSms),
                        backfillLimit = intField(s, "backfillLimit", cur.backfillLimit)
                            .coerceIn(MIN_SMS_BACKFILL_LIMIT, MAX_SMS_BACKFILL_LIMIT),
                        reconcileIntervalMin = intField(
                            s, "reconcileIntervalMin", cur.reconcileIntervalMin,
                        ).coerceIn(MIN_SMS_RECONCILE_MIN, MAX_SMS_RECONCILE_MIN),
                    ),
                )
            }

            json.optJSONObject("contacts")?.let { c ->
                val cur = result.contacts
                result = result.copy(
                    contacts = cur.copy(
                        captureContacts = boolField(c, "captureContacts", cur.captureContacts),
                        syncIntervalMin = intField(c, "syncIntervalMin", cur.syncIntervalMin)
                            .coerceIn(MIN_CONTACTS_SYNC_MIN, MAX_CONTACTS_SYNC_MIN),
                    ),
                )
            }

            json.optJSONObject("calendar")?.let { c ->
                val cur = result.calendar
                result = result.copy(
                    calendar = cur.copy(
                        captureCalendar = boolField(c, "captureCalendar", cur.captureCalendar),
                        syncIntervalMin = intField(c, "syncIntervalMin", cur.syncIntervalMin)
                            .coerceIn(MIN_CALENDAR_SYNC_MIN, MAX_CALENDAR_SYNC_MIN),
                        pastDays = intField(c, "pastDays", cur.pastDays)
                            .coerceIn(MIN_CALENDAR_PAST_DAYS, MAX_CALENDAR_PAST_DAYS),
                        futureDays = intField(c, "futureDays", cur.futureDays)
                            .coerceIn(MIN_CALENDAR_FUTURE_DAYS, MAX_CALENDAR_FUTURE_DAYS),
                    ),
                )
            }

            json.optJSONObject("apps")?.let { a ->
                val cur = result.apps
                result = result.copy(
                    apps = cur.copy(
                        captureInstalledApps = boolField(
                            a, "captureInstalledApps", cur.captureInstalledApps,
                        ),
                        syncIntervalMin = intField(a, "syncIntervalMin", cur.syncIntervalMin)
                            .coerceIn(MIN_APPS_SYNC_MIN, MAX_APPS_SYNC_MIN),
                    ),
                )
            }

            return ApplyOutcome.Applied(result)
        }

        /** Re-read a persisted config. Null on any problem (caller keeps defaults/last-good). */
        fun fromPersisted(raw: String?): RemoteConfig? {
            if (raw.isNullOrBlank()) return null
            return try {
                val json = JSONObject(raw)
                // Persisted configs are our own toJson() output, so they are
                // merged onto defaults rather than onto a live config. The
                // version gate is bypassed by starting from version 0.
                when (val outcome = apply(RemoteConfig(), json)) {
                    is ApplyOutcome.Applied -> outcome.config
                    else -> null
                }
            } catch (_: Exception) {
                null
            }
        }

        private fun parseMedia(json: JSONObject, cur: Media): Media = cur.copy(
            capturePhotos = boolField(json, "capturePhotos", cur.capturePhotos),
            captureVoice = boolField(json, "captureVoice", cur.captureVoice),
            captureVideo = boolField(json, "captureVideo", cur.captureVideo),
            captureCalls = boolField(json, "captureCalls", cur.captureCalls),
            captureDocuments = boolField(json, "captureDocuments", cur.captureDocuments),
            limitMediaSize = boolField(json, "limitMediaSize", cur.limitMediaSize),
            maxMediaMb = intField(json, "maxMediaMb", cur.maxMediaMb)
                .coerceIn(MIN_MAX_MEDIA_MB, MAX_MAX_MEDIA_MB),
            mediaWifiOnly = boolField(json, "mediaWifiOnly", cur.mediaWifiOnly),
        )

        /** Strict boolean: a non-boolean value is rejected, keeping [fallback]. */
        private fun boolField(json: JSONObject, key: String, fallback: Boolean): Boolean {
            if (!json.has(key) || json.isNull(key)) return fallback
            return json.get(key) as? Boolean ?: fallback
        }

        /** Strict integer: strings/floats-with-fraction are rejected, keeping [fallback]. */
        private fun intField(json: JSONObject, key: String, fallback: Int): Int {
            if (!json.has(key) || json.isNull(key)) return fallback
            return when (val raw = json.get(key)) {
                is Int -> raw
                is Long -> raw.coerceIn(Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong()).toInt()
                is Double -> if (raw.isFinite() && raw % 1.0 == 0.0) {
                    raw.coerceIn(Int.MIN_VALUE.toDouble(), Int.MAX_VALUE.toDouble()).toInt()
                } else {
                    fallback
                }
                else -> fallback
            }
        }

        private fun longField(json: JSONObject, key: String, fallback: Long): Long {
            if (!json.has(key) || json.isNull(key)) return fallback
            return when (val raw = json.get(key)) {
                is Int -> raw.toLong()
                is Long -> raw
                is Double -> if (raw.isFinite() && raw % 1.0 == 0.0) raw.toLong() else fallback
                else -> fallback
            }
        }

        /**
         * Package-name list: non-array keeps [fallback]; an array replaces it
         * (even when empty — an explicit empty reader list means "read
         * nothing"). Invalid entries are dropped, duplicates removed, size
         * capped.
         */
        private fun appsField(json: JSONObject, key: String, fallback: List<String>): List<String> {
            if (!json.has(key) || json.isNull(key)) return fallback
            val arr = json.get(key) as? JSONArray ?: return fallback
            val out = LinkedHashSet<String>()
            for (i in 0 until arr.length()) {
                val entry = arr.opt(i) as? String ?: continue
                val pkg = entry.trim()
                if (PACKAGE_PATTERN.matches(pkg)) out.add(pkg)
                if (out.size >= MAX_APPS) break
            }
            return out.toList()
        }
    }
}
