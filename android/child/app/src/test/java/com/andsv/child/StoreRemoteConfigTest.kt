package com.andsv.child

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class StoreRemoteConfigTest {

    private lateinit var context: Context
    private lateinit var store: Store

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.getSharedPreferences("andsv", Context.MODE_PRIVATE).edit().clear().commit()
        store = Store(context)
    }

    @Test
    fun remoteConfigSeededFromLegacyFields() {
        store.capturePhotos = false
        store.maxMediaMb = 7
        val config = store.remoteConfig()
        assertFalse(config.media.capturePhotos)
        assertEquals(7, config.media.maxMediaMb)
        assertEquals(0, store.configVersion)
    }

    @Test
    fun applyPersistsAndSyncsLegacyFields() {
        assertTrue(
            store.applyCaptureSettings(
                JSONObject(
                    """{"version":2,"media":{"captureVideo":false,"capturePhotos":false},
                        "upload":{"batchSize":10}}""",
                ),
            ),
        )
        assertEquals(2, store.configVersion)
        assertFalse(store.captureVideo)
        assertFalse(store.capturePhotos)
        // A fresh Store reads the persisted config back.
        val reread = Store(context).remoteConfig()
        assertEquals(2, reread.version)
        assertEquals(10, reread.uploadBatchSize)
        assertFalse(reread.media.captureVideo)
    }

    @Test
    fun staleConfigKeepsLastGood() {
        assertTrue(store.applyCaptureSettings(JSONObject("""{"version":3,"location":{"intervalSec":30}}""")))
        assertFalse(store.applyCaptureSettings(JSONObject("""{"version":2,"location":{"intervalSec":300}}""")))
        assertEquals(30, store.remoteConfig().locationIntervalSec)
        assertEquals(3, store.configVersion)
    }

    @Test
    fun legacyFlatPayloadStillAppliesThroughStore() {
        assertTrue(
            store.applyCaptureSettings(
                JSONObject("""{"captureVoice":false,"mediaWifiOnly":false}"""),
            ),
        )
        assertFalse(store.captureVoice)
        assertFalse(store.mediaWifiOnly)
        assertFalse(store.remoteConfig().media.captureVoice)
    }
}
