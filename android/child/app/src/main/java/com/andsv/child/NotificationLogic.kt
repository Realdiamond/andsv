package com.andsv.child

/**
 * Pure decision logic for every-notification capture, split out of
 * MessageListener so it can be unit-tested without Android.
 *
 * The rule RealDiamond asked for: EVERY notification is captured — every
 * post and every update, from every app, including group summaries and
 * generic ("3 new messages", title-only, empty) notifications, tagged as
 * such in the payload instead of dropped. Filtering only happens when the
 * parent explicitly turns it on (notifications.filteringEnabled); the
 * default is send everything.
 */
object NotificationLogic {

    /** Summary/generic roll-up texts ("3 new messages", "New message", …). */
    private val GENERIC_TEXT = Regex(
        "^(\\d+ new messages?|\\d+ messages? from \\d+ chats?|checking for new messages\\.?|" +
            "you have new messages|new message|\\d+ notifications?)$",
        RegexOption.IGNORE_CASE,
    )

    /**
     * A notification is "generic" when it carries no specific message
     * content: no title, text, big text, sub text or styled lines at all,
     * or only a roll-up line like "3 new messages". Generic notifications
     * are still captured (tagged isGeneric) unless filtering drops them.
     */
    fun isGeneric(
        title: String?,
        text: String?,
        bigText: String?,
        subText: String?,
        styledTexts: List<String>,
    ): Boolean {
        val parts = listOfNotNull(title, text, bigText, subText)
            .map { it.trim() }
            .filter { it.isNotEmpty() } + styledTexts.map { it.trim() }.filter { it.isNotEmpty() }
        if (parts.isEmpty()) return true
        // Only roll-up wording, nothing specific.
        return parts.all { GENERIC_TEXT.matches(it) }
    }

    fun isGenericText(text: String?): Boolean =
        !text.isNullOrBlank() && GENERIC_TEXT.matches(text.trim())

    enum class Decision { CAPTURE, DROP_OWN_APP, DROP_FEATURE_OFF, DROP_APP_FILTER, DROP_SUMMARY, DROP_GENERIC }

    /**
     * Should this notification be captured under [config]?
     * [isSummary] is the FLAG_GROUP_SUMMARY roll-up marker; [isGeneric] is
     * from [isGeneric]. Our own ongoing notice is never captured (it would
     * feed back into itself); the notifications feature toggle is the only
     * master off-switch besides explicit filtering.
     */
    fun decide(
        config: RemoteConfig,
        ownPackage: String,
        pkg: String,
        isSummary: Boolean,
        isGeneric: Boolean,
    ): Decision {
        if (pkg == ownPackage) return Decision.DROP_OWN_APP
        if (!config.features.notifications) return Decision.DROP_FEATURE_OFF
        val n = config.notifications
        if (!n.filteringEnabled) return Decision.CAPTURE
        if (!n.allApps && pkg !in n.apps) return Decision.DROP_APP_FILTER
        if (isSummary && !n.captureSummaries) return Decision.DROP_SUMMARY
        if (isGeneric && !n.captureGeneric) return Decision.DROP_GENERIC
        return Decision.CAPTURE
    }

    /**
     * In-app (VoIP) call detection from a notification, kept from the
     * original MessageListener: returns "missed"/"outgoing"/"incoming", or
     * null when this is not a call notification or it is still ringing
     * ("Incoming…") and we should wait for the terminal state.
     * Only known calling/messaging apps are considered, so the system
     * dialer's own call notification never double-logs a cellular call
     * that the call log already records.
     */
    private val CALL_RE = Regex(
        "(voice call|video call|missed call|incoming call|ongoing call|calling)",
        RegexOption.IGNORE_CASE,
    )

    val CALL_APPS = setOf(
        "com.whatsapp",
        "com.whatsapp.w4b",
        "org.telegram.messenger",
        "com.facebook.orca",
        "com.facebook.lite",
        "com.instagram.android",
        "com.snapchat.android",
        "com.discord",
        "com.viber.voip",
        "org.thoughtcrime.securesms",
    )

    fun callDirection(pkg: String, category: String?, text: String?): String? {
        if (pkg !in CALL_APPS) return null
        val t = text?.lowercase()?.trim() ?: ""
        val isCall = category == "call" || CALL_RE.containsMatchIn(t)
        if (!isCall) return null
        return when {
            t.contains("missed") -> "missed"
            t.contains("incoming") -> null // ringing; wait for the terminal state
            t.isEmpty() && category == "call" -> null // ringing, no text yet
            t.contains("outgoing") -> "outgoing"
            else -> "incoming" // ongoing / answered / generic call notification
        }
    }
}

/**
 * Time-windowed de-duplication for notification redelivery.
 *
 * Android re-posts the same notification as a chat updates, and
 * onNotificationPosted fires for updates too. The old fingerprint set
 * dropped a legitimate repeat forever (same sender, same text, same
 * original postTime — e.g. a second identical Snapchat alert). Now a
 * fingerprint (notification key + postTime + text) only suppresses an
 * identical redelivery that arrives within [windowMs] of the last accepted
 * one; the same content arriving later is a new capture.
 */
class NotificationDedup(private val maxEntries: Int = 500) {
    // fingerprint -> arrival time of last accepted capture, access-ordered.
    private val lastAccepted = object : LinkedHashMap<String, Long>(256, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean =
            size > maxEntries
    }

    /**
     * True when this delivery should be captured (and records it); false
     * when it is an identical redelivery inside the window. A window of 0
     * disables suppression entirely (every delivery captures).
     */
    @Synchronized
    fun shouldCapture(fingerprint: String, arrivalMs: Long, windowMs: Long): Boolean {
        if (windowMs > 0) {
            val last = lastAccepted[fingerprint]
            if (last != null && arrivalMs - last in 0..windowMs) return false
        }
        lastAccepted[fingerprint] = arrivalMs
        return true
    }

    companion object {
        /** Fingerprint for a plain notification: key + original postTime + text. */
        fun fingerprint(key: String?, pkg: String, postTimeMs: Long, title: String?, text: String?): String =
            "${key ?: pkg}|$postTimeMs|${title.orEmpty()}|${text.orEmpty()}"

        /** Fingerprint for one styled (MessagingStyle) line inside a notification. */
        fun styledFingerprint(
            key: String?,
            pkg: String,
            sender: String?,
            text: String,
            messageTimeMs: Long,
        ): String = "${key ?: pkg}|styled|${sender.orEmpty()}|$text|$messageTimeMs"
    }
}
