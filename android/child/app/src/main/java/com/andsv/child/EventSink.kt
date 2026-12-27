package com.andsv.child

import android.content.Context
import org.json.JSONObject
import java.util.UUID

/**
 * The single place every captured event goes. It writes the event to the local Outbox (never a
 * direct network call) and nudges the SyncWorker, which uploads buffered events whenever there is
 * a connection. Nothing is lost offline; a re-send is de-duplicated server-side by clientId.
 */
object EventSink {

    /** One event for [events] batch queueing. [clientId] is deterministic for capture kinds. */
    data class CapturedEvent(
        val kind: String,
        val capturedAt: String,
        val payload: JSONObject,
        val clientId: String,
    )

    private fun enqueue(context: Context, kind: String, capturedAt: String, payload: JSONObject, clientId: String? = null) {
        val store = Store(context)
        // Only buffer once the phone is paired somewhere — i.e. consent has been
        // recorded. Nothing before that. Any-paired (not just main) so capture
        // keeps queueing while a new main is still enrolling.
        if (!store.hasAnyPairedDestination) return
        val id = clientId ?: UUID.randomUUID().toString()
        // One copy per signed destination, same clientId; each server dedups
        // independently and each queue drains only on its own server's
        // confirmation. Unpaired destinations queue too, so enrollment later
        // drains the backlog. A destination added later starts queueing from
        // add time (no historical event backfill). Holding the pipeline lock
        // means a removal cannot interleave and resurrect a deleted queue.
        synchronized(Store.destinationLock) {
            for (destination in store.destinations()) {
                Outbox.getFor(context, destination).enqueue(id, kind, capturedAt, payload.toString())
            }
        }
        SyncWorker.scheduleNow(context)
    }

    /**
     * Queue many deterministic-id events at once (SMS backfill, contacts /
     * calendar sync): one destinations snapshot and one sync nudge for the
     * whole batch instead of one per event. Returns false when nothing was
     * queued because the phone is not paired anywhere yet, so callers do
     * not mark anything as captured.
     */
    fun events(context: Context, batch: List<CapturedEvent>): Boolean {
        if (batch.isEmpty()) return true
        val store = Store(context)
        if (!store.hasAnyPairedDestination) return false
        synchronized(Store.destinationLock) {
            val destinations = store.destinations()
            for (event in batch) {
                val payload = event.payload.toString()
                for (destination in destinations) {
                    Outbox.getFor(context, destination)
                        .enqueue(event.clientId, event.kind, event.capturedAt, payload)
                }
            }
        }
        SyncWorker.scheduleNow(context)
        return true
    }

    fun message(
        context: Context,
        app: String,
        sender: String?,
        text: String,
        capturedAt: String,
        source: String? = null,
        direction: String? = null,
        conversation: String? = null,
        appTime: String? = null,
        occurrence: Int = 0,
        // Every-notification capture tags: summaries and generic
        // notifications are captured and labelled, never dropped.
        isSummary: Boolean = false,
        isGeneric: Boolean = false,
        title: String? = null,
        bigText: String? = null,
        subText: String? = null,
    ) {
        val p = JSONObject().put("app", app).put("text", text)
        if (sender != null) p.put("sender", sender)
        if (source != null) p.put("source", source)
        if (direction != null) p.put("direction", direction)
        if (conversation != null) p.put("conversation", conversation)
        if (isSummary) p.put("isSummary", true)
        if (isGeneric) p.put("isGeneric", true)
        if (!title.isNullOrBlank()) p.put("title", title)
        if (!bigText.isNullOrBlank() && bigText != text) p.put("bigText", bigText)
        if (!subText.isNullOrBlank()) p.put("subText", subText)
        // The message's own in-app timestamp as shown in the app (e.g. "12:43 p.m."), when we could
        // read it — a stable identity for de-duplication.
        if (appTime != null) p.put("appTime", appTime)
        if (occurrence > 0) p.put("occurrence", occurrence)
        enqueue(context, "message", capturedAt, p)
    }

    /**
     * TESTING ONLY: one raw accessibility node, completely unfiltered — the exact text / content
     * description the reader saw, plus its view id, class and screen bounds. Tagged source "raw" so
     * it is easy to separate and never mixes into the chat or alert views.
     */
    fun raw(
        context: Context,
        app: String,
        text: String,
        desc: String,
        viewId: String,
        cls: String,
        bounds: String,
        capturedAt: String,
    ) {
        val p = JSONObject().put("app", app).put("source", "raw")
        if (text.isNotEmpty()) p.put("text", text)
        if (desc.isNotEmpty()) p.put("desc", desc)
        if (viewId.isNotEmpty()) p.put("viewId", viewId)
        if (cls.isNotEmpty()) p.put("class", cls)
        p.put("bounds", bounds)
        enqueue(context, "message", capturedAt, p)
    }

    fun call(
        context: Context,
        number: String?,
        name: String?,
        direction: String,
        durationSec: Long,
        capturedAt: String,
        app: String? = null,
        clientId: String? = null,
    ) {
        val p = JSONObject().put("direction", direction).put("durationSec", durationSec)
        if (number != null) p.put("number", number)
        if (name != null) p.put("name", name)
        // The app the call happened in (e.g. "com.whatsapp"); absent for a normal cellular call.
        if (app != null) p.put("app", app)
        enqueue(context, "call", capturedAt, p, clientId)
    }

    fun location(
        context: Context,
        lat: Double,
        lon: Double,
        accuracyM: Float?,
        capturedAt: String,
        place: String? = null,
    ) {
        val p = JSONObject().put("lat", lat).put("lon", lon)
        if (accuracyM != null) p.put("accuracyM", accuracyM.toDouble())
        // Human-readable area (e.g. "Ikeja, Lagos"), reverse-geocoded on the phone when available.
        if (place != null) p.put("place", place)
        // Remember for the status payload ("last location").
        try {
            Store(context).lastLocationJson = JSONObject(p.toString())
                .put("capturedAt", capturedAt).toString()
        } catch (_: Throwable) {
        }
        enqueue(context, "location", capturedAt, p)
    }

    /**
     * A status event through the outbox (never lost offline): foreground
     * app/window, battery, network, service states, last location,
     * configVersion and appVersion — see Permissions.asJson. Used by the
     * status_now command, foreground-change reporting and watchdog alerts
     * (payload carries an "alert" field for those).
     */
    fun status(context: Context, payload: JSONObject, capturedAt: String) {
        enqueue(context, "status", capturedAt, payload)
    }

    fun appUsage(context: Context, packageName: String, foregroundMs: Long, capturedAt: String) {
        val p = JSONObject().put("packageName", packageName).put("foregroundMs", foregroundMs)
        enqueue(context, "app_usage", capturedAt, p)
    }
}
