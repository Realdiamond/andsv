package com.andsv.child

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/**
 * Captures the address book as `contact` events (source "contacts").
 * Needs READ_CONTACTS. Only new/changed contacts upload; a contact that
 * disappears after being confirmed produces a removed marker carrying
 * its last-known name/lookupKey. Confirmed id->hash state advances only
 * on main-server acceptance (see CaptureStateLogic), so a lost queue
 * copy is re-queued by the next sync instead of being skipped.
 */
class ContactsCapture(private val context: Context, private val store: Store) {

    /** True when a pass ran; false when skipped (unpaired / no permission / error). */
    suspend fun sync(): Boolean = withContext(Dispatchers.IO) {
        if (!store.hasAnyPairedDestination) return@withContext false
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            Diag.log(context, "contacts", "READ_CONTACTS not granted; contacts capture skipped")
            return@withContext false
        }
        try {
            val current = readContacts()
            val confirmedRaw = store.confirmedCaptureState("contacts")
            val confirmedHashes = confirmedRaw.mapNotNull { (key, raw) ->
                val id = key.toLongOrNull() ?: return@mapNotNull null
                val decoded = CaptureStateLogic.decodeConfirmed(raw) ?: return@mapNotNull null
                id to decoded.hash
            }.toMap()
            val diff = ContactsLogic.diff(current, confirmedHashes)
            val queued = Outbox.getFor(context, store.mainDestination())
                .clientIdsWithPrefix("contact-")
            val now = Instant.now().toString()
            val events = ArrayList<EventSink.CapturedEvent>()
            val pending = LinkedHashMap<String, String>()

            for (contact in diff.changed) {
                if (contact.clientId in queued) continue
                events.add(
                    EventSink.CapturedEvent(
                        kind = "contact",
                        capturedAt = now,
                        payload = JSONObject()
                            .put("source", "contacts")
                            .put("contactId", contact.contactId)
                            .put("lookupKey", contact.lookupKey)
                            .put("name", contact.name)
                            .put("phones", JSONArray(contact.canonicalPhones))
                            .put("emails", JSONArray(contact.canonicalEmails))
                            .put("removed", false)
                            .put("hash", contact.hash),
                        clientId = contact.clientId,
                    ),
                )
                pending[contact.clientId] = CaptureStateLogic.encodePending(
                    CaptureStateLogic.Pending(
                        kind = "contacts",
                        stateKey = contact.contactId.toString(),
                        hash = contact.hash,
                        seq = store.nextCaptureSeq(),
                        // Last-known display fields for a future removed marker.
                        extra = contact.name + "\u001F" + contact.lookupKey,
                    ),
                )
            }

            for (removedId in diff.removedIds) {
                val confirmed = CaptureStateLogic.decodeConfirmed(confirmedRaw[removedId.toString()])
                    ?: continue
                val clientId = ContactsLogic.removedClientId(removedId, confirmed.hash)
                if (clientId in queued) continue
                val extraParts = confirmed.extra.split("\u001F", limit = 2)
                events.add(
                    EventSink.CapturedEvent(
                        kind = "contact",
                        capturedAt = now,
                        payload = JSONObject()
                            .put("source", "contacts")
                            .put("contactId", removedId)
                            .put("lookupKey", extraParts.getOrElse(1) { "" })
                            .put("name", extraParts.getOrElse(0) { "" })
                            .put("phones", JSONArray())
                            .put("emails", JSONArray())
                            .put("removed", true)
                            .put("hash", confirmed.hash),
                        clientId = clientId,
                    ),
                )
                pending[clientId] = CaptureStateLogic.encodePending(
                    CaptureStateLogic.Pending(
                        kind = "contacts",
                        stateKey = removedId.toString(),
                        hash = CaptureStateLogic.REMOVED,
                        seq = store.nextCaptureSeq(),
                        extra = confirmed.extra,
                    ),
                )
            }

            if (events.isNotEmpty() && EventSink.events(context, events)) {
                store.addPendingCapture(pending)
                Diag.log(
                    context, "contacts",
                    "queued ${diff.changed.size} changed, ${diff.removedIds.size} removed contact(s)",
                )
            }
            true
        } catch (e: SecurityException) {
            Diag.log(context, "contacts", "contacts provider access denied; skipped")
            false
        } catch (e: Exception) {
            Diag.log(context, "contacts", "contacts sync failed: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun readContacts(): List<ContactsLogic.Contact> {
        val phones = HashMap<Long, MutableList<String>>()
        context.contentResolver.query(
            ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
            arrayOf(
                ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                ContactsContract.CommonDataKinds.Phone.NUMBER,
            ),
            null, null, null,
        )?.use { c ->
            val idIdx = c.getColumnIndex(ContactsContract.CommonDataKinds.Phone.CONTACT_ID)
            val numberIdx = c.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)
            while (c.moveToNext()) {
                if (idIdx < 0 || numberIdx < 0) break
                val number = c.getString(numberIdx) ?: continue
                phones.getOrPut(c.getLong(idIdx)) { ArrayList() }.add(number)
            }
        }
        val emails = HashMap<Long, MutableList<String>>()
        context.contentResolver.query(
            ContactsContract.CommonDataKinds.Email.CONTENT_URI,
            arrayOf(
                ContactsContract.CommonDataKinds.Email.CONTACT_ID,
                ContactsContract.CommonDataKinds.Email.ADDRESS,
            ),
            null, null, null,
        )?.use { c ->
            val idIdx = c.getColumnIndex(ContactsContract.CommonDataKinds.Email.CONTACT_ID)
            val addressIdx = c.getColumnIndex(ContactsContract.CommonDataKinds.Email.ADDRESS)
            while (c.moveToNext()) {
                if (idIdx < 0 || addressIdx < 0) break
                val address = c.getString(addressIdx) ?: continue
                emails.getOrPut(c.getLong(idIdx)) { ArrayList() }.add(address)
            }
        }
        val contacts = ArrayList<ContactsLogic.Contact>()
        context.contentResolver.query(
            ContactsContract.Contacts.CONTENT_URI,
            arrayOf(
                ContactsContract.Contacts._ID,
                ContactsContract.Contacts.LOOKUP_KEY,
                ContactsContract.Contacts.DISPLAY_NAME,
            ),
            null, null, null,
        )?.use { c ->
            val idIdx = c.getColumnIndex(ContactsContract.Contacts._ID)
            val lookupIdx = c.getColumnIndex(ContactsContract.Contacts.LOOKUP_KEY)
            val nameIdx = c.getColumnIndex(ContactsContract.Contacts.DISPLAY_NAME)
            while (c.moveToNext()) {
                if (idIdx < 0) break
                val id = c.getLong(idIdx)
                contacts.add(
                    ContactsLogic.Contact(
                        contactId = id,
                        lookupKey = if (lookupIdx >= 0) c.getString(lookupIdx) ?: "" else "",
                        name = if (nameIdx >= 0) c.getString(nameIdx) ?: "" else "",
                        phones = phones[id] ?: emptyList(),
                        emails = emails[id] ?: emptyList(),
                    ),
                )
            }
        }
        return contacts
    }
}
