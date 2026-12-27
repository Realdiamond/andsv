package com.andsv.child

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CalendarContract
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.Instant

/**
 * Captures calendar instances inside [now-pastDays, now+futureDays] as
 * `calendar` events (source "calendar"). Needs READ_CALENDAR. Recurring
 * events expand to instances; each instance is keyed eventId:beginMs.
 * Only new/changed instances upload. An instance deleted while still
 * inside the window produces a removed marker; one that merely ages out
 * of the window is pruned from local state silently (not a deletion).
 * Confirmed state advances only on main-server acceptance (see
 * CaptureStateLogic).
 */
class CalendarCapture(private val context: Context, private val store: Store) {

    /** True when a pass ran; false when skipped (unpaired / no permission / error). */
    suspend fun sync(): Boolean = withContext(Dispatchers.IO) {
        if (!store.hasAnyPairedDestination) return@withContext false
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            Diag.log(context, "calendar", "READ_CALENDAR not granted; calendar capture skipped")
            return@withContext false
        }
        try {
            val config = store.remoteConfig().calendar
            val nowMs = System.currentTimeMillis()
            val windowStart = nowMs - config.pastDays * DAY_MS
            val windowEnd = nowMs + config.futureDays * DAY_MS
            val current = readInstances(windowStart, windowEnd)
            val confirmedRaw = store.confirmedCaptureState("calendar")
            val confirmedHashes = confirmedRaw.mapNotNull { (key, raw) ->
                val decoded = CaptureStateLogic.decodeConfirmed(raw) ?: return@mapNotNull null
                key to decoded.hash
            }.toMap()
            val diff = CalendarLogic.diff(current, confirmedHashes, windowStart, windowEnd)
            if (diff.pruneKeys.isNotEmpty()) {
                store.pruneConfirmedCaptureState("calendar", diff.pruneKeys)
            }
            val queued = Outbox.getFor(context, store.mainDestination())
                .clientIdsWithPrefix("calendar-")
            val now = Instant.now().toString()
            val events = ArrayList<EventSink.CapturedEvent>()
            val pending = LinkedHashMap<String, String>()

            for (instance in diff.changed) {
                if (instance.clientId in queued) continue
                events.add(
                    EventSink.CapturedEvent(
                        kind = "calendar",
                        capturedAt = now,
                        payload = payload(instance, removed = false),
                        clientId = instance.clientId,
                    ),
                )
                pending[instance.clientId] = CaptureStateLogic.encodePending(
                    CaptureStateLogic.Pending(
                        kind = "calendar",
                        stateKey = instance.key,
                        hash = instance.hash,
                        seq = store.nextCaptureSeq(),
                        // Last-known fields for a future removed marker.
                        extra = listOf(
                            instance.calendarId.toString(), instance.calendarName,
                            instance.title, instance.description, instance.location,
                            instance.endMs.toString(), instance.allDay.toString(),
                        ).joinToString("\u001F"),
                    ),
                )
            }

            for (key in diff.removedKeys) {
                val confirmed = CaptureStateLogic.decodeConfirmed(confirmedRaw[key]) ?: continue
                val clientId = CalendarLogic.removedClientId(key, confirmed.hash)
                if (clientId in queued) continue
                val eventId = key.substringBefore(':').toLongOrNull() ?: 0L
                val beginMs = CalendarLogic.beginMsOfKey(key) ?: 0L
                val extra = confirmed.extra.split("\u001F")
                events.add(
                    EventSink.CapturedEvent(
                        kind = "calendar",
                        capturedAt = now,
                        payload = JSONObject()
                            .put("source", "calendar")
                            .put("eventId", eventId)
                            .put("calendarId", extra.getOrElse(0) { "0" }.toLongOrNull() ?: 0L)
                            .put("calendarName", extra.getOrElse(1) { "" })
                            .put("title", extra.getOrElse(2) { "" })
                            .put("description", extra.getOrElse(3) { "" })
                            .put("location", extra.getOrElse(4) { "" })
                            .put("beginMs", beginMs)
                            .put("endMs", extra.getOrElse(5) { "" }.toLongOrNull() ?: beginMs)
                            .put("allDay", extra.getOrElse(6) { "false" } == "true")
                            .put("removed", true)
                            .put("hash", confirmed.hash),
                        clientId = clientId,
                    ),
                )
                pending[clientId] = CaptureStateLogic.encodePending(
                    CaptureStateLogic.Pending(
                        kind = "calendar",
                        stateKey = key,
                        hash = CaptureStateLogic.REMOVED,
                        seq = store.nextCaptureSeq(),
                        extra = confirmed.extra,
                    ),
                )
            }

            if (events.isNotEmpty() && EventSink.events(context, events)) {
                store.addPendingCapture(pending)
                Diag.log(
                    context, "calendar",
                    "queued ${diff.changed.size} changed, ${diff.removedKeys.size} removed instance(s)",
                )
            }
            true
        } catch (e: SecurityException) {
            Diag.log(context, "calendar", "calendar provider access denied; skipped")
            false
        } catch (e: Exception) {
            Diag.log(context, "calendar", "calendar sync failed: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun payload(instance: CalendarLogic.Instance, removed: Boolean): JSONObject =
        JSONObject()
            .put("source", "calendar")
            .put("eventId", instance.eventId)
            .put("calendarId", instance.calendarId)
            .put("calendarName", instance.calendarName)
            .put("title", instance.title)
            .put("description", instance.description)
            .put("location", instance.location)
            .put("beginMs", instance.beginMs)
            .put("endMs", instance.endMs)
            .put("allDay", instance.allDay)
            .put("removed", removed)
            .put("hash", instance.hash)

    private fun readInstances(windowStart: Long, windowEnd: Long): List<CalendarLogic.Instance> {
        val projection = arrayOf(
            CalendarContract.Instances.EVENT_ID,
            CalendarContract.Instances.CALENDAR_ID,
            CalendarContract.Instances.CALENDAR_DISPLAY_NAME,
            CalendarContract.Instances.TITLE,
            CalendarContract.Instances.DESCRIPTION,
            CalendarContract.Instances.EVENT_LOCATION,
            CalendarContract.Instances.BEGIN,
            CalendarContract.Instances.END,
            CalendarContract.Instances.ALL_DAY,
        )
        val cursor = CalendarContract.Instances.query(
            context.contentResolver, projection, windowStart, windowEnd,
        ) ?: return emptyList()
        val instances = ArrayList<CalendarLogic.Instance>()
        cursor.use { c ->
            fun idx(name: String) = c.getColumnIndex(name)
            val eventIdx = idx(CalendarContract.Instances.EVENT_ID)
            val calendarIdx = idx(CalendarContract.Instances.CALENDAR_ID)
            val calendarNameIdx = idx(CalendarContract.Instances.CALENDAR_DISPLAY_NAME)
            val titleIdx = idx(CalendarContract.Instances.TITLE)
            val descriptionIdx = idx(CalendarContract.Instances.DESCRIPTION)
            val locationIdx = idx(CalendarContract.Instances.EVENT_LOCATION)
            val beginIdx = idx(CalendarContract.Instances.BEGIN)
            val endIdx = idx(CalendarContract.Instances.END)
            val allDayIdx = idx(CalendarContract.Instances.ALL_DAY)
            while (c.moveToNext()) {
                instances.add(
                    CalendarLogic.Instance(
                        eventId = if (eventIdx >= 0) c.getLong(eventIdx) else 0L,
                        calendarId = if (calendarIdx >= 0) c.getLong(calendarIdx) else 0L,
                        calendarName = if (calendarNameIdx >= 0) c.getString(calendarNameIdx) ?: "" else "",
                        title = if (titleIdx >= 0) c.getString(titleIdx) ?: "" else "",
                        description = if (descriptionIdx >= 0) c.getString(descriptionIdx) ?: "" else "",
                        location = if (locationIdx >= 0) c.getString(locationIdx) ?: "" else "",
                        beginMs = if (beginIdx >= 0) c.getLong(beginIdx) else 0L,
                        endMs = if (endIdx >= 0) c.getLong(endIdx) else 0L,
                        allDay = allDayIdx >= 0 && c.getInt(allDayIdx) != 0,
                    ),
                )
            }
        }
        return instances
    }

    companion object {
        private const val DAY_MS = 24L * 60 * 60 * 1000
    }
}
