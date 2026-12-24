package com.andsv.parent

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Spinner
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.andsv.parent.databinding.ActivityChatsBinding
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Native Chats: conversations saved on this phone, from the phone's own SQLite database —
 * not the browser. Loading, searching, and signing out behave like the fixed web dashboard:
 * "Load all messages" keeps loading by itself until the server has nothing more; signing
 * out never deletes the saved copy; the search word is kept per app; and switching apps
 * never wipes it.
 *
 * Day and App are dropdowns, as they were before the chips — one tap to open the list,
 * like the web's filters. The App list shows real names (WhatsApp, WhatsApp Business,
 * TikTok, Messenger, Instagram, Snapchat, Telegram, Facebook) for every app the family
 * uses, even one with no messages saved yet, never raw values like "android" or
 * "musically". Picking an app shows every stored spelling of it.
 *
 * "Sync new" and "Erase saved copy" live in the Menu tab now, not at the bottom of
 * this screen — but this tab still has its own way to get the newest messages:
 * a "Refresh newest" button and pull-down-to-refresh on the list, and opening
 * the tab catches up by itself, like the web dashboard does. Refresh newest is a
 * catch-up walk: it loads from where the saved copy stopped all the way to the
 * newest message, however many that takes, instead of jumping to the newest page
 * and leaving a hole in between.
 *
 * The header is slim so the conversation list gets the screen: search and Refresh
 * newest stay visible, and Day, App, Load all and Load more hide behind the
 * Filters button until tapped.
 *
 * The conversation list is paged 500 at a time with "Load more conversations":
 * there used to be a hard cap of 500 with no way past it, so a conversation
 * whose last message was older than the 500th row was silently hidden even
 * when its messages were already saved on the phone.
 */
class ChatsActivity : AppCompatActivity() {

    private lateinit var binding: ActivityChatsBinding
    private lateinit var store: Store
    private lateinit var db: LocalDb
    private lateinit var sync: ChatSync
    private lateinit var adapter: ConversationAdapter

    private var deviceId: String = ""
    private var serverId: String = "cloudflare"

    private val dayOptions = listOf(
        "All days" to null,
        "Today" to 0,
        "Yesterday" to 1,
        "Last 7 days" to 7,
    )
    private var dayIndex = 0
    /** Picker values: null means All apps, otherwise a stored app value. */
    private var appValues: List<String?> = listOf(null)
    private var appIndex = 0
    /** Raw app values already saved on this phone, for matching stored spellings. */
    private var savedAppValues: List<String> = emptyList()
    private var settingSearchText = false
    private var spinnersReady = false
    private val searchHandler = Handler(Looper.getMainLooper())
    private var searchRunnable: Runnable? = null
    private var loadJob: Job? = null
    private var refreshJob: Job? = null
    /** Conversations shown so far, and how many match the current filters. */
    private var conversationRows: List<LocalDb.ConversationRow> = emptyList()
    private var conversationTotal: Long = 0

    companion object {
        /** Conversations loaded per page of the list. */
        const val CONVERSATION_PAGE = 500
    }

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
        sync = ChatSync.fromApi(Api(store.baseUrl, store.tokenFor(serverId)), db, serverId, deviceId)
        binding = ActivityChatsBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.title.text = intent.getStringExtra("deviceName") ?: getString(R.string.app_name)
        binding.serverLine.text = store.currentServer.name

        adapter = ConversationAdapter(emptyList()) { row ->
            val intent = Intent(this, ThreadActivity::class.java)
            intent.putExtra("deviceId", deviceId)
            intent.putExtra("deviceName", binding.title.text.toString())
            intent.putExtra("app", row.app)
            intent.putExtra("conversation", row.conversation)
            intent.putExtra("dayStart", dayStartIso())
            startActivity(intent)
        }
        binding.list.layoutManager = LinearLayoutManager(this)
        binding.list.adapter = adapter

        setupDropdown(binding.daySpinner, dayOptions.map { it.first }) { position ->
            if (dayIndex != position) {
                dayIndex = position
                refreshList()
            }
        }
        setupDropdown(binding.appSpinner, listOf(getString(R.string.all_apps))) { position ->
            if (appIndex != position) {
                appIndex = position
                restoreSearchWord()
                refreshAppDropdown()
                refreshList()
            }
        }

        binding.search.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                binding.clearSearch.visibility =
                    if (s.isNullOrEmpty()) View.GONE else View.VISIBLE
                if (settingSearchText) return
                searchRunnable?.let { searchHandler.removeCallbacks(it) }
                val query = s?.toString() ?: ""
                searchRunnable = Runnable {
                    saveSearchWord(query)
                    refreshList()
                }
                searchHandler.postDelayed(searchRunnable!!, 300)
            }
        })

        binding.clearSearch.setOnClickListener { binding.search.setText("") }
        binding.loadMore.setOnClickListener { loadMore() }
        binding.loadAll.setOnClickListener { loadAll() }
        binding.stopLoading.setOnClickListener { stopLoading() }
        binding.refreshNewest.setOnClickListener { refreshNewest() }
        binding.filtersToggle.setOnClickListener { toggleFilters() }
        binding.swipeRefresh.setOnRefreshListener { refreshNewest() }
        binding.loadMoreConversations.setOnClickListener { loadMoreConversations() }
        DeviceNav.bindMenuButton(
            binding.menuButton, this, deviceId, binding.title.text.toString(),
        )
        DeviceNav.bind(
            binding.bottomNav.root, this, DeviceNav.Tab.CHATS,
            deviceId, binding.title.text.toString(),
        )

        refreshAppDropdown()
        restoreSearchWord()
        refreshList()
        refreshSavedLine()
    }

    /**
     * Entering this tab fetches the newest messages from the server by itself,
     * like the web dashboard does — the parent used to show only what was
     * already saved, and the newest messages only arrived after leaving the
     * tab for Menu → Sync new. Skipped while a load or a refresh is already
     * running, so coming back from a thread never stacks two fetches.
     */
    override fun onResume() {
        super.onResume()
        if (loadJob?.isActive == true || refreshJob?.isActive == true) return
        refreshNewest()
    }

    override fun onDestroy() {
        loadJob?.cancel()
        refreshJob?.cancel()
        searchRunnable?.let { searchHandler.removeCallbacks(it) }
        db.close()
        super.onDestroy()
    }

    /** Show or hide the Day / App / Load panel behind the Filters button. */
    private fun toggleFilters() {
        val show = binding.filterPanel.visibility != View.VISIBLE
        binding.filterPanel.visibility = if (show) View.VISIBLE else View.GONE
        binding.filtersToggle.text =
            getString(if (show) R.string.hide_filters else R.string.filters)
    }

    /** Show a progress or result line under the header buttons. */
    private fun showProgress(text: String) {
        binding.progress.visibility = View.VISIBLE
        binding.progress.text = text
    }

    private fun setupDropdown(spinner: Spinner, labels: List<String>, onPick: (Int) -> Unit) {
        val adapter = ArrayAdapter(this, android.R.layout.simple_spinner_item, labels)
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        spinner.adapter = adapter
        spinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>, view: View?, position: Int, id: Long) {
                if (!spinnersReady) return
                onPick(position)
            }
            override fun onNothingSelected(parent: AdapterView<*>) = Unit
        }
    }

    private fun currentApp(): String? = appValues.getOrNull(appIndex)

    /**
     * The loader for the current filter: All apps loads every chat message;
     * one app picked loads that app's messages only, from the server, with
     * its own cursors so neither load can skip the other's messages.
     */
    private fun syncForCurrentFilter(): ChatSync = ChatSync.fromApiForSource(
        Api(store.baseUrl, store.tokenFor(serverId)), db, serverId, deviceId,
        source = "chat",
        apps = currentAppFilterValues() ?: emptyList(),
    )

    /**
     * Every stored app value that means the picked app — one app can be stored under
     * more than one value, and picking it must show all of them. Null means All apps.
     */
    private fun currentAppFilterValues(): List<String>? {
        val picked = currentApp() ?: return null
        val label = AppLabel.label(picked)
        val values = (savedAppValues.filter { AppLabel.label(it) == label } + picked).distinct()
        return values
    }

    private fun dayStartIso(): String? {
        val daysBack = dayOptions[dayIndex].second ?: return null
        val zone = ZoneId.systemDefault()
        val start = LocalDate.now(zone).minusDays(daysBack.toLong()).atStartOfDay(zone).toInstant()
        return DateTimeFormatter.ISO_INSTANT.format(start)
    }

    private fun dayStartInstant(): Instant? = dayStartIso()?.let { Instant.parse(it) }

    private fun refreshAppDropdown() {
        lifecycleScope.launch(Dispatchers.IO) {
            val saved = db.savedApps(serverId, deviceId)
            withContext(Dispatchers.Main) {
                savedAppValues = saved
                val selected = currentApp()
                appValues = listOf(null) + AppLabel.pickerValues(saved)
                val labels = listOf(getString(R.string.all_apps)) +
                    appValues.drop(1).map { AppLabel.label(it) }
                appIndex = appValues.indexOf(selected).takeIf { it >= 0 } ?: 0
                val adapter = ArrayAdapter(
                    this@ChatsActivity,
                    android.R.layout.simple_spinner_item,
                    labels,
                )
                adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
                binding.appSpinner.adapter = adapter
                binding.appSpinner.setSelection(appIndex)
                spinnersReady = true
            }
        }
    }

    /** Put the saved search word for the current app back into the box. */
    private fun restoreSearchWord() {
        val app = currentApp() ?: return
        lifecycleScope.launch(Dispatchers.IO) {
            val word = db.searchWordFor(serverId, deviceId, app)
            withContext(Dispatchers.Main) {
                settingSearchText = true
                binding.search.setText(word)
                binding.search.setSelection(word.length)
                settingSearchText = false
            }
        }
    }

    private fun saveSearchWord(query: String) {
        val app = currentApp() ?: return
        lifecycleScope.launch(Dispatchers.IO) {
            db.putSearchWord(serverId, deviceId, app, query)
        }
    }

    /** Reload the conversation list from the first page (filters changed). */
    private fun refreshList() {
        conversationRows = emptyList()
        loadConversationPage(offset = 0)
    }

    /** Load one more page of conversations and append it to the list. */
    private fun loadMoreConversations() {
        loadConversationPage(offset = conversationRows.size)
    }

    private fun loadConversationPage(offset: Int) {
        val apps = currentAppFilterValues()
        val dayStart = dayStartIso()
        val query = binding.search.text?.toString() ?: ""
        lifecycleScope.launch(Dispatchers.IO) {
            val total = db.countConversationsForApps(serverId, deviceId, apps, dayStart, query)
            val rows = db.conversationsForApps(
                serverId, deviceId, apps, dayStart, query, CONVERSATION_PAGE, offset,
            )
            withContext(Dispatchers.Main) {
                conversationRows = if (offset == 0) rows else conversationRows + rows
                conversationTotal = total
                adapter.update(conversationRows)
                binding.empty.visibility =
                    if (conversationRows.isEmpty()) View.VISIBLE else View.GONE
                binding.loadMoreConversations.visibility =
                    if (conversationRows.size < conversationTotal) View.VISIBLE else View.GONE
            }
        }
    }

    /**
     * Catch up to the newest messages — the "Refresh newest" button and
     * pull-down-to-refresh both run this, and so does entering the tab. The
     * walk loads page after page from the newest down to where the saved copy
     * stopped, however many messages that takes, so nothing between the old
     * copy and the newest message is skipped. Progress shows while it runs,
     * and Stop cancels it; what already landed stays saved.
     */
    private fun refreshNewest() {
        if (refreshJob?.isActive == true || loadJob?.isActive == true) return
        binding.swipeRefresh.isRefreshing = true
        setLoading(true)
        showProgress(getString(R.string.loading_newest))
        refreshJob = lifecycleScope.launch(Dispatchers.IO) {
            try {
                val result = syncForCurrentFilter().syncNew { newSaved, batches ->
                    runOnUiThread {
                        showProgress(
                            getString(R.string.loading_newest_progress, newSaved, batches),
                        )
                    }
                }
                withContext(Dispatchers.Main) {
                    if (result.error != null) {
                        showProgress(getString(R.string.load_failed, result.error))
                    } else {
                        showProgress(getString(R.string.synced_new_count, result.newSaved))
                    }
                    refreshList()
                    refreshAppDropdown()
                    refreshSavedLine()
                }
            } catch (e: CancellationException) {
                withContext(NonCancellable + Dispatchers.Main) {
                    showProgress(getString(R.string.stopped_early, 0L))
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    showProgress(getString(R.string.load_failed, e.message ?: ""))
                }
            } finally {
                // NonCancellable: without it, pressing Stop cancels this
                // cleanup too, and the spinner and progress stay on screen
                // looking like the load never stopped.
                withContext(NonCancellable + Dispatchers.Main) {
                    binding.swipeRefresh.isRefreshing = false
                    setLoading(false)
                }
            }
        }
    }

    private fun refreshSavedLine() {
        lifecycleScope.launch(Dispatchers.IO) {
            val count = db.countEvents(serverId, deviceId, "message", "chat")
            val mb = db.storedBytes(this@ChatsActivity) / 1_048_576.0
            withContext(Dispatchers.Main) {
                binding.savedLine.text = getString(R.string.saved_on_phone, count, mb)
            }
            refreshFreshness()
        }
    }

    /**
     * Compare the saved copy with the server and say plainly how current
     * it is: up to date, behind by an exact time, or older history not
     * fully loaded yet. Never guesses — if the server cannot be reached,
     * the line says the check failed.
     */
    private suspend fun refreshFreshness() {
        val api = Api(store.baseUrl, store.tokenFor(serverId))
        val text = try {
            val state = Freshness.check(api, db, serverId, deviceId)
            when {
                state.neverSynced -> getString(R.string.fresh_never)
                !state.current && state.behindBy != null -> getString(
                    R.string.fresh_behind, Freshness.describe(state.behindBy),
                )
                !state.current -> getString(R.string.fresh_behind_unknown)
                !state.verifiedComplete -> getString(R.string.fresh_incomplete)
                else -> getString(R.string.fresh_up_to_date)
            }
        } catch (e: Exception) {
            getString(R.string.not_available_server)
        }
        withContext(Dispatchers.Main) {
            binding.freshnessLine.text = text
        }
    }

    private fun loadMore() {
        setLoading(true)
        loadJob = lifecycleScope.launch(Dispatchers.IO) {
            try {
                val result = syncForCurrentFilter().loadMore()
                withContext(Dispatchers.Main) {
                    showProgress(
                        if (result.endReached) {
                            getString(R.string.end_of_list)
                        } else {
                            getString(R.string.loaded_total, result.loadedTotal)
                        },
                    )
                    refreshList()
                    refreshAppDropdown()
                    refreshSavedLine()
                }
            } catch (e: CancellationException) {
                withContext(NonCancellable + Dispatchers.Main) {
                    showProgress(getString(R.string.stopped_early, 0L))
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    showProgress(getString(R.string.load_failed, e.message ?: ""))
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
                val startCount = db.countEvents(serverId, deviceId, "message", "chat")
                val result = syncForCurrentFilter().loadAll(dayStartInstant()) { savedSoFar, batches, endReached ->
                    runOnUiThread {
                        val more = savedSoFar - startCount
                        showProgress(getString(R.string.loading_progress, more, batches, savedSoFar))
                        if (endReached) showProgress(getString(R.string.end_of_list))
                    }
                }
                withContext(Dispatchers.Main) {
                    showProgress(
                        when {
                            result.error != null -> getString(R.string.load_failed, result.error)
                            result.endReached -> getString(R.string.end_of_list)
                            result.stoppedEarly ->
                                getString(R.string.stopped_early, result.loadedTotal)
                            else -> getString(R.string.loaded_total, result.loadedTotal)
                        },
                    )
                    refreshList()
                    refreshAppDropdown()
                    refreshSavedLine()
                }
            } catch (e: CancellationException) {
                withContext(NonCancellable + Dispatchers.Main) {
                    showProgress(getString(R.string.stopped_early, 0L))
                    refreshList()
                    refreshSavedLine()
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    showProgress(getString(R.string.load_failed, e.message ?: ""))
                }
            } finally {
                withContext(NonCancellable + Dispatchers.Main) { setLoading(false) }
            }
        }
    }

    private fun stopLoading() {
        loadJob?.cancel()
        refreshJob?.cancel()
    }

    private fun setLoading(loading: Boolean) {
        binding.loadMore.isEnabled = !loading
        binding.loadAll.isEnabled = !loading
        binding.refreshNewest.isEnabled = !loading
        binding.stopLoading.visibility = if (loading) View.VISIBLE else View.GONE
        binding.loadProgress.visibility = if (loading) View.VISIBLE else View.GONE
        if (loading) showProgress(getString(R.string.loading))
    }
}
