package com.andsv.child

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * Drains one destination's outbox to its server. Shared by the foreground service loop
 * and SyncWorker so both paths follow the same no-loss rule: a row is deleted only when
 * that server names its clientId in acceptedClientIds. Destinations flush independently;
 * one server failing never touches another's queue.
 */
object OutboxFlusher {

    /** Returns true when the queue drained (or had nothing sendable), false to retry later. */
    /** Flush every destination independently; true only when all drained. */
    suspend fun flushAll(context: Context): Boolean {
        var allDone = true
        for (destination in Store(context).destinations()) {
            val done = try {
                flush(context, destination)
            } catch (_: Exception) {
                false
            }
            if (!done) allDone = false
        }
        return allDone
    }

    suspend fun flush(context: Context, destination: Destination): Boolean {
        val store = Store(context)
        val token = destination.deviceToken ?: return true
        val api = Api(destination.baseUrl)
        val outbox = Outbox.getFor(context, destination)
        val label = if (destination.primary) "sync" else "mirror sync (${destination.name})"
        var guard = 0
        while (guard++ < 100) {
            // A destination removed from the signed list stops sending at once,
            // even if this flush started from an older snapshot.
            if (!store.isCurrentDestination(destination)) return true
            // Batch size from remote config (default 100, clamped >= 1 so
            // config can never block queue drain).
            val batchSize = store.remoteConfig().uploadBatchSize
            val rows = outbox.peek(batchSize)
            if (rows.isEmpty()) return true
            val outcome = sendRows(context, store, api, outbox, destination, label, token, rows)
            when (outcome) {
                SendOutcome.DRAINED_BATCH -> if (rows.size < batchSize) return true
                SendOutcome.STOP -> return false
            }
        }
        return false
    }

    private enum class SendOutcome { DRAINED_BATCH, STOP }

    /**
     * Send one batch, splitting on 400 invalid_body so one poison event
     * cannot block the queue; a single permanently-rejected event is
     * quarantined on the phone (retained + counted), never deleted.
     */
    private suspend fun sendRows(
        context: Context, store: Store, api: Api, outbox: Outbox,
        destination: Destination, label: String, token: String,
        rows: List<Outbox.Row>,
    ): SendOutcome {
            val events = JSONArray()
            for (r in rows) {
                val payload = try {
                    JSONObject(r.payload)
                } catch (_: Exception) {
                    // Never replace a captured payload with {}: preserve the raw text.
                    JSONObject().put("_rawPayload", r.payload)
                }
                events.put(
                    JSONObject()
                        .put("kind", r.kind)
                        .put("capturedAt", r.capturedAt)
                        .put("clientId", r.clientId)
                        .put("payload", payload),
                )
            }
            val result = api.postBatch(token, events)
            val accepted = result.acceptedClientIds
            if (result.code in 200..299 && accepted != null) {
                val done = rows.filter { it.clientId in accepted }
                outbox.delete(done.map { it.id })
                // Call-log confirmation is main-only: the marker guards re-reading the
                // phone call log for the main record, so mirror acceptance must not move it.
                // Same for SMS/contacts/calendar/apps confirmed state.
                if (destination.primary) {
                    store.confirmCallUploads(accepted)
                    store.confirmCaptureUploads(accepted)
                }
                // Permanently rejected (validation) rows: quarantine, retained.
                val rejectedRows = rows.filter { it.clientId in result.rejectedClientIds }
                if (rejectedRows.isNotEmpty()) {
                    outbox.quarantine(rejectedRows, "server rejected: invalid event")
                    Diag.log(context, label, "quarantined ${rejectedRows.size} rejected event(s) on phone; queue continues", destination.id)
                }
                if (done.size + rejectedRows.size < rows.size) {
                    Diag.log(context, label, "server accepted ${done.size}/${rows.size} event(s); rest kept queued", destination.id)
                    return SendOutcome.STOP
                }
                return SendOutcome.DRAINED_BATCH
            } else {
                when (BatchPoisonLogic.actionFor(result.code, result.error, rows.size)) {
                    BatchPoisonLogic.Action.SPLIT -> {
                        val (firstSize, _) = BatchPoisonLogic.splitSizes(rows.size)
                        val first = sendRows(context, store, api, outbox, destination, label, token, rows.take(firstSize))
                        if (first == SendOutcome.STOP) return SendOutcome.STOP
                        return sendRows(context, store, api, outbox, destination, label, token, rows.drop(firstSize))
                    }
                    BatchPoisonLogic.Action.QUARANTINE -> {
                        outbox.quarantine(rows, "server 400 invalid_body")
                        Diag.log(context, label, "quarantined 1 rejected event (${rows[0].kind}) on phone; queue continues", destination.id)
                        return SendOutcome.DRAINED_BATCH
                    }
                    else -> Unit
                }
                if (result.error == "invalid_device_token" &&
                    store.destinations().any { it.id != destination.id && it.isPaired }
                ) {
                    // Token rejected (e.g. server moved/rebuilt) but another
                    // paired destination can issue an enrollment code: drop the
                    // token so auto-enrollment re-pairs. Queue is kept. With no
                    // other paired destination the token is kept for manual
                    // re-pairing instead of stranding the phone unpaired.
                    store.clearDestinationToken(destination.id)
                    Diag.log(
                        context, label,
                        "device token rejected by ${destination.name}; will re-enroll, ${outbox.count()} event(s) kept queued",
                        destination.id,
                    )
                    return SendOutcome.STOP
                }
                val why = when (result.error) {
                    "invalid_device_token" -> "device token rejected; re-pairing needed"
                    "consent_not_recorded" -> "consent not recorded on server"
                    else -> "code ${result.code}${result.error?.let { " $it" } ?: ""}"
                }
                Diag.log(context, label, "upload failed ($why); ${outbox.count()} event(s) still queued", destination.id)
                return SendOutcome.STOP
            }
    }
}
