package com.andsv.child

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.time.Instant
import java.util.Collections

/**
 * Captures EVERY notification — every post and every update
 * (onNotificationPosted fires for both), from every app, including group
 * summaries and generic notifications, which are tagged in the payload
 * (isSummary / isGeneric) instead of dropped. Filtering only happens when
 * the parent explicitly enables it in remote config
 * (notifications.filteringEnabled); the default is send everything.
 * See NotificationLogic for the pure decision/dedup rules.
 *
 * De-duplication only suppresses an identical redelivery (same
 * notification key + original postTime + text) arriving within
 * notifications.dedupWindowMs. A legitimate repeat — same sender, same
 * text, even the same original postTime — arriving later is captured.
 *
 * In-app (VoIP) calls are still detected and logged as `call` events.
 *
 * Requires the user to grant "Notification access" (the setup flow links
 * to it). Message text is a sensitive kind and is encrypted at rest by the
 * API.
 */
class MessageListener : NotificationListenerService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var store: Store

    private val dedup = NotificationDedup()

    private data class StyledLine(val sender: String?, val text: String, val timeMs: Long)

    // Notification keys for calls we've already logged. A call's notification updates in place
    // (ringing -> ongoing) under one key, so we log it once; when the call ends the notification is
    // removed (onNotificationRemoved) and the key is cleared, so the next call logs again.
    private val callSeen: MutableSet<String> = Collections.newSetFromMap(
        object : LinkedHashMap<String, Boolean>(128, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean =
                size > 200
        },
    )

    override fun onCreate() {
        super.onCreate()
        store = Store(this)
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        alive = true
    }

    override fun onListenerDisconnected() {
        alive = false
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        alive = false
        scope.cancel()
        super.onDestroy()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification) {
        // A system callback: any uncaught exception here would crash the whole app, so never throw.
        try {
            if (!store.hasAnyPairedDestination) return
            val pkg = sbn.packageName ?: return
            val config = store.remoteConfig()
            val notification = sbn.notification ?: return
            val extras = notification.extras
            val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim()
            val text = extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim()
            val bigText = extras?.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim()
            val subText = extras?.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim()
            // InboxStyle lines ("sender: message" per line) when present.
            val inboxLines = extras?.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
                ?.map { it.toString().trim() }?.filter { it.isNotEmpty() }
                ?: emptyList()
            val isSummary = (notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0

            // MessagingStyle: the real messages live in EXTRA_MESSAGES, each
            // with its own sender and timestamp. Collect them first so the
            // generic/filter decision sees the real content.
            val styled = ArrayList<StyledLine>()
            val styledRaw = extras?.getParcelableArray(Notification.EXTRA_MESSAGES)
            if (!styledRaw.isNullOrEmpty()) {
                for (item in styledRaw) {
                    val b = item as? android.os.Bundle ?: continue
                    val mText = b.getCharSequence("text")?.toString()?.trim()
                    if (mText.isNullOrBlank()) continue
                    val mSender = b.getCharSequence("sender")?.toString() ?: title
                    val mTime = b.getLong("time", sbn.postTime)
                    styled.add(StyledLine(mSender, mText, mTime))
                }
            }

            val generic = NotificationLogic.isGeneric(
                title, text, bigText, subText,
                styled.map { it.text } + inboxLines,
            )
            val nowMs = System.currentTimeMillis()
            val windowMs = config.notifications.dedupWindowMs

            // In-app (VoIP) calls — WhatsApp, Messenger, etc. — never reach Android's system call
            // log, so the only way to log them is from their notifications. Detect and record them
            // as `call` events (tagged with the app). Logged once per call via the notification
            // key, cleared when the call notification is removed (call ended). The call
            // notification itself is also captured below as a notification, so nothing is lost
            // either way; the calls feature toggle only gates the call event.
            val callText = text ?: bigText
            val dir = if (config.features.calls) {
                NotificationLogic.callDirection(pkg, notification.category, callText)
            } else {
                null
            }
            var isNewCall = false
            if (dir != null && pkg != packageName) {
                val key = sbn.key ?: "$pkg|$title|$dir"
                isNewCall = synchronized(callSeen) { callSeen.add(key) }
                if (isNewCall) {
                    lastCaptureAtMs = nowMs
                    val capturedAt = Instant.now().toString()
                    scope.launch {
                        EventSink.call(applicationContext, null, title, dir, 0, capturedAt, app = pkg)
                    }
                }
            }

            // Notification capture decision (filtering / feature toggle).
            // Call detection above runs regardless, so turning notification
            // filtering on never loses VoIP call logging.
            when (NotificationLogic.decide(config, packageName, pkg, isSummary, generic)) {
                NotificationLogic.Decision.CAPTURE -> Unit
                else -> return
            }
            // An ongoing call notification updates its timer text every
            // second; capture it once (above, as a call + first
            // notification), not once per tick.
            if ((dir == "incoming" || dir == "outgoing") && !isNewCall) return

            if (styled.isNotEmpty()) {
                for (line in styled) {
                    val fingerprint = NotificationDedup.styledFingerprint(
                        sbn.key, pkg, line.sender, line.text, line.timeMs,
                    )
                    if (!dedup.shouldCapture(fingerprint, nowMs, windowMs)) continue
                    lastCaptureAtMs = nowMs
                    val capturedAt = Instant.ofEpochMilli(
                        if (line.timeMs > 0) line.timeMs else nowMs,
                    ).toString()
                    scope.launch {
                        EventSink.message(
                            applicationContext, pkg, line.sender, line.text, capturedAt,
                            source = "notification",
                            isSummary = isSummary,
                            isGeneric = generic && NotificationLogic.isGenericText(line.text),
                            title = title, bigText = bigText, subText = subText,
                        )
                    }
                }
                return
            }

            // Plain notification: keep title/text/bigText/subText and any
            // inbox lines. The captured text is the most specific content
            // available; a completely empty notification is still captured
            // (tagged generic) with a placeholder so the event is readable.
            val body = when {
                !text.isNullOrBlank() -> text
                !bigText.isNullOrBlank() -> bigText
                inboxLines.isNotEmpty() -> inboxLines.joinToString("\n")
                !subText.isNullOrBlank() -> subText
                !title.isNullOrBlank() -> title
                else -> "[notification]"
            }
            val fingerprint = NotificationDedup.fingerprint(sbn.key, pkg, sbn.postTime, title, body)
            if (!dedup.shouldCapture(fingerprint, nowMs, windowMs)) return
            lastCaptureAtMs = nowMs
            val capturedAt = Instant.ofEpochMilli(
                if (sbn.postTime > 0) sbn.postTime else nowMs,
            ).toString()
            scope.launch {
                EventSink.message(
                    applicationContext, pkg, title, body, capturedAt,
                    source = "notification",
                    isSummary = isSummary,
                    isGeneric = generic,
                    title = title, bigText = bigText, subText = subText,
                )
            }
        } catch (_: Throwable) {
            // Ignore a single odd notification rather than crashing.
        }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification) {
        try {
            synchronized(callSeen) { callSeen.remove(sbn.key) }
        } catch (_: Throwable) {
            // ignore
        }
        super.onNotificationRemoved(sbn)
    }

    companion object {
        // Whether the notification listener is actually bound and running (Samsung can kill it while
        // the permission still shows "on"), and when it last captured something.
        @Volatile
        var alive = false

        @Volatile
        var lastCaptureAtMs = 0L
    }
}
