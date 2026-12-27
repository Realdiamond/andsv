package com.andsv.child

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * OTA self-update for the child app.
 *
 * Check: GET {mainBaseUrl}/v1/app-update?app=child with the device token,
 * manifest verified against the pinned owner key (OtaLogic) before
 * anything is downloaded. Download: HTTPS only, size-capped, sha256
 * verified, then the APK's package name and signing certificate must
 * match the installed app. Install: the system installer via FileProvider
 * — never a fake silent install; if "install unknown apps" is not
 * granted, the person is deep-linked to that Settings screen first.
 * Dismiss (never prompt for that version again) and snooze (prompt again
 * later) are honoured on every check.
 */
object OtaManager {

    private const val MAX_APK_BYTES = 200L * 1024 * 1024
    const val SNOOZE_MS = 24L * 60 * 60 * 1000

    /**
     * Fetch + verify the manifest from the signed main destination.
     * Returns it only when it is newer and not dismissed/snoozed (unless
     * [force], used when the person explicitly taps "check for updates").
     */
    suspend fun check(context: Context, force: Boolean = false): OtaLogic.Manifest? {
        return try {
            val store = Store(context)
            val main = store.mainDestination()
            val token = main.deviceToken ?: return null
            val raw = Api(main.baseUrl).getAppUpdate(token) ?: return null
            val manifest = OtaLogic.parseAndVerify(raw) ?: run {
                Diag.log(context, "update", "update manifest failed verification; ignored")
                return null
            }
            val installed = BuildConfig.VERSION_CODE
            if (!OtaLogic.isNewer(manifest, installed)) return null
            if (!force && !OtaLogic.shouldPrompt(
                    manifest, installed,
                    store.otaDismissedVersionCode,
                    store.otaSnoozedUntilMs,
                    System.currentTimeMillis(),
                )
            ) {
                return null
            }
            manifest
        } catch (_: Throwable) {
            null
        }
    }

    fun dismiss(context: Context, manifest: OtaLogic.Manifest) {
        Store(context).otaDismissedVersionCode = manifest.versionCode
    }

    fun snooze(context: Context) {
        Store(context).otaSnoozedUntilMs = System.currentTimeMillis() + SNOOZE_MS
    }

    sealed class InstallResult {
        object InstallerLaunched : InstallResult()
        /** Person must first allow "install unknown apps" for Andsv. */
        object NeedsInstallPermission : InstallResult()
        data class Failed(val reason: String) : InstallResult()
    }

    /**
     * Download, verify (sha256 + package + signing cert) and launch the
     * system installer. Any verification failure deletes the download and
     * installs nothing.
     */
    suspend fun downloadAndInstall(
        context: Context,
        manifest: OtaLogic.Manifest,
    ): InstallResult = withContext(Dispatchers.IO) {
        val dir = File(context.filesDir, "updates").apply { mkdirs() }
        val apk = File(dir, "child-${manifest.versionCode}.apk")
        try {
            if (!download(manifest.url, apk)) {
                apk.delete()
                return@withContext InstallResult.Failed("download failed")
            }
            val hashOk = apk.inputStream().use { OtaLogic.sha256Matches(it, manifest.sha256) }
            if (!hashOk) {
                apk.delete()
                Diag.log(context, "update", "downloaded APK sha256 mismatch; deleted, not installed")
                return@withContext InstallResult.Failed("sha256 mismatch")
            }
            val archiveInfo = archivePackageInfo(context, apk)
                ?: run {
                    apk.delete()
                    return@withContext InstallResult.Failed("not a readable APK")
                }
            if (archiveInfo.packageName != context.packageName) {
                apk.delete()
                Diag.log(context, "update", "APK package mismatch; deleted, not installed")
                return@withContext InstallResult.Failed("package mismatch")
            }
            val installedCerts = signingCertDigests(context, context.packageName, null)
            val candidateCerts = signingCertDigests(context, null, apk)
            if (!OtaLogic.certificatesMatch(installedCerts, candidateCerts)) {
                apk.delete()
                Diag.log(context, "update", "APK signing certificate mismatch; deleted, not installed")
                return@withContext InstallResult.Failed("signing certificate mismatch")
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !context.packageManager.canRequestPackageInstalls()
            ) {
                return@withContext InstallResult.NeedsInstallPermission
            }
            launchInstaller(context, apk)
            InstallResult.InstallerLaunched
        } catch (e: Throwable) {
            try { apk.delete() } catch (_: Throwable) {}
            InstallResult.Failed(e.message ?: "update failed")
        }
    }

    /** Deep-link to the "install unknown apps" toggle for Andsv. */
    fun openInstallPermissionSettings(context: Context) {
        try {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        } catch (_: Throwable) {
            try {
                context.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            } catch (_: Throwable) {
            }
        }
    }

    /** Periodic-check notification: tapping opens the app's update prompt. */
    fun notifyUpdateAvailable(context: Context, manifest: OtaLogic.Manifest) {
        try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT,
                    ),
                )
            }
            val intent = Intent(context, PairingActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra(EXTRA_SHOW_UPDATE, true)
            val pending = PendingIntent.getActivity(
                context, 2002, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setContentTitle("Andsv update available")
                .setContentText("Version ${manifest.versionName} is ready to install.")
                .setSmallIcon(R.drawable.ic_notice)
                .setContentIntent(pending)
                .setAutoCancel(true)
                .build()
            manager.notify(NOTIF_ID, notification)
        } catch (_: Throwable) {
        }
    }

    private fun download(url: String, dest: File): Boolean {
        var current = url
        // Follow redirects manually so every hop is verified HTTPS before
        // any bytes are read from it.
        for (hop in 0..5) {
            if (Store.normalizeHttpsUrl(current) != current) return false
            val connection = URL(current).openConnection() as HttpURLConnection
            connection.requestMethod = "GET"
            connection.connectTimeout = 20_000
            connection.readTimeout = 60_000
            connection.instanceFollowRedirects = false
            try {
                val code = connection.responseCode
                if (code in listOf(301, 302, 303, 307, 308)) {
                    val location = connection.getHeaderField("Location") ?: return false
                    current = URL(URL(current), location).toString()
                    continue
                }
                if (code !in 200..299) return false
                return downloadBody(connection, dest)
            } catch (_: Throwable) {
                return false
            } finally {
                connection.disconnect()
            }
        }
        return false
    }

    private fun downloadBody(connection: HttpURLConnection, dest: File): Boolean {
        return try {
            var total = 0L
            connection.inputStream.use { input ->
                dest.outputStream().use { out ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        total += read
                        if (total > MAX_APK_BYTES) return false
                        out.write(buffer, 0, read)
                    }
                }
            }
            total > 0
        } catch (_: Throwable) {
            false
        } finally {
            connection.disconnect()
        }
    }

    private fun archivePackageInfo(
        context: Context,
        apk: File,
    ): android.content.pm.PackageInfo? = try {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            @Suppress("DEPRECATION")
            PackageManager.GET_SIGNATURES
        }
        context.packageManager.getPackageArchiveInfo(apk.absolutePath, flags)
    } catch (_: Throwable) {
        null
    }

    /**
     * Signing-certificate sha256 digests for the installed app
     * ([packageName] set) or a downloaded APK file ([apk] set).
     */
    private fun signingCertDigests(
        context: Context,
        packageName: String?,
        apk: File?,
    ): Set<String> {
        return try {
            val pm = context.packageManager
            val info = if (apk != null) {
                archivePackageInfo(context, apk)
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                pm.getPackageInfo(packageName!!, PackageManager.GET_SIGNING_CERTIFICATES)
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(packageName!!, PackageManager.GET_SIGNATURES)
            } ?: return emptySet()
            val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info!!.signingInfo?.apkContentsSigners
            } else {
                @Suppress("DEPRECATION")
                info!!.signatures
            } ?: return emptySet()
            signatures.map { OtaLogic.certificateDigest(it.toByteArray()) }.toSet()
        } catch (_: Throwable) {
            emptySet()
        }
    }

    private fun launchInstaller(context: Context, apk: File) {
        val uri = FileProvider.getUriForFile(
            context, "${context.packageName}.fileprovider", apk,
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    private const val CHANNEL = "andsv_updates"
    private const val NOTIF_ID = 2002
    const val EXTRA_SHOW_UPDATE = "showUpdate"
}
