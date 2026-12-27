package com.andsv.child

import android.content.ComponentName
import android.content.Context
import android.service.notification.NotificationListenerService
import java.time.Instant

/**
 * Runs the accessibility / notification-listener watchdog (WatchdogLogic):
 * detects permission-on-but-service-not-running, requests a rebind where
 * Android allows it, and raises one alert status event per episode past
 * watchdog.alertAfterMin. Called from the foreground-service loop and
 * from WatchdogWorker, so it runs even if the service was killed.
 *
 * Rebind reality: NotificationListenerService has a public requestRebind
 * (used below, stays); AccessibilityService does not — there is NO public
 * API to restart, rebind or re-enable an accessibility service from the
 * app. Re-enabling is the person's action in Settings. So for
 * accessibility this watchdog is detection + alert only: it reports
 * honestly via status fields (accessibilityRunning,
 * accessibilityNotRunningSince, accessibilityRebindSupported=false) and
 * raises one alert event per episode. No covert tricks, no settings
 * writes, no disguised re-enable prompts.
 */
object ServiceWatchdog {

    fun check(context: Context) {
        try {
            val store = Store(context)
            if (!store.hasAnyPairedDestination) return
            val alertAfterMin = store.remoteConfig().watchdogAlertAfterMin
            val now = System.currentTimeMillis()

            val a11y = WatchdogLogic.evaluate(
                permissionOn = Permissions.accessibility(context),
                running = ChatReaderService.instance != null,
                episode = store.accessibilityEpisode,
                nowMs = now,
                alertAfterMin = alertAfterMin,
            )
            store.accessibilityEpisode = a11y.episode
            if (a11y.degraded) {
                Diag.log(
                    context, "watchdog",
                    "accessibility permission on but reader not running since " +
                        Instant.ofEpochMilli(a11y.episode.notRunningSinceMs),
                )
            }
            if (a11y.shouldAlert) {
                alert(context, "accessibility_not_running", a11y.episode.notRunningSinceMs)
            }

            val notif = WatchdogLogic.evaluate(
                permissionOn = Permissions.notifications(context),
                running = MessageListener.alive,
                episode = store.notificationEpisode,
                nowMs = now,
                alertAfterMin = alertAfterMin,
            )
            store.notificationEpisode = notif.episode
            if (notif.degraded) {
                Diag.log(
                    context, "watchdog",
                    "notification access on but listener not running since " +
                        Instant.ofEpochMilli(notif.episode.notRunningSinceMs),
                )
                if (notif.shouldRequestRebind) {
                    try {
                        NotificationListenerService.requestRebind(
                            ComponentName(context, MessageListener::class.java),
                        )
                    } catch (_: Throwable) {
                    }
                }
            }
            if (notif.shouldAlert) {
                alert(context, "notifications_not_running", notif.episode.notRunningSinceMs)
            }
        } catch (_: Throwable) {
            // watchdog must never break monitoring
        }
    }

    private fun alert(context: Context, kind: String, sinceMs: Long) {
        try {
            val payload = Permissions.asJson(context)
                .put("alert", kind)
                .put("alertSince", Instant.ofEpochMilli(sinceMs).toString())
                .put("reason", "watchdog")
            EventSink.status(context, payload, Instant.now().toString())
            SyncWorker.scheduleNow(context)
        } catch (_: Throwable) {
        }
    }
}
