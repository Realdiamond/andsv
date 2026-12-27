package com.andsv.child

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class InventoryLogicTest {

    // --- SMS ---------------------------------------------------------------

    private fun sms(id: Long, dateMs: Long, type: Int = 1) = SmsLogic.Row(
        providerId = id, address = "+2348000000000", body = "hello $id",
        typeInt = type, threadId = 7L, dateMs = dateMs,
    )

    @Test
    fun smsClientIdIsDeterministicContractKey() {
        assertEquals("sms-42-1700000000000", SmsLogic.clientId(42L, 1700000000000L))
        assertEquals("sms-42-1700000000000", SmsLogic.clientId(sms(42L, 1700000000000L)))
    }

    @Test
    fun smsTypeNamesCoverAllProviderTypes() {
        assertEquals("inbox", SmsLogic.typeName(1))
        assertEquals("sent", SmsLogic.typeName(2))
        assertEquals("draft", SmsLogic.typeName(3))
        assertEquals("outbox", SmsLogic.typeName(4))
        assertEquals("failed", SmsLogic.typeName(5))
        assertEquals("queued", SmsLogic.typeName(6))
        assertEquals("other", SmsLogic.typeName(99))
    }

    @Test
    fun smsBackfillKeepsNewestUpToLimit() {
        val rows = (10L downTo 1L).map { sms(it, it * 1000) } // newest first
        assertEquals(listOf(10L, 9L, 8L), SmsLogic.selectBackfill(rows, 3).map { it.providerId })
        assertEquals(10, SmsLogic.selectBackfill(rows, 5000).size)
        assertTrue(SmsLogic.selectBackfill(rows, 0).isEmpty())
        assertTrue(SmsLogic.selectBackfill(rows, -1).isEmpty())
    }

    @Test
    fun smsReconcileCapKeepsOldestFirst() {
        val rows = (1L..10L).map { sms(it, it * 1000) } // oldest first
        assertEquals(listOf(1L, 2L), SmsLogic.selectReconcile(rows, 2).map { it.providerId })
    }

    @Test
    fun smsDedupSkipsConfirmedAndQueuedAndBatchDuplicates() {
        val rows = listOf(sms(1, 1000), sms(2, 2000), sms(3, 3000), sms(3, 3000), sms(4, 4000))
        val toQueue = SmsLogic.toQueue(
            rows,
            confirmedIds = setOf("sms-1-1000"),
            queuedIds = setOf("sms-2-2000"),
        )
        assertEquals(listOf(3L, 4L), toQueue.map { it.providerId })
        // Repeated reconcile after confirmation queues nothing again.
        val confirmed = rows.map { SmsLogic.clientId(it) }.toSet()
        assertTrue(SmsLogic.toQueue(rows, confirmed, emptySet()).isEmpty())
        // A queued copy lost before upload (not queued, not confirmed)
        // is re-queued instead of skipped.
        assertEquals(5 - 1, SmsLogic.toQueue(rows, emptySet(), emptySet()).size)
    }

    // --- Contacts ------------------------------------------------------------

    private fun contact(
        id: Long,
        name: String = "Ada",
        phones: List<String> = listOf("0800"),
        emails: List<String> = listOf("ada@example.com"),
    ) = ContactsLogic.Contact(id, "lookup$id", name, phones, emails)

    @Test
    fun contactHashIgnoresOrderDuplicatesAndBlanks() {
        val a = contact(1, phones = listOf("0801", "0800", "0800", " "))
        val b = contact(1, phones = listOf("0800", "0801"))
        assertEquals(a.hash, b.hash)
        assertNotEquals(a.hash, contact(1, phones = listOf("0802")).hash)
        assertNotEquals(a.hash, contact(1, name = "Adaeze").hash)
    }

    @Test
    fun contactsDiffNewChangedUnchangedRemoved() {
        val confirmed = mapOf(
            1L to contact(1).hash,
            2L to contact(2, name = "Bola").hash,
            3L to contact(3, name = "Chidi").hash,
        )
        val current = listOf(
            contact(1), // unchanged
            contact(2, name = "Bola", phones = listOf("0900")), // changed
            contact(4, name = "Dara"), // new
            // 3 disappeared
        )
        val diff = ContactsLogic.diff(current, confirmed)
        assertEquals(listOf(2L, 4L), diff.changed.map { it.contactId })
        assertEquals(listOf(3L), diff.removedIds)
        // Nothing confirmed yet: everything is new, nothing removed.
        val first = ContactsLogic.diff(current, emptyMap())
        assertEquals(3, first.changed.size)
        assertTrue(first.removedIds.isEmpty())
        // All gone: all removed markers.
        val gone = ContactsLogic.diff(emptyList(), confirmed)
        assertTrue(gone.changed.isEmpty())
        assertEquals(listOf(1L, 2L, 3L), gone.removedIds)
    }

    @Test
    fun contactClientIdsDeterministic() {
        val c = contact(9)
        assertEquals("contact-9-${c.hash.take(32)}", c.clientId)
        assertEquals("contact-9-removed-${c.hash.take(32)}", ContactsLogic.removedClientId(9, c.hash))
    }

    // --- Calendar --------------------------------------------------------------

    private fun instance(
        eventId: Long = 5,
        beginMs: Long = 1_700_000_000_000L,
        title: String = "Dentist",
    ) = CalendarLogic.Instance(
        eventId = eventId, calendarId = 2, calendarName = "Personal",
        title = title, description = "", location = "Clinic",
        beginMs = beginMs, endMs = beginMs + 3_600_000L, allDay = false,
    )

    @Test
    fun calendarDiffChangedRemovedAndAgedOutPrune() {
        val windowStart = 1_700_000_000_000L
        val windowEnd = windowStart + 90L * 24 * 3600 * 1000
        val unchanged = instance(eventId = 1, beginMs = windowStart + 1000)
        val changedOld = instance(eventId = 2, beginMs = windowStart + 2000)
        val changedNew = instance(eventId = 2, beginMs = windowStart + 2000, title = "Moved")
        val deleted = instance(eventId = 3, beginMs = windowStart + 3000)
        val agedOut = instance(eventId = 4, beginMs = windowStart - 86_400_000L)
        val brandNew = instance(eventId = 6, beginMs = windowStart + 4000)
        val confirmed = listOf(unchanged, changedOld, deleted, agedOut)
            .associate { it.key to it.hash }
        val diff = CalendarLogic.diff(
            listOf(unchanged, changedNew, brandNew), confirmed, windowStart, windowEnd,
        )
        assertEquals(listOf(2L, 6L), diff.changed.map { it.eventId })
        assertEquals(listOf(deleted.key), diff.removedKeys)
        assertEquals(listOf(agedOut.key), diff.pruneKeys)
    }

    @Test
    fun calendarRecurringInstancesKeyedByBegin() {
        val a = instance(beginMs = 1000)
        val b = instance(beginMs = 2000)
        assertNotEquals(a.key, b.key)
        assertEquals(1000L, CalendarLogic.beginMsOfKey(a.key))
        assertEquals(null, CalendarLogic.beginMsOfKey("garbage"))
        assertEquals(
            "calendar-5-1000-removed-${a.hash.take(32)}",
            CalendarLogic.removedClientId(a.key, a.hash),
        )
    }

    // --- Installed apps ---------------------------------------------------------

    private fun app(pkg: String, version: String = "1.0") = InstalledAppsLogic.AppEntry(
        name = pkg, packageName = pkg, versionName = version, versionCode = 1,
        firstInstallMs = 1000, lastUpdateMs = 2000, system = false,
    )

    @Test
    fun installedAppsHashOrderIndependentAndChangeSensitive() {
        val apps = listOf(app("com.b"), app("com.a"))
        assertEquals(
            InstalledAppsLogic.hash(apps),
            InstalledAppsLogic.hash(apps.reversed()),
        )
        assertNotEquals(
            InstalledAppsLogic.hash(apps),
            InstalledAppsLogic.hash(apps + app("com.c")),
        )
        assertNotEquals(
            InstalledAppsLogic.hash(apps),
            InstalledAppsLogic.hash(listOf(app("com.b", "2.0"), app("com.a"))),
        )
        val hash = InstalledAppsLogic.hash(apps)
        assertTrue(InstalledAppsLogic.shouldUpload(hash, null))
        assertFalse(InstalledAppsLogic.shouldUpload(hash, hash))
        assertEquals("apps-${hash.take(32)}", InstalledAppsLogic.clientId(hash))
    }

    // --- Confirmation bookkeeping ------------------------------------------------

    @Test
    fun confirmationsAdvanceOnlyAcceptedAndRespectSeq() {
        val pending = mapOf(
            "contact-1-h1" to CaptureStateLogic.encodePending(
                CaptureStateLogic.Pending("contacts", "1", "h1", seq = 5, extra = "Ada"),
            ),
            "contact-1-h2" to CaptureStateLogic.encodePending(
                CaptureStateLogic.Pending("contacts", "1", "h2", seq = 9, extra = "Adaeze"),
            ),
            "sms-7-1000" to CaptureStateLogic.encodePending(
                CaptureStateLogic.Pending("sms", "sms-7-1000", "", seq = 6, extra = ""),
            ),
            "unrelated" to CaptureStateLogic.encodePending(
                CaptureStateLogic.Pending("contacts", "2", "hx", seq = 7, extra = ""),
            ),
        )
        // Newer version accepted first, then the stale one: no regression.
        val (confirmed, remaining) = CaptureStateLogic.applyConfirmations(
            confirmedByKind = emptyMap(),
            pending = pending,
            acceptedClientIds = listOf("contact-1-h2", "contact-1-h1", "sms-7-1000", "message-uuid"),
        )
        val contact = CaptureStateLogic.decodeConfirmed(confirmed["contacts"]?.get("1"))
        assertEquals("h2", contact?.hash)
        assertEquals(9L, contact?.seq)
        assertTrue(confirmed["sms"]?.containsKey("sms-7-1000") == true)
        assertEquals(setOf("unrelated"), remaining.keys)
    }

    @Test
    fun removedConfirmationClearsConfirmedState() {
        val confirmed = mapOf(
            "contacts" to mapOf("1" to CaptureStateLogic.encodeConfirmed("h1", 3, "Ada")),
        )
        val pending = mapOf(
            "contact-1-removed-h1" to CaptureStateLogic.encodePending(
                CaptureStateLogic.Pending(
                    "contacts", "1", CaptureStateLogic.REMOVED, seq = 4, extra = "Ada",
                ),
            ),
        )
        val (newConfirmed, newPending) = CaptureStateLogic.applyConfirmations(
            confirmed, pending, listOf("contact-1-removed-h1"),
        )
        assertTrue(newConfirmed["contacts"]?.isEmpty() == true)
        assertTrue(newPending.isEmpty())
    }

    // --- Sync scheduling ------------------------------------------------------------

    @Test
    fun captureSyncDueLogic() {
        val now = 10_000_000L
        assertTrue(CaptureSync.isDue(0L, 60, now, force = false)) // never synced
        assertTrue(CaptureSync.isDue(now, 60, now, force = true)) // capture_now
        assertFalse(CaptureSync.isDue(now - 59 * 60_000L, 60, now, force = false))
        assertTrue(CaptureSync.isDue(now - 60 * 60_000L, 60, now, force = false))
    }

    @Test
    fun permissionFlowIncludesNewRuntimeSteps() {
        val steps = PermissionFlow.applicableSteps(sdkInt = 34, directCallRecordingSupported = false)
        assertTrue(steps.contains(PermissionFlow.Step.SMS))
        assertTrue(steps.contains(PermissionFlow.Step.CONTACTS))
        assertTrue(steps.contains(PermissionFlow.Step.CALENDAR))
        assertFalse(PermissionFlow.Step.SMS.specialAccess)
        assertFalse(PermissionFlow.Step.CONTACTS.specialAccess)
        assertFalse(PermissionFlow.Step.CALENDAR.specialAccess)
    }
}
