package com.andsv.child

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Minimal HTTP client to the Andsv API, using HttpURLConnection + org.json (no extra deps). */
class Api(private val baseUrl: String) {

    suspend fun pair(
        pairCode: String,
        deviceName: String,
        appVersion: String,
        consentAcceptedAt: String,
    ): PairResult = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("pairCode", pairCode)
            .put("deviceName", deviceName)
            .put("platform", "android")
            .put("appVersion", appVersion)
            .put("consentAcceptedAt", consentAcceptedAt)

        val (code, text) = post("/v1/pairing", body.toString(), null)
        if (code in 200..299) {
            val json = JSONObject(text)
            PairResult.Success(json.getString("deviceId"), json.getString("deviceToken"))
        } else {
            PairResult.Failure(code, errorCode(text))
        }
    }

    suspend fun postStatus(
        token: String,
        permissions: org.json.JSONObject,
        appVersion: String,
        capturedAt: String,
    ): Boolean = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("permissions", permissions).put("appVersion", appVersion)
        // Applied remote-config version at the top level of the status
        // payload too (shared contract), not only inside permissions.
        if (permissions.has("configVersion")) {
            payload.put("configVersion", permissions.optInt("configVersion", 0))
        }
        val body = JSONObject()
            .put("kind", "status")
            .put("capturedAt", capturedAt)
            .put("payload", payload)
        val (code, _) = post("/v1/events", body.toString(), token)
        code in 200..299
    }

    suspend fun postAppUsage(
        token: String,
        packageName: String,
        foregroundMs: Long,
        capturedAt: String,
    ): Boolean = withContext(Dispatchers.IO) {
        val payload = JSONObject()
            .put("packageName", packageName)
            .put("foregroundMs", foregroundMs)
        val body = JSONObject()
            .put("kind", "app_usage")
            .put("capturedAt", capturedAt)
            .put("payload", payload)
        val (code, _) = post("/v1/events", body.toString(), token)
        code in 200..299
    }

    suspend fun postCall(
        token: String,
        number: String?,
        name: String?,
        direction: String,
        durationSec: Long,
        capturedAt: String,
    ): Boolean = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("direction", direction).put("durationSec", durationSec)
        if (number != null) payload.put("number", number)
        if (name != null) payload.put("name", name)
        val body = JSONObject()
            .put("kind", "call")
            .put("capturedAt", capturedAt)
            .put("payload", payload)
        val (code, _) = post("/v1/events", body.toString(), token)
        code in 200..299
    }

    suspend fun postMessage(
        token: String,
        app: String,
        sender: String?,
        text: String,
        capturedAt: String,
        source: String? = null,
        direction: String? = null,
        conversation: String? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("app", app).put("text", text)
        if (sender != null) payload.put("sender", sender)
        if (source != null) payload.put("source", source)
        if (direction != null) payload.put("direction", direction)
        if (conversation != null) payload.put("conversation", conversation)
        val body = JSONObject()
            .put("kind", "message")
            .put("capturedAt", capturedAt)
            .put("payload", payload)
        val (code, _) = post("/v1/events", body.toString(), token)
        code in 200..299
    }

    suspend fun postLocation(
        token: String,
        lat: Double,
        lon: Double,
        accuracyM: Float?,
        capturedAt: String,
    ): Boolean = withContext(Dispatchers.IO) {
        val payload = JSONObject().put("lat", lat).put("lon", lon)
        if (accuracyM != null) payload.put("accuracyM", accuracyM.toDouble())
        val body = JSONObject()
            .put("kind", "location")
            .put("capturedAt", capturedAt)
            .put("payload", payload)
        val (code, _) = post("/v1/events", body.toString(), token)
        code in 200..299
    }

    data class BatchResult(
        val code: Int,
        val acceptedClientIds: Set<String>? = null,
        val error: String? = null,
        /** Permanently rejected (validation) clientIds from a partial accept. */
        val rejectedClientIds: Set<String> = emptySet(),
    )

    /**
     * Uploads a batch. The server names every clientId it accepted; callers delete ONLY those.
     * A 2xx without that list is not proof of storage, so acceptedClientIds stays null and the
     * caller keeps the whole batch rather than guessing.
     */
    suspend fun postBatch(token: String, events: org.json.JSONArray): BatchResult = withContext(Dispatchers.IO) {
        val body = JSONObject().put("events", events)
        val (code, text) = post("/v1/events/batch", body.toString(), token)
        if (code !in 200..299) return@withContext BatchResult(code, error = errorCode(text))
        try {
            val obj = JSONObject(text)
            val arr = obj.optJSONArray("acceptedClientIds")
                ?: return@withContext BatchResult(code)
            val rej = obj.optJSONArray("rejected")
            val rejectedIds = if (rej == null) emptySet() else
                (0 until rej.length()).mapNotNull {
                    rej.optJSONObject(it)?.optString("clientId")?.takeIf { id -> id.isNotEmpty() }
                }.toSet()
            BatchResult(code, (0 until arr.length()).map { arr.getString(it) }.toSet(),
                rejectedClientIds = rejectedIds)
        } catch (_: Exception) {
            BatchResult(code)
        }
    }

    /**
     * Fetches the owner-signed server list this server relays, as raw JSON for
     * Store.applyServerList to verify. Unauthenticated: the signature, not the
     * transport or the serving server, is what makes the list trustworthy.
     * Null on any failure (caller keeps the cached list).
     */
    suspend fun getServerList(): String? = withContext(Dispatchers.IO) {
        val (code, text) = get("/v1/server-list", null)
        if (code in 200..299 && text.isNotBlank()) text else null
    }

    /** Asks a server this device is enrolled on (normally main) for a one-time enrollment code. */
    suspend fun requestEnrollmentCode(token: String): EnrollmentCodeResult = withContext(Dispatchers.IO) {
        val (code, text) = post("/v1/enrollment-codes", JSONObject().toString(), token)
        if (code in 200..299) {
            try {
                val enrollmentCode = JSONObject(text).optString("code")
                if (enrollmentCode.isNotBlank()) {
                    EnrollmentCodeResult.Success(enrollmentCode)
                } else {
                    EnrollmentCodeResult.Failure(code, "missing_code")
                }
            } catch (_: Exception) {
                EnrollmentCodeResult.Failure(code, "missing_code")
            }
        } else {
            EnrollmentCodeResult.Failure(code, errorCode(text))
        }
    }

    /**
     * Enrolls this device on a new signed destination with a code issued by
     * [mainUrl] (the issuing server). A 409 account_required means the account
     * does not exist on that server yet; caller retries with backoff, queue kept.
     */
    suspend fun enroll(
        code: String,
        mainUrl: String,
        deviceName: String,
        appVersion: String,
    ): PairResult = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("code", code)
            .put("mainUrl", mainUrl)
            .put("deviceName", deviceName)
            .put("platform", "android")
            .put("appVersion", appVersion)
        val (httpCode, text) = post("/v1/enroll", body.toString(), null)
        if (httpCode in 200..299) {
            try {
                val json = JSONObject(text)
                PairResult.Success(json.getString("deviceId"), json.getString("deviceToken"))
            } catch (_: Exception) {
                PairResult.Failure(httpCode, "invalid_enroll_response")
            }
        } else {
            PairResult.Failure(httpCode, errorCode(text))
        }
    }

    /** Fetches the block list the parent set for this device, or null on failure. */
    suspend fun getRules(token: String): Rules? = withContext(Dispatchers.IO) {
        val (code, text) = get("/v1/rules", token)
        if (code !in 200..299) return@withContext null
        try {
            val j = JSONObject(text)
            val arr = j.optJSONArray("blockedApps")
            val blocked = if (arr != null) (0 until arr.length()).map { arr.getString(it) }.toSet() else emptySet()
            Rules(blocked, j.optJSONObject("captureSettings"))
        } catch (e: Exception) {
            null
        }
    }

    /** Returns pending remote commands as (id, type) pairs. */
    suspend fun getCommands(token: String): List<Pair<String, String>> = withContext(Dispatchers.IO) {
        val (code, text) = get("/v1/commands", token)
        if (code !in 200..299) return@withContext emptyList()
        try {
            val arr = JSONObject(text).optJSONArray("commands") ?: return@withContext emptyList()
            (0 until arr.length()).map {
                val o = arr.getJSONObject(it)
                o.getString("id") to o.getString("type")
            }
        } catch (e: Exception) {
            emptyList()
        }
    }

    /**
     * OTA manifest for the child app (see OtaLogic). Device-authenticated
     * like every other device call. Raw JSON for OtaLogic.parseAndVerify;
     * null on any failure (no update offered, nothing downloaded).
     */
    suspend fun getAppUpdate(token: String): String? = withContext(Dispatchers.IO) {
        val (code, text) = get("/v1/app-update?app=child", token)
        if (code in 200..299 && text.isNotBlank()) text else null
    }

    suspend fun ackCommands(token: String, ids: List<String>): Boolean = withContext(Dispatchers.IO) {
        if (ids.isEmpty()) return@withContext true
        val body = JSONObject().put("ids", org.json.JSONArray(ids))
        val (code, _) = post("/v1/commands/ack", body.toString(), token)
        code in 200..299
    }

    private fun get(path: String, bearer: String?): Pair<Int, String> {
        val connection = URL(baseUrl + path).openConnection() as HttpURLConnection
        connection.requestMethod = "GET"
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        if (bearer != null) connection.setRequestProperty("Authorization", "Bearer $bearer")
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

    private fun post(path: String, json: String, bearer: String?): Pair<Int, String> {
        val connection = URL(baseUrl + path).openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        connection.setRequestProperty("Content-Type", "application/json")
        if (bearer != null) connection.setRequestProperty("Authorization", "Bearer $bearer")
        return try {
            connection.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            code to text
        } catch (e: Exception) {
            0 to "network_error"
        } finally {
            connection.disconnect()
        }
    }

    /**
     * Upload a captured media file (photo, voice note, call recording), streamed from disk in
     * small chunks so a large file never sits whole in RAM. Type and metadata ride as headers.
     * Returns true on success (or a server de-dup). Header values must be ASCII, so a display
     * name is sanitised.
     */
    suspend fun uploadMedia(
        token: String,
        file: java.io.File,
        contentType: String,
        mediaType: String,
        capturedAt: String,
        clientId: String,
        name: String? = null,
        app: String? = null,
        durationSec: Long? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        val connection = URL(baseUrl + "/v1/media").openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.connectTimeout = 20_000
        connection.readTimeout = 60_000
        connection.setRequestProperty("Content-Type", contentType)
        connection.setRequestProperty("Authorization", "Bearer $token")
        connection.setRequestProperty("x-media-type", mediaType)
        connection.setRequestProperty("x-captured-at", capturedAt)
        connection.setRequestProperty("x-client-id", clientId)
        asciiHeader(name)?.let { connection.setRequestProperty("x-name", it) }
        asciiHeader(app)?.let { connection.setRequestProperty("x-app", it) }
        if (durationSec != null) connection.setRequestProperty("x-duration-sec", durationSec.toString())
        connection.setFixedLengthStreamingMode(file.length())
        return@withContext try {
            connection.outputStream.use { out -> file.inputStream().use { it.copyTo(out, 64 * 1024) } }
            connection.responseCode in 200..299
        } catch (e: Exception) {
            false
        } finally {
            connection.disconnect()
        }
    }

    /** Strip a header value to printable ASCII (header fields can't carry arbitrary Unicode). */
    private fun asciiHeader(v: String?): String? {
        if (v.isNullOrBlank()) return null
        val cleaned = v.filter { it.code in 32..126 }.trim().take(80)
        return cleaned.ifBlank { null }
    }

    private fun errorCode(text: String): String =
        try {
            JSONObject(text).optString("error", "request_failed")
        } catch (e: Exception) {
            "request_failed"
        }
}

sealed class PairResult {
    data class Success(val deviceId: String, val deviceToken: String) : PairResult()
    data class Failure(val httpCode: Int, val error: String) : PairResult()
}

sealed class EnrollmentCodeResult {
    data class Success(val code: String) : EnrollmentCodeResult()
    data class Failure(val httpCode: Int, val error: String) : EnrollmentCodeResult()
}

/**
 * Device rules: blocked apps and capture settings. Destinations are NOT rules:
 * they come only from the owner-signed server list, so any mirrorDestinations
 * a server still sends in rules is ignored.
 */
data class Rules(
    val blockedApps: Set<String>,
    val captureSettings: JSONObject?,
)
