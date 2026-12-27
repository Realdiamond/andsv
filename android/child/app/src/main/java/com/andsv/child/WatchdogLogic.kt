package com.andsv.child

/**
 * Pure accessibility/notification-listener watchdog logic.
 *
 * The failure this catches (seen on Samsung): the permission still shows
 * "on" in Settings but the service is not actually bound/running, so
 * capture silently stops. The watchdog tracks how long that state has
 * persisted, asks Android to rebind where it allows that, and raises one
 * alert event per episode once it has lasted past the configured
 * threshold (watchdog.alertAfterMin). No covert tricks: re-enabling is
 * always the person's own action in Settings; we only report honestly.
 */
object WatchdogLogic {

    data class Episode(
        /** When permission-on-but-not-running was first seen (0 = healthy). */
        val notRunningSinceMs: Long = 0L,
        /** Whether the alert for the current episode already went out. */
        val alertSent: Boolean = false,
    )

    data class Verdict(
        val episode: Episode,
        /** Permission on, service not running. */
        val degraded: Boolean,
        /** Raise the alert event now (once per episode, past threshold). */
        val shouldAlert: Boolean,
        /** Ask Android to rebind the service now. */
        val shouldRequestRebind: Boolean,
    )

    fun evaluate(
        permissionOn: Boolean,
        running: Boolean,
        episode: Episode,
        nowMs: Long,
        alertAfterMin: Int,
    ): Verdict {
        if (!permissionOn || running) {
            // Healthy (or permission honestly off, which the setup
            // checklist already surfaces): clear the episode.
            return Verdict(Episode(), degraded = false, shouldAlert = false, shouldRequestRebind = false)
        }
        val since = if (episode.notRunningSinceMs > 0) episode.notRunningSinceMs else nowMs
        val degradedForMs = nowMs - since
        val thresholdMs = alertAfterMin.coerceAtLeast(1) * 60_000L
        val shouldAlert = !episode.alertSent && degradedForMs >= thresholdMs
        return Verdict(
            episode = Episode(since, episode.alertSent || shouldAlert),
            degraded = true,
            shouldAlert = shouldAlert,
            // Rebind is cheap and Android may honour it; ask on every
            // degraded check until the service comes back.
            shouldRequestRebind = true,
        )
    }
}
