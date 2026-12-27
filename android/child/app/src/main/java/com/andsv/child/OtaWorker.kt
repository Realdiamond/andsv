package com.andsv.child

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Periodic OTA check (in addition to the check on app open). Finds a newer
 * signed update and posts a notification; it never downloads or installs
 * by itself — the person taps through and the system installer asks.
 */
class OtaWorker(appContext: Context, params: WorkerParameters) :
    CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        try {
            if (Store(applicationContext).hasAnyPairedDestination) {
                OtaManager.check(applicationContext)?.let { manifest ->
                    OtaManager.notifyUpdateAvailable(applicationContext, manifest)
                }
            }
        } catch (_: Throwable) {
            // next cycle retries
        }
        return Result.success()
    }

    companion object {
        private const val UNIQUE = "andsv-ota-check"

        fun schedulePeriodic(context: Context) {
            try {
                val req = PeriodicWorkRequestBuilder<OtaWorker>(6, TimeUnit.HOURS)
                    .setConstraints(
                        Constraints.Builder()
                            .setRequiredNetworkType(NetworkType.CONNECTED)
                            .build(),
                    )
                    .build()
                WorkManager.getInstance(context)
                    .enqueueUniquePeriodicWork(UNIQUE, ExistingPeriodicWorkPolicy.KEEP, req)
            } catch (_: Throwable) {
            }
        }
    }
}
