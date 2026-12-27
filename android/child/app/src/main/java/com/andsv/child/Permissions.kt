package com.andsv.child

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.TimeZone

/**
 * A snapshot of which phone-side permissions Andsv currently holds. Reported to the server as a
 * `status` event so the parent dashboard can show a "finish setup" checklist — the dashboard can't
 * read the phone's settings directly, and can't turn these on remotely (Android only lets the phone
 * do that), so this status is how it knows what's still missing.
 */
object Permissions {
    fun location(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    fun usage(ctx: Context): Boolean = UsageReporter.hasUsageAccess(ctx)

    fun notifications(ctx: Context): Boolean =
        NotificationManagerCompat.getEnabledListenerPackages(ctx).contains(ctx.packageName)

    fun accessibility(ctx: Context): Boolean {
        val enabled = Settings.Secure.getString(
            ctx.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        return enabled.split(":").any { it.startsWith("${ctx.packageName}/") }
    }

    fun deviceAdmin(ctx: Context): Boolean {
        val dpm = ctx.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        return dpm.isAdminActive(ComponentName(ctx, AndsvAdminReceiver::class.java))
    }

    /** Whether the OS is letting Andsv run freely in the background (not battery-restricted). */
    fun batteryUnrestricted(ctx: Context): Boolean {
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(ctx.packageName)
    }

    /**
     * Whether the app can read all files, which is needed to reach WhatsApp media that the gallery
     * index can't see (WhatsApp hides it with a .nomedia marker by default). On Android 11+ this is
     * the "All files access" special permission; on older versions, plain storage read covers it.
     */
    fun allFilesAccess(ctx: Context): Boolean {
        return if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            android.os.Environment.isExternalStorageManager()
        } else {
            @Suppress("DEPRECATION")
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    /** Whether media read is granted (needed to harvest photos, voice notes and call recordings). */
    fun mediaAccess(ctx: Context): Boolean {
        val perms = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
            listOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_AUDIO)
        } else {
            @Suppress("DEPRECATION")
            listOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        return perms.any { ContextCompat.checkSelfPermission(ctx, it) == PackageManager.PERMISSION_GRANTED }
    }

    fun backgroundLocation(ctx: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContextCompat.checkSelfPermission(
                ctx, Manifest.permission.ACCESS_BACKGROUND_LOCATION,
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            location(ctx)
        }

    fun postNotifications(ctx: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            true
        }

    fun callLog(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_CALL_LOG) ==
            PackageManager.PERMISSION_GRANTED

    /** SMS capture needs both: READ_SMS for the provider, RECEIVE_SMS for the instant trigger. */
    fun sms(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_SMS) ==
            PackageManager.PERMISSION_GRANTED &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECEIVE_SMS) ==
            PackageManager.PERMISSION_GRANTED

    fun contacts(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_CONTACTS) ==
            PackageManager.PERMISSION_GRANTED

    fun calendar(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_CALENDAR) ==
            PackageManager.PERMISSION_GRANTED

    /** Free/total bytes on the data volume, or -1/-1 when unreadable. */
    fun storage(): Pair<Long, Long> = try {
        val stat = android.os.StatFs(android.os.Environment.getDataDirectory().path)
        stat.availableBytes to stat.totalBytes
    } catch (_: Throwable) {
        -1L to -1L
    }

    /**
     * Carrier/operator name from TelephonyManager. READ_PHONE_STATE is
     * already declared/requested for call features; no new permission.
     * Guarded: some OEMs throw SecurityException without it.
     */
    fun carrierName(ctx: Context): String? = try {
        val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE)
            as? android.telephony.TelephonyManager
        tm?.networkOperatorName?.takeIf { it.isNotBlank() }
            ?: tm?.simOperatorName?.takeIf { it.isNotBlank() }
    } catch (_: SecurityException) {
        null
    } catch (_: Throwable) {
        null
    }

    fun phoneState(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_PHONE_STATE) ==
            PackageManager.PERMISSION_GRANTED

    fun microphone(ctx: Context): Boolean =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    /** Whether Android will let Andsv ask to install an update APK. */
    fun installUpdates(ctx: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ctx.packageManager.canRequestPackageInstalls()
        } else {
            true
        }

    /** Media read incl. video (WhatsApp video harvest needs READ_MEDIA_VIDEO on 13+). */
    fun mediaVideoAccess(ctx: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VIDEO) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            @Suppress("DEPRECATION")
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    /**
     * Foreground app: the accessibility service's last-seen package when
     * fresh, else the most recent UsageStats foreground event. Null when
     * neither source can tell.
     */
    fun foregroundApp(ctx: Context): String? {
        val fromReader = ChatReaderService.foregroundPackage
        if (!fromReader.isNullOrBlank() &&
            System.currentTimeMillis() - ChatReaderService.foregroundSeenAtMs < 5 * 60_000L
        ) {
            return fromReader
        }
        return try {
            if (!hasUsageAccessCompat(ctx)) return fromReader
            val usm = ctx.getSystemService(Context.USAGE_STATS_SERVICE)
                as? android.app.usage.UsageStatsManager ?: return fromReader
            val end = System.currentTimeMillis()
            val events = usm.queryEvents(end - 10 * 60_000L, end) ?: return fromReader
            val event = android.app.usage.UsageEvents.Event()
            var latest: String? = null
            var latestAt = 0L
            while (events.hasNextEvent()) {
                events.getNextEvent(event)
                if (event.eventType == android.app.usage.UsageEvents.Event.ACTIVITY_RESUMED &&
                    event.timeStamp >= latestAt && !event.packageName.isNullOrBlank()
                ) {
                    latest = event.packageName
                    latestAt = event.timeStamp
                }
            }
            latest ?: fromReader
        } catch (_: Throwable) {
            fromReader
        }
    }

    private fun hasUsageAccessCompat(ctx: Context): Boolean = UsageReporter.hasUsageAccess(ctx)

    /** Battery level 0-100 (or -1), and whether charging. */
    fun battery(ctx: Context): Pair<Int, Boolean> = try {
        val intent = ctx.registerReceiver(
            null,
            android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED),
        )
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) level * 100 / scale else -1
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        pct to charging
    } catch (_: Throwable) {
        -1 to false
    }

    /** "wifi" / "cellular" / "ethernet" / "other" / "none", plus metered flag. */
    fun network(ctx: Context): Pair<String, Boolean> {
        return try {
            val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE)
                as android.net.ConnectivityManager
            val net = cm.activeNetwork ?: return "none" to false
            val caps = cm.getNetworkCapabilities(net) ?: return "none" to false
            val type = when {
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                else -> "other"
            }
            type to !caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        } catch (_: Throwable) {
            "none" to false
        }
    }

    /**
     * All permission states plus whether the capture services are actually running, for the `status`
     * event. `accessibility`/`notifications` report the granted permission; `*Running` report whether
     * the service is really bound (Samsung can kill it while the permission still shows "on").
     */
    fun asJson(ctx: Context): JSONObject = JSONObject()
        .put("location", location(ctx))
        .put("usage", usage(ctx))
        .put("notifications", notifications(ctx))
        .put("accessibility", accessibility(ctx))
        .put("deviceAdmin", deviceAdmin(ctx))
        .put("accessibilityRunning", ChatReaderService.instance != null)
        .put("notificationsRunning", MessageListener.alive)
        .put("batteryUnrestricted", batteryUnrestricted(ctx))
        .put("mediaAccess", mediaAccess(ctx))
        .put("allFilesAccess", allFilesAccess(ctx))
        .put("backgroundLocation", backgroundLocation(ctx))
        .put("postNotifications", postNotifications(ctx))
        .put("callLog", callLog(ctx))
        .put("sms", sms(ctx))
        .put("contacts", contacts(ctx))
        .put("calendar", calendar(ctx))
        .put("installUpdates", installUpdates(ctx))
        .put("mediaVideoAccess", mediaVideoAccess(ctx))
        // Applied remote-config version + app version (shared contract).
        .put("configVersion", Store(ctx).configVersion)
        .put("appVersion", BuildConfig.VERSION_NAME)
        .put("appVersionCode", BuildConfig.VERSION_CODE)
        // Current activity, battery, network, last location (status_now).
        .put("foregroundApp", foregroundApp(ctx) ?: JSONObject.NULL)
        .put("windowTitle", ChatReaderService.foregroundWindowTitle ?: JSONObject.NULL)
        .put("batteryLevel", battery(ctx).first)
        .put("batteryCharging", battery(ctx).second)
        .put("networkType", network(ctx).first)
        .put("networkMetered", network(ctx).second)
        // Device facts (contract): storage, carrier, OS, model.
        // networkType above already existed; the rest are new.
        .put("storageFreeBytes", storage().first)
        .put("storageTotalBytes", storage().second)
        .put("carrierName", carrierName(ctx) ?: JSONObject.NULL)
        .put("androidVersion", Build.VERSION.RELEASE ?: "")
        .put("androidSdk", Build.VERSION.SDK_INT)
        .put("model", Build.MODEL ?: "")
        .put(
            "lastLocation",
            Store(ctx).lastLocationJson?.let {
                try { JSONObject(it) } catch (_: Exception) { JSONObject.NULL }
            } ?: JSONObject.NULL,
        )
        // Watchdog: permission-on-but-service-not-running episodes.
        .put("accessibilityNotRunningSince", Store(ctx).accessibilityEpisode.notRunningSinceMs)
        .put("notificationsNotRunningSince", Store(ctx).notificationEpisode.notRunningSinceMs)
        // Honest recovery surface: Android has no public API to restart or
        // rebind an accessibility service (detection + alert only, the
        // person re-enables it in Settings); the notification listener
        // does support requestRebind and the watchdog uses it.
        .put("accessibilityRebindSupported", false)
        .put("notificationsRebindSupported", true)
        .put("accessibilityLastCaptureAt", ChatReaderService.lastCaptureAtMs)
        .put("notificationsLastCaptureAt", MessageListener.lastCaptureAtMs)
        // Recent diagnostic lines, so the parent (and support) can see WHY something isn't capturing
        // without holding the phone. Non-sensitive: reasons and counts only.
        .put("diag", org.json.JSONArray(Store(ctx).diagLog.takeLast(60)))
        // Offline queue visibility: how much captured data is still waiting on the phone, and
        // since when — so "missing" data can be told apart from "still queued".
        .put("outboxCount", Outbox.getFor(ctx, Store(ctx).mainDestination()).count())
        .put(
            "outboxOldestAt",
            Outbox.getFor(ctx, Store(ctx).mainDestination()).oldestCreatedAt()
                ?.let { java.time.Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL,
        )
        .put("mirrorPaired", Store(ctx).isMirrorPaired)
        .put(
            "mirrorOutboxCount",
            Store(ctx).destinations().firstOrNull { it.id == Store.AWS_DESTINATION_ID }
                ?.let { Outbox.getFor(ctx, it).count() } ?: 0,
        )
        .put(
            "quarantinedCount",
            Store(ctx).destinations().sumOf { runCatching { Outbox.getFor(ctx, it).quarantinedCount() }.getOrDefault(0) },
        )
        .put("serverListVersion", Store(ctx).serverList().version)
        // Signed pipeline visibility: every destination, paired state and queue size.
        .put(
            "destinations",
            org.json.JSONArray(
                Store(ctx).destinations().map { d ->
                    org.json.JSONObject()
                        .put("id", d.id)
                        .put("name", d.name)
                        .put("role", d.role)
                        .put("primary", d.primary)
                        .put("paired", d.isPaired)
                        .put("outboxCount", Outbox.getFor(ctx, d).count())
                },
            ),
        )
        // Device locale, so the dashboard can show the phone's own local time instead of UTC.
        .put("timeZone", TimeZone.getDefault().id)
        .put("utcOffsetMinutes", TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60000)
        .put("country", countryOf(ctx))

    /** The device's country (SIM network first, then the configured locale), or "" if unknown. */
    private fun countryOf(ctx: Context): String {
        try {
            val tm = ctx.getSystemService(Context.TELEPHONY_SERVICE) as? android.telephony.TelephonyManager
            val sim = tm?.networkCountryIso ?: tm?.simCountryIso
            if (!sim.isNullOrBlank()) return sim.uppercase()
        } catch (_: Throwable) {
        }
        return try {
            ctx.resources.configuration.locales.get(0).country
        } catch (_: Throwable) {
            ""
        }
    }
}
