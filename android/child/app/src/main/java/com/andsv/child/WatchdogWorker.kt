package com.andsv.child

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Keep-alive watchdog. Android restarts a START_STICKY service after low-memory kills, and the
 * boot receiver covers reboots — but an aggressive OEM battery manager (common on Transsion/HiOS,
 * Xiaomi, etc.) can freeze the foreground service outright, and nothing then revives it until the
 * phone is rebooted or the app is opened by hand. This periodic job is the safety net: WorkManager
 * runs it from the OS scheduler, so it still fires after the service has been killed, and it simply
 * (re)starts AndsvService. If the service is already alive this is a harmless no-op.
 *
 * Deliberately has NO network constraint (unlike SyncWorker), so it revives capture even while the
 * phone is offline — the captured data then buffers locally and flushes when a connection returns.
 */
class WatchdogWorker(appContext: Context, params: WorkerParameters) :
    CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        try {
            // Accessibility/notification-listener watchdog: permission on
            // but service not running -> rebind request + alert event.
            ServiceWatchdog.check(applicationContext)
            if (Store(applicationContext).hasAnyPairedDestination) {
                // startForegroundService on a running service just re-delivers onStartCommand, which
                // re-asserts the foreground notice; on a killed service it brings monitoring back.
                AndsvService.start(applicationContext)
            }
        } catch (_: Throwable) {
            // Never let the watchdog itself fail loudly; it will run again next cycle.
        }
        return Result.success()
    }

    companion object {
        private const val UNIQUE = "andsv-watchdog"

        /**
         * Register the watchdog. 15 minutes is WorkManager's minimum period. KEEP means repeated
         * calls (from app start, boot, and the service) don't reset the timer — they just ensure it
         * stays registered.
         */
        fun schedulePeriodic(context: Context) {
            val req = PeriodicWorkRequestBuilder<WatchdogWorker>(15, TimeUnit.MINUTES).build()
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(UNIQUE, ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}
