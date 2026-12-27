package com.andsv.child

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.andsv.child.databinding.ActivityPairingBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant

/**
 * Launcher screen. Shows what the app does (openly), takes the pairing code and an explicit
 * consent tick, pairs with the API, then starts the monitoring service.
 */
class PairingActivity : AppCompatActivity() {

    private lateinit var binding: ActivityPairingBinding
    private lateinit var store: Store

    private val foregroundPermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { requestBackgroundLocationIfNeeded() }

    private val backgroundPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { startMonitoring() }

    // Guided-setup runtime requests (separate from the pairing chain so
    // granting permissions before pairing has no monitoring side effects).
    private val setupRuntimePermissions = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        updatePermissionButtons()
        if (store.hasAnyPairedDestination) AndsvService.start(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        binding = ActivityPairingBinding.inflate(layoutInflater)
        setContentView(binding.root)

        showLastCrashIfAny()
        binding.errorLogButton.setOnClickListener { showErrorLog() }
        binding.exportQueueButton.setOnClickListener { exportQueue() }
        // The main server comes from the owner-signed list and cannot be edited
        // on this phone; the field only shows where pairing will connect.
        binding.baseUrl.setText(store.mainDestination().baseUrl)
        binding.baseUrl.isEnabled = false
        renderDestinations()
        binding.pairButton.setOnClickListener { attemptPair() }

        if (store.isPaired) {
            binding.pairCode.isEnabled = false
            binding.consentCheckbox.isEnabled = false
            binding.pairButton.isEnabled = false
            setStatus(getString(R.string.already_paired), StatusTone.OK)
        }
        binding.acceptAllButton.setOnClickListener { acceptEverything() }
        binding.checkUpdatesButton.setOnClickListener { checkForUpdate(force = true) }
        // First open: surface the guided setup flow right away. It stays
        // reachable later via the banner/checklist whenever anything is
        // ungranted — not only during pairing.
        if (!store.setupFlowSeen) store.setupFlowSeen = true
        if (store.hasAnyPairedDestination) {
            ensureLocationPermissions()
            // OTA check on app open (dismiss/snooze honoured unless the
            // person arrived from the update notification).
            checkForUpdate(force = intent?.getBooleanExtra(OtaManager.EXTRA_SHOW_UPDATE, false) == true)
        }
    }

    override fun onResume() {
        super.onResume()
        renderDestinations()
        updatePermissionButtons()
        reportStatus()
    }

    /** Push the current permission states so the dashboard's setup checklist updates right away. */
    private fun reportStatus() {
        if (!store.hasAnyPairedDestination) return
        lifecycleScope.launch {
            try {
                val statusJson = Permissions.asJson(this@PairingActivity)
                val at = Instant.now().toString()
                for (destination in store.destinations()) {
                    val destToken = destination.deviceToken ?: continue
                    if (!store.isCurrentDestination(destination)) continue
                    try {
                        Api(destination.baseUrl).postStatus(destToken, statusJson, BuildConfig.VERSION_NAME, at)
                    } catch (_: Exception) {
                    }
                }
            } catch (e: Exception) {
                // non-critical
            }
        }
    }

    private fun updatePermissionButtons() {
        val paired = store.hasAnyPairedDestination
        renderPermissionChecklist()
        // The checklist supersedes the old one-off grant buttons.
        binding.usageAccessButton.visibility = View.GONE
        binding.notifAccessButton.visibility = View.GONE
        binding.accessibilityButton.visibility = View.GONE
        binding.allFilesButton.visibility = View.GONE
        binding.adminButton.visibility = View.GONE
        binding.batteryButton.visibility = View.GONE
        if (false) {

        if (paired && !UsageReporter.hasUsageAccess(this)) {
            binding.usageAccessButton.visibility = View.VISIBLE
            binding.usageAccessButton.setOnClickListener {
                startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
            }
        } else {
            binding.usageAccessButton.visibility = View.GONE
        }

        if (paired && !hasNotificationAccess()) {
            binding.notifAccessButton.visibility = View.VISIBLE
            binding.notifAccessButton.setOnClickListener {
                startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
            }
        } else {
            binding.notifAccessButton.visibility = View.GONE
        }

        if (paired && !hasAccessibilityAccess()) {
            binding.accessibilityButton.visibility = View.VISIBLE
            binding.accessibilityButton.setOnClickListener {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
        } else {
            binding.accessibilityButton.visibility = View.GONE
        }

        // All-files access, so WhatsApp media hidden from the gallery can still be collected.
        if (paired && !Permissions.allFilesAccess(this)) {
            binding.allFilesButton.visibility = View.VISIBLE
            binding.allFilesButton.setOnClickListener { openAllFilesAccess() }
        } else {
            binding.allFilesButton.visibility = View.GONE
        }

        }
        if (paired) {
            binding.screenShareButton.visibility = View.VISIBLE
            binding.screenShareButton.setOnClickListener {
                startActivity(Intent(this, ProjectionActivity::class.java))
            }
        } else {
            binding.screenShareButton.visibility = View.GONE
        }

        // Export the waiting-message queues to Downloads (copy only — uploading keeps going).
        binding.exportQueueButton.visibility = if (paired) View.VISIBLE else View.GONE

        val dpm = getSystemService(DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val admin = ComponentName(this, AndsvAdminReceiver::class.java)
        if (paired && !dpm.isAdminActive(admin)) {
            binding.adminButton.visibility = View.VISIBLE
            binding.adminButton.setOnClickListener {
                val intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                    .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, admin)
                    .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, getString(R.string.admin_explanation))
                startActivity(intent)
            }
        } else {
            binding.adminButton.visibility = View.GONE
        }

        // Battery: ask the OS to stop pausing Andsv in the background (Samsung is aggressive here,
        // which is what stops the chat reader and notification listener from running).
        if (paired && !Permissions.batteryUnrestricted(this)) {
            binding.batteryButton.visibility = View.VISIBLE
            binding.batteryButton.setOnClickListener {
                try {
                    val intent = Intent(
                        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        android.net.Uri.parse("package:$packageName"),
                    )
                    startActivity(intent)
                } catch (e: Exception) {
                    startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                }
            }
        } else {
            binding.batteryButton.visibility = View.GONE
        }

        // Hide / show the launcher icon — always available (independent of pairing).
        binding.hideIconButton.setText(if (store.iconHidden) R.string.show_icon else R.string.hide_icon)
        binding.hideIconButton.setOnClickListener {
            if (store.iconHidden) {
                setIconHidden(false)
                Toast.makeText(this, R.string.icon_shown, Toast.LENGTH_LONG).show()
                updatePermissionButtons()
            } else {
                AlertDialog.Builder(this)
                    .setTitle(R.string.hide_icon_title)
                    .setMessage(R.string.hide_icon_message)
                    .setPositiveButton(R.string.confirm) { _, _ ->
                        setIconHidden(true)
                        Toast.makeText(this, R.string.icon_hidden, Toast.LENGTH_LONG).show()
                        updatePermissionButtons()
                    }
                    .setNegativeButton(R.string.cancel, null)
                    .show()
            }
        }
    }

    /** Enable/disable the launcher activity. Disabling removes the icon from the app drawer (One UI
     *  applies it after a reboot or lock/unlock). */
    private fun setIconHidden(hidden: Boolean) {
        val launcher = ComponentName(this, LauncherActivity::class.java)
        val state = if (hidden) {
            PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        } else {
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        }
        packageManager.setComponentEnabledSetting(launcher, state, PackageManager.DONT_KILL_APP)
        store.iconHidden = hidden
    }

    private fun hasNotificationAccess(): Boolean =
        NotificationManagerCompat.getEnabledListenerPackages(this).contains(packageName)

    private fun hasAccessibilityAccess(): Boolean {
        val enabled = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        return enabled.split(":").any { it.startsWith("$packageName/") }
    }

    /**
     * Read-only view of the owner-signed server list with paired/queue status.
     * Servers cannot be added, removed, or redirected from this phone; the list
     * updates itself from the owner's signed updates.
     */
    private fun renderDestinations() {
        val list = binding.destinationsList
        list.removeAllViews()
        for (destination in store.destinations()) {
            val queued = try {
                Outbox.getFor(this, destination).count()
            } catch (_: Exception) {
                0
            }
            val role = getString(
                if (destination.isMain) R.string.destination_role_main else R.string.destination_role_mirror,
            )
            val state = getString(
                if (destination.isPaired) R.string.destination_connected else R.string.destination_not_connected,
            )
            val label = android.widget.TextView(this).apply {
                text = getString(R.string.destination_status, destination.name, role, state, queued)
                layoutParams = android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                    android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
                )
            }
            list.addView(label)
        }
    }

    private fun attemptPair() {
        if (!binding.consentCheckbox.isChecked) {
            Toast.makeText(this, R.string.must_consent, Toast.LENGTH_LONG).show()
            return
        }
        val code = binding.pairCode.text.toString().trim()
        if (code.isEmpty()) {
            Toast.makeText(this, R.string.enter_code, Toast.LENGTH_SHORT).show()
            return
        }
        // A pairing code is issued by one server, but the phone cannot tell
        // which one from the code alone. Try the main server first, then each
        // other signed destination, and pair with whichever accepts the code.
        // Once any server is paired, auto-enrollment covers the rest.
        val consentAt = Instant.now().toString()

        binding.pairButton.isEnabled = false
        setStatus(getString(R.string.pairing), StatusTone.NEUTRAL)

        lifecycleScope.launch {
            val deviceName = Build.MODEL ?: "Android device"
            val destinations = store.destinations().sortedByDescending { it.isMain }
            var lastError = "invalid_pair_code"
            var paired = false
            for (destination in destinations) {
                if (destination.isPaired) continue
                when (val result = Api(destination.baseUrl).pair(code, deviceName, BuildConfig.VERSION_NAME, consentAt)) {
                    is PairResult.Success -> {
                        store.updateDestinationCredentials(destination.id, result.deviceId, result.deviceToken)
                        store.consentAcceptedAt = consentAt
                        paired = true
                        break
                    }
                    is PairResult.Failure -> lastError = result.error
                }
            }
            if (paired) {
                setStatus(getString(R.string.paired_ok), StatusTone.OK)
                renderDestinations()
                // Enroll the other servers right away instead of waiting for the service loop.
                ServerListSync.refresh(this@PairingActivity, forceFetch = true)
                renderDestinations()
                ensureLocationPermissions()
            } else {
                binding.pairButton.isEnabled = true
                setStatus(getString(R.string.pair_failed, lastError), StatusTone.DANGER)
            }
        }
    }

    /** Auto-show the last crash once, right after it happened. */
    private fun showLastCrashIfAny() {
        val trace = store.lastCrash ?: return
        if (store.crashSeen) return
        store.crashSeen = true
        showCrashDialog(trace)
    }

    /**
     * Copy every server queue to Downloads (e.g. andsv-outbox-cloudflare-2026-12-12.db) so the
     * waiting messages can be read from the phone later. Copy only: nothing is deleted or
     * cleared, and uploading keeps going exactly as before.
     */
    private fun exportQueue() {
        binding.exportQueueButton.isEnabled = false
        setStatus(getString(R.string.export_queue_running), StatusTone.NEUTRAL)
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val results = OutboxExport.exportAll(this@PairingActivity)
                val saved = results.joinToString(", ") { "${it.fileName} (${it.events} events)" }
                withContext(Dispatchers.Main) {
                    setStatus(getString(R.string.export_queue_done, saved), StatusTone.OK)
                    Toast.makeText(
                        this@PairingActivity,
                        getString(R.string.export_queue_done, saved),
                        Toast.LENGTH_LONG,
                    ).show()
                    Diag.log(this@PairingActivity, "export", "saved $saved")
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    setStatus(getString(R.string.export_queue_failed, e.message ?: "unknown"), StatusTone.DANGER)
                }
            } finally {
                withContext(Dispatchers.Main) { binding.exportQueueButton.isEnabled = true }
            }
        }
    }

    /** The "View last error log" button — show the last saved crash, or say there is none. */
    private fun showErrorLog() {
        val diag = store.diagLog
        val trace = store.lastCrash
        if (diag.isEmpty() && trace == null) {
            Toast.makeText(this, R.string.no_error, Toast.LENGTH_LONG).show()
            return
        }
        val sb = StringBuilder()
        if (diag.isNotEmpty()) {
            sb.append("Recent activity:\n").append(diag.joinToString("\n"))
        }
        if (trace != null) {
            if (sb.isNotEmpty()) sb.append("\n\n")
            sb.append("Last crash:\n").append(trace)
        }
        showCrashDialog(sb.toString())
    }

    private fun showCrashDialog(trace: String) {
        AlertDialog.Builder(this)
            .setTitle(R.string.last_error_title)
            .setMessage(trace)
            .setPositiveButton("Copy") { _, _ ->
                val cb = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
                cb.setPrimaryClip(android.content.ClipData.newPlainText("andsv-crash", trace))
                Toast.makeText(this, "Copied", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("Dismiss", null)
            .show()
    }

    private enum class StatusTone { NEUTRAL, OK, DANGER }

    private fun setStatus(text: String, tone: StatusTone) {
        binding.status.text = text
        val colorRes = when (tone) {
            StatusTone.OK -> R.color.ok
            StatusTone.DANGER -> R.color.danger
            StatusTone.NEUTRAL -> R.color.ink_dim
        }
        binding.status.setTextColor(ContextCompat.getColor(this, colorRes))
    }

    /** Open the "All files access" screen for Andsv (or request storage read on older Android). */
    private fun openAllFilesAccess() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startActivity(
                    Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
                        .setData(android.net.Uri.parse("package:$packageName")),
                )
            } else {
                @Suppress("DEPRECATION")
                foregroundPermissions.launch(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE))
            }
        } catch (e: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            } catch (_: Exception) {
                // nothing else to try
            }
        }
    }

    private fun ensureLocationPermissions() {
        val needed = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.READ_CONTACTS,
            Manifest.permission.READ_CALENDAR,
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
            // Media read (photos, voice notes, recordings) via MediaStore.
            needed.add(Manifest.permission.READ_MEDIA_IMAGES)
            needed.add(Manifest.permission.READ_MEDIA_AUDIO)
            needed.add(Manifest.permission.READ_MEDIA_VIDEO)
        } else {
            @Suppress("DEPRECATION")
            needed.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        // On Android 8.1 and below we can record calls directly, which needs the microphone and
        // phone state. On 9+ these aren't requested (recording is harvested from the phone's recorder).
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.O_MR1) {
            needed.add(Manifest.permission.RECORD_AUDIO)
            needed.add(Manifest.permission.READ_PHONE_STATE)
        }
        val missing = needed.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            requestBackgroundLocationIfNeeded()
        } else {
            foregroundPermissions.launch(missing.toTypedArray())
        }
    }

    private fun requestBackgroundLocationIfNeeded() {
        val fineGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.ACCESS_FINE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            fineGranted &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_BACKGROUND_LOCATION) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            backgroundPermission.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        } else {
            startMonitoring()
        }
    }


    // --- Guided permission setup -------------------------------------------
    // Resumable accept-everything flow: state is recomputed from the
    // phone's actual grants on every resume, checkmarks show what is done,
    // runtime permissions are requested in-app and special access
    // deep-links to its Settings screen. Reachable on first open and
    // later (banner + checklist) whenever anything is ungranted.

    private fun permissionState(): PermissionFlow.State {
        val steps = PermissionFlow.applicableSteps(
            sdkInt = Build.VERSION.SDK_INT,
            directCallRecordingSupported = Build.VERSION.SDK_INT <= Build.VERSION_CODES.O_MR1,
        )
        val granted = mapOf(
            PermissionFlow.Step.NOTIFICATIONS_RUNTIME to Permissions.postNotifications(this),
            PermissionFlow.Step.LOCATION to Permissions.location(this),
            PermissionFlow.Step.BACKGROUND_LOCATION to Permissions.backgroundLocation(this),
            PermissionFlow.Step.MEDIA to (Permissions.mediaAccess(this) && Permissions.mediaVideoAccess(this)),
            PermissionFlow.Step.CALL_LOG to Permissions.callLog(this),
            PermissionFlow.Step.SMS to Permissions.sms(this),
            PermissionFlow.Step.CONTACTS to Permissions.contacts(this),
            PermissionFlow.Step.CALENDAR to Permissions.calendar(this),
            PermissionFlow.Step.PHONE_AND_MIC to
                (Permissions.phoneState(this) && Permissions.microphone(this)),
            PermissionFlow.Step.NOTIFICATION_ACCESS to hasNotificationAccess(),
            PermissionFlow.Step.ACCESSIBILITY to hasAccessibilityAccess(),
            PermissionFlow.Step.USAGE_ACCESS to UsageReporter.hasUsageAccess(this),
            PermissionFlow.Step.ALL_FILES to Permissions.allFilesAccess(this),
            PermissionFlow.Step.BATTERY_UNRESTRICTED to Permissions.batteryUnrestricted(this),
            PermissionFlow.Step.DEVICE_ADMIN to Permissions.deviceAdmin(this),
            PermissionFlow.Step.INSTALL_UPDATES to Permissions.installUpdates(this),
        )
        return PermissionFlow.state(steps, granted)
    }

    private fun stepLabel(step: PermissionFlow.Step): String = when (step) {
        PermissionFlow.Step.NOTIFICATIONS_RUNTIME -> "Show the monitoring notice"
        PermissionFlow.Step.LOCATION -> "Location (where the phone is)"
        PermissionFlow.Step.BACKGROUND_LOCATION -> "Location all the time (background)"
        PermissionFlow.Step.MEDIA -> "Photos, videos and audio (messaging media)"
        PermissionFlow.Step.CALL_LOG -> "Call history"
        PermissionFlow.Step.SMS -> "SMS text messages (read and receive)"
        PermissionFlow.Step.CONTACTS -> "Contacts (names, numbers, emails)"
        PermissionFlow.Step.CALENDAR -> "Calendar events"
        PermissionFlow.Step.PHONE_AND_MIC -> "Phone state and microphone (call recording)"
        PermissionFlow.Step.NOTIFICATION_ACCESS -> "Notification access (all apps' notifications)"
        PermissionFlow.Step.ACCESSIBILITY -> "Accessibility (read chats on screen, current app)"
        PermissionFlow.Step.USAGE_ACCESS -> "Usage access (app use, current app)"
        PermissionFlow.Step.ALL_FILES -> "All files access (WhatsApp media hidden from gallery)"
        PermissionFlow.Step.BATTERY_UNRESTRICTED -> "Run in background without battery limits"
        PermissionFlow.Step.DEVICE_ADMIN -> "Device admin (remote lock)"
        PermissionFlow.Step.INSTALL_UPDATES -> "Install app updates"
    }

    private fun renderPermissionChecklist() {
        val state = permissionState()
        binding.setupBanner.text = if (state.allGranted) {
            getString(R.string.setup_all_granted)
        } else {
            getString(R.string.setup_banner, state.grantedCount, state.totalCount)
        }
        binding.acceptAllButton.visibility = if (state.allGranted) View.GONE else View.VISIBLE
        binding.acceptAllButton.setText(
            if (state.grantedCount == 0) R.string.setup_accept_all else R.string.setup_continue,
        )
        val list = binding.permissionsChecklist
        list.removeAllViews()
        for (step in state.steps) {
            val granted = state.isGranted(step)
            val row = android.widget.LinearLayout(this).apply {
                orientation = android.widget.LinearLayout.HORIZONTAL
                gravity = android.view.Gravity.CENTER_VERTICAL
                layoutParams = android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                    android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
                )
            }
            val label = android.widget.TextView(this).apply {
                text = (if (granted) "✓  " else "○  ") + stepLabel(step)
                layoutParams = android.widget.LinearLayout.LayoutParams(
                    0, android.widget.LinearLayout.LayoutParams.WRAP_CONTENT, 1f,
                )
            }
            row.addView(label)
            if (!granted) {
                val button = android.widget.Button(this).apply {
                    text = getString(
                        if (step.specialAccess) R.string.setup_open_settings else R.string.setup_grant,
                    )
                    setOnClickListener { runStep(step) }
                }
                row.addView(button)
            }
            list.addView(row)
        }
    }

    /** Runtime permissions a step requests in-app (empty for special access). */
    private fun runtimePermissionsFor(step: PermissionFlow.Step): List<String> = when (step) {
        PermissionFlow.Step.NOTIFICATIONS_RUNTIME ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                listOf(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                emptyList()
            }
        PermissionFlow.Step.LOCATION -> listOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
        )
        PermissionFlow.Step.MEDIA ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                listOf(
                    Manifest.permission.READ_MEDIA_IMAGES,
                    Manifest.permission.READ_MEDIA_VIDEO,
                    Manifest.permission.READ_MEDIA_AUDIO,
                )
            } else {
                @Suppress("DEPRECATION")
                listOf(Manifest.permission.READ_EXTERNAL_STORAGE)
            }
        PermissionFlow.Step.CALL_LOG -> listOf(Manifest.permission.READ_CALL_LOG)
        PermissionFlow.Step.SMS -> listOf(
            Manifest.permission.READ_SMS,
            Manifest.permission.RECEIVE_SMS,
        )
        PermissionFlow.Step.CONTACTS -> listOf(Manifest.permission.READ_CONTACTS)
        PermissionFlow.Step.CALENDAR -> listOf(Manifest.permission.READ_CALENDAR)
        PermissionFlow.Step.PHONE_AND_MIC -> listOf(
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.RECORD_AUDIO,
        )
        else -> emptyList()
    }

    private fun runStep(step: PermissionFlow.Step) {
        val runtime = runtimePermissionsFor(step).filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (runtime.isNotEmpty()) {
            setupRuntimePermissions.launch(runtime.toTypedArray())
            return
        }
        when (step) {
            PermissionFlow.Step.BACKGROUND_LOCATION -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                    Permissions.location(this)
                ) {
                    backgroundPermission.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                } else {
                    // Background location needs foreground location first.
                    runStep(PermissionFlow.Step.LOCATION)
                }
            }
            PermissionFlow.Step.NOTIFICATION_ACCESS ->
                startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
            PermissionFlow.Step.ACCESSIBILITY ->
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            PermissionFlow.Step.USAGE_ACCESS ->
                startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
            PermissionFlow.Step.ALL_FILES -> openAllFilesAccess()
            PermissionFlow.Step.BATTERY_UNRESTRICTED -> {
                try {
                    startActivity(
                        Intent(
                            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            android.net.Uri.parse("package:$packageName"),
                        ),
                    )
                } catch (e: Exception) {
                    startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                }
            }
            PermissionFlow.Step.DEVICE_ADMIN -> {
                val admin = ComponentName(this, AndsvAdminReceiver::class.java)
                startActivity(
                    Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                        .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, admin)
                        .putExtra(
                            DevicePolicyManager.EXTRA_ADD_EXPLANATION,
                            getString(R.string.admin_explanation),
                        ),
                )
            }
            PermissionFlow.Step.INSTALL_UPDATES -> OtaManager.openInstallPermissionSettings(this)
            else -> Unit
        }
    }

    /**
     * Accept everything: request every missing runtime permission in one
     * batch, then walk the special-access screens one Continue tap at a
     * time (Android allows no batch dialog for those). Resumable: leaving
     * and returning shows correct checkmarks and the true next step.
     */
    private fun acceptEverything() {
        val state = permissionState()
        val missingRuntime = state.steps
            .filter { !state.isGranted(it) && !it.specialAccess }
            .flatMap { runtimePermissionsFor(it) }
            .distinct()
            .filter {
                ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
            }
        if (missingRuntime.isNotEmpty()) {
            setupRuntimePermissions.launch(missingRuntime.toTypedArray())
            return
        }
        val next = state.nextStep ?: return
        runStep(next)
    }

    // --- OTA self-update -----------------------------------------------------

    private fun checkForUpdate(force: Boolean) {
        if (!store.hasAnyPairedDestination) {
            if (force) Toast.makeText(this, R.string.update_none, Toast.LENGTH_SHORT).show()
            return
        }
        lifecycleScope.launch {
            val manifest = OtaManager.check(this@PairingActivity, force = force)
            if (manifest == null) {
                if (force) {
                    Toast.makeText(this@PairingActivity, R.string.update_none, Toast.LENGTH_SHORT).show()
                }
                return@launch
            }
            AlertDialog.Builder(this@PairingActivity)
                .setTitle(R.string.update_available_title)
                .setMessage(
                    getString(
                        R.string.update_available_message,
                        manifest.versionName,
                        manifest.notes.ifBlank { "A newer version of Andsv is ready." },
                    ),
                )
                .setPositiveButton(R.string.update_install) { _, _ -> installUpdate(manifest) }
                .setNeutralButton(R.string.update_later) { _, _ -> OtaManager.snooze(this@PairingActivity) }
                .setNegativeButton(R.string.update_dismiss) { _, _ ->
                    OtaManager.dismiss(this@PairingActivity, manifest)
                }
                .show()
        }
    }

    private fun installUpdate(manifest: OtaLogic.Manifest) {
        setStatus(getString(R.string.update_downloading), StatusTone.NEUTRAL)
        lifecycleScope.launch {
            when (val result = OtaManager.downloadAndInstall(this@PairingActivity, manifest)) {
                is OtaManager.InstallResult.InstallerLaunched ->
                    setStatus(getString(R.string.monitoring_on), StatusTone.OK)
                is OtaManager.InstallResult.NeedsInstallPermission -> {
                    AlertDialog.Builder(this@PairingActivity)
                        .setTitle(R.string.update_available_title)
                        .setMessage(R.string.update_needs_permission)
                        .setPositiveButton(R.string.setup_open_settings) { _, _ ->
                            OtaManager.openInstallPermissionSettings(this@PairingActivity)
                        }
                        .setNegativeButton(R.string.cancel, null)
                        .show()
                }
                is OtaManager.InstallResult.Failed ->
                    setStatus(getString(R.string.update_failed, result.reason), StatusTone.DANGER)
            }
        }
    }

    private fun startMonitoring() {
        AndsvService.start(this)
        setStatus(getString(R.string.monitoring_on), StatusTone.OK)
        binding.pairButton.isEnabled = false
    }
}
