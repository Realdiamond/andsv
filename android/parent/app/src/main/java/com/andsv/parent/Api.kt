package com.andsv.parent

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

data class DeviceSummary(
    val id: String,
    val name: String?,
    val pairedAt: String?,
    val consentAcceptedAt: String?,
    val lastSeenAt: String?,
)

data class LocationEvent(
    val lat: Double,
    val lon: Double,
    val accuracyM: Double?,
    val capturedAt: String,
    /** Place name the phone recorded (e.g. "Oda Road, Akure"), if it knew one. */
    val place: String?,
)

data class MessageItem(
    val id: String,
    val app: String,
    val conversation: String?,
    val sender: String?,
    val text: String,
    val source: String?,
    val direction: String?,
    val capturedAt: String,
    val receivedAt: String?,
    /** Event kind from the server: "message" for chats and alerts, other kinds
     *  (location, status, usage) only arrive through the sync stream. */
    val kind: String = "message",
)

data class CallItem(
    val number: String?,
    val direction: String,
    val durationSec: Long,
    val capturedAt: String,
)

/** One device with the settings the web dashboard shows for it. */
data class DeviceDetail(
    val id: String,
    val name: String?,
    val platform: String?,
    val pairedAt: String?,
    val consentAcceptedAt: String?,
    val lastSeenAt: String?,
    val blockedApps: List<String>,
    val captureSettings: Map<String, String>,
)

data class WatchTerm(
    val id: String,
    val term: String,
    val createdAt: String?,
)

/** One watchlist match, with where it came from — the results page shows the
 * text, the app and conversation it was found in, whether it was a chat, an
 * alert or a call, and when it happened, like the web dashboard does. */
data class WatchMatch(
    val id: String,
    val capturedAt: String,
    val kind: String,
    val term: String,
    val source: String?,
    val text: String?,
    val number: String?,
    val name: String?,
    val app: String?,
    /** "in" or "out" for messages and calls, like the web bubbles show. */
    val direction: String? = null,
)

data class WatchGroup(
    val key: String,
    val title: String,
    val app: String,
    val count: Int,
    val firstText: String?,
    val firstCapturedAt: String?,
    /** Every match in this group, newest first — the results page lists them. */
    val matches: List<WatchMatch> = emptyList(),
)

data class WatchMatches(
    val totalMatches: Int,
    val groups: List<WatchGroup>,
)

data class GeofenceZone(
    val id: String,
    val name: String,
    val lat: Double,
    val lon: Double,
    val radiusM: Double,
    val createdAt: String?,
)

/** One page of events, newest first, with the cursor for the next (older) page. */
data class EventPage(
    val events: List<MessageItem>,
    val nextBefore: String?,
    val nextBeforeId: String?,
)

/** One page of the arrival-ordered sync stream (see Api.syncPage). */
data class SyncPage(
    val events: List<MessageItem>,
    val nextAfter: String?,
    val nextAfterId: String?,
)

/** A server from the owner-signed list, plus the two built-in defaults. */
data class ServerInfo(
    val id: String,
    val name: String,
    val url: String,
)

class Api(private val baseUrl: String, private val token: String? = null) {

    suspend fun authenticate(email: String, password: String, signup: Boolean): AuthResult =
        withContext(Dispatchers.IO) {
            val path = if (signup) "/v1/accounts" else "/v1/sessions"
            val body = JSONObject().put("email", email).put("password", password)
            val (code, text) = request("POST", path, body.toString())
            if (code in 200..299) {
                AuthResult.Success(JSONObject(text).getString("token"))
            } else {
                AuthResult.Failure(errorCode(code, text))
            }
        }

    suspend fun listDevices(): List<DeviceSummary> = withContext(Dispatchers.IO) {
        val (code, text) = request("GET", "/v1/devices", null)
        if (code !in 200..299) return@withContext emptyList()
        val arr = JSONObject(text).getJSONArray("devices")
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            DeviceSummary(
                o.getString("id"),
                o.optStringOrNull("name"),
                o.optStringOrNull("pairedAt"),
                o.optStringOrNull("consentAcceptedAt"),
                o.optStringOrNull("lastSeenAt"),
            )
        }
    }

    /**
     * The owner-signed server list. Falls back to the two known servers when the list
     * cannot be read, so the parent can always pick Cloudflare (main) or AWS (mirror).
     */
    suspend fun serverList(): List<ServerInfo> = withContext(Dispatchers.IO) {
        val (code, text) = request("GET", "/v1/server-list", null)
        if (code in 200..299) {
            try {
                val servers = JSONObject(text).optJSONArray("servers") ?: JSONArray()
                val parsed = (0 until servers.length()).mapNotNull { i ->
                    val o = servers.getJSONObject(i)
                    val id = o.optString("id", "")
                    val url = o.optString("url", "")
                    if (id.isEmpty() || url.isEmpty()) null
                    else ServerInfo(id, o.optString("name", id), url)
                }
                if (parsed.isNotEmpty()) return@withContext parsed
            } catch (e: Exception) {
                // Fall through to the built-in defaults.
            }
        }
        defaultServers()
    }

    /**
     * One page of message events, newest first, using the server's keyset paging on
     * (captured_at, id): the next page is everything strictly older than the cursor, so
     * "load older" walks the whole history without ever skipping or repeating a row.
     * Pass [source] = "chat" for on-screen chats or "notification" for alerts.
     *
     * Throws on any failed request. It must never return an empty page with a null
     * cursor for a failure — the sync treats that as "the end of the list" and would
     * save the copy as done, so every later Load all would stop at once.
     */
    @Throws(java.io.IOException::class)
    suspend fun eventsPage(
        deviceId: String,
        source: String? = null,
        limit: Int = 500,
        before: String? = null,
        beforeId: String? = null,
        apps: List<String> = emptyList(),
    ): EventPage = withContext(Dispatchers.IO) {
        val params = StringBuilder("kind=message&limit=$limit")
        if (source != null) params.append("&source=").append(URLEncoder.encode(source, "UTF-8"))
        // App filter goes to the server: the page is that app's messages only,
        // not every app's messages filtered down on the phone.
        if (apps.isNotEmpty()) {
            params.append("&app=").append(URLEncoder.encode(apps.joinToString(","), "UTF-8"))
        }
        if (before != null) params.append("&before=").append(URLEncoder.encode(before, "UTF-8"))
        if (beforeId != null) params.append("&beforeId=").append(URLEncoder.encode(beforeId, "UTF-8"))
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/events?$params"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) throw java.io.IOException("server_error_$code")
        val root = JSONObject(text)
        val arr = root.getJSONArray("events")
        val events = (0 until arr.length()).mapNotNull { i ->
            eventFromJson(arr.getJSONObject(i))
        }
        EventPage(
            events,
            root.optStringOrNull("nextBefore"),
            root.optStringOrNull("nextBeforeId"),
        )
    }

    /**
     * One page of the sync stream: every event the server received after the
     * (after, afterId) cursor, oldest arrival first. This is how Refresh
     * newest catches up — it loads only what arrived since the last refresh,
     * however many thousands that is, and the server says plainly when there
     * is no more (nextAfter null). With checkpoint = true the server returns
     * no events, only the cursor of the newest arrival, so a first refresh
     * can mark "caught up to here" without downloading the whole history.
     * Throws on a non-2xx response, so a failure can never look like the end.
     */
    suspend fun syncPage(
        deviceId: String,
        after: String? = null,
        afterId: String? = null,
        checkpoint: Boolean = false,
        limit: Int = 500,
        kind: String? = null,
        source: String? = null,
        apps: List<String> = emptyList(),
    ): SyncPage = withContext(Dispatchers.IO) {
        val params = StringBuilder("limit=$limit")
        if (checkpoint) params.append("&checkpoint=1")
        // Tab/filter scoping: the server sends only this tab's events, so a
        // batch is a full page of alerts (or chats, or one app's chats)
        // instead of a page of everything with a few alerts inside.
        if (kind != null) params.append("&kind=").append(URLEncoder.encode(kind, "UTF-8"))
        if (source != null) params.append("&source=").append(URLEncoder.encode(source, "UTF-8"))
        if (apps.isNotEmpty()) {
            params.append("&app=").append(URLEncoder.encode(apps.joinToString(","), "UTF-8"))
        }
        if (after != null) params.append("&after=").append(URLEncoder.encode(after, "UTF-8"))
        if (afterId != null) params.append("&afterId=").append(URLEncoder.encode(afterId, "UTF-8"))
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/sync?$params"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) throw java.io.IOException("server_error_$code")
        val root = JSONObject(text)
        val arr = root.getJSONArray("events")
        val events = (0 until arr.length()).mapNotNull { i ->
            eventFromJson(arr.getJSONObject(i))
        }
        SyncPage(
            events,
            root.optStringOrNull("nextAfter"),
            root.optStringOrNull("nextAfterId"),
        )
    }

    /** One page of events of any kind, newest first. Empty on any failure. */
    suspend fun eventsPageOfKind(
        deviceId: String,
        kind: String,
        limit: Int = 500,
        before: String? = null,
        beforeId: String? = null,
    ): EventPage = withContext(Dispatchers.IO) {
        val params = StringBuilder("kind=").append(URLEncoder.encode(kind, "UTF-8"))
            .append("&limit=$limit")
        if (before != null) params.append("&before=").append(URLEncoder.encode(before, "UTF-8"))
        if (beforeId != null) params.append("&beforeId=").append(URLEncoder.encode(beforeId, "UTF-8"))
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/events?$params"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) return@withContext EventPage(emptyList(), null, null)
        val root = JSONObject(text)
        val arr = root.getJSONArray("events")
        val events = (0 until arr.length()).mapNotNull { i ->
            eventFromJson(arr.getJSONObject(i))
        }
        EventPage(
            events,
            root.optStringOrNull("nextBefore"),
            root.optStringOrNull("nextBeforeId"),
        )
    }

    /**
     * Raw event payloads of one kind, newest first, paged — the Media and App
     * usage screens walk the whole history this way, so they load everything
     * from the server instead of stopping after the first 500 rows. Returns
     * (items, nextBefore, nextBeforeId); an empty page with a null cursor is
     * the end of the list, and a failed request is an empty page with a null
     * cursor too — callers must not mistake a failure for the end when they
     * still have rows to show, so they keep the last good cursor and say the
     * load failed instead.
     */
    suspend fun eventsRawPaged(
        deviceId: String,
        kind: String,
        limit: Int = 500,
        before: String? = null,
        beforeId: String? = null,
    ): Triple<List<JSONObject>, String?, String?> = withContext(Dispatchers.IO) {
        val params = StringBuilder("kind=").append(URLEncoder.encode(kind, "UTF-8"))
            .append("&limit=$limit")
        if (before != null) params.append("&before=").append(URLEncoder.encode(before, "UTF-8"))
        if (beforeId != null) params.append("&beforeId=").append(URLEncoder.encode(beforeId, "UTF-8"))
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/events?$params"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) return@withContext Triple(emptyList(), null, null)
        try {
            val root = JSONObject(text)
            val arr = root.getJSONArray("events")
            val items = (0 until arr.length()).mapNotNull { i ->
                try {
                    val o = arr.getJSONObject(i)
                    val p = o.optJSONObject("payload") ?: JSONObject()
                    p.put("capturedAt", o.optString("capturedAt", ""))
                    p.put("eventId", o.optString("id", ""))
                    p
                } catch (e: Exception) {
                    null
                }
            }
            Triple(items, root.optStringOrNull("nextBefore"), root.optStringOrNull("nextBeforeId"))
        } catch (e: Exception) {
            Triple(emptyList(), null, null)
        }
    }

    suspend fun locationEvents(deviceId: String, limit: Int = 100): List<LocationEvent> =
        withContext(Dispatchers.IO) {
            val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/events?kind=location&limit=" + limit
            val (code, text) = request("GET", path, null)
            if (code !in 200..299) return@withContext emptyList()
            val arr = JSONObject(text).getJSONArray("events")
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.getJSONObject(i)
                val p = o.optJSONObject("payload") ?: return@mapNotNull null
                LocationEvent(
                    p.getDouble("lat"),
                    p.getDouble("lon"),
                    if (p.has("accuracyM")) p.getDouble("accuracyM") else null,
                    o.getString("capturedAt"),
                    p.optStringOrNull("place"),
                )
            }
        }

    suspend fun messages(deviceId: String, limit: Int = 100): List<MessageItem> =
        try {
            eventsPage(deviceId, source = "chat", limit = limit).events
        } catch (e: Exception) {
            emptyList()
        }

    suspend fun calls(deviceId: String, limit: Int = 100): List<CallItem> =
        withContext(Dispatchers.IO) {
            val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/events?kind=call&limit=" + limit
            val (code, text) = request("GET", path, null)
            if (code !in 200..299) return@withContext emptyList()
            val arr = JSONObject(text).getJSONArray("events")
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.getJSONObject(i)
                val p = o.optJSONObject("payload") ?: return@mapNotNull null
                CallItem(
                    p.optStringOrNull("number"),
                    p.optString("direction"),
                    p.optLong("durationSec"),
                    o.getString("capturedAt"),
                )
            }
        }

    /** One device, with the settings the web dashboard shows for it. Null when the
     * server cannot be reached or does not know this device. */
    suspend fun deviceDetail(deviceId: String): DeviceDetail? = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8")
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) return@withContext null
        try {
            val d = JSONObject(text).getJSONObject("device")
            val settings = d.optJSONObject("captureSettings")
            val capture = mutableMapOf<String, String>()
            settings?.keys()?.forEach { key -> capture[key] = settings.opt(key)?.toString() ?: "" }
            DeviceDetail(
                id = d.optString("id", deviceId),
                name = d.optStringOrNull("name"),
                platform = d.optStringOrNull("platform"),
                pairedAt = d.optStringOrNull("pairedAt"),
                consentAcceptedAt = d.optStringOrNull("consentAcceptedAt"),
                lastSeenAt = d.optStringOrNull("lastSeenAt"),
                blockedApps = d.optJSONArray("blockedApps")?.let { arr ->
                    (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotEmpty() } }
                } ?: emptyList(),
                captureSettings = capture,
            )
        } catch (e: Exception) {
            null
        }
    }

    /** Queue a remote lock / unlock for the device. False when the server refused it. */
    suspend fun sendCommand(deviceId: String, type: String): Boolean = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/commands"
        val body = JSONObject().put("type", type).toString()
        val (code, _) = request("POST", path, body)
        code in 200..299
    }

    /**
     * Save blocked apps and/or capture settings for a device (PUT /v1/devices/:id/rules).
     * The server merges capture settings over the stored ones, so a setting the
     * parent does not touch keeps its current value instead of resetting.
     * False when the server refused it.
     */
    suspend fun updateRules(
        deviceId: String,
        blockedApps: List<String>? = null,
        captureSettings: Map<String, Any>? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/rules"
        val body = JSONObject()
        if (blockedApps != null) body.put("blockedApps", JSONArray(blockedApps))
        if (captureSettings != null) {
            val settings = JSONObject()
            for ((k, v) in captureSettings) settings.put(k, v)
            body.put("captureSettings", settings)
        }
        val (code, _) = request("PUT", path, body.toString())
        code in 200..299
    }

    /** Download one media file's bytes (GET /v1/devices/:id/media/:mediaId). Null
     * when the server refused it or the file is gone — the caller shows a note
     * instead of crashing. */
    suspend fun mediaBytes(deviceId: String, mediaId: String): ByteArray? =
        withContext(Dispatchers.IO) {
            val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") +
                "/media/" + URLEncoder.encode(mediaId, "UTF-8")
            getBytes(path)
        }

    private fun getBytes(path: String): ByteArray? {
        val connection = URL(baseUrl + path).openConnection() as HttpURLConnection
        connection.requestMethod = "GET"
        connection.connectTimeout = 15_000
        connection.readTimeout = 60_000
        if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
        return try {
            val code = connection.responseCode
            if (code !in 200..299) null
            else connection.inputStream.use { it.readBytes() }
        } catch (e: Exception) {
            null
        } finally {
            connection.disconnect()
        }
    }

    /** Watch terms (names, numbers, keywords) for a device. Empty when unsupported. */
    suspend fun watchTerms(deviceId: String): List<WatchTerm> = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/watch-terms"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) return@withContext emptyList()
        try {
            val arr = JSONObject(text).getJSONArray("terms")
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                WatchTerm(o.optString("id", ""), o.optString("term", ""), o.optStringOrNull("createdAt"))
            }
        } catch (e: Exception) {
            emptyList()
        }
    }

    /** Add a watch term. Returns the saved term, or null when the server refused it. */
    suspend fun addWatchTerm(deviceId: String, term: String): WatchTerm? = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/watch-terms"
        val body = JSONObject().put("term", term).toString()
        val (code, text) = request("POST", path, body)
        if (code !in 200..299) return@withContext null
        try {
            val o = JSONObject(text).getJSONObject("term")
            WatchTerm(o.optString("id", ""), o.optString("term", term), o.optStringOrNull("createdAt"))
        } catch (e: Exception) {
            null
        }
    }

    /** Remove a watch term. False when the server refused it. */
    suspend fun deleteWatchTerm(deviceId: String, termId: String): Boolean = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/watch-terms/" +
            URLEncoder.encode(termId, "UTF-8")
        val (code, _) = request("DELETE", path, null)
        code in 200..299
    }

    /** Everything matching the device's watch terms, grouped by chat / contact. */
    suspend fun watchMatches(deviceId: String, term: String? = null): WatchMatches {
        val text = watchMatchesRaw(deviceId, term) ?: return WatchMatches(0, emptyList())
        return parseWatchMatches(text)
    }

    /** The raw /watch-matches response, for saving on the phone — the results
     * page shows the saved copy at once, then a fresh search replaces it. */
    suspend fun watchMatchesRaw(deviceId: String, term: String? = null): String? =
        withContext(Dispatchers.IO) {
            val params = if (term.isNullOrBlank()) "" else "?term=" + URLEncoder.encode(term, "UTF-8")
            val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/watch-matches$params"
            val (code, text) = request("GET", path, null)
            if (code !in 200..299) null else text
        }

    /** Parse a /watch-matches response. Pure, so the tests can check it exactly:
     * every match in a group is kept, with its source, app and time, not just
     * the first one — the results page lists them all. */
    internal fun parseWatchMatches(text: String): WatchMatches {
        return try {
            val root = JSONObject(text)
            val total = root.optInt("totalMatches", 0)
            val groups = root.optJSONArray("groups")?.let { arr ->
                (0 until arr.length()).map { i ->
                    val g = arr.getJSONObject(i)
                    val matches = g.optJSONArray("matches")?.let { mArr ->
                        (0 until mArr.length()).mapNotNull { j ->
                            val m = mArr.optJSONObject(j) ?: return@mapNotNull null
                            WatchMatch(
                                id = m.optString("id", ""),
                                capturedAt = m.optString("capturedAt", ""),
                                kind = m.optString("kind", ""),
                                term = m.optString("term", ""),
                                source = m.optStringOrNull("source"),
                                text = m.optStringOrNull("text"),
                                number = m.optStringOrNull("number"),
                                name = m.optStringOrNull("name"),
                                app = m.optStringOrNull("app"),
                                direction = m.optStringOrNull("direction"),
                            )
                        }
                    } ?: emptyList()
                    WatchGroup(
                        key = g.optString("key", ""),
                        title = g.optString("title", "Unknown"),
                        app = g.optString("app", ""),
                        count = g.optInt("count", matches.size),
                        firstText = matches.firstOrNull()?.text,
                        firstCapturedAt = matches.firstOrNull()?.capturedAt,
                        matches = matches,
                    )
                }
            } ?: emptyList()
            WatchMatches(total, groups)
        } catch (e: Exception) {
            WatchMatches(0, emptyList())
        }
    }

    /** The device's safe zones (geofences). Empty when unsupported. */
    suspend fun geofences(deviceId: String): List<GeofenceZone> = withContext(Dispatchers.IO) {
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/geofences"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) return@withContext emptyList()
        try {
            val arr = JSONObject(text).getJSONArray("zones")
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                GeofenceZone(
                    o.optString("id", ""),
                    o.optString("name", ""),
                    o.optDouble("lat"),
                    o.optDouble("lon"),
                    o.optDouble("radiusM"),
                    o.optStringOrNull("createdAt"),
                )
            }
        } catch (e: Exception) {
            emptyList()
        }
    }

    /** Add a safe zone centred on [lat]/[lon]. Null when the server refused it. */
    suspend fun addGeofence(deviceId: String, name: String, lat: Double, lon: Double, radiusM: Double): GeofenceZone? =
        withContext(Dispatchers.IO) {
            val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/geofences"
            val body = JSONObject().put("name", name).put("lat", lat).put("lon", lon)
                .put("radiusM", radiusM).toString()
            val (code, _) = request("POST", path, body)
            if (code !in 200..299) return@withContext null
            GeofenceZone("", name, lat, lon, radiusM, null)
        }

    /** Remove a safe zone. False when the server refused it. */
    suspend fun deleteGeofence(deviceId: String, zoneId: String): Boolean =
        withContext(Dispatchers.IO) {
            val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/geofences/" +
                URLEncoder.encode(zoneId, "UTF-8")
            val (code, _) = request("DELETE", path, null)
            code in 200..299
        }

    /** Raw event payloads of one kind, newest first — for Media and App usage, whose
     * payloads are not message text. Empty on any failure. Each object carries its
     * own "capturedAt" alongside the payload fields. */
    suspend fun eventsRaw(
        deviceId: String,
        kind: String,
        limit: Int = 500,
    ): List<JSONObject> = withContext(Dispatchers.IO) {
        val params = "kind=" + URLEncoder.encode(kind, "UTF-8") + "&limit=$limit"
        val path = "/v1/devices/" + URLEncoder.encode(deviceId, "UTF-8") + "/events?$params"
        val (code, text) = request("GET", path, null)
        if (code !in 200..299) return@withContext emptyList()
        try {
            val arr = JSONObject(text).getJSONArray("events")
            (0 until arr.length()).mapNotNull { i ->
                try {
                    val o = arr.getJSONObject(i)
                    val p = o.optJSONObject("payload") ?: JSONObject()
                    p.put("capturedAt", o.optString("capturedAt", ""))
                    p.put("eventId", o.optString("id", ""))
                    p
                } catch (e: Exception) {
                    null
                }
            }
        } catch (e: Exception) {
            emptyList()
        }
    }

    private fun eventFromJson(o: JSONObject): MessageItem? {
        val p = o.optJSONObject("payload") ?: return null
        val source = o.optStringOrNull("source") ?: p.optStringOrNull("source")
        return MessageItem(
            id = o.optString("id", ""),
            app = p.optString("app"),
            conversation = p.optStringOrNull("conversation"),
            sender = p.optStringOrNull("sender"),
            text = p.optString("text"),
            source = source,
            direction = p.optStringOrNull("direction"),
            capturedAt = o.optString("capturedAt", ""),
            receivedAt = o.optStringOrNull("receivedAt"),
            kind = o.optString("kind", "message"),
        )
    }

    private fun request(method: String, path: String, json: String?): Pair<Int, String> {
        val connection = URL(baseUrl + path).openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        connection.setRequestProperty("Content-Type", "application/json")
        if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
        if (json != null) {
            connection.doOutput = true
            connection.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
        }
        return try {
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            code to (stream?.bufferedReader()?.use { it.readText() }.orEmpty())
        } catch (e: Exception) {
            0 to "network_error"
        } finally {
            connection.disconnect()
        }
    }

    private fun errorCode(code: Int, text: String): String =
        try {
            JSONObject(text).optString("error", "request_failed")
        } catch (e: Exception) {
            if (code == 0) "network_error" else "request_failed"
        }

    companion object {
        /** The two servers from the owner-signed list, version 1. */
        fun defaultServers(): List<ServerInfo> = listOf(
            ServerInfo("cloudflare", "Cloudflare (main)", "https://andsv-api.homegoing.workers.dev"),
            ServerInfo("aws", "AWS (mirror)", "https://d1yiq28wlvp26a.cloudfront.net"),
        )
    }
}

private fun JSONObject.optStringOrNull(key: String): String? =
    if (!has(key) || isNull(key)) null else optString(key)

sealed class AuthResult {
    data class Success(val token: String) : AuthResult()
    data class Failure(val error: String) : AuthResult()
}
