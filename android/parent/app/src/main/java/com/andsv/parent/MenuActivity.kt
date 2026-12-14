package com.andsv.parent

import android.content.Intent
import android.os.Bundle
import android.util.TypedValue
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.andsv.parent.databinding.ActivityMenuBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Menu tab: everything the web dashboard has, in one place. The web's sidebar
 * holds the device sections the bottom bar does not — Watchlist, safe zones,
 * media, app usage, device controls, diagnostics — and the storage buttons that
 * used to sit at the bottom of Chats ("Sync new", "Erase saved copy") live here
 * now, so Chats is only chats.
 */
class MenuActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMenuBinding
    private lateinit var store: Store
    private lateinit var db: LocalDb

    private var deviceId: String = ""
    private var deviceName: String = ""
    private var serverId: String = "cloudflare"

    private val changePin = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode == RESULT_OK) {
            Toast.makeText(this, R.string.pin_changed, Toast.LENGTH_SHORT).show()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        db = LocalDb(this)
        serverId = store.currentServerId
        deviceId = intent.getStringExtra("deviceId") ?: ""
        deviceName = intent.getStringExtra("deviceName") ?: getString(R.string.app_name)
        if (deviceId.isEmpty()) {
            finish()
            return
        }
        binding = ActivityMenuBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.title.text = getString(R.string.menu_title)
        binding.serverLine.text = "$deviceName · ${store.currentServer.name}"
        binding.menuButton.setOnClickListener { finish() }
        DeviceNav.bind(binding.bottomNav.root, this, null, deviceId, deviceName)
        buildMenu()
        refreshSavedLine()
        loadDeviceDetail()
    }

    override fun onDestroy() {
        db.close()
        super.onDestroy()
    }

    private fun buildMenu() {
        val content = binding.content
        content.removeAllViews()
        section(content, getString(R.string.menu_storage))
        infoRow(content, "saved", getString(R.string.loading))
        rowButton(content, getString(R.string.sync_new)) { syncNew() }
        rowButton(content, getString(R.string.reload_from_start)) { askReload() }
        rowButton(content, getString(R.string.erase_saved_copy)) { askErase() }

        section(content, getString(R.string.menu_watch))
        rowButton(content, getString(R.string.watchlist_title)) { open(WatchlistActivity::class.java) }
        rowButton(content, getString(R.string.geofences_title)) { open(GeofencesActivity::class.java) }
        rowButton(content, getString(R.string.media_title)) { open(MediaActivity::class.java) }
        rowButton(content, getString(R.string.usage_title)) { open(UsageActivity::class.java) }

        section(content, getString(R.string.menu_device))
        rowButton(content, getString(R.string.lock_phone)) { askCommand("lock") }
        rowButton(content, getString(R.string.unlock_phone)) { askCommand("unlock") }

        section(content, getString(R.string.menu_diagnostics))
        infoRow(content, "detail", getString(R.string.loading))
        rowButton(content, getString(R.string.diagnostics_title)) {
            open(DiagnosticsActivity::class.java)
        }
        rowButton(content, getString(R.string.capture_title)) {
            open(CaptureSettingsActivity::class.java)
        }

        section(content, getString(R.string.menu_account))
        rowButton(content, getString(R.string.open_web_dashboard)) {
            startActivity(Intent(this, MainWebActivity::class.java))
        }
        rowButton(content, getString(R.string.change_pin)) {
            val intent = Intent(this, PinLockActivity::class.java)
            intent.putExtra(PinLockActivity.EXTRA_MODE, PinLockActivity.MODE_CHANGE)
            changePin.launch(intent)
        }
        rowButton(content, getString(R.string.sign_out)) { signOut() }
    }

    private fun open(activity: Class<out AppCompatActivity>) {
        val intent = Intent(this, activity)
        intent.putExtra("deviceId", deviceId)
        intent.putExtra("deviceName", deviceName)
        startActivity(intent)
    }

    private fun section(parent: LinearLayout, title: String) {
        parent.addView(TextView(this).apply {
            text = title
            setTextColor(ContextCompat.getColor(this@MenuActivity, R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setPadding(0, dp(18), 0, dp(6))
        })
    }

    private fun infoRow(parent: LinearLayout, id: String, text: String): TextView {
        return TextView(this).apply {
            this.text = text
            tag = id
            setTextColor(ContextCompat.getColor(this@MenuActivity, R.color.muted))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(0, 0, 0, dp(8))
            parent.addView(this)
        }
    }

    private fun setInfo(id: String, text: String) {
        val content = binding.content
        for (i in 0 until content.childCount) {
            val child = content.getChildAt(i)
            if (child is TextView && child.tag == id) {
                child.text = text
                return
            }
        }
    }

    private fun rowButton(parent: LinearLayout, label: String, onClick: () -> Unit) {
        parent.addView(Button(this).apply {
            text = label
            setTextColor(ContextCompat.getColor(this@MenuActivity, R.color.ink))
            setBackgroundResource(R.drawable.card_bg)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(52),
            ).apply { topMargin = dp(8) }
            setOnClickListener { onClick() }
        })
    }

    private fun refreshSavedLine() {
        lifecycleScope.launch(Dispatchers.IO) {
            val chats = db.countEvents(serverId, deviceId, "message", "chat")
            val alerts = db.countEvents(serverId, deviceId, "message", "notification")
            val mb = db.storedBytes(this@MenuActivity) / 1_048_576.0
            withContext(Dispatchers.Main) {
                setInfo("saved", getString(R.string.menu_saved, chats, alerts, mb))
            }
        }
    }

    private fun loadDeviceDetail() {
        lifecycleScope.launch(Dispatchers.IO) {
            val api = Api(store.baseUrl, store.tokenFor(serverId))
            val detail = api.deviceDetail(deviceId)
            withContext(Dispatchers.Main) {
                if (detail == null) {
                    setInfo("detail", getString(R.string.not_available_server))
                    return@withContext
                }
                setInfo(
                    "detail",
                    getString(
                        R.string.menu_diagnostics_text,
                        detail.id,
                        detail.pairedAt?.let { TimeFormat.formatDayTime(it) }
                            ?: getString(R.string.never_seen),
                        detail.lastSeenAt?.let { TimeFormat.formatDayTime(it) }
                            ?: getString(R.string.never_seen),
                        appVersion(),
                    ),
                )
            }
        }
    }

    private fun syncNew() {
        lifecycleScope.launch(Dispatchers.IO) {
            try {
                val api = Api(store.baseUrl, store.tokenFor(serverId))
                // Sync new is a catch-up walk now: it loads everything from
                // where the saved copy stopped to the newest message, so it
                // can take a while the first time. Report a failure honestly
                // instead of toasting success over a stopped walk.
                val chat = ChatSync.fromApiForSource(api, db, serverId, deviceId, "chat").syncNew()
                val alerts =
                    ChatSync.fromApiForSource(api, db, serverId, deviceId, "notification").syncNew()
                val error = chat.error ?: alerts.error
                withContext(Dispatchers.Main) {
                    if (error != null) {
                        Toast.makeText(
                            this@MenuActivity,
                            getString(R.string.load_failed, error),
                            Toast.LENGTH_SHORT,
                        ).show()
                    } else {
                        Toast.makeText(
                            this@MenuActivity,
                            getString(R.string.synced_new_count, chat.newSaved + alerts.newSaved),
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                    refreshSavedLine()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    Toast.makeText(
                        this@MenuActivity,
                        getString(R.string.load_failed, e.message ?: ""),
                        Toast.LENGTH_SHORT,
                    ).show()
                }
            }
        }
    }

    private fun askReload() {
        AlertDialog.Builder(this)
            .setTitle(R.string.reload_from_start)
            .setMessage(R.string.reload_confirm)
            .setPositiveButton(R.string.reload) { _, _ ->
                lifecycleScope.launch(Dispatchers.IO) {
                    db.clearSyncStateForKind(serverId, deviceId, "message")
                    // Forget the arrival cursors too, or the next refresh
                    // would skip everything received before them.
                    db.clearSyncStateForKind(serverId, deviceId, "sync")
                    withContext(Dispatchers.Main) {
                        Toast.makeText(
                            this@MenuActivity, R.string.reloaded, Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun askErase() {
        AlertDialog.Builder(this)
            .setTitle(R.string.erase_saved_copy)
            .setMessage(R.string.erase_saved_confirm)
            .setPositiveButton(R.string.erase) { _, _ ->
                lifecycleScope.launch(Dispatchers.IO) {
                    db.erase(serverId, deviceId)
                    withContext(Dispatchers.Main) {
                        Toast.makeText(
                            this@MenuActivity, R.string.erased, Toast.LENGTH_SHORT,
                        ).show()
                        refreshSavedLine()
                    }
                }
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun askCommand(type: String) {
        val title = if (type == "lock") R.string.lock_phone else R.string.unlock_phone
        AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(
                if (type == "lock") R.string.lock_confirm else R.string.unlock_confirm,
            )
            .setPositiveButton(R.string.send) { _, _ ->
                lifecycleScope.launch(Dispatchers.IO) {
                    val ok = Api(store.baseUrl, store.tokenFor(serverId))
                        .sendCommand(deviceId, type)
                    withContext(Dispatchers.Main) {
                        Toast.makeText(
                            this@MenuActivity,
                            if (ok) R.string.command_sent else R.string.command_failed,
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun signOut() {
        store.signOut()
        startActivity(Intent(this, LoginActivity::class.java))
        finish()
    }

    private fun appVersion(): String = try {
        packageManager.getPackageInfo(packageName, 0).versionName ?: "?"
    } catch (e: Exception) {
        "?"
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
