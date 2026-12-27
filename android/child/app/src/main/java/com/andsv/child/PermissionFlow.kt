package com.andsv.child

/**
 * Pure state logic for the guided "accept everything" permission flow,
 * split out of PairingActivity so it can be unit-tested without Android.
 *
 * The flow is resumable by construction: state is always recomputed from
 * the phone's actual grants, never from a saved "step number", so leaving
 * halfway (or granting something in Settings by hand) and coming back
 * shows correct checkmarks and the true next step. It is reachable on
 * first open and later (banner + setup entry) whenever anything is
 * ungranted — not only during pairing.
 */
object PermissionFlow {

    /** One setup step. [specialAccess] steps deep-link to a Settings screen
     *  (Android allows no in-app dialog for them); the rest are runtime
     *  permission requests. */
    enum class Step(val specialAccess: Boolean) {
        NOTIFICATIONS_RUNTIME(false),
        LOCATION(false),
        BACKGROUND_LOCATION(true),
        MEDIA(false),
        CALL_LOG(false),
        SMS(false),
        CONTACTS(false),
        CALENDAR(false),
        PHONE_AND_MIC(false),
        NOTIFICATION_ACCESS(true),
        ACCESSIBILITY(true),
        USAGE_ACCESS(true),
        ALL_FILES(true),
        BATTERY_UNRESTRICTED(true),
        DEVICE_ADMIN(true),
        INSTALL_UPDATES(true),
    }

    /**
     * Steps that apply on this phone. [sdkInt] and feature facts decide
     * applicability (e.g. the microphone/phone-state step only exists on
     * Android 8.1 and below, where direct call recording uses them;
     * install-updates only exists where Android has that toggle, 8+ —
     * which is every phone this app supports, minSdk 26).
     */
    fun applicableSteps(
        sdkInt: Int,
        directCallRecordingSupported: Boolean,
    ): List<Step> = Step.values().toList().filter { step ->
        when (step) {
            Step.NOTIFICATIONS_RUNTIME -> sdkInt >= 33 // POST_NOTIFICATIONS is runtime from 13
            Step.BACKGROUND_LOCATION -> sdkInt >= 29 // separate grant from Android 10
            Step.PHONE_AND_MIC -> directCallRecordingSupported
            Step.ALL_FILES -> sdkInt >= 30 // special access from Android 11; below, media covers it
            Step.INSTALL_UPDATES -> sdkInt >= 26
            else -> true
        }
    }

    data class State(
        val steps: List<Step>,
        val granted: Map<Step, Boolean>,
    ) {
        val grantedCount: Int get() = steps.count { granted[it] == true }
        val totalCount: Int get() = steps.size
        val allGranted: Boolean get() = grantedCount == totalCount
        /** First ungranted step, in flow order — where "Continue setup" goes. */
        val nextStep: Step? get() = steps.firstOrNull { granted[it] != true }
        /** Show the "finish setup" banner whenever anything is missing. */
        val bannerVisible: Boolean get() = !allGranted
        fun isGranted(step: Step): Boolean = granted[step] == true
    }

    fun state(steps: List<Step>, granted: Map<Step, Boolean>): State =
        State(steps, steps.associateWith { granted[it] == true })
}
