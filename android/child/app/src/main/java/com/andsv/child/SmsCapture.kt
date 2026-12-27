package com.andsv.child

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.provider.Telephony
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.Instant

/**
 * Captures SMS from the Telephony provider (all types: inbox, sent,
 * draft, outbox, failed, queued) as `message` events with source "sms".
 * Needs READ_SMS (query) and RECEIVE_SMS (instant trigger).
 *
 * First enable: backfills up to sms.backfillLimit newest messages.
 * After that: periodic reconcile over a lookback window behind the
 * watermark, plus an SMS_RECEIVED receiver and a provider content
 * observer (registered by AndsvService) for near-instant capture.
 *
 * Dedup/no-loss: deterministic clientId sms-<providerId>-<dateMs>;
 * confirmed state advances only when the main server accepts the id
 * (Store.confirmCaptureUploads). A message already queued or confirmed
 * is never re-queued; a queued copy lost before upload is re-queued by
 * the next reconcile while it is inside the lookback window.
 */
class SmsCapture(private val context: Context, private val store: Store) {

    /** True when a pass ran; false when skipped (unpaired / no permission / error). */
    suspend fun sync(): Boolean = withContext(Dispatchers.IO) {
        if (!store.hasAnyPairedDestination) return@withContext false
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            Diag.log(context, "sms", "READ_SMS not granted; SMS capture skipped")
            return@withContext false
        }
        val config = store.remoteConfig().sms
        try {
            if (!store.smsBackfillDone) {
                backfill(config.backfillLimit)
            } else {
                reconcile()
            }
            true
        } catch (e: SecurityException) {
            Diag.log(context, "sms", "SMS provider access denied; skipped")
            false
        } catch (e: Exception) {
            Diag.log(context, "sms", "SMS sync failed: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun backfill(limit: Int) {
        // Newest first so the limit keeps the most recent history.
        val rows = query(selection = null, args = null, sort = "${Telephony.Sms.DATE} DESC", limit = limit)
        val selected = SmsLogic.selectBackfill(rows, limit)
        if (!queue(selected)) return // unpaired mid-pass: retry whole backfill later
        // Watermark: newest message that exists, even beyond the backfill
        // limit, so reconcile never re-walks history older than the
        // backfill window. With limit 0 the watermark is "now": only
        // future messages are captured.
        val newest = rows.maxOfOrNull { it.dateMs }
        store.smsWatermarkMs = when {
            limit <= 0 -> System.currentTimeMillis()
            newest != null -> newest
            else -> System.currentTimeMillis()
        }
        store.smsBackfillDone = true
        Diag.log(context, "sms", "backfill queued from ${selected.size} message(s), limit $limit")
    }

    private fun reconcile() {
        val watermark = store.smsWatermarkMs
        val from = maxOf(0L, watermark - LOOKBACK_MS)
        val rows = query(
            selection = "${Telephony.Sms.DATE} >= ?",
            args = arrayOf(from.toString()),
            sort = "${Telephony.Sms.DATE} ASC",
            limit = RECONCILE_CAP,
        )
        val selected = SmsLogic.selectReconcile(rows, RECONCILE_CAP)
        if (!queue(selected)) return // unpaired mid-pass: watermark must not move
        // Advance only past rows actually processed. Oldest-first + cap
        // means a capped pass leaves the remainder for next time instead
        // of skipping it.
        val processedMax = selected.maxOfOrNull { it.dateMs }
        if (processedMax != null && processedMax > watermark) {
            store.smsWatermarkMs = processedMax
        }
    }

    /**
     * Queue rows that are neither confirmed nor already in the main
     * outbox. False only when nothing could be queued (unpaired), so the
     * caller does not advance backfill/watermark state past uncaptured
     * messages.
     */
    private fun queue(rows: List<SmsLogic.Row>): Boolean {
        if (rows.isEmpty()) return true
        val confirmed = store.confirmedCaptureState("sms").keys
        val queued = Outbox.getFor(context, store.mainDestination()).clientIdsWithPrefix("sms-")
        val toQueue = SmsLogic.toQueue(rows, confirmed, queued)
        if (toQueue.isEmpty()) return true
        val events = toQueue.map { row ->
            EventSink.CapturedEvent(
                kind = "message",
                capturedAt = Instant.ofEpochMilli(
                    if (row.dateMs > 0) row.dateMs else System.currentTimeMillis(),
                ).toString(),
                payload = JSONObject()
                    .put("app", "sms")
                    .put("source", "sms")
                    .put("address", row.address)
                    .put("body", row.body)
                    .put("text", row.body)
                    .put("sender", row.address)
                    .put("type", SmsLogic.typeName(row.typeInt))
                    .put("threadId", row.threadId)
                    .put("providerId", row.providerId)
                    .put("dateMs", row.dateMs),
                clientId = SmsLogic.clientId(row),
            )
        }
        val queuedOk = EventSink.events(context, events)
        if (queuedOk) {
            store.addPendingCapture(
                events.associate { event ->
                    event.clientId to CaptureStateLogic.encodePending(
                        CaptureStateLogic.Pending(
                            kind = "sms",
                            stateKey = event.clientId,
                            hash = "",
                            seq = store.nextCaptureSeq(),
                            extra = "",
                        ),
                    )
                },
            )
        }
        return queuedOk
    }

    private fun query(
        selection: String?,
        args: Array<String>?,
        sort: String,
        limit: Int,
    ): List<SmsLogic.Row> {
        if (limit <= 0) return emptyList()
        val projection = arrayOf(
            Telephony.Sms._ID,
            Telephony.Sms.ADDRESS,
            Telephony.Sms.BODY,
            Telephony.Sms.TYPE,
            Telephony.Sms.THREAD_ID,
            Telephony.Sms.DATE,
        )
        // LIMIT via sortOrder suffix is the portable provider route.
        val cursor = context.contentResolver.query(
            Telephony.Sms.CONTENT_URI, projection, selection, args, "$sort LIMIT $limit",
        ) ?: return emptyList()
        val rows = ArrayList<SmsLogic.Row>()
        cursor.use { c ->
            val idIdx = c.getColumnIndex(Telephony.Sms._ID)
            val addressIdx = c.getColumnIndex(Telephony.Sms.ADDRESS)
            val bodyIdx = c.getColumnIndex(Telephony.Sms.BODY)
            val typeIdx = c.getColumnIndex(Telephony.Sms.TYPE)
            val threadIdx = c.getColumnIndex(Telephony.Sms.THREAD_ID)
            val dateIdx = c.getColumnIndex(Telephony.Sms.DATE)
            while (c.moveToNext()) {
                rows.add(
                    SmsLogic.Row(
                        providerId = if (idIdx >= 0) c.getLong(idIdx) else 0L,
                        address = if (addressIdx >= 0) c.getString(addressIdx) ?: "" else "",
                        body = if (bodyIdx >= 0) c.getString(bodyIdx) ?: "" else "",
                        typeInt = if (typeIdx >= 0) c.getInt(typeIdx) else 0,
                        threadId = if (threadIdx >= 0) c.getLong(threadIdx) else 0L,
                        dateMs = if (dateIdx >= 0) c.getLong(dateIdx) else 0L,
                    ),
                )
            }
        }
        return rows
    }

    companion object {
        /** Re-check window behind the watermark, like the call-log lookback. */
        private const val LOOKBACK_MS = 7L * 24 * 60 * 60 * 1000
        private const val RECONCILE_CAP = 50_000
    }
}

/**
 * Instant SMS trigger. The provider row is written by the default SMS
 * app, not by us, and may land a moment after this broadcast; capturing
 * the PDU directly here would duplicate the provider event under a
 * different id and break deterministic dedup. So the receiver schedules
 * a short-delayed capture pass that reads the provider row (and the
 * periodic reconcile + content observer remain as backstops).
 */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        try {
            if (!Store(context).hasAnyPairedDestination) return
            CaptureWorker.scheduleSoon(context)
            SyncWorker.scheduleNow(context)
        } catch (_: Throwable) {
            // never throw from a system broadcast
        }
    }
}
