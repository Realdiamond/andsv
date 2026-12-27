package com.andsv.child

import org.json.JSONObject
import java.io.InputStream
import java.security.MessageDigest
import java.util.Base64

/**
 * Pure OTA update-manifest verification, split out of OtaManager so it can
 * be unit-tested without Android.
 *
 * Contract: GET {baseUrl}/v1/app-update?app=child returns
 * {versionCode, versionName, url, sha256, signature, notes} where
 * signature is the owner's Ed25519 signature (base64, the same key/mechanism
 * as the signed server list in ServerList) over exactly:
 *   "child|{versionCode}|{versionName}|{url}|{sha256}"
 *
 * Nothing is downloaded, let alone installed, unless the manifest verifies
 * against the pinned owner key, the APK's sha256 matches, and (in
 * OtaManager) the APK package name and signing certificate match the
 * installed app. There is no silent install: the system installer always
 * asks the person holding the phone.
 */
object OtaLogic {

    data class Manifest(
        val versionCode: Int,
        val versionName: String,
        val url: String,
        val sha256: String,
        val signature: String,
        val notes: String,
    )

    /** The exact bytes the owner signs. */
    fun signedMessage(m: Manifest): ByteArray =
        "child|${m.versionCode}|${m.versionName}|${m.url}|${m.sha256}"
            .toByteArray(Charsets.UTF_8)

    /**
     * Parse and verify a manifest. Null on ANY problem: malformed JSON,
     * missing/wrong-typed fields, non-HTTPS URL, malformed sha256, or a
     * signature that does not verify against [publicKeyBase64] (the pinned
     * owner key in production; injectable for tests).
     */
    fun parseAndVerify(
        raw: String,
        publicKeyBase64: String = ServerList.OWNER_PUBLIC_KEY_BASE64,
    ): Manifest? {
        return try {
            val root = JSONObject(raw)
            val versionCode = when (val v = root.opt("versionCode")) {
                is Int -> v
                is Long -> if (v in 1..Int.MAX_VALUE.toLong()) v.toInt() else return null
                else -> return null
            }
            if (versionCode < 1) return null
            val versionName = root.opt("versionName") as? String ?: return null
            if (versionName.isBlank() || versionName.length > 64 ||
                versionName.any { it.isISOControl() || it == '|' }
            ) {
                return null
            }
            val url = root.opt("url") as? String ?: return null
            if (Store.normalizeHttpsUrl(url) != url) return null
            if (url.any { it == '|' }) return null
            val sha256 = (root.opt("sha256") as? String)?.lowercase() ?: return null
            if (!Regex("[0-9a-f]{64}").matches(sha256)) return null
            val signature = root.opt("signature") as? String ?: return null
            val notes = (root.opt("notes") as? String)?.take(2000) ?: ""

            val manifest = Manifest(versionCode, versionName, url, sha256, signature, notes)
            val signatureBytes = decodeSignature(signature) ?: return null
            val publicKey = decodeBase64(publicKeyBase64, 32) ?: return null
            if (!Ed25519.verify(publicKey, signedMessage(manifest), signatureBytes)) return null
            manifest
        } catch (_: Exception) {
            null
        }
    }

    /** True only when the manifest is strictly newer than the installed build. */
    fun isNewer(manifest: Manifest, installedVersionCode: Int): Boolean =
        manifest.versionCode > installedVersionCode

    /** Snooze/dismiss gate: dismissed version never prompts again; snoozed waits. */
    fun shouldPrompt(
        manifest: Manifest,
        installedVersionCode: Int,
        dismissedVersionCode: Int,
        snoozedUntilMs: Long,
        nowMs: Long,
    ): Boolean {
        if (!isNewer(manifest, installedVersionCode)) return false
        if (manifest.versionCode <= dismissedVersionCode) return false
        if (nowMs < snoozedUntilMs) return false
        return true
    }

    /** Streaming sha256 (hex, lowercase) so a large APK never sits in RAM. */
    fun sha256Hex(input: InputStream): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            digest.update(buffer, 0, read)
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun sha256Matches(input: InputStream, expectedHex: String): Boolean =
        sha256Hex(input).equals(expectedHex.trim(), ignoreCase = true)

    /**
     * Signing-certificate match: the downloaded APK must carry exactly the
     * installed app's certificate set (compared by sha256 digest), so an
     * update can never swap in a differently-signed app.
     */
    fun certificatesMatch(installedDigests: Set<String>, candidateDigests: Set<String>): Boolean =
        installedDigests.isNotEmpty() && installedDigests == candidateDigests

    fun certificateDigest(certBytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(certBytes)
            .joinToString("") { "%02x".format(it) }

    /** Base64 (standard or URL-safe, padded or not) of exactly [expectedLength] bytes. */
    private fun decodeBase64(value: String, expectedLength: Int): ByteArray? = try {
        val decoded = Base64.getDecoder().decode(value)
        if (decoded.size == expectedLength) decoded else null
    } catch (_: Exception) {
        null
    }

    private fun decodeSignature(value: String): ByteArray? {
        decodeBase64(value, 64)?.let { return it }
        // Tolerate URL-safe encoding from the server.
        return try {
            val normalized = value.replace('-', '+').replace('_', '/')
            val padded = normalized + "=".repeat((4 - normalized.length % 4) % 4)
            decodeBase64(padded, 64)
        } catch (_: Exception) {
            null
        }
    }
}
