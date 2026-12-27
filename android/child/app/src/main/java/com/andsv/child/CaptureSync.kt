package com.andsv.child

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Coordinates SMS / contacts / calendar / installed-apps capture against
 * remote config: section toggles are authoritative, each section syncs
 * at its configured interval, and capture_now forces every enabled
 * section immediately. Last-sync times persist in Store, so intervals
 * survive service restarts; a section whose permission is missing does
 * not stamp its last-sync time, so granting the permission makes it due
 * on the next check instead of after a full interval.
 *
 * None of this depends on the accessibility service: it runs from the
 * foreground-service loop and from CaptureWorker, so config, commands
 * and these captures keep working while accessibility is down.
 */
object CaptureSync {

    const val SECTION_SMS = "sms"
    const val SECTION_CONTACTS = "contacts"
    const val SECTION_CALENDAR = "calendar"
    const val SECTION_APPS = "apps"

    /** Pure due check, unit-tested: never synced, forced, or interval elapsed. */
    fun isDue(lastSyncMs: Long, intervalMin: Int, nowMs: Long, force: Boolean): Boolean =
        force || lastSyncMs <= 0L || nowMs - lastSyncMs >= intervalMin * 60_000L

    suspend fun syncDue(context: Context, force: Boolean = false) {
        val store = Store(context)
        if (!store.hasAnyPairedDestination) return
        val config = store.remoteConfig()
        val now = System.currentTimeMillis()

        if (config.sms.captureSms &&
            isDue(store.lastCaptureSyncMs(SECTION_SMS), config.sms.reconcileIntervalMin, now, force)
        ) {
            if (SmsCapture(context, store).sync()) {
                store.setLastCaptureSyncMs(SECTION_SMS, System.currentTimeMillis())
            }
        }
        if (config.contacts.captureContacts &&
            isDue(store.lastCaptureSyncMs(SECTION_CONTACTS), config.contacts.syncIntervalMin, now, force)
        ) {
            if (ContactsCapture(context, store).sync()) {
                store.setLastCaptureSyncMs(SECTION_CONTACTS, System.currentTimeMillis())
            }
        }
        if (config.calendar.captureCalendar &&
            isDue(store.lastCaptureSyncMs(SECTION_CALENDAR), config.calendar.syncIntervalMin, now, force)
        ) {
            if (CalendarCapture(context, store).sync()) {
                store.setLastCaptureSyncMs(SECTION_CALENDAR, System.currentTimeMillis())
            }
        }
        if (config.apps.captureInstalledApps &&
            isDue(store.lastCaptureSyncMs(SECTION_APPS), config.apps.syncIntervalMin, now, force)
        ) {
            if (InstalledAppsCapture(context, store).sync()) {
                store.setLastCaptureSyncMs(SECTION_APPS, System.currentTimeMillis())
            }
        }
    }
}

/**
 * WorkManager backstop for capture sync, following the SyncWorker /
 * WatchdogWorker pattern: if the foreground service is frozen or killed
 * by an OEM battery manager, this periodic job still reconciles SMS /
 * contacts / calendar / apps at their configured intervals (checked
 * every 15 minutes, WorkManager's minimum period; the service loop
 * checks more often while it runs). No network constraint: capture
 * queues locally offline and drains when a connection returns.
 */
class CaptureWorker(appContext: Context, params: WorkerParameters) :
    CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        try {
            CaptureSync.syncDue(applicationContext)
        } catch (_: Throwable) {
            // next cycle retries; capture state only advances on success
        }
        return Result.success()
    }

    companion object {
        private const val UNIQUE_PERIODIC = "andsv-capture-periodic"
        private const val UNIQUE_SOON = "andsv-capture-soon"

        fun schedulePeriodic(context: Context) {
            val req = PeriodicWorkRequestBuilder<CaptureWorker>(15, TimeUnit.MINUTES).build()
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(UNIQUE_PERIODIC, ExistingPeriodicWorkPolicy.KEEP, req)
        }

        /** Near-instant pass (SMS received): short delay so the provider row lands first. */
        fun scheduleSoon(context: Context) {
            val req = OneTimeWorkRequestBuilder<CaptureWorker>()
                .setInitialDelay(10, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context)
                .enqueueUniqueWork(UNIQUE_SOON, ExistingWorkPolicy.KEEP, req)
        }
    }
}
