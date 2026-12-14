package com.andsv.parent

import android.content.Intent
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.andsv.parent.databinding.ActivityWatchlistBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Watchlist, from the web dashboard: names, numbers and keywords to watch, and
 * everything that matched them. A term matches as a case-insensitive substring,
 * and numbers match on digits only — the same rule the server uses.
 *
 * The list works like the browser: an "All matches" row first, then one row
 * per term. The search itself runs on the copy saved on this phone, not the
 * server: matches are saved per keyword, only new messages are checked each
 * time, and opening a keyword shows its saved matches at once. The status
 * line says how current the phone copy is compared with the server, so it is
 * always clear whether the local matches are the full truth.
 */
class WatchlistActivity : AppCompatActivity() {

    private lateinit var binding: ActivityWatchlistBinding
    private lateinit var store: Store
    private lateinit var db: LocalDb

    private var deviceId: String = ""
    private var deviceName: String = ""
    private var serverId: String = "cloudflare"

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
        binding = ActivityWatchlistBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.title.text = getString(R.string.watchlist_title)
        binding.serverLine.text = "$deviceName · ${store.currentServer.name}"
        DeviceNav.bindMenuButton(binding.menuButton, this, deviceId, deviceName)
        binding.addTerm.setOnClickListener { addTerm() }
        load()
    }

    private fun api() = Api(store.baseUrl, store.tokenFor(serverId))

    override fun onDestroy() {
        db.close()
        super.onDestroy()
    }

    private fun load() {
        lifecycleScope.launch(Dispatchers.IO) {
            val serverTerms = api().watchTerms(deviceId)
            // If the server cannot be reached, fall back to the keywords
            // already saved on this phone so their matches stay reachable.
            val terms = if (serverTerms.isNotEmpty()) {
                serverTerms
            } else {
                db.knownWatchTerms(serverId, deviceId)
                    .map { WatchTerm(id = "", term = it, createdAt = null) }
            }
            withContext(Dispatchers.Main) {
                render(terms)
                binding.status.text = getString(R.string.watch_searching_phone)
            }
            // Check only the messages saved since the last scan, for every
            // keyword at once, and save any new matches on the phone.
            WatchLocal.scan(db, serverId, deviceId, terms.map { it.term })
            val freshness = try {
                Freshness.check(api(), db, serverId, deviceId)
            } catch (e: Exception) {
                null
            }
            withContext(Dispatchers.Main) {
                binding.status.text = when {
                    freshness == null -> getString(R.string.not_available_server)
                    freshness.neverSynced -> getString(R.string.fresh_never)
                    !freshness.current && freshness.behindBy != null -> getString(
                        R.string.fresh_behind, Freshness.describe(freshness.behindBy),
                    )
                    !freshness.current -> getString(R.string.fresh_behind_unknown)
                    !freshness.verifiedComplete -> getString(R.string.fresh_incomplete)
                    else -> getString(R.string.watch_saved_on_phone)
                }
            }
        }
    }

    /** "All matches" first, like the browser, then one row per term. Tapping
     * a row opens that search on its own page. */
    private fun render(terms: List<WatchTerm>) {
        val content = binding.content
        content.removeAllViews()
        content.addView(allRow())
        if (terms.isEmpty()) {
            content.addView(infoText(getString(R.string.no_terms)))
            return
        }
        for (term in terms) {
            content.addView(termRow(term))
        }
    }

    private fun openResults(term: String?) {
        val intent = Intent(this, WatchlistResultsActivity::class.java)
        intent.putExtra("deviceId", deviceId)
        intent.putExtra("deviceName", deviceName)
        if (term != null) intent.putExtra("term", term)
        startActivity(intent)
    }

    private fun allRow(): LinearLayout {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.card_bg)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
            setOnClickListener { openResults(null) }
        }
        val name = TextView(this).apply {
            text = getString(R.string.watch_all)
            setTextColor(ContextCompat.getColor(this@WatchlistActivity, R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        row.addView(name)
        return row
    }

    private fun termRow(term: WatchTerm): LinearLayout {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.card_bg)
            setPadding(dp(16), dp(12), dp(16), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
            setOnClickListener { openResults(term.term) }
        }
        val name = TextView(this).apply {
            text = term.term
            setTextColor(ContextCompat.getColor(this@WatchlistActivity, R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        row.addView(name)
        if (term.id.isNotEmpty()) {
            val delete = Button(this).apply {
                text = getString(R.string.delete)
                setOnClickListener {
                    lifecycleScope.launch(Dispatchers.IO) {
                        api().deleteWatchTerm(deviceId, term.id)
                        db.deleteWatchTermLocal(serverId, deviceId, term.term)
                        withContext(Dispatchers.Main) { load() }
                    }
                }
            }
            row.addView(delete)
        }
        return row
    }

    private fun addTerm() {
        val term = binding.termInput.text?.toString()?.trim().orEmpty()
        if (term.isEmpty()) return
        lifecycleScope.launch(Dispatchers.IO) {
            val saved = api().addWatchTerm(deviceId, term)
            withContext(Dispatchers.Main) {
                if (saved == null) {
                    Toast.makeText(
                        this@WatchlistActivity, R.string.not_available_server, Toast.LENGTH_SHORT,
                    ).show()
                } else {
                    binding.termInput.setText("")
                    load()
                }
            }
        }
    }

    private fun infoText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(ContextCompat.getColor(this@WatchlistActivity, R.color.muted))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        setPadding(0, 0, 0, dp(6))
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
