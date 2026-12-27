package com.andsv.child

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.ByteArrayInputStream
import java.security.MessageDigest
import java.util.Base64

/** Test-only Ed25519 signer over an arbitrary message (see ServerListTest). */
private object OtaTestSigner {
    private val seed = ByteArray(32) { (it + 7).toByte() }
    private val hash = MessageDigest.getInstance("SHA-512").digest(seed)
    private val scalarBytes = hash.copyOfRange(0, 32).also {
        it[0] = (it[0].toInt() and 248).toByte()
        it[31] = ((it[31].toInt() and 63) or 64).toByte()
    }
    private val scalar = Ed25519.littleEndianToBigInteger(scalarBytes)
    private val prefix = hash.copyOfRange(32, 64)
    private val publicKeyBytes = Ed25519.encodePoint(Ed25519.multiplyBase(scalar))
    val publicKeyBase64: String = Base64.getEncoder().encodeToString(publicKeyBytes)

    fun sign(message: ByteArray): String {
        val r = Ed25519.littleEndianToBigInteger(
            MessageDigest.getInstance("SHA-512").apply {
                update(prefix); update(message)
            }.digest(),
        ).mod(Ed25519.L)
        val rEncoded = Ed25519.encodePoint(Ed25519.multiplyBase(r))
        val k = Ed25519.littleEndianToBigInteger(
            MessageDigest.getInstance("SHA-512").apply {
                update(rEncoded); update(publicKeyBytes); update(message)
            }.digest(),
        ).mod(Ed25519.L)
        val s = r.add(k.multiply(scalar)).mod(Ed25519.L)
        return Base64.getEncoder().encodeToString(
            rEncoded + Ed25519.bigIntegerToLittleEndian(s, 32),
        )
    }
}

@RunWith(RobolectricTestRunner::class)
class OtaLogicTest {

    private val sha = "a".repeat(64)
    private val url = "https://example.com/child-45.apk"

    private fun manifestJson(
        versionCode: Int = 45,
        versionName: String = "0.9.1",
        manifestUrl: String = url,
        manifestSha: String = sha,
        signWith: (ByteArray) -> String = OtaTestSigner::sign,
    ): String {
        val unsigned = OtaLogic.Manifest(versionCode, versionName, manifestUrl, manifestSha, "", "")
        val signature = signWith(OtaLogic.signedMessage(unsigned))
        return """{"versionCode":$versionCode,"versionName":"$versionName",""" +
            """"url":"$manifestUrl","sha256":"$manifestSha",""" +
            """"signature":"$signature","notes":"Fixes"}"""
    }

    @Test
    fun validManifestVerifies() {
        val m = OtaLogic.parseAndVerify(manifestJson(), OtaTestSigner.publicKeyBase64)
        assertNotNull(m)
        assertEquals(45, m!!.versionCode)
        assertEquals("0.9.1", m.versionName)
        assertEquals("Fixes", m.notes)
        assertTrue(OtaLogic.isNewer(m, 44))
        assertFalse(OtaLogic.isNewer(m, 45))
        assertFalse(OtaLogic.isNewer(m, 46))
    }

    @Test
    fun tamperedManifestRejected() {
        val good = manifestJson()
        // Any field changed after signing breaks verification.
        assertNull(OtaLogic.parseAndVerify(
            good.replace("child-45.apk", "evil.apk"), OtaTestSigner.publicKeyBase64,
        ))
        assertNull(OtaLogic.parseAndVerify(
            good.replace("\"versionCode\":45", "\"versionCode\":99"),
            OtaTestSigner.publicKeyBase64,
        ))
        assertNull(OtaLogic.parseAndVerify(
            good.replace(sha, "b".repeat(64)), OtaTestSigner.publicKeyBase64,
        ))
        // Signed by the test key, verified against the owner key: rejected.
        assertNull(OtaLogic.parseAndVerify(good))
        assertNull(OtaLogic.parseAndVerify("not json", OtaTestSigner.publicKeyBase64))
        assertNull(OtaLogic.parseAndVerify("{}", OtaTestSigner.publicKeyBase64))
    }

    @Test
    fun structuralRulesEnforced() {
        // Non-HTTPS URL even with a valid signature over it.
        assertNull(OtaLogic.parseAndVerify(
            manifestJson(manifestUrl = "http://example.com/child-45.apk"),
            OtaTestSigner.publicKeyBase64,
        ))
        // Malformed sha256.
        assertNull(OtaLogic.parseAndVerify(
            manifestJson(manifestSha = "xyz"), OtaTestSigner.publicKeyBase64,
        ))
        // Pipe in versionName would make the signed string ambiguous.
        assertNull(OtaLogic.parseAndVerify(
            manifestJson(versionName = "0.9|1"), OtaTestSigner.publicKeyBase64,
        ))
    }

    @Test
    fun signedMessageFormatIsContractExact() {
        val m = OtaLogic.Manifest(45, "0.9.1", url, sha, "", "")
        assertEquals(
            "child|45|0.9.1|$url|$sha",
            String(OtaLogic.signedMessage(m), Charsets.UTF_8),
        )
    }

    @Test
    fun hashAndCertificateVerification() {
        val data = "fake apk bytes".toByteArray()
        val expected = MessageDigest.getInstance("SHA-256").digest(data)
            .joinToString("") { "%02x".format(it) }
        assertEquals(expected, OtaLogic.sha256Hex(ByteArrayInputStream(data)))
        assertTrue(OtaLogic.sha256Matches(ByteArrayInputStream(data), expected))
        assertFalse(OtaLogic.sha256Matches(ByteArrayInputStream(data), sha))

        val certA = OtaLogic.certificateDigest(byteArrayOf(1, 2, 3))
        val certB = OtaLogic.certificateDigest(byteArrayOf(4, 5, 6))
        assertTrue(OtaLogic.certificatesMatch(setOf(certA), setOf(certA)))
        assertFalse(OtaLogic.certificatesMatch(setOf(certA), setOf(certB)))
        assertFalse(OtaLogic.certificatesMatch(emptySet(), setOf(certA)))
    }

    @Test
    fun dismissAndSnoozeGate() {
        val m = OtaLogic.Manifest(45, "0.9.1", url, sha, "", "")
        assertTrue(OtaLogic.shouldPrompt(m, 44, dismissedVersionCode = 0, snoozedUntilMs = 0, nowMs = 1000))
        assertFalse(OtaLogic.shouldPrompt(m, 44, dismissedVersionCode = 45, snoozedUntilMs = 0, nowMs = 1000))
        assertFalse(OtaLogic.shouldPrompt(m, 44, dismissedVersionCode = 0, snoozedUntilMs = 2000, nowMs = 1000))
        assertTrue(OtaLogic.shouldPrompt(m, 44, dismissedVersionCode = 0, snoozedUntilMs = 2000, nowMs = 3000))
        assertFalse(OtaLogic.shouldPrompt(m, 45, dismissedVersionCode = 0, snoozedUntilMs = 0, nowMs = 1000))
    }
}
