package com.andsv.parent

import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.BackgroundColorSpan
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.andsv.parent.databinding.ActivityWatchlistResultsBinding
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * One watchlist search on its own page, arranged like the web dashboard:
 * tap a keyword (or "All matches") in the Watchlist and this page shows
 * what matched it, with the same Day filter the web has — All days first
 * and chosen by default, then today, yesterday and every day that has a
 * match — then the match count,
 * then the matches grouped by chat or contact, the keyword highlighted,
 * each labelled Chat, Alert or Call with its time.
 *
 * The matches come from the copy saved on this phone: opening the page
 * checks only the messages saved since the last scan, adds any new
 * matches to the saved list, and shows it at once — no server search, no
 * 5,000-message limit. The status line says how current the phone copy
 * is compared with the server; when it is behind or incomplete, one
 * button asks the server for what this phone is missing and saves those
 * matches here too. The Day filter only changes what is shown, never
 * what is saved.
 */
class WatchlistResultsActivity : AppCompatActivity() {

    private lateinit var binding: ActivityWatchlistResultsBinding
    private lateinit var store: Store
    private lateinit var db: LocalDb

    private var deviceId: String = ""
    private var deviceName: String = ""
    private var serverId: String = "cloudflare"
    private var term: String? = null

    /** The latest matches, unfiltered. The Day filter picks from these. */
    private var matches: WatchMatches? = null

    /** Day choices: null means All days, otherwise that one day. All days
     * is the default; the parent picks a day only if they want one. */
    private var dayChoices: List<LocalDate?> =
        listOf(null, LocalDate.now(), LocalDate.now().minusDays(1))
    private var dayIndex: Int = 0
    private var spinnerReady: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        db = LocalDb(this)
        serverId = store.currentServerId
        deviceId = intent.getStringExtra("deviceId") ?: ""
        deviceName = intent.getStringExtra("deviceName") ?: getString(R.string.app_name)
        term = intent.getStringExtra("term")?.takeIf { it.isNotBlank() }
        if (deviceId.isEmpty()) {
            finish()
            return
        }
        binding = ActivityWatchlistResultsBinding.inflate(layoutInflater)
        setContentView(binding.root)
        binding.title.text = term ?: getString(R.string.watch_all)
        binding.serverLine.text = "$deviceName · ${store.currentServer.name}"
        binding.menuButton.setOnClickListener { finish() }
        setupDaySpinner()
        load()
    }

    override fun onDestroy() {
        db.close()
        super.onDestroy()
    }

    private fun load() {
        binding.fillFromServer.setOnClickListener { fillFromServer() }
        lifecycleScope.launch(Dispatchers.IO) {
            withContext(Dispatchers.Main) {
                binding.status.text = getString(R.string.watch_searching_phone)
            }
            // Keywords to scan: this page's keyword, or every known keyword
            // for the All matches view.
            val terms = if (term != null) {
                listOf(term!!)
            } else {
                val serverTerms = Api(store.baseUrl, store.tokenFor(serverId))
                    .watchTerms(deviceId).map { it.term }
                serverTerms.ifEmpty { db.knownWatchTerms(serverId, deviceId) }
            }
            WatchLocal.scan(db, serverId, deviceId, terms)
            showLocal()
            val freshness = try {
                Freshness.check(
                    Api(store.baseUrl, store.tokenFor(serverId)), db, serverId, deviceId,
                )
            } catch (e: Exception) {
                null
            }
            withContext(Dispatchers.Main) {
                val incomplete = freshness == null || freshness.neverSynced ||
                    !freshness.current || !freshness.verifiedComplete
                binding.fillFromServer.visibility =
                    if (incomplete) View.VISIBLE else View.GONE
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

    /** Show the matches saved on this phone for this page. */
    private suspend fun showLocal() {
        val total = db.countWatchMatches(serverId, deviceId, term)
        val saved = db.watchMatches(serverId, deviceId, term)
        withContext(Dispatchers.Main) {
            show(WatchLocal.grouped(saved, total))
        }
    }

    /**
     * Ask the server for matches this phone copy is missing and save them
     * here, so they stay. The server scan covers its most recent messages
     * and calls; the phone copy covers everything loaded onto it.
     */
    private fun fillFromServer() {
        binding.fillFromServer.isEnabled = false
        binding.status.text = getString(R.string.watch_searching_server)
        lifecycleScope.launch(Dispatchers.IO) {
            val api = Api(store.baseUrl, store.tokenFor(serverId))
            val raw = api.watchMatchesRaw(deviceId, term)
            if (raw != null) {
                WatchLocal.mergeServerMatches(
                    db, serverId, deviceId, api.parseWatchMatches(raw),
                )
                showLocal()
            }
            withContext(Dispatchers.Main) {
                binding.fillFromServer.isEnabled = true
                binding.status.text = if (raw == null) {
                    getString(R.string.not_available_server)
                } else {
                    getString(R.string.watch_updated)
                }
            }
        }
    }

    /** New matches landed: rebuild the Day choices, keep the chosen day, render. */
    private fun show(newMatches: WatchMatches) {
        matches = newMatches
        val chosen = dayChoices.getOrNull(dayIndex)
        val days = sortedSetOf<LocalDate>(compareByDescending { it })
        days.add(LocalDate.now())
        days.add(LocalDate.now().minusDays(1))
        for (group in newMatches.groups) {
            for (match in group.matches) {
                dayOf(match)?.let { days.add(it) }
            }
        }
        dayChoices = listOf(null) + days.toList()
        dayIndex = dayChoices.indexOf(chosen).takeIf { it >= 0 } ?: 0
        setupDaySpinner()
        render()
    }

    private fun setupDaySpinner() {
        val labels = dayChoices.map { day ->
            if (day == null) {
                getString(R.string.all_days)
            } else {
                TimeFormat.dayLabel(day.atStartOfDay(ZoneId.systemDefault()).toInstant().toString())
            }
        }
        val adapter = ArrayAdapter(this, android.R.layout.simple_spinner_item, labels)
        adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
        spinnerReady = false
        binding.daySpinner.adapter = adapter
        binding.daySpinner.setSelection(dayIndex)
        binding.daySpinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(
                parent: AdapterView<*>?,
                view: View?,
                position: Int,
                id: Long,
            ) {
                if (!spinnerReady) {
                    spinnerReady = true
                    return
                }
                dayIndex = position
                render()
            }

            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
        }
    }

    private fun dayOf(match: WatchMatch): LocalDate? =
        TimeFormat.parse(match.capturedAt)
            ?.atZone(ZoneId.systemDefault())
            ?.toLocalDate()

    /** Groups with only the chosen day's matches, empty groups dropped. */
    private fun filteredGroups(): List<WatchGroup> {
        val all = matches?.groups ?: return emptyList()
        val day = dayChoices.getOrNull(dayIndex) ?: return all
        return all.mapNotNull { group ->
            val kept = group.matches.filter { dayOf(it) == day }
            if (kept.isEmpty()) null else group.copy(count = kept.size, matches = kept)
        }
    }

    private fun render() {
        val groups = filteredGroups()
        val total = groups.sumOf { it.count }
        val day = dayChoices.getOrNull(dayIndex)
        val base = if (term == null) {
            getString(R.string.watch_summary_all, total)
        } else {
            getString(R.string.watch_summary_term, term, total)
        }
        binding.summary.text = if (day == null) {
            base
        } else {
            getString(
                R.string.watch_summary_day,
                base,
                TimeFormat.dayLabel(
                    day.atStartOfDay(ZoneId.systemDefault()).toInstant().toString(),
                ).lowercase(),
            )
        }
        val content = binding.content
        content.removeAllViews()
        if (groups.isEmpty()) {
            content.addView(
                infoText(
                    if (day == null) {
                        getString(R.string.no_matches)
                    } else {
                        getString(
                            R.string.no_matches_day,
                            TimeFormat.dayLabel(
                                day.atStartOfDay(ZoneId.systemDefault())
                                    .toInstant().toString(),
                            ).lowercase(),
                        )
                    },
                ),
            )
            return
        }
        for (group in groups) {
            content.addView(groupHeader(group))
            var previousDay: LocalDate? = null
            for (match in group.matches) {
                // In All days, a day heading wherever the day changes, like the web.
                val matchDay = dayOf(match)
                if (day == null && matchDay != null && matchDay != previousDay) {
                    content.addView(dayHeading(match))
                }
                previousDay = matchDay
                content.addView(matchRow(group, match))
            }
        }
    }

    /** Group heading like the web: initial circle, chat name, app, match count. */
    private fun groupHeader(group: WatchGroup): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(18), 0, dp(6))
        }
        val avatar = TextView(this).apply {
            text = group.title.trim().firstOrNull()?.uppercase() ?: "?"
            setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.white))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTypeface(typeface, Typeface.BOLD)
            gravity = Gravity.CENTER
            setBackgroundResource(R.drawable.avatar_circle)
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
        }
        val names = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f,
            )
        }
        names.addView(TextView(this).apply {
            text = group.title
            setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            setTypeface(typeface, Typeface.BOLD)
        })
        names.addView(TextView(this).apply {
            text = if (group.app == "Calls") {
                getString(R.string.watch_where_call)
            } else {
                AppLabel.label(group.app)
            }
            setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.muted))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        })
        val count = TextView(this).apply {
            text = getString(R.string.watch_total, group.count)
            setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.muted))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        }
        row.addView(avatar)
        row.addView(names)
        row.addView(count)
        return row
    }

    private fun dayHeading(match: WatchMatch): View = TextView(this).apply {
        text = TimeFormat.dayLabel(match.capturedAt)
        setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.muted))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        setTypeface(typeface, Typeface.BOLD)
        gravity = Gravity.CENTER
        setPadding(0, dp(14), 0, dp(2))
    }

    /**
     * One match as a bubble, like the web: Chat / Alert / Call tag, the
     * keyword tag in the All view, the text with the keyword highlighted,
     * and the time. Tap it to open where it came from.
     */
    private fun matchRow(group: WatchGroup, match: WatchMatch): View {
        val outer = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        }
        val bubble = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundResource(
                if (match.direction == "out") R.drawable.bubble_out else R.drawable.bubble_in,
            )
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f,
            )
        }
        val where = when (match.kind) {
            "call" -> getString(R.string.watch_where_call)
            else -> if (match.source == "notification") {
                getString(R.string.watch_where_alert)
            } else {
                getString(R.string.watch_where_chat)
            }
        }
        val tags = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        tags.addView(tag(where))
        if (term == null && match.term.isNotBlank()) {
            tags.addView(tag(match.term))
        }
        bubble.addView(tags)
        val rawText = match.text?.takeIf { it.isNotBlank() }
            ?: listOfNotNull(match.name, match.number)
                .filter { it.isNotBlank() }
                .joinToString(" · ")
                .takeIf { it.isNotBlank() }
            ?: getString(R.string.watch_no_text)
        bubble.addView(TextView(this).apply {
            text = highlighted(rawText, term ?: match.term)
            setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.ink))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setPadding(0, dp(6), 0, 0)
        })
        bubble.addView(TextView(this).apply {
            text = TimeFormat.timeOnly(match.capturedAt)
            setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.faint))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            gravity = Gravity.END
            setPadding(0, dp(4), 0, 0)
        })
        outer.addView(bubble)
        outer.setOnClickListener { openSource(group, match) }
        return outer
    }

    private fun tag(text: String): View = TextView(this).apply {
        this.text = text
        setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.brand_dim))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
        setTypeface(typeface, Typeface.BOLD)
        setBackgroundResource(R.drawable.bg_chip_brand)
        setPadding(dp(8), dp(2), dp(8), dp(2))
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { marginEnd = dp(6) }
    }

    /** The keyword highlighted wherever it appears, even inside a word. */
    private fun highlighted(text: String, keyword: String): CharSequence {
        val needle = keyword.trim().lowercase()
        if (needle.isEmpty()) return text
        val lower = text.lowercase()
        val out = SpannableStringBuilder(text)
        var index = lower.indexOf(needle)
        while (index >= 0) {
            out.setSpan(
                BackgroundColorSpan(
                    ContextCompat.getColor(this, R.color.warn_wash),
                ),
                index, index + needle.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
            out.setSpan(
                StyleSpan(Typeface.BOLD),
                index, index + needle.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
            index = lower.indexOf(needle, index + needle.length)
        }
        return out
    }

    /** Tap a match to open where it came from, like the web jump. */
    private fun openSource(group: WatchGroup, match: WatchMatch) {
        val intent = when {
            match.kind == "call" -> Intent(this, CallsActivity::class.java)
            match.source == "notification" -> Intent(this, AlertsActivity::class.java)
            else -> Intent(this, ThreadActivity::class.java).apply {
                putExtra("app", match.app ?: group.app)
                putExtra("conversation", group.title)
            }
        }
        intent.putExtra("deviceId", deviceId)
        intent.putExtra("deviceName", deviceName)
        startActivity(intent)
    }

    private fun infoText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(ContextCompat.getColor(this@WatchlistResultsActivity, R.color.muted))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        setPadding(0, dp(12), 0, dp(6))
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
