package com.andsv.child

/**
 * Pure remote-command dispatch table, split out of AndsvService so it can be
 * unit-tested without Android.
 *
 * Known commands: lock, unlock (existing), capture_now, status_now,
 * sync_now (this batch). Anything else is [Action.IGNORE]: ignored safely
 * and acked, so an unknown/future command can never wedge the queue by
 * staying pending and retrying forever.
 */
object CommandLogic {

    enum class Action { LOCK, UNLOCK, CAPTURE_NOW, STATUS_NOW, SYNC_NOW, IGNORE }

    fun actionFor(type: String?): Action = when (type?.trim()?.lowercase()) {
        "lock" -> Action.LOCK
        "unlock" -> Action.UNLOCK
        "capture_now" -> Action.CAPTURE_NOW
        "status_now" -> Action.STATUS_NOW
        "sync_now" -> Action.SYNC_NOW
        else -> Action.IGNORE
    }

    /**
     * Whether a command of this type is acked when its handler reports
     * [handlerSucceeded]. Lock/unlock keep the original honest semantics: a
     * failure stays pending for retry. Capture/status/sync are acked once
     * attempted (their effects queue locally and drain on their own; a
     * retry would only duplicate them). Unknown commands are always acked.
     */
    fun shouldAck(type: String?, handlerSucceeded: Boolean): Boolean = when (actionFor(type)) {
        Action.LOCK, Action.UNLOCK -> handlerSucceeded
        Action.CAPTURE_NOW, Action.STATUS_NOW, Action.SYNC_NOW, Action.IGNORE -> true
    }
}
