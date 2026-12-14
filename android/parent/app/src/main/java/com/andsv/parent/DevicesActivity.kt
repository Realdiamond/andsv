package com.andsv.parent

import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.andsv.parent.databinding.ActivityDevicesBinding
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant

/**
 * How long ago an ISO timestamp was, in words ("Active 2 min ago") — the device
 * list shows this instead of a raw timestamp, like the web dashboard does.
 * Returns the input unchanged when it cannot be parsed.
 */
internal fun relativeTimeLabel(iso: String, now: Instant = Instant.now()): String {
    val then = try {
        Instant.parse(iso)
    } catch (e: Exception) {
        return iso
    }
    val mins = Duration.between(then, now).toMinutes()
    return when {
        mins < 1 -> "Active just now"
        mins < 60 -> "Active $mins min ago"
        mins < 24 * 60 -> "Active ${mins / 60}h ago"
        else -> "Active ${mins / (24 * 60)}d ago"
    }
}

class DevicesActivity : AppCompatActivity() {

    private lateinit var binding: ActivityDevicesBinding
    private lateinit var store: Store

    private var allDevices: List<DeviceSummary> = emptyList()
    private var query: String = ""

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
        binding = ActivityDevicesBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.signOut.setOnClickListener {
            store.signOut()
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
        }
        binding.changePin.setOnClickListener {
            val intent = Intent(this, PinLockActivity::class.java)
            intent.putExtra(PinLockActivity.EXTRA_MODE, PinLockActivity.MODE_CHANGE)
            changePin.launch(intent)
        }
        binding.clearSearch.setOnClickListener { binding.search.setText("") }
        binding.search.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                binding.clearSearch.visibility =
                    if (s.isNullOrEmpty()) View.GONE else View.VISIBLE
                query = s?.toString()?.trim().orEmpty()
                renderList()
            }
        })
        renderServerSegments()
    }

    override fun onResume() {
        super.onResume()
        load()
    }

    /** One chip per server; the current server is filled, the others are quiet. */
    private fun renderServerSegments() {
        val servers = Api.defaultServers()
        binding.serverSegments.removeAllViews()
        for (server in servers) {
            val selected = server.id == store.currentServerId
            val chip = TextView(this).apply {
                text = server.name
                setTextColor(
                    ContextCompat.getColor(
                        this@DevicesActivity,
                        if (selected) R.color.on_brand else R.color.ink,
                    ),
                )
                setBackgroundResource(
                    if (selected) R.drawable.chip_selected else R.drawable.chip_unselected,
                )
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setTypeface(typeface, if (selected) Typeface.BOLD else Typeface.NORMAL)
                setPadding(dp(16), dp(10), dp(16), dp(10))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { marginEnd = dp(8) }
            }
            chip.setOnClickListener {
                if (store.currentServerId == server.id) return@setOnClickListener
                store.currentServerId = server.id
                renderServerSegments()
                if (store.tokenFor(server.id).isNullOrEmpty()) {
                    startActivity(Intent(this, LoginActivity::class.java))
                    finish()
                } else {
                    load()
                }
            }
            binding.serverSegments.addView(chip)
        }
    }

    private fun load() {
        val token = store.token ?: return
        binding.status.text = getString(R.string.loading)
        lifecycleScope.launch {
            val devices = Api(store.baseUrl, token).listDevices()
            allDevices = devices
            binding.heroCount.text = getString(R.string.devices_hero, devices.size)
            renderList()
        }
    }

    private fun renderList() {
        val shown = if (query.isEmpty()) {
            allDevices
        } else {
            allDevices.filter { (it.name ?: "").contains(query, ignoreCase = true) }
        }
        binding.list.removeAllViews()
        binding.status.text = when {
            allDevices.isEmpty() -> getString(R.string.no_devices)
            shown.isEmpty() -> getString(R.string.no_devices)
            else -> ""
        }
        for (device in shown) binding.list.addView(deviceRow(device))
    }

    /** A device card: a 48dp avatar with the device's first letter, the name,
     * the server and when it was last seen, a status pill, and a chevron. */
    private fun deviceRow(device: DeviceSummary): View {
        val pad = dp(16)
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(pad, pad, pad, pad)
            setBackgroundResource(R.drawable.card_bg)
            isClickable = true
            isFocusable = true
            val outValue = TypedValue()
            theme.resolveAttribute(android.R.attr.selectableItemBackground, outValue, true)
            foreground = ContextCompat.getDrawable(this@DevicesActivity, outValue.resourceId)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { setMargins(0, 0, 0, dp(12)) }
        }

        val name = device.name ?: getString(R.string.unnamed)
        val avatar = TextView(this).apply {
            text = name.firstOrNull()?.uppercase().orEmpty()
            setTextColor(ContextCompat.getColor(this@DevicesActivity, R.color.on_brand))
            setBackgroundResource(R.drawable.avatar_circle)
            gravity = Gravity.CENTER
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setTypeface(typeface, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
        }

        val seen = device.lastSeenAt?.let { relativeTimeLabel(it) } ?: getString(R.string.never_seen)
        val textCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(12)
            }
        }
        val nameView = TextView(this).apply {
            text = name
            setTextColor(ContextCompat.getColor(this@DevicesActivity, R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            setTypeface(typeface, Typeface.BOLD)
        }
        val metaView = TextView(this).apply {
            text = "${store.currentServer.name} · $seen"
            setTextColor(ContextCompat.getColor(this@DevicesActivity, R.color.muted))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        }
        textCol.addView(nameView)
        textCol.addView(metaView)

        val paired = device.pairedAt != null
        val pill = TextView(this).apply {
            text = if (paired) getString(R.string.paired) else getString(R.string.awaiting)
            val colorRes = if (paired) R.color.ok else R.color.warn
            val bgRes = if (paired) R.drawable.bg_pill_ok else R.drawable.bg_pill_warn
            setTextColor(ContextCompat.getColor(this@DevicesActivity, colorRes))
            setBackgroundResource(bgRes)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setTypeface(typeface, Typeface.BOLD)
            setPadding(dp(10), dp(5), dp(10), dp(5))
        }

        val chevron = TextView(this).apply {
            text = "›"
            setTextColor(ContextCompat.getColor(this@DevicesActivity, R.color.faint))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
            setPadding(dp(10), 0, 0, 0)
        }

        row.addView(avatar)
        row.addView(textCol)
        row.addView(pill)
        row.addView(chevron)

        row.setOnClickListener {
            val intent = Intent(this, DeviceActivity::class.java)
            intent.putExtra("deviceId", device.id)
            intent.putExtra("deviceName", name)
            startActivity(intent)
        }
        return row
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
