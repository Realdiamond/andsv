package com.andsv.parent

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.andsv.parent.databinding.ActivityAlertsBinding
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Alerts tab: notification messages saved on this phone, newest first — the same
 * local-save idea as Chats, but for notifications. Messenger, which only ever sends
 * notifications and no on-screen chats, lives here: its 277 messages are alerts,
 * not chats, and this tab says so instead of counting them as chats. Loading, saving,
 * and signing out behave like Chats: "Load all alerts" keeps loading until the end,
 * and signing out never deletes the saved copy.
 */
class AlertsActivity : AppCompatActivity() {

    private lateinit var binding: ActivityAlertsBinding
    private lateinit var store: Store
    private lateinit var db: LocalDb
    private lateinit var sync: ChatSync
    private lateinit var adapter: AlertAdapter

    private var deviceId: String = ""
    private var serverId: String = "cloudflare"

    /** Alerts currently shown, so "Load older alerts" can append the next page. */
    private var shown: List<LocalDb.StoredEvent> = emptyList()

    private val dayOptions = listOf(
        "All days" to null,
        "Today" to 0,
        "Yesterday" to 1,
        "Last 7 days" to 7,
    )
    private var dayIndex = 0
    private var spinnerReady = false

    private val searchHandler = Handler(Looper.getMainLooper())
    private var searchRunnable: Runnable? = null
    private var loadJob: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        db = LocalDb(this)
        serverId = store.currentServerId
        deviceId = intent.getStringExtra("deviceId") ?: ""
        if (deviceId.isEmpty()) {
            finish()
            return
        }
        sync = ChatSync.fromApiForSource(
            Api(store.baseUrl, store.tokenFor(serverId)), db, serverId, deviceId, "notification",
        )
        binding = ActivityAlertsBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.title.text = getString(R.string.alerts_title)
        binding.serverLine.text =
            "${intent.getStringExtra("deviceName") ?: getString(R.string.app_name)} · ${store.currentServer.name}"

        adapter = AlertAdapter(emptyList())
        binding.list.layoutManager = LinearLayoutManager(this)
        binding.list.adapter = adapter

        binding.search.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                binding.clearSearch.visibility =
                    if (s.isNullOrEmpty()) View.GONE else View.VISIBLE
                searchRunnable?.let { searchHandler.removeCallbacks(it) }
                searchRunnable = Runnable { refreshList() }
                searchHandler.postDelayed(searchRunnable!!, 300)
            }
        })

        binding.clearSearch.setOnClickListener { binding.search.setText("") }
        binding.loadMore.setOnClickListener { loadMore() }
        binding.loadAll.setOnClickListener { loadAll() }
        binding.stopLoading.setOnClickListener { stopLoading() }
        binding.loadOlder.setOnClickListener { loadOlder() }
        DeviceNav.bindMenuButton(
            binding.menuButton, this, deviceId,
            intent.getStringExtra("deviceName") ?: "",
        )
        DeviceNav.bind(
            binding.bottomNav.root, this, DeviceNav.Tab.ALERTS,
            deviceId, intent.getStringExtra("deviceName") ?: "",
        )
        val dayAdapter = android.widget.ArrayAdapter(
            this, android.R.layout.simple_spinner_item, dayOptions.map { it.first },
        )
        dayAdapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        binding.daySpinner.adapter = dayAdapter
        binding.daySpinner.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: android.widget.AdapterView<*>, view: android.view.View?, position: Int, id: Long) {
                if (!spinnerReady) return
                dayIndex = position
                refreshList()
            }
            override fun onNothingSelected(parent: android.widget.AdapterView<*>) = Unit
        }
        spinnerReady = true

        refreshList()
        refreshSavedLine()
    }

    override fun onDestroy() {
        loadJob?.cancel()
        searchRunnable?.let { searchHandler.removeCallbacks(it) }
        db.close()
        super.onDestroy()
    }

    private fun currentQuery(): String = binding.search.text?.toString() ?: ""

    private fun dayStartIso(): String? {
        val daysBack = dayOptions[dayIndex].second ?: return null
        val zone = java.time.ZoneId.systemDefault()
        val start = java.time.LocalDate.now(zone).minusDays(daysBack.toLong())
            .atStartOfDay(zone).toInstant()
        return java.time.format.DateTimeFormatter.ISO_INSTANT.format(start)
    }

    private fun refreshList() {
        val query = currentQuery()
        lifecycleScope.launch(Dispatchers.IO) {
            val rows = db.alertMessages(serverId, deviceId, query, null, dayStart = dayStartIso())
            withContext(Dispatchers.Main) {
                shown = rows
                adapter.update(rows)
                binding.empty.visibility = if (rows.isEmpty()) View.VISIBLE else View.GONE
                binding.loadOlder.visibility = if (rows.size < 500) View.GONE else View.VISIBLE
            }
        }
    }

    /** Append the next 500 saved alerts, so thousands of alerts can be walked. */
    private fun loadOlder() {
        val last = shown.lastOrNull() ?: return
        val before = "${last.capturedAt}|${last.id}"
        val query = currentQuery()
        lifecycleScope.launch(Dispatchers.IO) {
            val rows = db.alertMessages(serverId, deviceId, query, before, dayStart = dayStartIso())
            withContext(Dispatchers.Main) {
                shown = shown + rows
                adapter.update(shown)
                binding.loadOlder.visibility = if (rows.size < 500) View.GONE else View.VISIBLE
            }
        }
    }

    private fun refreshSavedLine() {
        lifecycleScope.launch(Dispatchers.IO) {
            val count = db.countEvents(serverId, deviceId, "message", "notification")
            val mb = db.storedBytes(this@AlertsActivity) / 1_048_576.0
            withContext(Dispatchers.Main) {
                binding.savedLine.text = getString(R.string.alerts_saved, count, mb)
            }
        }
    }

    private fun loadMore() {
        setLoading(true)
        loadJob = lifecycleScope.launch(Dispatchers.IO) {
            try {
                val result = sync.loadMore()
                withContext(Dispatchers.Main) {
                    binding.progress.text = if (result.endReached) {
                        getString(R.string.end_of_list)
                    } else {
                        getString(R.string.loaded_total, result.loadedTotal)
                    }
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: CancellationException) {
                withContext(NonCancellable + Dispatchers.Main) {
                    binding.progress.text = getString(R.string.stopped_early, 0L)
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    binding.progress.text = getString(R.string.load_failed, e.message ?: "")
                }
            } finally {
                withContext(NonCancellable + Dispatchers.Main) { setLoading(false) }
            }
        }
    }

    private fun loadAll() {
        setLoading(true)
        loadJob = lifecycleScope.launch(Dispatchers.IO) {
            try {
                val startCount = db.countEvents(serverId, deviceId, "message", "notification")
                val result = sync.loadAll(dayStart = null) { savedSoFar, batches, endReached ->
                    runOnUiThread {
                        val more = savedSoFar - startCount
                        binding.progress.text = getString(R.string.loading_progress, more, batches, savedSoFar)
                        if (endReached) binding.progress.text = getString(R.string.end_of_list)
                    }
                }
                withContext(Dispatchers.Main) {
                    when {
                        result.error != null -> binding.progress.text =
                            getString(R.string.load_failed_resume, result.error, result.loadedTotal)
                        result.endReached -> binding.progress.text = getString(R.string.end_of_list)
                        result.stoppedEarly -> binding.progress.text =
                            getString(R.string.stopped_early, result.loadedTotal)
                        else -> binding.progress.text =
                            getString(R.string.loaded_total, result.loadedTotal)
                    }
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: CancellationException) {
                // NonCancellable: without it, pressing Stop cancels this
                // cleanup too, and the progress stays on screen looking
                // like the load never stopped.
                withContext(NonCancellable + Dispatchers.Main) {
                    binding.progress.text = getString(R.string.stopped_early, 0L)
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    binding.progress.text = getString(R.string.load_failed, e.message ?: "")
                }
            } finally {
                withContext(NonCancellable + Dispatchers.Main) { setLoading(false) }
            }
        }
    }

    private fun stopLoading() {
        loadJob?.cancel()
    }

    private fun setLoading(loading: Boolean) {
        binding.loadMore.isEnabled = !loading
        binding.loadAll.isEnabled = !loading
        binding.stopLoading.visibility = if (loading) View.VISIBLE else View.GONE
        if (loading) binding.progress.text = getString(R.string.loading)
    }
}
