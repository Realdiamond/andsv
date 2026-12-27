package com.andsv.child

/**
 * Poison-pill handling for batch uploads, kept pure for unit tests.
 *
 * A 400 invalid_body for a multi-event batch means at least one event in it
 * will never be accepted as-is; retrying the same batch forever blocks every
 * event queued behind it (this froze a real queue: calendar clientIds with
 * a full 64-char hash exceeded the server's old 80-char limit). Split the
 * batch in half and retry each half; a single event that still gets 400 is
 * quarantined on the phone (retained, counted, logged — never deleted) so
 * the rest of the queue drains.
 */
object BatchPoisonLogic {

    enum class Action { ACCEPTED, SPLIT, QUARANTINE, RETRY_LATER }

    fun actionFor(code: Int, error: String?, batchSize: Int): Action = when {
        code in 200..299 -> Action.ACCEPTED
        code == 400 && error == "invalid_body" && batchSize > 1 -> Action.SPLIT
        code == 400 && error == "invalid_body" && batchSize == 1 -> Action.QUARANTINE
        else -> Action.RETRY_LATER
    }

    /** Split sizes for a batch: first half (rounded up), second half. */
    fun splitSizes(batchSize: Int): Pair<Int, Int> {
        val first = (batchSize + 1) / 2
        return first to (batchSize - first)
    }
}
