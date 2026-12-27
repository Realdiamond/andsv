package com.andsv.child

import org.junit.Assert.assertEquals
import org.junit.Test

class BatchPoisonLogicTest {
    @Test fun `400 invalid_body splits multi-event batch`() {
        assertEquals(BatchPoisonLogic.Action.SPLIT, BatchPoisonLogic.actionFor(400, "invalid_body", 100))
        assertEquals(BatchPoisonLogic.Action.SPLIT, BatchPoisonLogic.actionFor(400, "invalid_body", 2))
    }
    @Test fun `400 invalid_body quarantines single event`() {
        assertEquals(BatchPoisonLogic.Action.QUARANTINE, BatchPoisonLogic.actionFor(400, "invalid_body", 1))
    }
    @Test fun `other failures retry later, success accepted`() {
        assertEquals(BatchPoisonLogic.Action.RETRY_LATER, BatchPoisonLogic.actionFor(503, "d1_traffic_blocked", 100))
        assertEquals(BatchPoisonLogic.Action.RETRY_LATER, BatchPoisonLogic.actionFor(0, null, 100))
        assertEquals(BatchPoisonLogic.Action.ACCEPTED, BatchPoisonLogic.actionFor(201, null, 100))
    }
    @Test fun `split sizes cover the batch`() {
        assertEquals(50 to 50, BatchPoisonLogic.splitSizes(100))
        assertEquals(2 to 1, BatchPoisonLogic.splitSizes(3))
        assertEquals(1 to 1, BatchPoisonLogic.splitSizes(2))
    }
    @Test fun `future clientIds stay within server limit`() {
        val hash = "a".repeat(64)
        val cal = CalendarLogic.Instance(12345, 1, "c", "t", "", "", 1767000000000, 1767003600000, false)
        assert(cal.clientId.length <= 80) { cal.clientId }
        assert(ContactsLogic.removedClientId(999, hash).length <= 80)
        assert(CalendarLogic.removedClientId("12345:1767000000000", hash).length <= 80)
        assert(InstalledAppsLogic.clientId(hash).length <= 80)
    }
}
