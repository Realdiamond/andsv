package com.andsv.child

/**
 * Pure chat-reader naming/app-list logic, split out of ChatReaderService so
 * it can be unit-tested without Android.
 */
object ReaderLogic {

    /**
     * Apps the accessibility reader reads by default. The parent can replace
     * this list through remote config (reader.apps). Facebook Lite is here
     * so Lite chats are read like Messenger's.
     */
    val DEFAULT_READER_APPS: List<String> = listOf(
        "com.whatsapp",                // WhatsApp
        "com.whatsapp.w4b",            // WhatsApp Business
        "org.telegram.messenger",      // Telegram
        "com.facebook.orca",           // Messenger
        "com.facebook.lite",           // Facebook Lite
        "com.instagram.android",       // Instagram (DMs)
        "com.snapchat.android",        // Snapchat (best-effort; the app resists capture)
        "com.zhiliaoapp.musically",    // TikTok
        "com.ss.android.ugc.trill",    // TikTok (alt region)
        "org.thoughtcrime.securesms",  // Signal
    )

    /**
     * Conversation-title view ids per app. Messenger (com.facebook.orca) and
     * Facebook Lite expose the thread name under several ids across
     * versions, so all known candidates are tried; junk candidates are
     * rejected by [cleanTitle] and the reader falls back sensibly (topmost
     * toolbar label, then an Unknown-chat session) — never merging a chat
     * under a chrome label.
     */
    val TITLE_IDS: Map<String, List<String>> = mapOf(
        "com.whatsapp" to listOf("com.whatsapp:id/conversation_contact_name"),
        "com.whatsapp.w4b" to listOf("com.whatsapp.w4b:id/conversation_contact_name"),
        "org.telegram.messenger" to listOf("org.telegram.messenger:id/action_bar_title"),
        "com.facebook.orca" to listOf(
            "com.facebook.orca:id/thread_title",
            "com.facebook.orca:id/conversation_title",
            "com.facebook.orca:id/title",
            "com.facebook.orca:id/toolbar_title",
            "com.facebook.orca:id/action_bar_title",
        ),
        "com.facebook.lite" to listOf(
            "com.facebook.lite:id/thread_title",
            "com.facebook.lite:id/conversation_title",
            "com.facebook.lite:id/title",
        ),
        "com.instagram.android" to listOf("com.instagram.android:id/thread_title"),
        "org.thoughtcrime.securesms" to listOf(
            "org.thoughtcrime.securesms:id/conversation_title",
        ),
    )

    /** Every known title id, for apps whose ids are not mapped above. */
    val ALL_TITLE_IDS: List<String> = TITLE_IDS.values.flatten().distinct()

    fun titleIdsFor(pkg: String): List<String> = TITLE_IDS[pkg] ?: ALL_TITLE_IDS

    /**
     * UI-chrome labels that are never a conversation name. Messenger in
     * particular puts "Close conversation" / "Thread details" where a title
     * lookup can land; filing messages under those merged unrelated chats.
     */
    private val JUNK_TITLES = setOf(
        "close conversation",
        "thread details",
        "conversation details",
        "details",
        "back",
        "search",
        "menu",
        "settings",
        "profile",
        "view profile",
        "audio call",
        "video call",
        "voice call",
        "call",
        "mute",
        "block",
        "report",
        "active now",
        "online",
        "typing…",
        "typing...",
        "messenger",
        "facebook",
        "chats",
        "new message",
        "message",
        "send",
        "attach",
        "emoji",
        "sticker",
        "gif",
        "photo",
        "camera",
        "more options",
        "options",
        "info",
        "about",
        "members",
        "add people",
        "create group",
    )

    fun isJunkTitle(raw: String?): Boolean {
        val t = raw?.trim()?.lowercase() ?: return true
        if (t.isEmpty()) return true
        if (t in JUNK_TITLES) return true
        // Presence lines ("Active 5m ago") are chrome, not a name.
        if (t.startsWith("active ") || t.startsWith("last seen")) return true
        return false
    }

    /** A usable conversation title, or null when [raw] is blank/junk chrome. */
    fun cleanTitle(raw: String?): String? {
        val t = raw?.trim() ?: return null
        if (t.isEmpty() || t.length > 120) return null
        if (isJunkTitle(t)) return null
        return t
    }

    /** First usable title among [candidates], or null (caller falls back). */
    fun chooseTitle(candidates: List<String?>): String? =
        candidates.firstNotNullOfOrNull { cleanTitle(it) }
}
