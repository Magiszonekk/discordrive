package com.discordrive.gallery

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.button.MaterialButton
import com.google.android.material.button.MaterialButtonToggleGroup
import io.github.magiszonekk.discordrive.core.IndexReplica
import kotlin.concurrent.thread

/**
 * Places (Gallery ⋮): the account's photos by the town they were taken in, or by country. The position is the
 * GPS of the photo's EXIF, read once per photo from the head the manifest carries and kept on the phone; the
 * town comes from a list inside the app. Nothing is sent anywhere. Photos in private albums are not here.
 * A town opens its photos (the viewer pages through them).
 */
class DdnPlacesActivity : AppCompatActivity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var ui: CobaltUi
    private lateinit var list: RecyclerView
    private lateinit var status: TextView
    private lateinit var toggle: MaterialButtonToggleGroup
    private lateinit var progress: View

    /** A card of the list: a town or a country with its photos (newest first). */
    private class Card(val title: String, val sub: String, val ids: List<String>)

    private var byCountry = false
    private var view: DdnPlaces.View? = null
    private var photos: Map<String, IndexReplica.Child> = emptyMap()
    /** The open card (its photos), or null at the list. */
    private var open: Card? = null
    @Volatile private var destroyed = false
    @Volatile private var ready = false
    @Volatile private var reading = false
    private var thumbsOn = true
    private var readFailed = false
    private lateinit var back: OnBackPressedCallback

    override fun onCreate(savedInstanceState: Bundle?) {
        keepOpenForTest = intent.getBooleanExtra(KEEP_OPEN_FOR_TEST, false)
        CobaltUi.theme(this)
        super.onCreate(savedInstanceState)
        ui = CobaltUi(this)
        thumbsOn = Settings.thumbsOn(this)
        val root = ui.screen(R.string.ddn_places, scroll = false)
        toggle = MaterialButtonToggleGroup(this).apply { isSingleSelection = true; isSelectionRequired = true }
        for ((i, label) in listOf(R.string.ddn_places_cities, R.string.ddn_places_countries).withIndex()) {
            toggle.addView(MaterialButton(this, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                id = 100 + i; text = getString(label); isAllCaps = false
            }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }
        toggle.check(100)
        toggle.addOnButtonCheckedListener { _, id, checked -> if (checked) { byCountry = id == 101; render() } }
        root.addView(toggle, ui.lp(top = 4))
        status = ui.note("").apply { setPadding(ui.dp(4), 0, ui.dp(4), 0) }
        root.addView(status, ui.lp(top = 8))
        progress = com.google.android.material.progressindicator.LinearProgressIndicator(this).apply { isIndeterminate = true; visibility = View.GONE }
        root.addView(progress, ui.lp(top = 8))
        list = RecyclerView(this).apply { clipToPadding = false }
        root.addView(list, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f).apply { topMargin = ui.dp(8); marginStart = -ui.dp(16); marginEnd = -ui.dp(16) })
        root.addView(ui.note(getString(R.string.ddn_places_credit)).apply { setPadding(ui.dp(4), ui.dp(8), ui.dp(4), ui.dp(8)) }, ui.lp(top = 0))
        back = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { if (open != null) { open = null; render() } else finish() }
        }
        onBackPressedDispatcher.addCallback(this, back)
        render()
        load()
    }

    override fun onDestroy() { destroyed = true; super.onDestroy() }

    /** The photos of the Gallery's timeline with their stored positions, then the positions not read yet, a batch at a time. */
    private fun load() {
        reading = true
        status.text = getString(R.string.ddn_places_loading)
        progress.visibility = View.VISIBLE
        thread {
            val s = DdnSession.get(this) ?: run { main.post { reading = false; ready = true; progress.visibility = View.GONE; if (!keepOpenForTest) finish() else render() }; return@thread }
            runCatching { s.refresh() }
            val items = s.media(500_000, null, DdnPrivate.all(this), GalleryView.TIMELINE).filter { !it.isFolder && DdnSession.isImage(it.name) }
            photos = items.associateBy { it.id }
            publish(s, items, 0, 0)
            val todo = DdnPlaces.missing(this, s, items)
            var done = 0
            for (batch in todo.chunked(BATCH)) {
                if (destroyed) return@thread
                val n = runCatching { DdnPlaces.fill(this, s, batch, BATCH) { destroyed } }.getOrDefault(0)
                if (n < batch.size) readFailed = true
                done += batch.size
                publish(s, items, done, todo.size)
            }
            main.post { reading = false; ready = true; progress.visibility = View.GONE; render() }
        }
    }

    private fun publish(s: DdnSession, items: List<IndexReplica.Child>, done: Int, total: Int) {
        val v = DdnPlaces.view(this, s, items)
        main.post {
            if (destroyed) return@post
            view = v
            ready = true
            if (total > 0 && done < total) status.text = getString(R.string.ddn_places_reading, done, total)
            render()
        }
    }

    private fun cards(): List<Card> {
        val v = view ?: return emptyList()
        return if (byCountry) v.countries.map { Card(it.name, plq(R.plurals.ddn_mem_photos, it.ids.size, it.ids.size), it.ids) }
        else v.towns.map { Card(it.town.display, it.town.countryName + " · " + plq(R.plurals.ddn_mem_photos, it.ids.size, it.ids.size), it.ids) }
    }

    private fun render() {
        val o = open
        toggle.visibility = if (o == null) View.VISIBLE else View.GONE
        if (o != null) { showPhotos(o); return }
        val cs = cards()
        if (!reading) status.text = when {
            readFailed && cs.isEmpty() -> getString(R.string.ddn_places_read_failed)
            cs.isEmpty() && ready -> getString(R.string.ddn_places_empty)
            readFailed -> getString(R.string.ddn_places_read_failed)
            else -> getString(R.string.ddn_places_note, view?.withPosition ?: 0)
        }
        showCards(cs)
    }

    private fun cover(c: Card): IndexReplica.Child? {
        val ps = c.ids.mapNotNull { photos[it] }
        return ps.firstOrNull { !it.thumbHidden } ?: ps.firstOrNull()
    }

    private fun showCards(cards: List<Card>) {
        val s = DdnSession.get(this)
        val cols = maxOf(2, resources.displayMetrics.widthPixels / ui.dp(170))
        val cell = resources.displayMetrics.widthPixels / cols
        list.layoutManager = GridLayoutManager(this, cols)
        list.adapter = object : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
            override fun getItemCount() = cards.size
            override fun onCreateViewHolder(p: ViewGroup, t: Int): RecyclerView.ViewHolder {
                val v = LinearLayout(this@DdnPlacesActivity).apply { orientation = LinearLayout.VERTICAL; layoutParams = ViewGroup.LayoutParams(cell, ViewGroup.LayoutParams.WRAP_CONTENT); setPadding(ui.dp(4), ui.dp(4), ui.dp(4), ui.dp(8)) }
                val box = FrameLayout(this@DdnPlacesActivity).apply { setBackgroundResource(R.drawable.bg_cobalt_icon); clipToOutline = true }
                box.addView(ImageView(this@DdnPlacesActivity).apply { scaleType = ImageView.ScaleType.CENTER_CROP }, FrameLayout.LayoutParams(-1, -1))
                v.addView(box, LinearLayout.LayoutParams(-1, cell - ui.dp(8)))
                v.addView(TextView(this@DdnPlacesActivity).apply { androidx.core.widget.TextViewCompat.setTextAppearance(this, R.style.TextAppearance_Cobalt_RowTitle); maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; setPadding(ui.dp(2), ui.dp(6), 0, 0) })
                v.addView(TextView(this@DdnPlacesActivity).apply { androidx.core.widget.TextViewCompat.setTextAppearance(this, R.style.TextAppearance_Cobalt_RowSub); maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; setPadding(ui.dp(2), 0, 0, 0) })
                return object : RecyclerView.ViewHolder(v) {}
            }
            override fun onBindViewHolder(h: RecyclerView.ViewHolder, i: Int) {
                val c = cards[i]
                val v = h.itemView as LinearLayout
                val img = (v.getChildAt(0) as FrameLayout).getChildAt(0) as ImageView
                img.setImageDrawable(null); img.clearColorFilter(); img.scaleType = ImageView.ScaleType.CENTER_CROP
                fun typeIcon() { img.setImageResource(R.drawable.ic_cobalt_map_pin); img.setColorFilter(getColor(R.color.cobalt_muted)); img.scaleType = ImageView.ScaleType.CENTER_INSIDE }
                img.tag = null
                val cv = cover(c)
                if (s != null && cv != null && thumbsOn && !cv.thumbHidden) DdnThumbs.into(s, cv.manifestRef, img, cell) { typeIcon() } else typeIcon()
                (v.getChildAt(1) as TextView).text = c.title
                (v.getChildAt(2) as TextView).text = c.sub
                v.contentDescription = c.title + ", " + c.sub
                v.setOnClickListener { open = c; render() }
            }
        }
    }

    private fun showPhotos(c: Card) {
        status.text = c.title + " · " + plq(R.plurals.ddn_mem_photos, c.ids.size, c.ids.size)
        val s = DdnSession.get(this)
        val items = c.ids.mapNotNull { photos[it] }
        val cols = maxOf(3, resources.displayMetrics.widthPixels / ui.dp(120))
        val cell = resources.displayMetrics.widthPixels / cols
        list.layoutManager = GridLayoutManager(this, cols)
        list.adapter = object : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
            override fun getItemCount() = items.size
            override fun onCreateViewHolder(p: ViewGroup, t: Int): RecyclerView.ViewHolder {
                val f = FrameLayout(this@DdnPlacesActivity).apply { layoutParams = ViewGroup.LayoutParams(cell, cell); setPadding(1, 1, 1, 1) }
                f.addView(ImageView(this@DdnPlacesActivity).apply { scaleType = ImageView.ScaleType.CENTER_CROP; setBackgroundColor(getColor(R.color.cobalt_tile)) }, FrameLayout.LayoutParams(-1, -1))
                return object : RecyclerView.ViewHolder(f) {}
            }
            override fun onBindViewHolder(h: RecyclerView.ViewHolder, i: Int) {
                val p = items[i]
                val img = (h.itemView as FrameLayout).getChildAt(0) as ImageView
                img.setImageDrawable(null); img.clearColorFilter(); img.scaleType = ImageView.ScaleType.CENTER_CROP
                img.contentDescription = p.name
                fun typeIcon() { img.setImageResource(R.drawable.ic_cobalt_image); img.setColorFilter(getColor(R.color.cobalt_muted)); img.scaleType = ImageView.ScaleType.CENTER_INSIDE }
                img.tag = null
                if (s != null && thumbsOn && !p.thumbHidden) DdnThumbs.into(s, p.manifestRef, img, cell) { typeIcon() } else typeIcon()
                h.itemView.setOnClickListener {
                    // The viewer pages through this town's photos.
                    DdnViewerActivity.pending = items
                    startActivity(Intent(this@DdnPlacesActivity, DdnViewerActivity::class.java).putExtra("id", p.id))
                }
            }
        }
    }

    // ── for the instrumentation test ──
    /** Tests of the look: without an account the screen stays open (empty) instead of closing. */
    internal var keepOpenForTest = false
    internal fun readyForTest(): Boolean = ready && !reading
    /** The cards now listed: title → photos. */
    internal fun cardsForTest(): List<Pair<String, Int>> = cards().map { it.title to it.ids.size }
    internal fun showCountriesForTest(on: Boolean) { toggle.check(if (on) 101 else 100) }
    internal fun openForTest(n: Int) { cards().getOrNull(n)?.let { open = it; render() } }
    internal fun openedIdsForTest(): List<String> = open?.ids.orEmpty()
    internal fun statusForTest(): String = status.text.toString()

    companion object {
        internal const val KEEP_OPEN_FOR_TEST = "keepOpenForTest"
        /** Positions read per round (each is one small manifest read); the list is redrawn after each. */
        private const val BATCH = 100
    }
}
