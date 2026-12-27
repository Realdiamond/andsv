package com.andsv.child

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.provider.MediaStore
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import java.io.File
import java.time.Instant

/**
 * Collects captured media — WhatsApp photos and voice notes, and call recordings the phone's own
 * recorder saved — and uploads them through the media pipeline.
 *
 * Two phases, deliberately separated:
 *  1. CAPTURE (always, no network): new files are found via MediaStore and copied into Andsv's own
 *     private storage immediately. This uses no mobile data and, crucially, means a photo that the
 *     child views and deletes "for everyone" is already safe with us — and a file captured while
 *     offline survives until a connection returns.
 *  2. UPLOAD (when allowed): the private queue is drained to the server; each copy is deleted only
 *     after the server confirms it. Wifi-only by default (parent-controlled) so big files never hit
 *     the mobile-data plan.
 *
 * Reads go through MediaStore (needs only the media-read permission, never all-files access) and
 * never touch app-private storage of other apps. Everything is best-effort and wrapped so a failure
 * can never crash monitoring. In-app call recording is blocked on Android 9+, so on modern phones
 * this harvests the native recorder's output; a phone without one simply yields nothing.
 */
object MediaHarvester {

    private const val MAX_PER_SCAN = 25
    private const val QUEUE_MAX_FILES = 200
    private const val QUEUE_DIR = "mediaq"

    fun scan(context: Context) {
        try {
            val store = Store(context)
            if (!store.hasAnyPairedDestination) return
            // Media feature off stops new capture, but already-queued copies
            // still drain: config never blocks the queue.
            if (store.remoteConfig().features.media) capture(context)
            drain(context)
        } catch (_: Throwable) {
            // Never let media harvesting break monitoring.
        }
    }

    // --- Phase 1: copy new matching files into our private queue (no network) -------------------

    private const val HARD_CAP_BYTES = 100L * 1024 * 1024 // system ceiling, matches the server

    /** Epoch seconds of when monitoring started (consent/pairing), as the floor for media capture. */
    private fun pairedFloorSec(store: Store): Long = try {
        store.consentAcceptedAt?.let { java.time.Instant.parse(it).epochSecond } ?: 0L
    } catch (_: Throwable) {
        0L
    }

    private fun capture(context: Context) {
        val store = Store(context)
        // When the size limit is off, fall back to the system hard cap (so an absurd file still can't
        // be uploaded), otherwise use the parent's MB cap.
        val maxBytes = if (store.limitMediaSize) store.maxMediaMb.toLong() * 1024 * 1024 else HARD_CAP_BYTES
        // Never reach back before monitoring started: only media created from the pairing time
        // forward is collected. This skips the phone's whole old backlog, saving data and storage.
        val since = maxOf(store.lastMediaScanSec, pairedFloorSec(store))
        if (!hasFileAccess(context)) {
            Diag.log(context, "media", "no all-files access; WhatsApp media hidden from the gallery can't be read")
        }
        val seen = HashSet(store.uploadedMediaKeys)
        val queueDir = File(context.filesDir, QUEUE_DIR).apply { mkdirs() }
        var watermark = since
        var count = 0

        // If the native recorder saves to a non-standard folder, a recording still lands as a new
        // audio file right after a call — so we also treat any new audio within ~2 min of the last
        // call as a recording, regardless of its folder.
        val lastCallSec = maxOf(store.lastCallAtMillis, store.lastCallMillis) / 1000
        // MediaStore finds media the gallery can see; the direct scan also reaches WhatsApp media
        // hidden from the gallery (.nomedia), when all-files access is granted. Deduped by key.
        // Newest first: the media the child just sent/received matters most, so it uploads before
        // the phone's old backlog. (Oldest-first meant recent media sat behind months of old files.)
        val stats = ScanStats()
        val items = (
            collect(context, MediaKind.IMAGE, since, lastCallSec) +
                collect(context, MediaKind.AUDIO, since, lastCallSec) +
                collect(context, MediaKind.VIDEO, since, lastCallSec) +
                collectDirect(context, since, lastCallSec, stats)
            ).sortedByDescending { it.dateAddedSec }
        val keysThisRun = HashSet<String>()
        // The watermark must not move past a wanted file we failed to queue (scan cap, queue
        // full, over size cap, copy error): advancing it would skip that file forever. When
        // anything is left pending we keep the old watermark and rescan next cycle; the seen
        // keys stop already-queued files being copied twice.
        var pending = false
        for (it in items) {
            if (count >= MAX_PER_SCAN) { pending = true; break }
            watermark = maxOf(watermark, it.dateAddedSec)
            if (!wantType(store, it.mediaType)) continue
            val key = "m_${it.size}_${sanitize(it.path)}"
            if (key in seen || !keysThisRun.add(key)) continue
            if (it.size <= 0 || it.size > maxBytes) { pending = true; continue }
            if (queueDir.listFiles()?.size ?: 0 >= QUEUE_MAX_FILES) { pending = true; break }

            try {
                // Stream-copy into the queue in small chunks: a large file must never sit
                // whole in RAM (low-end phones get the app killed for that).
                val dest = File(queueDir, "$key.bin")
                val input = if (it.file != null) it.file.inputStream()
                    else it.uri?.let { u -> context.contentResolver.openInputStream(u) }
                if (input == null) { pending = true; continue }
                input.use { src -> dest.outputStream().use { out -> src.copyTo(out, 64 * 1024) } }
                val meta = JSONObject()
                    .put("mediaType", it.mediaType)
                    .put("mime", it.mime)
                    .put("capturedAt", Instant.ofEpochSecond(if (it.dateAddedSec > 0) it.dateAddedSec else Instant.now().epochSecond).toString())
                    .put("clientId", key)
                if (it.appPkg != null) meta.put("app", it.appPkg)
                if (it.durationMs > 0) meta.put("durationSec", it.durationMs / 1000)
                // Label a call recording with who the call was with, when it lands right after a call.
                if (it.mediaType == "call" && lastCallSec > 0 && it.dateAddedSec in lastCallSec..(lastCallSec + 180)) {
                    (store.lastCallName ?: store.lastCallNumber)?.let { who -> meta.put("name", who) }
                }
                File(queueDir, "$key.json").writeText(meta.toString())
                seen.add(key)
                count += 1
            } catch (_: Throwable) {
                // out of space or IO error — leave pending so a later scan retries it
                pending = true
                try { File(queueDir, "$key.bin").delete() } catch (_: Throwable) {}
            }
        }
        if (!pending && watermark > since) store.lastMediaScanSec = watermark
        if (pending) Diag.log(context, "media", "some files left pending; will rescan next cycle")
        store.uploadedMediaKeys = seen
        // Diagnostic: log every scan (de-duped by Diag) so the dashboard always shows the harvester
        // is alive and what it found. found=0 means nothing on the phone is newer than the pairing
        // time — the usual reason capture looks "stuck" right after a reinstall.
        val qFiles = queueDir.listFiles { f -> f.name.endsWith(".bin") }?.size ?: 0
        val voice = items.count { it.mediaType == "voice" }
        val photo = items.count { it.mediaType == "photo" }
        val video = items.count { it.mediaType == "video" }
        // audioSeen counts every .opus/.m4a/etc the direct scan walked past, matched or not. If it's
        // high but voice=0, the voice notes are on disk but aren't being recognised (a folder/naming
        // problem); if audioSeen=0, no voice-note file is landing on the phone at all.
        Diag.log(
            context,
            "media",
            "scan: found=${items.size} photo=$photo voice=$voice video=$video audioSeen=${stats.audioSeen} queued=$count pending=$qFiles",
        )
    }

    // --- Phase 2: upload the private queue when a connection is allowed --------------------------

    private fun drain(context: Context) {
        val store = Store(context)
        if (!store.hasAnyPairedDestination) return
        val queueDir = File(context.filesDir, QUEUE_DIR)
        val bins = queueDir.listFiles { f -> f.name.endsWith(".bin") } ?: return
        if (store.mediaWifiOnly && !isUnmetered(context)) {
            if (bins.isNotEmpty()) Diag.log(context, "media", "holding ${bins.size} file(s) for wifi")
            return // hold until wifi
        }
        var uploaded = 0
        for (bin in bins.sortedByDescending { it.lastModified() }) {
            val base = bin.name.removeSuffix(".bin")
            val metaFile = File(queueDir, "$base.json")
            val meta = try {
                JSONObject(metaFile.readText())
            } catch (_: Throwable) {
                bin.delete(); metaFile.delete(); continue
            }
            val sizeMb = bin.length() / (1024 * 1024)
            // Per-destination done markers in the sidecar JSON. The queued copy is deleted
            // only after ALL current signed destinations confirm; a server that already
            // has it is never re-sent. Legacy primaryDone (and the pre-pipeline
            // "primary" marker) meant the Cloudflare server, mirrorDone meant AWS.
            // A destination added later has no marker, so still-queued files also go
            // there; an unpaired destination keeps its marker pending and the copy is
            // kept. A removed destination is simply not in the list, so it can never
            // block deletion.
            val doneByDest = meta.optJSONObject("doneByDestination") ?: org.json.JSONObject()
            if (meta.optBoolean("primaryDone", false) ||
                doneByDest.optBoolean(Store.PRIMARY_DESTINATION_ID, false)
            ) {
                doneByDest.put(Store.CLOUDFLARE_DESTINATION_ID, true)
            }
            if (meta.optBoolean("mirrorDone", false)) doneByDest.put(Store.AWS_DESTINATION_ID, true)
            var failed = false
            val destinations = store.destinations()
            for (destination in destinations) {
                if (doneByDest.optBoolean(destination.id, false)) continue
                val targetToken = destination.deviceToken ?: continue
                // Removed from the signed list mid-drain: stop sending there.
                if (!store.isCurrentDestination(destination)) continue
                Diag.log(context, "media", "uploading ${meta.optString("mediaType", "file")} ${sizeMb}MB to ${destination.name}", destination.id)
                val ok = try {
                    runBlocking {
                        Api(destination.baseUrl).uploadMedia(
                            token = targetToken,
                            file = bin,
                            contentType = meta.optString("mime", "application/octet-stream"),
                            mediaType = meta.optString("mediaType", "file"),
                            capturedAt = meta.optString("capturedAt", Instant.now().toString()),
                            clientId = meta.optString("clientId", base),
                            name = meta.optString("name").ifBlank { null },
                            app = meta.optString("app").ifBlank { null },
                            durationSec = if (meta.has("durationSec")) meta.optLong("durationSec") else null,
                        )
                    }
                } catch (_: Throwable) {
                    false
                }
                if (ok) {
                    doneByDest.put(destination.id, true)
                    meta.put("doneByDestination", doneByDest)
                    try { metaFile.writeText(meta.toString()) } catch (_: Throwable) {}
                    Diag.log(context, "media", "uploaded ${meta.optString("mediaType", "file")} ${sizeMb}MB to ${destination.name} ok", destination.id)
                } else {
                    failed = true
                    Diag.log(context, "media", "upload to ${destination.name} failed (${sizeMb}MB); copy kept, will retry", destination.id)
                }
            }
            // Re-read the signed list: a destination added during this drain must
            // also confirm before deletion; one removed must not block it.
            if (store.destinations().all { doneByDest.optBoolean(it.id, false) }) {
                bin.delete()
                metaFile.delete()
                uploaded += 1
            } else if (failed) {
                break // network trouble — stop, try again next cycle
            }
            // else: waiting on a destination pairing; keep the copy and move on.
        }
        if (uploaded > 0) Diag.log(context, "media", "uploaded $uploaded file(s) to all servers")
    }

    /** Queue a file we captured ourselves (e.g. a direct call recording), for the same upload path. */
    fun enqueueFile(context: Context, file: File, mediaType: String, mime: String, name: String?, durationSec: Long?) {
        try {
            if (!file.exists()) return
            // Honour the parent's capture toggles on this path too (direct call recordings
            // previously ignored the call-capture setting).
            if (!wantType(Store(context), mediaType)) {
                Diag.log(context, "media", "$mediaType capture is off; not queued")
                return
            }
            val queueDir = File(context.filesDir, QUEUE_DIR).apply { mkdirs() }
            val key = "self_${file.length()}_${sanitize(file.name)}"
            file.copyTo(File(queueDir, "$key.bin"), overwrite = true)
            val meta = JSONObject()
                .put("mediaType", mediaType)
                .put("mime", mime)
                .put("capturedAt", Instant.now().toString())
                .put("clientId", key)
            if (name != null) meta.put("name", name)
            if (durationSec != null && durationSec > 0) meta.put("durationSec", durationSec)
            File(queueDir, "$key.json").writeText(meta.toString())
            // Drain off the caller's thread (this may be a phone-state callback on the main thread).
            Thread {
                try {
                    scan(context)
                } catch (_: Throwable) {
                }
            }.start()
        } catch (_: Throwable) {
        }
    }

    private fun wantType(store: Store, mediaType: String): Boolean = when (mediaType) {
        "photo" -> store.capturePhotos
        "voice" -> store.captureVoice
        "video" -> store.captureVideo
        "call" -> store.captureCalls
        "document" -> store.captureDocuments
        else -> true
    }

    private enum class MediaKind { IMAGE, AUDIO, VIDEO }

    private data class Item(
        val path: String,
        val size: Long,
        val dateAddedSec: Long,
        val durationMs: Long,
        val mime: String,
        val mediaType: String,
        val appPkg: String?,
        val uri: android.net.Uri?, // set for MediaStore items
        val file: File? = null, // set for direct file-scan items (reaches .nomedia-hidden media)
    )

    private fun collect(context: Context, kind: MediaKind, since: Long, lastCallSec: Long): List<Item> {
        val out = ArrayList<Item>()
        try {
            val images = kind == MediaKind.IMAGE
            val collection = when (kind) {
                MediaKind.IMAGE -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                MediaKind.AUDIO -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
                // WhatsApp / WhatsApp Business videos the gallery can see;
                // .nomedia-hidden ones come from the direct folder scan.
                MediaKind.VIDEO -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            }
            val durationCol = when (kind) {
                MediaKind.IMAGE -> null
                MediaKind.AUDIO -> MediaStore.Audio.Media.DURATION
                MediaKind.VIDEO -> MediaStore.Video.Media.DURATION
            }
            val proj = listOfNotNull(
                MediaStore.MediaColumns._ID,
                MediaStore.MediaColumns.DATA,
                MediaStore.MediaColumns.SIZE,
                MediaStore.MediaColumns.DATE_ADDED,
                MediaStore.MediaColumns.MIME_TYPE,
                durationCol,
            ).toTypedArray()
            val sel = "${MediaStore.MediaColumns.DATE_ADDED} > ?"
            val args = arrayOf(since.toString())
            val sort = "${MediaStore.MediaColumns.DATE_ADDED} ASC"
            context.contentResolver.query(collection, proj, sel, args, sort)?.use { c ->
                val idI = c.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
                val dataI = c.getColumnIndex(MediaStore.MediaColumns.DATA)
                val sizeI = c.getColumnIndex(MediaStore.MediaColumns.SIZE)
                val addI = c.getColumnIndex(MediaStore.MediaColumns.DATE_ADDED)
                val mimeI = c.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE)
                val durI = if (durationCol == null) -1 else c.getColumnIndex(durationCol)
                while (c.moveToNext()) {
                    val path = (if (dataI >= 0) c.getString(dataI) else null) ?: continue
                    val added = if (addI >= 0) c.getLong(addI) else 0
                    var classified = classify(
                        path.lowercase(), images,
                        isVideo = kind == MediaKind.VIDEO,
                    )
                    // Correlate: new audio within ~2 min after a call is very likely its recording,
                    // even if the recorder's folder isn't one we recognise.
                    if (classified == null && kind == MediaKind.AUDIO && lastCallSec > 0 &&
                        added in lastCallSec..(lastCallSec + 120)
                    ) {
                        classified = "call" to null
                    }
                    if (classified == null) continue
                    val id = c.getLong(idI)
                    out.add(
                        Item(
                            path = path,
                            size = if (sizeI >= 0) c.getLong(sizeI) else 0,
                            dateAddedSec = if (addI >= 0) c.getLong(addI) else 0,
                            durationMs = if (durI >= 0) c.getLong(durI) else 0,
                            mime = (if (mimeI >= 0) c.getString(mimeI) else null) ?: "application/octet-stream",
                            mediaType = classified.first,
                            appPkg = classified.second,
                            uri = android.content.ContentUris.withAppendedId(collection, id),
                        ),
                    )
                }
            }
        } catch (_: Throwable) {
            // missing permission or OEM MediaStore quirk
        }
        return out
    }

    // Folders scanned directly (bypassing the gallery index). Covers WhatsApp/Business media and the
    // common OEM call-recorder locations. Direct access reaches media WhatsApp hides with .nomedia.
    private val DIRECT_ROOTS = listOf(
        "Android/media/com.whatsapp/WhatsApp/Media",
        "Android/media/com.whatsapp.w4b/WhatsApp Business/Media",
        "WhatsApp/Media",
        "WhatsApp Business/Media",
        // Documents folder (PDFs, Word, etc.) — often separate from Media on older layouts
        "Android/media/com.whatsapp/WhatsApp/Documents",
        "Android/media/com.whatsapp.w4b/WhatsApp Business/Documents",
        "WhatsApp/Documents",
        "WhatsApp Business/Documents",
        "Recordings",
        "Call",
        "Sounds",
        "Record",
        "Music/Recordings",
        "MIUI/sound_recorder",
    )

    /** Can we read files directly? All-files access on 11+, or storage read below that. */
    private fun hasFileAccess(context: Context): Boolean = try {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
            android.os.Environment.isExternalStorageManager()
        } else {
            context.checkSelfPermission(android.Manifest.permission.READ_EXTERNAL_STORAGE) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
        }
    } catch (_: Throwable) {
        false
    }

    /** Counts files the direct scan walked past, so a scan can report what it saw vs matched. */
    private class ScanStats {
        var audioSeen = 0
    }

    /** Walk the known media folders directly, catching files the gallery index can't see. */
    private fun collectDirect(context: Context, since: Long, lastCallSec: Long, stats: ScanStats): List<Item> {
        val out = ArrayList<Item>()
        if (!hasFileAccess(context)) return out
        val base = try {
            android.os.Environment.getExternalStorageDirectory()
        } catch (_: Throwable) {
            null
        } ?: return out
        for (rel in DIRECT_ROOTS) {
            val dir = File(base, rel)
            if (dir.isDirectory) walk(dir, since, lastCallSec, out, 0, stats)
            if (out.size > 400) break
        }
        return out
    }

    private fun walk(dir: File, since: Long, lastCallSec: Long, out: MutableList<Item>, depth: Int, stats: ScanStats) {
        if (depth > 5 || out.size > 400) return
        val children = dir.listFiles() ?: return
        for (f in children) {
            if (out.size > 400) return
            if (f.isDirectory) {
                walk(f, since, lastCallSec, out, depth + 1, stats)
                continue
            }
            val modSec = f.lastModified() / 1000
            if (modSec <= since) continue
            val lower = f.absolutePath.lowercase()
            val image = isImageExt(lower)
            // .3gp can be a voice note or a video; the folder decides.
            val video = isVideoExt(lower) ||
                (lower.endsWith(".3gp") && lower.contains("video"))
            val audio = !video && isAudioExt(lower)
            val doc = isDocumentExt(lower)
            if (audio) stats.audioSeen += 1
            if (!image && !audio && !doc && !video) continue
            var classified = classify(lower, image, doc, isVideo = video)
            if (classified == null && audio && lastCallSec > 0 && modSec in lastCallSec..(lastCallSec + 120)) {
                classified = "call" to null
            }
            if (classified == null) continue
            out.add(
                Item(
                    path = f.absolutePath,
                    size = f.length(),
                    dateAddedSec = modSec,
                    durationMs = 0,
                    mime = mimeOf(lower),
                    mediaType = classified.first,
                    appPkg = classified.second,
                    uri = null,
                    file = f,
                ),
            )
        }
    }

    private fun isImageExt(p: String) = p.endsWith(".jpg") || p.endsWith(".jpeg") || p.endsWith(".png") || p.endsWith(".webp")
    private fun isVideoExt(p: String) =
        p.endsWith(".mp4") || p.endsWith(".mov") || p.endsWith(".mkv") ||
            p.endsWith(".webm") || p.endsWith(".m4v") || p.endsWith(".avi")
    private fun isAudioExt(p: String) =
        p.endsWith(".opus") || p.endsWith(".ogg") || p.endsWith(".mp3") || p.endsWith(".m4a") ||
            p.endsWith(".aac") || p.endsWith(".amr") || p.endsWith(".wav") || p.endsWith(".3gp")

    private fun isDocumentExt(p: String) =
        p.endsWith(".pdf") || p.endsWith(".doc") || p.endsWith(".docx") || p.endsWith(".xls") ||
            p.endsWith(".xlsx") || p.endsWith(".ppt") || p.endsWith(".pptx") || p.endsWith(".txt") ||
            p.endsWith(".csv") || p.endsWith(".zip") || p.endsWith(".rar") || p.endsWith(".apk")

    private fun mimeOf(p: String): String = when {
        p.endsWith(".jpg") || p.endsWith(".jpeg") -> "image/jpeg"
        p.endsWith(".png") -> "image/png"
        p.endsWith(".webp") -> "image/webp"
        p.endsWith(".opus") || p.endsWith(".ogg") -> "audio/ogg"
        p.endsWith(".mp3") -> "audio/mpeg"
        p.endsWith(".m4a") || p.endsWith(".aac") -> "audio/mp4"
        p.endsWith(".amr") -> "audio/amr"
        p.endsWith(".wav") -> "audio/wav"
        p.endsWith(".pdf") -> "application/pdf"
        p.endsWith(".doc") -> "application/msword"
        p.endsWith(".docx") -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        p.endsWith(".xls") -> "application/vnd.ms-excel"
        p.endsWith(".xlsx") -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        p.endsWith(".ppt") -> "application/vnd.ms-powerpoint"
        p.endsWith(".pptx") -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        p.endsWith(".txt") || p.endsWith(".csv") -> "text/plain"
        p.endsWith(".zip") -> "application/zip"
        p.endsWith(".rar") -> "application/x-rar-compressed"
        p.endsWith(".apk") -> "application/vnd.android.package-archive"
        p.endsWith(".mp4") || p.endsWith(".m4v") -> "video/mp4"
        p.endsWith(".mov") -> "video/quicktime"
        p.endsWith(".mkv") -> "video/x-matroska"
        p.endsWith(".webm") -> "video/webm"
        p.endsWith(".avi") -> "video/x-msvideo"
        p.endsWith(".3gp") -> "video/3gpp"
        else -> "application/octet-stream"
    }

    /** Returns (mediaType, appPackage?) for a file we want, or null to ignore it. */
    private fun classify(
        lowerPath: String,
        isImage: Boolean,
        isDocument: Boolean = false,
        isVideo: Boolean = false,
    ): Pair<String, String?>? {
        val wa = whatsAppPkg(lowerPath)
        if (isImage) return if (wa != null) "photo" to wa else null
        // WhatsApp / WhatsApp Business videos (Media/WhatsApp Video, …).
        if (isVideo) return if (wa != null) "video" to wa else null
        if (wa != null && (lowerPath.contains("voice note") || lowerPath.endsWith(".opus"))) return "voice" to wa
        if (isDocument && wa != null) return "document" to wa
        if (isCallRecording(lowerPath)) return "call" to null
        return null
    }

    /** Which WhatsApp a media path belongs to, or null if it isn't WhatsApp media. */
    private fun whatsAppPkg(lowerPath: String): String? = when {
        lowerPath.contains("whatsapp business") || lowerPath.contains("com.whatsapp.w4b") -> "com.whatsapp.w4b"
        lowerPath.contains("whatsapp") -> "com.whatsapp"
        else -> null
    }

    private fun isCallRecording(p: String): Boolean =
        p.contains("call_rec") || p.contains("callrecord") || p.contains("call recording") ||
            p.contains("call recordings") || p.contains("/call/") || p.contains("record/call") ||
            p.contains("sound_recorder/call") || p.contains("phonerecord") || p.contains("/callrecording")

    private fun sanitize(s: String): String = s.replace(Regex("[^a-zA-Z0-9]"), "_").takeLast(48)

    /** True when the active network is unmetered (wifi-like), so large uploads won't hit mobile data. */
    private fun isUnmetered(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val net = cm.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(net) ?: return false
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
        } catch (_: Throwable) {
            false
        }
    }
}
