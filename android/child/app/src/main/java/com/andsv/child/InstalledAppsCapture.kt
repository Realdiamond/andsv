package com.andsv.child

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/**
 * Captures the installed-apps inventory as one `apps` snapshot event
 * (source "installed"), uploaded only when the inventory hash changes.
 *
 * QUERY_ALL_PACKAGES (declared in the manifest) is what makes this a
 * complete inventory on Android 11+: without it, package visibility
 * filtering hides most installed apps from getInstalledPackages. It is
 * an install-time (normal) permission, so there is no runtime prompt;
 * the overt consent text names the installed-apps list. Play policy
 * restricts QUERY_ALL_PACKAGES to apps whose core purpose needs broad
 * package visibility — a sideloaded/owner-distributed build is
 * unaffected, a Play listing would need a declaration (see report).
 *
 * Confirmed hash advances only on main-server acceptance (see
 * CaptureStateLogic), so a lost queue copy is re-queued next sync.
 */
class InstalledAppsCapture(private val context: Context, private val store: Store) {

    /** True when a pass ran; false when skipped (unpaired / error). */
    suspend fun sync(): Boolean = withContext(Dispatchers.IO) {
        if (!store.hasAnyPairedDestination) return@withContext false
        try {
            val apps = InstalledAppsLogic.canonical(readApps())
            val hash = InstalledAppsLogic.hash(apps)
            val confirmed = CaptureStateLogic.decodeConfirmed(
                store.confirmedCaptureState("apps")[STATE_KEY],
            )
            if (!InstalledAppsLogic.shouldUpload(hash, confirmed?.hash)) {
                return@withContext true
            }
            val clientId = InstalledAppsLogic.clientId(hash)
            val queued = Outbox.getFor(context, store.mainDestination())
                .clientIdsWithPrefix("apps-")
            if (clientId in queued) return@withContext true
            val payload = JSONObject()
                .put("source", "installed")
                .put(
                    "apps",
                    JSONArray(
                        apps.map { app ->
                            JSONObject()
                                .put("name", app.name)
                                .put("package", app.packageName)
                                .put("versionName", app.versionName)
                                .put("versionCode", app.versionCode)
                                .put("firstInstallMs", app.firstInstallMs)
                                .put("lastUpdateMs", app.lastUpdateMs)
                                .put("system", app.system)
                        },
                    ),
                )
                .put("hash", hash)
            val event = EventSink.CapturedEvent(
                kind = "apps",
                capturedAt = Instant.now().toString(),
                payload = payload,
                clientId = clientId,
            )
            if (EventSink.events(context, listOf(event))) {
                store.addPendingCapture(
                    mapOf(
                        clientId to CaptureStateLogic.encodePending(
                            CaptureStateLogic.Pending(
                                kind = "apps",
                                stateKey = STATE_KEY,
                                hash = hash,
                                seq = store.nextCaptureSeq(),
                                extra = "",
                            ),
                        ),
                    ),
                )
                Diag.log(context, "apps", "queued installed-apps snapshot (${apps.size} apps)")
            }
            true
        } catch (e: Exception) {
            Diag.log(context, "apps", "installed-apps sync failed: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun readApps(): List<InstalledAppsLogic.AppEntry> {
        val pm = context.packageManager
        @Suppress("DEPRECATION")
        val packages = pm.getInstalledPackages(0)
        return packages.map { info ->
            val appInfo = info.applicationInfo
            InstalledAppsLogic.AppEntry(
                name = appInfo?.let {
                    try {
                        pm.getApplicationLabel(it).toString()
                    } catch (_: Throwable) {
                        info.packageName
                    }
                } ?: info.packageName,
                packageName = info.packageName,
                versionName = info.versionName ?: "",
                versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    info.longVersionCode
                } else {
                    @Suppress("DEPRECATION")
                    info.versionCode.toLong()
                },
                firstInstallMs = info.firstInstallTime,
                lastUpdateMs = info.lastUpdateTime,
                system = appInfo != null &&
                    (appInfo.flags and ApplicationInfo.FLAG_SYSTEM) != 0,
            )
        }
    }

    companion object {
        private const val STATE_KEY = "snapshot"
    }
}
