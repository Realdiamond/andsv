package com.andsv.child

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Flushes the Outbox to the server in batches whenever there is a connection. Events are deleted
 * locally only after the server confirms them; on any failure the work is retried with backoff,
 * so a dead zone just delays delivery instead of losing data.
 */
class SyncWorker(appContext: Context, params: WorkerParameters) :
    CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        // Keep the signed pipeline current first (fetch is throttled, enrollment
        // backs off), so a newly added destination can enroll and drain here even
        // if the foreground service is not running.
        try {
            ServerListSync.refresh(applicationContext)
        } catch (_: Exception) {
            // cached signed list keeps governing
        }
        // Flush every destination independently; retry if any is incomplete. A queue with
        // no token (destination not enrolled yet) counts as drained here, but its rows stay
        // queued until enrollment, so nothing captured meanwhile is lost.
        val allDone = try {
            OutboxFlusher.flushAll(applicationContext)
        } catch (_: Exception) {
            false
        }
        return if (allDone) Result.success() else Result.retry()
    }

    companion object {
        private const val UNIQUE_NOW = "andsv-sync"
        private const val UNIQUE_PERIODIC = "andsv-sync-periodic"

        private fun constraints() =
            Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** Flush as soon as there is a connection. Coalesces with any already-scheduled flush. */
        fun scheduleNow(context: Context) {
            // Retry base from remote config (WorkManager's own floor is
            // 10s); exponential backoff from there.
            val retryBaseSec = try {
                Store(context).remoteConfig().uploadRetryBaseSec.coerceAtLeast(10)
            } catch (_: Throwable) {
                30
            }
            val req = OneTimeWorkRequestBuilder<SyncWorker>()
                .setConstraints(constraints())
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, retryBaseSec.toLong(), TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE_NOW, ExistingWorkPolicy.KEEP, req)
        }

        /** Safety net: a periodic flush so nothing lingers if an immediate flush was ever missed. */
        fun schedulePeriodic(context: Context) {
            val req = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints())
                .build()
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(UNIQUE_PERIODIC, ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}
