package com.andsv.child

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.time.Instant
import java.util.Collections

/**
 * Reads messages from the screen when a chat is open in a supported messaging app, using the
 * Accessibility API. Captures both sides of a conversation as it is viewed/scrolled — more than
 * notifications, but only what is actually on screen (not archived or unopened chats).
 *
 * For each on-screen message it also works out the *direction* from where the bubble sits: every
 * chat app draws messages you received on the left and messages you sent on the right, so a bubble
 * whose horizontal centre is past the screen midpoint is "out" (sent), otherwise "in" (received).
 * That lets the dashboard render a real left/right chat transcript grouped by conversation.
 *
 * Media (photos, voice notes, video, stickers, documents) has no readable text, so it is captured
 * as a labelled placeholder from the element's content description — the actual media is only
 * visible through the live screen view, not here.
 *
 * This is best-effort and depends on each app's on-screen layout; it may need tuning per app
 * version. Reported as `message` events with source "chat".
 *
 * When the conversation title cannot be found, the screen is NOT thrown away: if it looks like
 * an open conversation (a message composer at the bottom of the screen), the lines are saved
 * under an "Unknown chat" session instead (see [UnknownChatSessions]). A missing title used to
 * discard a whole night of chats; unknown is always better than lost, and never guessed — an
 * untitled capture is never filed under the last known title.
 */
class ChatReaderService : AccessibilityService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var store: Store

    // Sessions for untitled captures (see UnknownChatSessions): one label per continuous
    // stretch of title-less reading, so two chats never share a pile.
    private val unknownSessions = UnknownChatSessions()
    // Whether the screen currently being read has a message composer at the bottom — the
    // signal that it is an open conversation, not a chat list or feed. Set by collectLines.
    private var composerOnScreen = false

    // Bounded LRU of recently reported message fingerprints, to avoid re-sending the same visible
    // messages on every scroll/update.
    private val recent: MutableSet<String> = Collections.newSetFromMap(
        object : LinkedHashMap<String, Boolean>(512, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean =
                size > 500
        },
    )

    /**
     * One captured on-screen line: the display text, its side ("in"/"out"), its top screen
     * coordinate (used to pair a message with the time label beside it), whether it is itself a
     * time label, and a dedup key.
     */
    private data class Line(
        val text: String,
        val direction: String,
        val top: Int = 0,
        val isTime: Boolean = false,
        val key: String = text,
    )

    /** One raw accessibility node: text, content-description, view id, class and screen bounds. */
    private data class RawNode(
        val text: String,
        val desc: String,
        val viewId: String,
        val cls: String,
        val bounds: String,
    )

    /** Walk the whole tree and record EVERY node that carries text or a content description. */
    private fun collectRaw(node: AccessibilityNodeInfo?, out: MutableList<RawNode>) {
        if (node == null) return
        val text = node.text?.toString()?.trim().orEmpty()
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        if (text.isNotEmpty() || desc.isNotEmpty()) {
            val r = Rect()
            node.getBoundsInScreen(r)
            out.add(
                RawNode(
                    text,
                    desc,
                    node.viewIdResourceName.orEmpty(),
                    node.className?.toString().orEmpty(),
                    "${r.left},${r.top},${r.right},${r.bottom}",
                ),
            )
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i)
            collectRaw(child, out)
            child?.recycle()
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        store = Store(this)
        instance = this
    }

    // ---- Remote control (driven by the live-screen viewer via ScreenService) ----

    /** Perform a tap at screen coordinates. */
    fun tap(x: Float, y: Float) {
        val path = Path().apply { moveTo(x, y) }
        val stroke = GestureDescription.StrokeDescription(path, 0, 50)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    /** Swipe / scroll from one point to another over the given duration (ms). */
    fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long) {
        val path = Path().apply {
            moveTo(x1, y1)
            lineTo(x2, y2)
        }
        val d = durationMs.coerceIn(20L, 2000L)
        val stroke = GestureDescription.StrokeDescription(path, 0, d)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    /** Long-press at a point (600ms hold). */
    fun longPress(x: Float, y: Float) {
        val path = Path().apply { moveTo(x, y) }
        val stroke = GestureDescription.StrokeDescription(path, 0, 600)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    /** Type text into the currently focused editable field (appends to what's there). */
    fun typeText(text: String) {
        val root = rootInActiveWindow ?: return
        try {
            val node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                ?: root.findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY)
            if (node != null && node.isEditable) {
                val existing = node.text?.toString() ?: ""
                val args = Bundle().apply {
                    putCharSequence(
                        AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                        existing + text,
                    )
                }
                node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            }
            node?.recycle()
        } catch (_: Throwable) {
        } finally {
            try {
                root.recycle()
            } catch (_: Throwable) {
            }
        }
    }

    /** Hardware-button equivalents: Back / Home / Recents. */
    fun globalKey(key: String) {
        when (key) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || !::store.isInitialized) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName) return

        trackForeground(pkg, event)

        // App limits: if a blocked app comes to the foreground, send the user back to home.
        if (pkg in store.blockedApps) {
            performGlobalAction(GLOBAL_ACTION_HOME)
            return
        }

        val config = store.remoteConfig()
        if (!config.features.chatReader) return
        if (pkg !in config.readerApps) return
        if (!store.hasAnyPairedDestination) return
        readWindow(pkg)
    }

    /**
     * Current-activity tracking for the status payload: foreground app and
     * window title (when readable), reported on change, throttled to at
     * most one status event a minute so app-switching cannot flood the
     * outbox.
     */
    private fun trackForeground(pkg: String, event: AccessibilityEvent) {
        try {
            // Window title only from window-state changes: content-change
            // event text is message content, not a title.
            val title = if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
                event.text?.firstOrNull()?.toString()?.trim()
                    ?.takeIf { it.isNotEmpty() }?.take(120)
                    ?: event.contentDescription?.toString()?.trim()
                        ?.takeIf { it.isNotEmpty() }?.take(120)
            } else {
                null
            }
            val changed = pkg != foregroundPackage ||
                (title != null && title != foregroundWindowTitle)
            foregroundPackage = pkg
            if (title != null) foregroundWindowTitle = title
            foregroundSeenAtMs = System.currentTimeMillis()
            if (!changed || !store.hasAnyPairedDestination) return
            val now = System.currentTimeMillis()
            if (now - lastForegroundEmitMs < FOREGROUND_EMIT_THROTTLE_MS) return
            lastForegroundEmitMs = now
            scope.launch {
                try {
                    val payload = Permissions.asJson(applicationContext)
                        .put("reason", "foreground_change")
                    EventSink.status(
                        applicationContext, payload,
                        Instant.now().toString(),
                    )
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
        }
    }

    /**
     * capture_now: read the current screen immediately (when it is a
     * reader app and the chat-reader feature is on). Returns true when a
     * read was attempted; the caller still takes a location fix and
     * flushes either way.
     */
    fun captureNow(): Boolean {
        if (!::store.isInitialized) return false
        return try {
            val root = rootInActiveWindow ?: return false
            val pkg = try {
                root.packageName?.toString()
            } finally {
                try { root.recycle() } catch (_: Throwable) {}
            } ?: return false
            foregroundPackage = pkg
            foregroundSeenAtMs = System.currentTimeMillis()
            val config = store.remoteConfig()
            if (!config.features.chatReader || pkg !in config.readerApps) return false
            if (!store.hasAnyPairedDestination) return false
            readWindow(pkg)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun readWindow(pkg: String) {

        // Reading the screen tree is best-effort and touches app-specific layouts; never let a hiccup
        // here (a recycled node, an odd layout) crash the whole app process.
        try {
            val root = rootInActiveWindow ?: return
            // The active window must actually belong to the messaging app. Without this, when the
            // launcher, recent-apps screen or another app is on top, we'd read ITS text (home-screen
            // icons, app names, feed tiles) and mis-file it under this messaging app. Real testing
            // showed that is where almost all the junk came from.
            if (root.packageName?.toString() != pkg) {
                root.recycle()
                return
            }
            // RAW CAPTURE (testing only): send EVERY on-screen text node and content description
            // with zero filtering — no UI-noise drop, no de-dup, no title gate, no media relabel —
            // plus each node's view-id, class and screen position, so we can see exactly what the
            // accessibility tree exposes per app and design real extraction from it.
            if (RAW_CAPTURE) {
                val raws = ArrayList<RawNode>()
                try {
                    collectRaw(root, raws)
                } finally {
                    try {
                        root.recycle()
                    } catch (_: Throwable) {
                    }
                }
                if (raws.isEmpty()) return
                lastCaptureAtMs = System.currentTimeMillis()
                scope.launch {
                    for (r in raws) {
                        EventSink.raw(
                            applicationContext, pkg, r.text, r.desc, r.viewId, r.cls, r.bounds,
                            Instant.now().toString(),
                        )
                    }
                }
                return
            }
            var chatName: String?
            val lines = ArrayList<Line>()
            var isUnknown = false
            try {
                val winBounds = Rect()
                root.getBoundsInScreen(winBounds)
                val midX = if (winBounds.width() > 0) winBounds.centerX() else 540
                composerOnScreen = false
                collectLines(root, winBounds, lines)
                // The conversation name: the exact title view-id, else (if the app changed its ids)
                // the topmost short label on screen, which is the contact name in the toolbar.
                val foundTitle = extractTitle(root, pkg) ?: topTitle(lines, winBounds)
                chatName = foundTitle
                isUnknown = foundTitle.isNullOrBlank()
                if (isUnknown) {
                    // No readable conversation title — but the screen may still be an open
                    // conversation, and dropping it is how a whole night of chats was lost.
                    // Log it (throttled) so it stays diagnosable, then save the lines under
                    // an "Unknown chat" session instead of throwing them away — unless the
                    // screen has no message composer, which means it is a chat list, a feed
                    // or settings, whose rows are not messages.
                    val now = System.currentTimeMillis()
                    if (lines.size > 3 && now - lastTitleMissMs > 60_000) {
                        lastTitleMissMs = now
                        Diag.log(applicationContext, "chat", "in $pkg but no conversation title (${lines.size} lines on screen)")
                        if (DIAG_TITLE_DUMP) dumpTitleArea(root, pkg, winBounds)
                    }
                    if (!UnknownChatSessions.shouldSaveUnknown(composerOnScreen, lines.size)) {
                        return
                    }
                    chatName = unknownSessions.labelFor(pkg, now)
                }
            } finally {
                try {
                    root.recycle()
                } catch (_: Throwable) {
                }
            }
            if (lines.isEmpty()) return
            val name = chatName ?: return

            // The on-screen time labels ("12:43 p.m.", "Yesterday 1:47 PM"), handled separately so
            // each can be paired to the message it belongs to instead of being captured as a message.
            val times = lines.filter { it.isTime }
            val fresh = ArrayList<Triple<Line, String?, Int>>()
            // Count identical messages visible on this screen: "ok" sent twice in the same minute
            // is two messages, not a duplicate. The occurrence number is part of the identity, so
            // re-reading the same screen still de-duplicates but legitimate repeats are kept.
            val seenOnScreen = HashMap<String, Int>()
            synchronized(recent) {
                for (l in lines) {
                    if (l.isTime) continue
                    if (l.text == name || l.text.length > 1000 || NOISE.matches(l.text)) continue
                    // Pair the message with the nearest time label at or just below it, same side —
                    // that is the message's own in-app timestamp.
                    val appTime = times
                        .filter { it.direction == l.direction && it.top >= l.top - 24 }
                        .minByOrNull { it.top - l.top }
                        ?.text
                    // Dedup key folds in the in-app time, so a re-read of the same message (even the
                    // accessibility tree's duplicated node) is sent once. This is the secure rule:
                    // same text + same in-app time + same chat = the same message. Untitled lines
                    // use a fixed placeholder instead of the session label, so the same screen
                    // re-read after a session rolls over is not sent twice.
                    val keyChat = if (isUnknown) UnknownChatSessions.UNKNOWN_KEY else name
                    val baseKey = UnknownChatSessions.dedupBaseKey(pkg, keyChat, l.direction, l.key, appTime)
                    val occurrence = seenOnScreen.getOrDefault(baseKey, 0)
                    seenOnScreen[baseKey] = occurrence + 1
                    if (recent.add("$baseKey#$occurrence")) fresh.add(Triple(l, appTime, occurrence))
                }
            }
            if (fresh.isEmpty()) return

            lastCaptureAtMs = System.currentTimeMillis()
            scope.launch {
                for ((l, appTime, occurrence) in fresh) {
                    val sender = if (l.direction == "out") "You" else name
                    EventSink.message(
                        applicationContext, pkg, sender, l.text, Instant.now().toString(),
                        source = "chat", direction = l.direction, conversation = name,
                        appTime = appTime, occurrence = occurrence,
                    )
                }
            }
        } catch (_: Throwable) {
            // best-effort screen reading — swallow and wait for the next event
        }
    }

    override fun onInterrupt() {}

    override fun onDestroy() {
        if (instance === this) instance = null
        scope.cancel()
        super.onDestroy()
    }

    /**
     * Fallback conversation name when the title view-id can't be read: the topmost short text label
     * on screen (the contact name sits in the toolbar at the very top), excluding time stamps.
     */
    private fun topTitle(lines: List<Line>, win: Rect): String? {
        val cut = win.top + (win.height() * 0.25).toInt()
        return lines
            .filter {
                !it.isTime && it.text.length in 1..60 && it.top <= cut &&
                    !NOISE.matches(it.text) && ReaderLogic.cleanTitle(it.text) != null
            }
            .minByOrNull { it.top }
            ?.let { ReaderLogic.cleanTitle(it.text) }
    }

    private fun extractTitle(root: AccessibilityNodeInfo, pkg: String): String? {
        // Per-app title ids (Messenger com.facebook.orca and Facebook Lite
        // included). Junk chrome labels ("Close conversation", "Thread
        // details", …) are rejected so chats are never filed — or merged —
        // under them; the caller falls back to the toolbar label, then to
        // an Unknown-chat session.
        val candidates = ArrayList<String?>()
        for (id in ReaderLogic.titleIdsFor(pkg)) {
            val nodes = root.findAccessibilityNodeInfosByViewId(id) ?: continue
            for (n in nodes) {
                candidates.add(n.text?.toString())
                candidates.add(n.contentDescription?.toString())
                n.recycle()
            }
            ReaderLogic.chooseTitle(candidates)?.let { return it }
        }
        return ReaderLogic.chooseTitle(candidates)
    }

    /**
     * Diagnostic only (DIAG_TITLE_DUMP): log the nodes in the toolbar band so the real title
     * node can be found. The full raw stream is no longer stored server-side (the Worker acks
     * it without writing, to keep the D1 write budget), so this compact dump through the
     * diagnostics log is the working channel — the lines land in the next status report and
     * show in the dashboard Diagnostics panel. Kept to the toolbar band and a few lines, and
     * only text the title itself would carry (a contact name), never message content.
     */
    private fun dumpTitleArea(root: AccessibilityNodeInfo, pkg: String, win: Rect) {
        val cut = win.top + (win.height() * 0.10).toInt()
        val lines = ArrayList<String>()
        collectTitleNodes(root, cut, lines)
        for (l in lines.take(6)) {
            Diag.log(applicationContext, "rawtitle", "[$pkg] $l")
        }
    }

    private fun collectTitleNodes(node: AccessibilityNodeInfo?, cut: Int, out: MutableList<String>) {
        if (node == null) return
        val r = Rect()
        node.getBoundsInScreen(r)
        if (r.top <= cut) {
            val text = node.text?.toString()?.trim().orEmpty()
            val desc = node.contentDescription?.toString()?.trim().orEmpty()
            val id = node.viewIdResourceName?.substringAfterLast('/').orEmpty()
            val cls = node.className?.toString()?.substringAfterLast('.').orEmpty()
            val shown = text.ifEmpty { desc }
            if (shown.isNotEmpty() || id.isNotEmpty()) {
                out.add("y=${r.top} \"${shown.take(40)}\" $id $cls".trim())
            }
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i)
            collectTitleNodes(child, cut, out)
            child?.recycle()
        }
    }

    /**
     * Walk the tree. For each leaf TextView, capture its text and which side of the screen it sits
     * on. For media elements (recognised by content description), capture a labelled placeholder.
     */
    private fun collectLines(node: AccessibilityNodeInfo?, win: Rect, out: MutableList<Line>) {
        if (node == null) return
        val cls = node.className?.toString().orEmpty()
        val isEditable = cls.contains("EditText", ignoreCase = true) || node.isEditable
        val desc = node.contentDescription?.toString()?.trim()
        val r = Rect()
        node.getBoundsInScreen(r)
        // A message composer sits at the bottom of an open conversation (the chat list's
        // search box is at the top, so it does not count). This is what tells an untitled
        // conversation screen apart from a list or feed.
        if (isEditable && r.top > win.top + (win.height() * 0.6).toInt()) {
            composerOnScreen = true
        }
        // Side by edge gaps, not centre: a long incoming bubble stretches past the centre but its
        // left gap is still the small one; a long outgoing bubble's right gap is the small one.
        val leftGap = r.left - win.left
        val rightGap = win.right - r.right
        val side = if (leftGap <= rightGap) "in" else "out"

        if (node.childCount == 0) {
            val t = node.text?.toString()?.trim()
            if (!t.isNullOrBlank() && !isEditable) {
                // Capture text from ANY leaf class — some apps (e.g. TikTok) render message bubbles
                // with obfuscated class names, not "TextView", so a TextView-only check misses them.
                out.add(Line(t, side, top = r.top, isTime = TIME_RE.matches(t)))
            } else if (!desc.isNullOrBlank()) {
                val media = mediaLabel(desc)
                if (media != null) {
                    out.add(Line(media, side, top = r.top, key = desc))
                } else if (!isEditable && desc.length in 1..1000 && !CHROME_DESC.containsMatchIn(desc)) {
                    // Some apps (Messenger) expose bubble text only as a content description.
                    out.add(Line(desc, side, top = r.top))
                }
            }
        } else if (!desc.isNullOrBlank() && !cls.contains("TextView", ignoreCase = true)) {
            // A media bubble (image/voice container) often carries its label on a parent view.
            mediaLabel(desc)?.let { out.add(Line(it, side, top = r.top, key = desc)) }
        }

        for (i in 0 until node.childCount) {
            val child = node.getChild(i)
            collectLines(child, win, out)
            child?.recycle()
        }
    }

    private fun sideOf(node: AccessibilityNodeInfo, midX: Int): String {
        val r = Rect()
        node.getBoundsInScreen(r)
        return if (r.centerX() >= midX) "out" else "in"
    }

    /** Maps a content description to a clean media placeholder, or null if it is not a media bubble. */
    private fun mediaLabel(desc: String): String? {
        val d = desc.lowercase()
        // Skip chrome that happens to contain media words (header call buttons, the contact avatar).
        if (d.contains("call") || d.contains("profile") || d.contains("avatar")) return null
        return when {
            d.contains("voice message") || d.contains("audio message") || d.contains("voice note") -> "🎤 Voice message"
            d.contains("sticker") -> "💟 Sticker"
            d.contains("gif") -> "🎬 GIF"
            d.contains("video") -> "🎥 Video"
            d.contains("photo") || d.contains("image") || d.contains("picture") -> "📷 Photo"
            d.contains("document") || d.contains("file attached") -> "📎 Document"
            else -> null
        }
    }

    companion object {
        // The running service, so ScreenService can dispatch remote taps through accessibility.
        // A non-null instance also means the accessibility service is actually bound and running
        // (Samsung can kill it while the permission still shows "on").
        @Volatile
        var instance: ChatReaderService? = null

        // When the reader last captured a chat line, so the dashboard can tell "running but quiet"
        // from "stopped".
        @Volatile
        var lastCaptureAtMs = 0L

        // Throttle for the "no conversation title" diagnostic, so it logs at most once a minute.
        @Volatile
        private var lastTitleMissMs = 0L

        // TESTING ONLY: when true, the reader sends every on-screen text node unfiltered (see the
        // RAW CAPTURE block above) instead of the normal filtered message capture. Set false for
        // the real product build. Note the server no longer stores this stream (it acks the
        // events without writing them), so flipping this on its own shows nothing anywhere —
        // use DIAG_TITLE_DUMP for diagnosis instead.
        const val RAW_CAPTURE = false

        // DIAGNOSTIC ONLY: when true, a title miss also logs the nodes in the toolbar band
        // (text, view id, class, position) to the diagnostics log, so the real title node can
        // be found. Off in the product build; enabled only in the separate diagnostic build.
        const val DIAG_TITLE_DUMP = false

        // Default reader apps live in ReaderLogic.DEFAULT_READER_APPS
        // (WhatsApp, Telegram, Messenger, Facebook Lite, Instagram,
        // Snapchat, TikTok, Signal); remote config reader.apps replaces
        // the list.

        /** Foreground app last seen by the accessibility service. */
        @Volatile
        var foregroundPackage: String? = null

        /** Foreground window title last seen, when readable. */
        @Volatile
        var foregroundWindowTitle: String? = null

        @Volatile
        var foregroundSeenAtMs = 0L

        @Volatile
        private var lastForegroundEmitMs = 0L

        private const val FOREGROUND_EMIT_THROTTLE_MS = 60_000L
        // A message's own in-app time label, e.g. "12:43 p.m.", "1:20 p.m.", "Yesterday 1:47 PM",
        // "12:06". Captured and paired to its message (NOT dropped) so de-dup can use it. The space
        // before am/pm may be a normal or a narrow no-break space ( ).
        private val TIME_RE = Regex(
            "^(today|yesterday|mon|tue|wed|thu|fri|sat|sun[a-z]*)?[,\\s\\u202f]*" +
                "\\d{1,2}:\\d{2}([\\s\\u202f]*[aApP]\\.?[mM]\\.?)?$",
            RegexOption.IGNORE_CASE,
        )
        // On-screen text that is UI chrome, not a message — dropped before sending. Time labels are
        // NOT here anymore (they are paired to messages via TIME_RE); only non-message chrome.
        // Content descriptions that are UI chrome, not message text.
        private val CHROME_DESC = Regex(
            "(button|profile|avatar|call|search|menu|settings|back|send|attach|emoji|sticker picker|photo picker|voice message button)",
            RegexOption.IGNORE_CASE,
        )
        private val NOISE = Regex(
            "^(online|typing…|typing\\.\\.\\.|\\d+ unread messages?|\\d+ new messages?|" +
                "checking for new messages\\.?|\\d+ messages? from \\d+ chats?|today|yesterday|" +
                "monday|tuesday|wednesday|thursday|friday|saturday|sunday|" +
                "chats|calls|updates|communities|status|reels)$",
            RegexOption.IGNORE_CASE,
        )
        // Chat title (contact/group name) view ids live in
        // ReaderLogic.TITLE_IDS, per app, Messenger/Facebook Lite included.
    }
}
