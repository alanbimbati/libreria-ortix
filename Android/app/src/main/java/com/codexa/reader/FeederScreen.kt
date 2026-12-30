package com.codexa.reader

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.LruCache
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.PopupMenu
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.Executors

/**
 * The Feeder's list and article, drawn by the app from [FeederLocal] so that they show as soon as
 * they are asked for. Same look as the web page, which stays underneath: it refreshes, shares and
 * manages the feeds.
 */
class FeederScreen(
    context: Context,
    private val local: FeederLocal,
    private val server: String,
    private val actions: Actions
) : FrameLayout(context) {
    interface Actions {
        fun changed()
        fun wantPictures(article: Long)
        fun refresh()
        fun manage()
        fun open(link: String)
        fun close()
    }

    private var data = JSONObject()
    private var items = listOf<JSONObject>()
    private var shown = listOf<JSONObject>()
    private var sites = mapOf<String, String>()
    private var filter = "unread"
    /** Null for everything, else the group path or the feed address chosen. */
    private var folder: List<String>? = null
    private var feed: String? = null
    private var article = 0L
    /** What the page says now; the line kept from last time would be out of date. */
    private var note = ""

    private val decoder = Executors.newSingleThreadExecutor()
    private val bitmaps = object : LruCache<String, Bitmap>(16 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap) = value.byteCount
    }

    private var bg = 0
    private var surface = 0
    private var ink = 0
    private var muted = 0
    private var accent = 0
    private var link = 0

    private val browse = column()
    private val reading = column()
    private val title = text(30f)
    private val chips = LinearLayout(context)
    private val status = text(14f)
    private val empty = text(16f)
    private val list = ListView(context)
    private val scroll = ScrollView(context)
    private val body = column()
    private val bar = LinearLayout(context)
    private val articleBar = LinearLayout(context)
    private lateinit var unreadButton: ImageButton
    private lateinit var markAll: ImageButton
    private lateinit var savedButton: ImageButton
    private lateinit var readMark: ImageButton
    private lateinit var savedMark: ImageButton

    private val adapter = object : BaseAdapter() {
        override fun getCount() = shown.size
        override fun getItem(position: Int) = shown[position]
        override fun getItemId(position: Int) = shown[position].optLong("id")
        override fun hasStableIds() = true
        override fun getView(position: Int, convertView: View?, parent: ViewGroup): View =
            (convertView as? Card ?: Card()).apply { show(shown[position]) }
    }

    init {
        isClickable = true // Nothing reaches the page underneath.
        bar.gravity = Gravity.CENTER_VERTICAL
        bar.addView(icon(R.drawable.ic_feeder_back, "back") { actions.close() })
        bar.addView(View(context), LinearLayout.LayoutParams(0, 1, 1f))
        unreadButton = icon(R.drawable.ic_feeder_unread, "unread") { pick("unread") }
        savedButton = icon(R.drawable.ic_feeder_saved, "saved") { pick("saved") }
        bar.addView(unreadButton)
        bar.addView(savedButton)
        bar.addView(icon(R.drawable.ic_feeder_refresh, "refresh") { actions.refresh() })
        val more = icon(R.drawable.ic_feeder_more, "menu") {}
        more.setOnClickListener {
            PopupMenu(context, it).apply {
                // A page whose cached words predate this one gives back the bare key.
                val manage = label("manage").takeUnless { it.isEmpty() || it.startsWith("feeder.") }
                menu.add(manage ?: context.getString(R.string.feeder_manage))
                setOnMenuItemClickListener { actions.manage(); true }
            }.show()
        }
        bar.addView(more)
        browse.addView(bar, LinearLayout.LayoutParams(-1, dp(60)))

        title.setPadding(dp(16), dp(4), dp(16), dp(4))
        title.maxLines = 1
        title.ellipsize = TextUtils.TruncateAt.END
        title.setOnClickListener { chooseSource() }
        browse.addView(title)
        chips.setPadding(dp(16), dp(4), dp(8), dp(12))
        browse.addView(HorizontalScrollView(context).apply {
            isHorizontalScrollBarEnabled = false
            addView(chips)
        })
        status.setPadding(dp(16), 0, dp(16), dp(8))
        browse.addView(status)
        empty.setPadding(dp(16), dp(16), dp(16), dp(16))
        browse.addView(empty)
        list.divider = null
        list.selector = GradientDrawable()
        list.clipToPadding = false
        list.adapter = adapter
        list.setOnItemClickListener { _, _, position, _ -> openArticle(shown[position].optLong("id")) }
        browse.addView(list, LinearLayout.LayoutParams(-1, 0, 1f))
        addView(browse, LayoutParams(-1, -1))
        markAll = icon(R.drawable.ic_feeder_read, "mark_all") {
            val unread = shown.filter { !it.optBoolean("read") }
            unread.forEach { it.put("read", true) }
            local.change(data.optString("account"), unread.map { it.optLong("id") }, "read", true)
            actions.changed()
            render()
        }
        addView(markAll, LayoutParams(dp(60), dp(60), Gravity.BOTTOM or Gravity.END))

        articleBar.gravity = Gravity.CENTER_VERTICAL
        articleBar.addView(icon(R.drawable.ic_feeder_back, "back") { closeArticle() })
        articleBar.addView(View(context), LinearLayout.LayoutParams(0, 1, 1f))
        readMark = icon(R.drawable.ic_feeder_read, "mark_read") { toggle("read") }
        savedMark = icon(R.drawable.ic_feeder_saved, "save") { toggle("saved") }
        articleBar.addView(readMark)
        articleBar.addView(savedMark)
        articleBar.addView(icon(R.drawable.ic_feeder_original, "original") {
            current()?.optString("link")?.let { actions.open(it) }
        })
        reading.addView(articleBar, LinearLayout.LayoutParams(-1, dp(60)))
        body.setPadding(dp(16), 0, dp(16), dp(48))
        scroll.addView(body)
        reading.addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))
        reading.visibility = GONE
        addView(reading, LayoutParams(-1, -1))

        ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
            val edges = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            setPadding(edges.left, edges.top, edges.right, 0)
            list.setPadding(dp(16), 0, dp(16), edges.bottom + dp(16))
            scroll.setPadding(0, 0, 0, edges.bottom)
            (markAll.layoutParams as LayoutParams).setMargins(0, 0, dp(20), edges.bottom + dp(20))
            markAll.requestLayout()
            insets
        }
    }

    /** False if there is no copy for this server: then the web page is the only way. */
    fun load(): Boolean {
        val read = local.read(server) ?: return false
        data = read
        val array = read.optJSONArray("items") ?: JSONArray()
        items = (0 until array.length()).map { array.getJSONObject(it) }
        val subs = read.optJSONArray("subs") ?: JSONArray()
        sites = (0 until subs.length()).map { subs.getJSONObject(it) }
            .associate { it.optString("url") to it.optString("title") }
        theme()
        render()
        return true
    }

    /** What another app asked for: a group, and possibly an article in it. */
    fun show(groupPath: String?, item: Long) {
        folder = groupPath?.let { path(it) }
        feed = null
        closeArticle()
        render()
        list.setSelection(0)
        if (item > 0 && items.any { it.optLong("id") == item }) openArticle(item)
    }

    /** Back button: false when the list is already showing. */
    fun back(): Boolean {
        if (article == 0L) return false
        closeArticle()
        return true
    }

    fun release() = decoder.shutdown()

    private fun path(json: String): List<String>? = try {
        JSONArray(json).let { a -> (0 until a.length()).map { a.getString(it) } }
    } catch (e: Exception) {
        null
    }

    private fun label(name: String): String = data.optJSONObject("labels")?.optString(name).orEmpty()

    private fun color(name: String, fallback: Int): Int {
        val value = data.optJSONObject("theme")?.optString(name).orEmpty().trim()
        return try {
            Color.parseColor(value)
        } catch (e: Exception) {
            fallback
        }
    }

    private fun theme() {
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        bg = color("bg", Color.parseColor(if (night) "#121212" else "#f4f6f1"))
        surface = color("surface", Color.parseColor(if (night) "#1e1e1e" else "#ffffff"))
        ink = color("text", if (night) Color.WHITE else Color.parseColor("#1d1f1c"))
        muted = color("muted", Color.GRAY)
        accent = color("accent", Color.parseColor("#2e7d20"))
        link = color("link", accent)
        setBackgroundColor(bg)
        title.setTextColor(ink)
        status.setTextColor(muted)
        empty.setTextColor(muted)
        for (group in listOf(bar, articleBar)) {
            for (i in 0 until group.childCount) (group.getChildAt(i) as? ImageButton)?.setColorFilter(ink)
        }
    }

    private fun within(path: List<String>, group: List<String>) =
        path.size >= group.size && path.subList(0, group.size) == group

    private fun subs(): List<JSONObject> {
        val subs = data.optJSONArray("subs") ?: JSONArray()
        return (0 until subs.length()).map { subs.getJSONObject(it) }
    }

    private fun folders(): List<List<String>> {
        val all = data.optJSONArray("folders") ?: JSONArray()
        return (0 until all.length()).mapNotNull { path(all.getJSONArray(it).toString()) }
    }

    private fun pick(name: String) {
        // Touching the chosen one again shows everything.
        filter = if (filter == name) "all" else name
        render()
        list.setSelection(0)
    }

    private fun choose(group: List<String>?, address: String?) {
        folder = group
        feed = address
        render()
        list.setSelection(0)
    }

    private fun chooseSource() {
        val names = mutableListOf(label("all_feeds"))
        val picks = mutableListOf<Pair<List<String>?, String?>>(null to null)
        fun feeds(parent: List<String>, indent: String) {
            for (sub in subs()) {
                if (path(sub.optJSONArray("folder")?.toString() ?: "[]") == parent) {
                    names.add(indent + sub.optString("title"))
                    picks.add(null to sub.optString("url"))
                }
            }
        }
        feeds(emptyList(), "")
        for (group in folders().sortedBy { it.joinToString("\u0000") }) {
            names.add("  ".repeat(group.size - 1) + "▸ " + group.last())
            picks.add(group to null)
            feeds(group, "  ".repeat(group.size))
        }
        AlertDialog.Builder(context).setItems(names.toTypedArray()) { _, i ->
            choose(picks[i].first, picks[i].second)
        }.show()
    }

    private fun render() {
        val group = folder
        val urls: Set<String>? = when {
            feed != null -> setOf(feed!!)
            group != null -> subs().filter {
                within(path(it.optJSONArray("folder")?.toString() ?: "[]").orEmpty(), group)
            }.map { it.optString("url") }.toSet()
            else -> null
        }
        shown = items.filter {
            (urls == null || it.optString("url") in urls) &&
                (filter != "unread" || !it.optBoolean("read")) && (filter != "saved" || it.optBoolean("saved"))
        }
        adapter.notifyDataSetChanged()
        title.text = when {
            feed != null -> sites[feed] ?: label("all_feeds")
            group != null -> group.lastOrNull() ?: label("all_feeds")
            else -> label("all_feeds")
        }
        unreadButton.setColorFilter(if (filter == "unread") link else ink)
        savedButton.setColorFilter(if (filter == "saved") link else ink)
        markAll.background = GradientDrawable().apply { cornerRadius = dp(18).toFloat(); setColor(accent) }
        markAll.setColorFilter(Color.WHITE)
        markAll.contentDescription = label("mark_all")
        markAll.visibility = if (article == 0L && shown.any { !it.optBoolean("read") }) VISIBLE else GONE
        status.text = note
        status.visibility = if (status.text.isEmpty()) GONE else VISIBLE
        empty.text = label(if (subs().isEmpty()) "no_feeds" else "no_articles")
        empty.visibility = if (shown.isEmpty()) VISIBLE else GONE

        chips.removeAllViews()
        val top = folders().filter { it.size == 1 }
        if (top.isEmpty()) return
        chip(label("all"), group == null && feed == null) { choose(null, null) }
        for (path in top) chip(path[0], group == path) { choose(path, null) }
    }

    private fun chip(name: String, on: Boolean, action: () -> Unit) {
        val chip = text(16f).apply {
            text = name
            gravity = Gravity.CENTER
            setTextColor(if (on) Color.WHITE else ink)
            setPadding(dp(18), 0, dp(18), 0)
            minHeight = dp(40)
            background = GradientDrawable().apply {
                cornerRadius = dp(20).toFloat()
                if (on) setColor(accent) else setStroke(dp(1), muted)
            }
            setOnClickListener { action() }
        }
        chips.addView(chip, LinearLayout.LayoutParams(-2, dp(40)).apply { marginEnd = dp(8) })
    }

    private inner class Card : FrameLayout(context) {
        private val picture = ImageView(context)
        private val name = text(19f)
        private val preview = text(16f)
        private val meta = text(14f)
        private val card = column()

        init {
            setPadding(0, 0, 0, dp(16))
            card.clipToOutline = true
            picture.scaleType = ImageView.ScaleType.CENTER_CROP
            card.addView(picture, LinearLayout.LayoutParams(-1, 0))
            val words = column().apply { setPadding(dp(14), dp(14), dp(14), dp(16)) }
            words.addView(name)
            preview.maxLines = 2
            preview.ellipsize = TextUtils.TruncateAt.END
            preview.setPadding(0, dp(6), 0, 0)
            words.addView(preview)
            meta.setPadding(0, dp(8), 0, 0)
            words.addView(meta)
            card.addView(words)
            addView(card, LayoutParams(-1, -2))
        }

        fun show(item: JSONObject) {
            val read = item.optBoolean("read")
            card.background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(surface) }
            name.text = (if (item.optBoolean("saved")) "★ " else "") +
                item.optString("title").ifEmpty { item.optString("link") }
            name.setTypeface(null, if (read) Typeface.NORMAL else Typeface.BOLD)
            name.setTextColor(if (read) muted else ink)
            preview.text = item.optString("content").take(300).replace(Regex("\\s+"), " ").trim()
            preview.visibility = if (preview.text.isEmpty()) GONE else VISIBLE
            preview.setTextColor(muted)
            val date = item.optLong("publishedAt").takeIf { it > 0 }
                ?.let { DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(it)) }
            meta.text = listOfNotNull(date, sites[item.optString("url")]).joinToString(" · ")
            meta.setTextColor(muted)
            val has = (item.optJSONArray("images")?.length() ?: 0) > 0
            picture.visibility = if (has) VISIBLE else GONE
            picture.alpha = if (read) 0.6f else 1f
            if (has) {
                val width = resources.displayMetrics.widthPixels - dp(32)
                picture.layoutParams.height = width * 9 / 16
                picture.setBackgroundColor(bg)
                load(picture, item.optLong("id"), 0)
            }
        }
    }

    /** Decoded away from the screen's thread; the view may have been reused meanwhile. */
    private fun load(view: ImageView, id: Long, n: Int) {
        val file = local.picture(id, n)
        val key = "$id-$n-${file?.lastModified()}"
        view.tag = key
        view.setImageBitmap(bitmaps.get(key))
        if (file == null || bitmaps.get(key) != null || decoder.isShutdown) return
        decoder.execute {
            val bitmap = BitmapFactory.decodeFile(file.path) ?: return@execute
            bitmaps.put(key, bitmap)
            view.post { if (view.tag == key) view.setImageBitmap(bitmap) }
        }
    }

    private fun current() = items.firstOrNull { it.optLong("id") == article }

    private fun openArticle(id: Long) {
        article = id
        val item = current() ?: return
        if (!item.optBoolean("read")) mark(item, "read", true)
        renderArticle()
        scroll.scrollTo(0, 0)
        browse.visibility = GONE
        markAll.visibility = GONE
        reading.visibility = VISIBLE
        actions.wantPictures(id)
    }

    private fun closeArticle() {
        article = 0
        reading.visibility = GONE
        browse.visibility = VISIBLE
        render()
    }

    private fun toggle(field: String) {
        val item = current() ?: return
        mark(item, field, !item.optBoolean(field))
        renderArticle()
    }

    private fun mark(item: JSONObject, field: String, value: Boolean) {
        item.put(field, value)
        local.change(data.optString("account"), item.optLong("id"), field, value)
        actions.changed()
    }

    /** Also when pictures of the open article arrive. */
    private fun renderArticle() {
        val item = current() ?: return
        val y = scroll.scrollY
        body.removeAllViews()
        body.addView(text(30f).apply { text = item.optString("title").ifEmpty { item.optString("link") }; setTextColor(ink) })
        body.addView(text(17f).apply {
            text = sites[item.optString("url")].orEmpty()
            setTextColor(link)
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(12), 0, dp(4))
        })
        val date = item.optLong("publishedAt").takeIf { it > 0 }
            ?.let { DateFormat.getDateTimeInstance(DateFormat.FULL, DateFormat.SHORT).format(Date(it)) }
        body.addView(text(16f).apply {
            text = listOf(item.optString("author"), date.orEmpty()).filter { it.isNotEmpty() }.joinToString(" · ")
            setTextColor(muted)
        })
        val paragraphs = item.optString("content").split('\n').filter { it.isNotBlank() }
        val places = item.optJSONArray("images") ?: JSONArray()
        fun pictures(after: (Int) -> Boolean) {
            for (n in 0 until places.length()) {
                if (!after(places.optInt(n)) || local.picture(item.optLong("id"), n) == null) continue
                val view = ImageView(context).apply { adjustViewBounds = true }
                body.addView(view, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(16) })
                load(view, item.optLong("id"), n)
            }
        }
        pictures { it <= 0 }
        paragraphs.forEachIndexed { i, words ->
            body.addView(text(18f).apply {
                text = words
                setTextColor(ink)
                setTextIsSelectable(true)
                setLineSpacing(0f, 1.3f)
                setPadding(0, dp(16), 0, 0)
            })
            pictures { it == i + 1 || (i == paragraphs.lastIndex && it > i + 1) }
        }
        readMark.setColorFilter(if (item.optBoolean("read")) link else ink)
        savedMark.setColorFilter(if (item.optBoolean("saved")) link else ink)
        readMark.contentDescription = label(if (item.optBoolean("read")) "mark_unread" else "mark_read")
        savedMark.contentDescription = label(if (item.optBoolean("saved")) "unsave" else "save")
        scroll.post { scroll.scrollTo(0, y) }
    }

    /** A newer copy from the page: the place in the list and the open article stay. */
    fun update() {
        val first = list.firstVisiblePosition
        val id = shown.getOrNull(first)?.optLong("id")
        val top = list.getChildAt(0)?.top ?: 0
        val atStart = first == 0 && top >= 0
        if (!load()) return
        note = data.optString("status")
        render()
        if (!atStart && id != null) {
            shown.indexOfFirst { it.optLong("id") == id }.takeIf { it >= 0 }?.let { list.setSelectionFromTop(it, top) }
        }
        if (article != 0L) renderArticle()
    }

    private fun column() = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }

    private fun text(size: Float) = TextView(context).apply { setTextSize(TypedValue.COMPLEX_UNIT_SP, size) }

    private fun icon(drawable: Int, name: String, action: () -> Unit) = ImageButton(context).apply {
        setImageResource(drawable)
        background = null
        contentDescription = name
        layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
        setOnClickListener { action() }
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
}
