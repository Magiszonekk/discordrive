package com.discordrive.gallery

import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.text.format.Formatter
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import androidx.recyclerview.widget.RecyclerView
import androidx.viewpager2.widget.ViewPager2
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.github.magiszonekk.discordrive.core.IndexReplica
import kotlin.concurrent.thread

/**
 * The files of the list it was opened from (a folder of the Drive, the Gallery, an album, search results),
 * one per page: swipe left / right for the next / previous one. A photo shows its stored preview at once
 * (the neighbours' too), then the full picture when its page is the current one; a video plays on its page
 * with Media3 reading fragments on demand (a page swiped away stops it). The top bar (back, name, Download,
 * Share, ⋮) hides by itself after a few seconds together with the system bars; a tap brings it back. Under ⋮:
 * Edit (photos), Info, Set as wallpaper (photos), Move to an album / to the Drive / to the Gallery, Move to the
 * Safe, Show in folder, Delete (to the trash, asked first). A photo that is not zoomed follows a vertical drag: down
 * closes the viewer (the photo shrinks and fades as it goes), up slides the Info sheet in from the bottom (the same
 * Info as under ⋮, no reload of the photo); a horizontal drag is the page swipe and a zoomed photo pans.
 */
class DdnViewerActivity : AppCompatActivity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var pager: ViewPager2
    private lateinit var pages: Pages
    private lateinit var top: LinearLayout
    private lateinit var info: TextView
    private lateinit var count: TextView
    private lateinit var more: View
    private lateinit var icons: List<View>
    private lateinit var progress: com.google.android.material.progressindicator.LinearProgressIndicator
    private lateinit var ui: CobaltUi
    private var items: List<IndexReplica.Child> = emptyList()
    private var player: ExoPlayer? = null
    /** The page whose file is shown in full / playing, and its file (null: none yet). */
    private var active: Pages.H? = null
    private var activeId: String? = null
    /** A page that got its full picture: it goes back to the preview when another page is the current one. */
    private var fullAt = -1
    private var navInset = 0

    // The Info sheet (a drag up, or Info under ⋮): fixed height, slides over the bottom of the page.
    private lateinit var sheet: LinearLayout
    private lateinit var sheetBody: LinearLayout
    private lateinit var sheetBack: androidx.activity.OnBackPressedCallback
    private var sheetH = 0
    private var sheetP = 0f
    private var sheetOpen = false
    private var sheetFor: String? = null
    private var sheetAnim: android.animation.ValueAnimator? = null
    /** A finger is dragging the photo right now (the drag takes the position over from any running animation). */
    private var dragOn = false
    private lateinit var sheetShade: View

    override fun onCreate(savedInstanceState: Bundle?) {
        CobaltUi.theme(this)
        super.onCreate(savedInstanceState)
        ui = CobaltUi(this)
        items = pending ?: emptyList()
        val id = intent.getStringExtra("id")
        // A rotation (or any recreation) keeps the page and the open sheet: the intent still points at the first
        // photo, so without this the viewer would jump back to it.
        val savedPage = savedInstanceState?.getInt(STATE_PAGE, -1) ?: -1
        val start = if (savedPage in items.indices) savedPage else items.indexOfFirst { it.id == id }.coerceAtLeast(0)
        val root = FrameLayout(this).apply { setBackgroundColor(0xFF000000.toInt()) }
        pager = ViewPager2(this).apply { offscreenPageLimit = 1 }
        pages = Pages()
        pager.adapter = pages
        root.addView(pager, FrameLayout.LayoutParams(-1, -1))

        val onScrim = getColor(R.color.cobalt_on_scrim)
        fun icon(res: Int, label: Int, f: (View) -> Unit) = ImageView(this).apply {
            setImageResource(res); setColorFilter(onScrim); contentDescription = getString(label)
            setPadding(dp(12), dp(12), dp(12), dp(12))
            val tv = android.util.TypedValue(); theme.resolveAttribute(android.R.attr.selectableItemBackgroundBorderless, tv, true); setBackgroundResource(tv.resourceId)
            setOnClickListener { v -> keepChrome(); f(v) }
        }
        info = TextView(this).apply {
            androidx.core.widget.TextViewCompat.setTextAppearance(this, R.style.TextAppearance_Cobalt_RowTitle); setTextColor(onScrim)
            maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
        }
        count = TextView(this).apply { androidx.core.widget.TextViewCompat.setTextAppearance(this, R.style.TextAppearance_Cobalt_Meta); setTextColor(onScrim); alpha = 0.8f; maxLines = 1 }
        val texts = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; addView(info); addView(count) }
        // Top right, as in the phone's gallery: Download, Share, then ⋮ for the rest.
        val download = icon(R.drawable.ic_cobalt_download, R.string.ddn_download) { download() }
        val share = icon(R.drawable.ic_cobalt_share2, R.string.ddn_share) { share() }
        more = icon(R.drawable.ic_cobalt_more, R.string.ddn_more) { v -> showMenu(v) }
        icons = listOf(download, share, more)
        top = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.bg_cobalt_scrim_top)
            addView(icon(R.drawable.ic_cobalt_back, R.string.cobalt_back) { finish() }, LinearLayout.LayoutParams(dp(48), dp(48)))
            addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = dp(4) })
            icons.forEach { addView(it, LinearLayout.LayoutParams(dp(48), dp(48))) }
        }
        progress = com.google.android.material.progressindicator.LinearProgressIndicator(this).apply { visibility = View.GONE; max = 1000 }
        root.addView(top, FrameLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        buildSheet(root)
        root.addView(progress, FrameLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        setContentView(root)
        // Under the system bars on every Android version (before 15 the status bar kept the light theme's
        // colour), light icons on the dark photo in both themes. The bars hide with the top bar (a swipe from
        // the edge shows them for a moment); the paddings use the insets whether the bars are shown or not, so
        // nothing moves when they hide.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        // Also into the camera cutout: else the window shrinks below it when the status bar hides (the photo jumps).
        window.attributes = window.attributes.apply { layoutInDisplayCutoutMode = android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES }
        bars().apply {
            isAppearanceLightStatusBars = false; isAppearanceLightNavigationBars = false
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, ins ->
            val b = ins.getInsetsIgnoringVisibility(WindowInsetsCompat.Type.systemBars())
            top.setPadding(dp(4) + b.left, dp(4) + b.top, dp(4) + b.right, dp(20))
            progress.setPadding(b.left, 0, b.right, b.bottom)
            sheet.setPadding(dp(20) + b.left, 0, dp(20) + b.right, b.bottom + dp(16))
            navInset = b.bottom
            (active?.box?.getChildAt(1) as? PlayerView)?.setPadding(0, 0, 0, navInset)
            ins
        }
        pager.registerOnPageChangeCallback(object : ViewPager2.OnPageChangeCallback() {
            override fun onPageSelected(position: Int) = activate(position)
        })
        if (items.isEmpty()) return finish()
        pager.setCurrentItem(start, false)
        title(start)
        if (savedInstanceState?.getBoolean(STATE_SHEET, false) == true) {
            sheetOpen = true
            sheetBack.isEnabled = true
            pager.isUserInputEnabled = false
            setSheet(1f)
            loadSheet()
        }
        setChrome(true)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putInt(STATE_PAGE, pager.currentItem)
        outState.putBoolean(STATE_SHEET, sheetOpen)
        super.onSaveInstanceState(outState)
    }

    // ── the Info sheet and the vertical drag of a photo ──

    private fun buildSheet(root: FrameLayout) {
        sheetH = (resources.displayMetrics.heightPixels * 0.55f).toInt()
        // Under the sheet's edge: a soft fade lifts it off the photo (a shadow is lost on a dark picture). It takes no
        // touch: a tap on the photo above still closes the sheet.
        sheetShade = View(this).apply {
            background = android.graphics.drawable.GradientDrawable(android.graphics.drawable.GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(getColor(R.color.cobalt_sheet_shade) and 0x00FFFFFF, getColor(R.color.cobalt_sheet_shade)))
            visibility = View.INVISIBLE
        }
        root.addView(sheetShade, FrameLayout.LayoutParams(-1, dp(SHADE_DP), Gravity.BOTTOM).apply { bottomMargin = sheetH })
        val handle = View(this).apply {
            background = android.graphics.drawable.GradientDrawable().apply { setColor(getColor(R.color.cobalt_muted)); cornerRadius = dp(2).toFloat() }
            alpha = 0.5f
        }
        val title = TextView(this).apply {
            androidx.core.widget.TextViewCompat.setTextAppearance(this, R.style.TextAppearance_Cobalt_BarTitle)
            text = getString(R.string.ddn_info)
            isAccessibilityHeading = true
        }
        // The head is the part to pull down with a finger (the body scrolls); a hairline closes it.
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, dp(10), 0, 0)
            addView(handle, LinearLayout.LayoutParams(dp(36), dp(4)))
            addView(title, LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12); bottomMargin = dp(12) })
            addView(View(this@DdnViewerActivity).apply { setBackgroundColor(getColor(R.color.cobalt_rule)) }, LinearLayout.LayoutParams(-1, 1))
        }
        head.setOnTouchListener(object : View.OnTouchListener {
            var y0 = 0f
            var tr: android.view.VelocityTracker? = null
            override fun onTouch(v: View, e: android.view.MotionEvent): Boolean {
                when (e.actionMasked) {
                    android.view.MotionEvent.ACTION_DOWN -> { y0 = e.rawY; tr?.recycle(); tr = android.view.VelocityTracker.obtain().also { it.addMovement(e) } }
                    android.view.MotionEvent.ACTION_MOVE -> { tr?.addMovement(e); dragPage(e.rawY - y0) }
                    android.view.MotionEvent.ACTION_UP, android.view.MotionEvent.ACTION_CANCEL -> {
                        tr?.addMovement(e); tr?.computeCurrentVelocity(1000)
                        if (e.actionMasked == android.view.MotionEvent.ACTION_UP) endDrag(e.rawY - y0, tr?.yVelocity ?: 0f) else endDrag(0f, 0f)
                        tr?.recycle(); tr = null
                    }
                }
                return true
            }
        })
        sheetBody = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        // The list is longer than the sheet for a photo with a camera, a place and a description: its lower edge fades
        // out (the platform's fading edge) so it reads as "more below".
        val scroll = android.widget.ScrollView(this).apply {
            addView(sheetBody); isVerticalScrollBarEnabled = false
            isVerticalFadingEdgeEnabled = true; setFadingEdgeLength(dp(24)); overScrollMode = View.OVER_SCROLL_NEVER
        }
        sheet = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            // A filled card (Cobalt: no frame), 16dp at the top, the edge lifted by a shadow on a light photo and
            // by the shade above it on a dark one.
            background = android.graphics.drawable.GradientDrawable().apply {
                setColor(getColor(R.color.cobalt_card))
                val r = dp(16).toFloat(); cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
            }
            elevation = dp(16).toFloat()
            isClickable = true
            visibility = View.INVISIBLE
            translationY = sheetH.toFloat()
            addView(head, LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT))
            addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))
        }
        root.addView(sheet, FrameLayout.LayoutParams(-1, sheetH, Gravity.BOTTOM))
        sheetBack = object : androidx.activity.OnBackPressedCallback(false) { override fun handleOnBackPressed() { closeSheet() } }
        onBackPressedDispatcher.addCallback(this, sheetBack)
    }

    /** The page's photo (null: a video, a note, nothing yet). */
    private fun pageImg(): ZoomableImageView? = holderAt(pager.currentItem)?.box?.getChildAt(0) as? ZoomableImageView

    /**
     * The sheet `p` of the way in (0 = out of sight, 1 = open); the photo makes room: it rises into the free part
     * above the sheet and shrinks to fit it (a tall photo more, a wide one a little), both in step with the sheet.
     */
    private fun setSheet(p: Float) {
        sheetP = p
        sheet.visibility = if (p <= 0f) View.INVISIBLE else View.VISIBLE
        sheet.translationY = (1f - p) * sheetH
        sheetShade.visibility = sheet.visibility
        sheetShade.translationY = (1f - p) * sheetH
        sheetShade.alpha = p
        pageImg()?.let {
            val s = 1f - (1f - roomScale(it)) * p
            // Its centre goes to the centre of what is left above the sheet.
            it.translationY = -p * sheetH / 2f
            it.scaleX = s; it.scaleY = s
        }
    }

    /** How far the photo shrinks with the sheet open: whole photo inside the free height (a margin top and bottom), at most to 0.92 and at least to 0.45. */
    private fun roomScale(img: ZoomableImageView): Float {
        val d = img.drawable ?: return 0.92f
        val vw = img.width.toFloat(); val vh = img.height.toFloat()
        if (vw <= 0f || vh <= 0f || d.intrinsicWidth <= 0 || d.intrinsicHeight <= 0) return 0.92f
        val shown = d.intrinsicHeight * minOf(vw / d.intrinsicWidth, vh / d.intrinsicHeight)
        return ((vh - sheetH - dp(48)) / shown).coerceIn(0.45f, 0.92f)
    }

    /** A drag down closes: the photo follows the finger, shrinks and the page dims. */
    private fun dismissLook(dy: Float) {
        val k = (dy / (pager.height * 0.5f).coerceAtLeast(1f)).coerceIn(0f, 1f)
        pageImg()?.let { it.translationY = dy; it.scaleX = 1f - 0.2f * k; it.scaleY = 1f - 0.2f * k }
        pager.alpha = 1f - 0.6f * k
    }

    /** The finger moves (`dy` since it went down): down closes, up pulls the sheet in; with the sheet open down pushes it out. */
    private fun dragPage(dy: Float) {
        if (chromeOn) setChrome(false)
        sheetAnim?.cancel()
        // A drag that starts while the photo is still animating back (or down) must take over: the animator would
        // keep writing its own position every frame and the photo would jitter between the two.
        if (!dragOn) {
            dragOn = true
            pageImg()?.animate()?.cancel()
            pager.animate().cancel()
        }
        if (sheetOpen) { setSheet(1f - (maxOf(dy, 0f) / sheetH).coerceIn(0f, 1f)); return }
        if (dy >= 0f) { setSheet(0f); dismissLook(dy) }
        else { dismissLook(0f); loadSheet(); setSheet((-dy / (sheetH * 0.8f)).coerceIn(0f, 1f)) }
    }

    private fun endDrag(dy: Float, vy: Float) {
        dragOn = false
        val fling = dp(500)
        when {
            sheetOpen -> if (dy > 0f && (dy > sheetH * 0.3f || vy > fling)) closeSheet() else openSheet()
            dy > 0f && (dy > dp(120) || vy > fling) -> dismiss()
            dy < 0f && (-dy > sheetH * 0.8f * 0.3f || vy < -fling) -> openSheet()
            else -> rest()
        }
    }

    /** Closes the viewer: the photo slides down and fades, no window animation on top of it. */
    private fun dismiss() {
        val img = pageImg()
        img?.animate()?.translationY(pager.height * 0.6f)?.scaleX(0.6f)?.scaleY(0.6f)?.setDuration(160)?.start()
        pager.animate().alpha(0f).setDuration(160).withEndAction {
            finish()
            @Suppress("DEPRECATION") overridePendingTransition(0, 0)
        }.start()
    }

    /** A drag that did not go far enough: everything back where it was. */
    private fun rest() {
        pageImg()?.animate()?.translationY(0f)?.scaleX(1f)?.scaleY(1f)?.setDuration(150)?.start()
        pager.animate().alpha(1f).setDuration(150).start()
        if (sheetP > 0f) animateSheet(0f) {}
    }

    private fun animateSheet(to: Float, end: () -> Unit) {
        sheetAnim?.cancel()
        sheetAnim = android.animation.ValueAnimator.ofFloat(sheetP, to).apply {
            duration = 200
            var cut = false
            addUpdateListener { setSheet(it.animatedValue as Float) }
            addListener(object : android.animation.AnimatorListenerAdapter() {
                override fun onAnimationCancel(a: android.animation.Animator) { cut = true }
                override fun onAnimationEnd(a: android.animation.Animator) { if (!cut) { setSheet(to); end() } }
            })
            start()
        }
    }

    private fun openSheet() {
        sheetOpen = true
        pager.isUserInputEnabled = false
        sheetBack.isEnabled = true
        if (chromeOn) setChrome(false)
        pager.alpha = 1f
        loadSheet()
        animateSheet(1f) {}
    }

    private fun closeSheet() {
        sheetOpen = false
        sheetBack.isEnabled = false
        pager.isUserInputEnabled = true
        animateSheet(0f) {}
    }

    /** The sheet's content for the current file (once per file; the lines come from the file itself, off the main thread). */
    private fun loadSheet() {
        val c = current() ?: return
        if (sheetFor == c.id) return
        sheetFor = c.id
        sheetBody.removeAllViews()
        val s = DdnSession.get(this) ?: return
        thread {
            val meta = runCatching { ViewerInfo.read(s, c) }.getOrNull()
            val lines = runCatching { infoLines(s, c, meta) }.getOrElse { listOf(DdnErrors.text(this, it)) }
            main.post {
                if (sheetFor != c.id || isFinishing) return@post
                sheetBody.removeAllViews()
                val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
                sheetBody.setPadding(0, dp(6), 0, dp(8))
                lines.forEach { l ->
                    if (l.isEmpty()) {
                        // The blank line before the AI description: a hairline from where the text starts (44dp).
                        sheetBody.addView(ui.infoDivider(), LinearLayout.LayoutParams(-1, 1).apply { topMargin = dp(8); bottomMargin = dp(8); marginStart = dp(44) })
                        return@forEach
                    }
                    val k = infoKind(l)
                    val row = if (k != null) ui.infoRow(k.icon, l, k.label, k.mono) else ui.text(l)
                    sheetBody.addView(row, LinearLayout.LayoutParams(-1, wrap).apply { topMargin = dp(if (k != null) 0 else 6) })
                }
                val lat = meta?.lat
                val lon = meta?.lon
                if (lat != null && lon != null) sheetBody.addView(ui.button(R.string.ddn_info_map, CobaltUi.Kind.TONAL, R.drawable.ic_cobalt_map_pin) { openMap(lat, lon) }, ui.lp(top = 16))
            }
        }
    }

    /** What an Info line is: its icon, its "Label:" (the start of the raw line) and whether the value is in mono (numbers, dates). */
    private class InfoKind(val label: String, val icon: Int, val mono: Boolean)

    private val infoKinds: List<InfoKind> by lazy {
        fun k(res: Int, icon: Int, mono: Boolean, vararg args: Any) = InfoKind(getString(res, *args).substringBefore(':') + ":", icon, mono)
        listOf(
            k(R.string.viewer_info_name, R.drawable.ic_cobalt_file_type, false, ""),
            k(R.string.ddn_info_type, R.drawable.ic_cobalt_file, true, ""),
            k(R.string.ddn_info_size, R.drawable.ic_cobalt_hard_drive, true, ""),
            k(R.string.ddn_info_dims, R.drawable.ic_cobalt_ruler, true, 0, 0),
            k(R.string.ddn_info_length, R.drawable.ic_cobalt_timer, true, ""),
            k(R.string.ddn_info_camera, R.drawable.ic_cobalt_camera, false, ""),
            k(R.string.ddn_info_exposure, R.drawable.ic_cobalt_aperture, true, ""),
            k(R.string.ddn_info_town, R.drawable.ic_cobalt_map_pin, false, ""),
            k(R.string.ddn_info_place, R.drawable.ic_cobalt_map_pin, true, ""),
            k(R.string.ddn_info_taken, R.drawable.ic_cobalt_calendar, true, ""),
            k(R.string.ddn_info_added, R.drawable.ic_cobalt_calendar_plus, true, ""),
            k(R.string.ddn_info_where, R.drawable.ic_cobalt_folder, false, ""),
            k(R.string.ddn_gb_info_yes, R.drawable.ic_cobalt_cloud_check, false),
            k(R.string.ddn_info_ai, R.drawable.ic_cobalt_sparkles, false, ""),
            k(R.string.ddn_info_tags, R.drawable.ic_cobalt_tag, false, ""),
        )
    }

    private fun infoKind(line: String): InfoKind? = infoKinds.firstOrNull { line.startsWith(it.label) }

    // ── the top bar: shown, hidden after a few seconds (photos; a video's controls time it themselves) ──

    private var chromeOn = false
    private var menuOpen = false
    private val hide = Runnable { if (!menuOpen && progress.visibility != View.VISIBLE) setChrome(false) }

    private fun bars() = WindowCompat.getInsetsController(window, window.decorView)

    private fun toggleChrome() = setChrome(!chromeOn)

    private fun setChrome(on: Boolean) {
        main.removeCallbacks(hide)
        val pv = playerView()
        if (on != chromeOn) {
            chromeOn = on
            top.animate().cancel()
            if (on) { top.visibility = View.VISIBLE; top.alpha = 0f; top.animate().alpha(1f).setDuration(150).start() }
            else top.animate().alpha(0f).setDuration(150).withEndAction { if (!chromeOn) top.visibility = View.GONE }.start()
            if (on) bars().show(WindowInsetsCompat.Type.systemBars()) else bars().hide(WindowInsetsCompat.Type.systemBars())
            // A video's controls come and go with the bar (and the bar with them: the listener below).
            if (pv != null) { if (on && !pv.isControllerFullyVisible) pv.showController() else if (!on && pv.isControllerFullyVisible) pv.hideController() }
        }
        if (on && pv == null) main.postDelayed(hide, HIDE_MS)
    }

    /** The user touched the bar: it stays the full time again. */
    private fun keepChrome() { if (chromeOn && playerView() == null) { main.removeCallbacks(hide); main.postDelayed(hide, HIDE_MS) } }

    private fun playerView(): PlayerView? = active?.box?.getChildAt(1) as? PlayerView

    // ── pages ──

    private inner class Pages : RecyclerView.Adapter<Pages.H>() {
        inner class H(val box: FrameLayout) : RecyclerView.ViewHolder(box) { var id: String? = null }
        override fun getItemCount() = items.size
        override fun onCreateViewHolder(p: ViewGroup, t: Int) = H(FrameLayout(p.context).apply { layoutParams = ViewGroup.LayoutParams(-1, -1) })
        override fun onBindViewHolder(h: H, position: Int) {
            if (h === active) deactivate()
            bindPage(h, items[position])
            if (position == pager.currentItem) main.post { if (pager.currentItem == position) activate(position) }
        }
        override fun onViewRecycled(h: H) { if (h === active) deactivate() }
    }

    /** A page as a neighbour: the preview of a photo or a video (with a play mark), or a note for other files. */
    private fun bindPage(h: Pages.H, c: IndexReplica.Child) {
        h.id = c.id
        h.box.removeAllViews()
        val s = DdnSession.get(this) ?: return
        val ref = c.manifestRef
        when {
            DdnSession.isImage(c.name) && ref != null -> {
                val img = ZoomableImageView(this)
                img.onSingleTap = { if (sheetOpen) closeSheet() else toggleChrome() }
                img.onVerticalDrag = { dy -> dragPage(dy) }
                img.onVerticalEnd = { dy, vy -> endDrag(dy, vy) }
                h.box.addView(img, FrameLayout.LayoutParams(-1, -1))
                DdnThumbs.into(s, ref, img, 1280, 'p') { DdnThumbs.into(s, ref, img, 640, 't') }
            }
            DdnSession.isVideo(c.name) && ref != null -> {
                val img = ImageView(this).apply { scaleType = ImageView.ScaleType.FIT_CENTER }
                h.box.addView(img, FrameLayout.LayoutParams(-1, -1))
                DdnThumbs.into(s, ref, img, 1280, 'p') { DdnThumbs.into(s, ref, img, 640, 't') }
                h.box.addView(ImageView(this).apply { setImageResource(R.drawable.ic_play); alpha = 0.85f; tag = "play" }, FrameLayout.LayoutParams(dp(64), dp(64), Gravity.CENTER))
                h.box.setOnClickListener { toggleChrome() }
            }
            else -> h.box.addView(centerNote(getString(R.string.ddn_no_preview), ui.typeIcon(c.name, false)), FrameLayout.LayoutParams(-1, -1))
        }
    }

    private fun holderAt(position: Int): Pages.H? = (pager.getChildAt(0) as? RecyclerView)?.findViewHolderForAdapterPosition(position) as? Pages.H

    private fun title(position: Int) {
        val c = items.getOrNull(position) ?: return
        info.text = c.name
        val size = Formatter.formatShortFileSize(this, c.size ?: 0)
        count.text = if (items.size > 1) "$size · ${position + 1}/${items.size}" else size
    }

    /** The current page: the full photo, or the video playing (the one before goes back to its preview / stops). */
    private fun activate(position: Int) {
        // ViewPager2 also reports the first page before it scrolls to the one opened: only the current page plays.
        if (position != pager.currentItem) return
        val c = items.getOrNull(position) ?: return
        title(position)
        val h = holderAt(position) ?: return
        if (h === active && activeId == c.id) return
        deactivate()
        if (fullAt >= 0 && fullAt != position && fullAt < items.size) pages.notifyItemChanged(fullAt)
        fullAt = -1
        active = h
        activeId = c.id
        val s = DdnSession.get(this) ?: return
        val ref = c.manifestRef ?: return
        when {
            DdnSession.isVideo(c.name) -> playVideo(s, h, c, ref)
            DdnSession.isImage(c.name) -> {
                val img = h.box.getChildAt(0) as? ZoomableImageView ?: return
                val size = c.size ?: 0
                // While the whole file comes (seconds for a photo without a stored preview, which is black till then):
                // a spinner in the middle of the page, shown only if it takes a moment (no flash for a quick one).
                var came = false
                if (size in 1..FULL_IMAGE_MAX) main.postDelayed({ if (!came && active === h && activeId == c.id) showLoading(h) }, LOADING_AFTER_MS)
                if (size > 0) thread {
                    if (fullDelayForTest > 0) Thread.sleep(fullDelayForTest)
                    // A large photo stays on its preview; its first byte still says whether the file is there.
                    val r = runCatching { if (size <= FULL_IMAGE_MAX) s.files.range(ref, size, 0, size - 1) else s.files.range(ref, size, 0, 0) }
                    val b = r.getOrNull()?.takeIf { size <= FULL_IMAGE_MAX }?.let { DdnThumbs.decodeUpright(it, 4096) }
                    main.post {
                        came = true
                        if (active !== h || activeId != c.id) return@post
                        hideLoading(h)
                        if (b != null) { img.setImageBitmap(b); fullAt = position }
                        else if (r.exceptionOrNull()?.let(::gone) == true) unavailable(h)
                    }
                }
            }
        }
        if (chromeOn) setChrome(true)
    }

    private fun deactivate() {
        val h = active
        player?.release()
        player = null
        if (h != null) {
            (h.box.getChildAt(1) as? PlayerView)?.let { h.box.removeView(it) }
            h.box.findViewWithTag<View>("play")?.visibility = View.VISIBLE
            hideLoading(h)
        }
        active = null
        activeId = null
        // The bar no longer follows a video's controls: it times itself again.
        if (chromeOn) { main.removeCallbacks(hide); main.postDelayed(hide, HIDE_MS) }
    }

    private fun showLoading(h: Pages.H) {
        if (h.box.findViewWithTag<View>(LOADING) != null) return
        val spin = com.google.android.material.progressindicator.CircularProgressIndicator(this).apply { isIndeterminate = true; tag = LOADING }
        h.box.addView(spin, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
    }

    private fun hideLoading(h: Pages.H) { h.box.findViewWithTag<View>(LOADING)?.let { h.box.removeView(it) } }

    /** A file without a preview (or gone): its type icon and a line, centred on the dark page. */
    private fun centerNote(text: CharSequence, icon: Int?): View = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setPadding(dp(32), 0, dp(32), 0)
        if (icon != null) addView(ImageView(this@DdnViewerActivity).apply { setImageResource(icon); setColorFilter(0xFF9C9CA6.toInt()) }, LinearLayout.LayoutParams(dp(56), dp(56)))
        addView(TextView(this@DdnViewerActivity).apply {
            this.text = text; tag = "ddn-viewer-note"
            androidx.core.widget.TextViewCompat.setTextAppearance(this, R.style.TextAppearance_Cobalt_Body); setTextColor(0xFFC4C7CF.toInt()); gravity = Gravity.CENTER
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12) })
        setOnClickListener { toggleChrome() }
    }

    private fun playVideo(s: DdnSession, h: Pages.H, c: IndexReplica.Child, ref: String) {
        val view = PlayerView(this).apply {
            // The preview stays visible until the first frame; the controls end above the navigation bar.
            setShutterBackgroundColor(android.graphics.Color.TRANSPARENT)
            controllerShowTimeoutMs = HIDE_MS.toInt()
            setPadding(0, 0, 0, navInset)
        }
        h.box.findViewWithTag<View>("play")?.visibility = View.GONE
        h.box.addView(view, 1, FrameLayout.LayoutParams(-1, -1))
        // A tap on the video shows / hides its controls; the bar follows them.
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { v -> if (active === h) setChrome(v == View.VISIBLE) })
        val p = ExoPlayer.Builder(this).build()
        val source = ProgressiveMediaSource.Factory { DdnDataSource(s, ref, c.size ?: 0) }.createMediaSource(MediaItem.fromUri(Uri.parse("ddn://file/${c.id}")))
        p.setMediaSource(source)
        p.addListener(object : androidx.media3.common.Player.Listener {
            override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                if (active === h && activeId == c.id && gone(error)) unavailable(h)
            }
        })
        p.prepare()
        p.playWhenReady = true
        view.player = p
        player = p
        if (chromeOn) view.showController() else view.hideController()
    }

    // ── actions ──

    private fun current(): IndexReplica.Child? = items.getOrNull(pager.currentItem)

    private fun download() {
        val s = DdnSession.get(this) ?: return
        val c = current() ?: return
        val ref = c.manifestRef ?: return
        busy(true)
        thread {
            val r = runCatching {
                val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(c.name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, c.name)
                    put(MediaStore.Downloads.MIME_TYPE, mime)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IllegalStateException("cannot create the file in Downloads")
                try {
                    contentResolver.openOutputStream(uri)!!.use { out ->
                        s.files.download(ref, c.size ?: 0, c.sha256, out) { done, total -> main.post { progress.setProgressCompat(if (total > 0) (done * 1000 / total).toInt() else 0, true) } }
                    }
                    contentResolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                } catch (e: Exception) {
                    contentResolver.delete(uri, null, null)
                    throw e
                }
            }
            main.post {
                busy(false)
                Toast.makeText(this, r.fold({ getString(R.string.ddn_saved, c.name) }, { DdnErrors.text(this, it) }), Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun busy(on: Boolean) {
        progress.visibility = if (on) View.VISIBLE else View.GONE
        if (on) progress.setProgressCompat(0, false) else keepChrome()
    }

    /** Share: the file is fetched into the app's cache (one at a time), then handed to the system's share sheet. */
    private fun share() {
        val s = DdnSession.get(this) ?: return
        val c = current() ?: return
        val ref = c.manifestRef ?: return
        busy(true)
        thread {
            val r = runCatching {
                val dir = java.io.File(cacheDir, "share").apply { deleteRecursively(); mkdirs() }
                val f = java.io.File(dir, c.name.replace('/', '_'))
                f.outputStream().use { out -> s.files.download(ref, c.size ?: 0, c.sha256, out) { done, total -> main.post { progress.setProgressCompat(if (total > 0) (done * 1000 / total).toInt() else 0, true) } } }
                f
            }
            main.post {
                busy(false)
                r.onSuccess { f ->
                    val uri = androidx.core.content.FileProvider.getUriForFile(this, "$packageName.fileprovider", f)
                    val type = DdnDocumentsProvider.mimeOf(c.name)
                    // The ClipData gives the share sheet its preview (the photo's thumbnail at the top).
                    val send = Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        .also { it.clipData = android.content.ClipData.newRawUri(c.name, uri) }
                    startActivity(Intent.createChooser(send, getString(R.string.ddn_share)))
                }.onFailure { Toast.makeText(this, DdnErrors.text(this, it), Toast.LENGTH_LONG).show() }
            }
        }
    }

    /** Where a file is: the Gallery or the Drive, and the folders from there down to it (ID, name). */
    private data class Place(val inGallery: Boolean, val folders: List<Pair<String, String>>)

    private fun placeOf(s: DdnSession, c: IndexReplica.Child): Place {
        val chain = ArrayList<Pair<String, String>>()
        var p = c.parentId
        var guard = 0
        while (p != null && p != "root" && p != s.galleryRoot && guard++ < 64) { val n = s.node(p) ?: break; chain += n.id to n.name; p = n.parentId }
        return Place(p == s.galleryRoot, chain.reversed())
    }

    /** The ⋮ entries for a file (off the main thread: where the file is comes from the index). */
    internal fun menuItems(s: DdnSession, c: IndexReplica.Child): List<Pair<String, () -> Unit>> {
        val photo = DdnSession.isImage(c.name)
        val media = photo || DdnSession.isVideo(c.name)
        val place = placeOf(s, c)
        val out = ArrayList<Pair<String, () -> Unit>>()
        if (photo) out += getString(R.string.ddn_edit) to { startActivity(Intent(this, DdnEditActivity::class.java).putExtra(DdnEditActivity.EXTRA_ID, c.id)) }
        out += getString(R.string.ddn_info) to { showInfo(c) }
        if (photo) out += getString(R.string.viewer_set_wallpaper) to { startActivity(Intent(this, DdnWallpaperActivity::class.java).putExtra(DdnWallpaperActivity.EXTRA_ID, c.id)) }
        if (media) out += getString(R.string.action_move_to_album) to { pickAlbum(c) }
        // Rules 6: favorite and archive, for the Gallery's photos (every device of the account sees them).
        if (media && place.inGallery && s.attrs6Known) {
            out += getString(if (c.favorite) R.string.ddn_fav_remove else R.string.ddn_fav_add) to { setAttr(c, "favorite", !c.favorite) }
            out += getString(if (c.archived) R.string.ddn_arc_remove else R.string.ddn_arc_add) to { setAttr(c, "archived", !c.archived) }
        }
        if (s.gallerySpaceKnown) {
            if (place.inGallery) out += getString(R.string.ddn_to_drive) to { DdnPick.driveFolder(this, s) { to -> move(c, to, getString(R.string.ddn_moved_to_drive)) } }
            else if (media) out += getString(R.string.ddn_to_gallery) to { move(c, s.galleryRoot, getString(R.string.ddn_moved_to_gallery)) }
        }
        out += getString(R.string.safe_to_safe) to { DdnSafeActivity.moveIn(this, listOf(c)) { thread { val left = runCatching { s.node(c.id) == null }.getOrDefault(false); main.post { if (left) dropped(c) } } } }
        out += getString(R.string.ddn_show_in_folder) to { showInFolder(c, place) }
        out += getString(R.string.ddn_delete) to { askTrash(c) }
        return out
    }

    private fun showMenu(anchor: View) {
        val s = DdnSession.get(this) ?: return
        val c = current() ?: return
        menuOpen = true
        thread {
            val entries = runCatching { menuItems(s, c) }.getOrElse { listOf(DdnErrors.text(this, it) to {}) }
            main.post {
                if (isFinishing || current()?.id != c.id) { menuOpen = false; return@post }
                val pm = androidx.appcompat.widget.PopupMenu(this, anchor, Gravity.END)
                entries.forEachIndexed { i, (label, _) -> pm.menu.add(0, i, i, label) }
                pm.setOnMenuItemClickListener { entries[it.itemId].second(); true }
                pm.setOnDismissListener { menuOpen = false; keepChrome() }
                pm.show()
            }
        }
    }

    private fun move(c: IndexReplica.Child, to: String, done: String) {
        val s = DdnSession.get(this) ?: return
        thread {
            val r = runCatching { s.move(listOf(c.id), to) }
            // The file as it is now (its new folder): ⋮, Info and Show in folder follow it.
            val now = runCatching { s.node(c.id) }.getOrNull()
            main.post {
                if (now != null) moved(now)
                r.onSuccess { Toast.makeText(this, moveOutcome(this, it, done), Toast.LENGTH_SHORT).show() }
                    .onFailure { Toast.makeText(this, DdnErrors.text(this, it), Toast.LENGTH_LONG).show() }
            }
        }
    }

    private fun setAttr(c: IndexReplica.Child, attr: String, on: Boolean) {
        val s = DdnSession.get(this) ?: return
        thread {
            val r = runCatching { s.setAttr(listOf(c.id), attr, on) }
            // The file as it is now: the menu (and the next ⋮) says the new state.
            val now = runCatching { s.node(c.id) }.getOrNull()
            main.post {
                if (now != null) moved(now)
                val fav = attr == "favorite"
                r.onSuccess { Toast.makeText(this, getString(if (fav) (if (on) R.string.ddn_fav_done else R.string.ddn_fav_undone) else (if (on) R.string.ddn_arc_done else R.string.ddn_arc_undone)), Toast.LENGTH_SHORT).show() }
                    .onFailure { Toast.makeText(this, DdnErrors.text(this, it), Toast.LENGTH_LONG).show() }
            }
        }
    }

    /** A file of the list changed its place: the list keeps the new node (the page shows the same file). */
    private fun moved(now: IndexReplica.Child) {
        val at = items.indexOfFirst { it.id == now.id }
        if (at < 0) return
        items = items.toMutableList().also { it[at] = now }
        pending = items
        sheetFor = null
    }

    /** Move to an album: the account's albums, or a new one (in the Gallery). */
    private fun pickAlbum(c: IndexReplica.Child) {
        val s = DdnSession.get(this) ?: return
        thread {
            val albums = runCatching { s.albums() }.getOrDefault(emptyList()).filter { it.id != c.parentId }
            main.post {
                val labels = albums.map { it.name } + (if (s.gallerySpaceKnown) listOf(getString(R.string.ddn_new_album)) else emptyList())
                MaterialAlertDialogBuilder(this).setTitle(R.string.action_move_to_album)
                    .setItems(labels.toTypedArray()) { _, i ->
                        if (i < albums.size) move(c, albums[i].id, getString(R.string.ddn_moved_to_album, albums[i].name))
                        else newAlbum(c)
                    }
                    .setNegativeButton(R.string.cobalt_cancel, null).show()
            }
        }
    }

    private fun newAlbum(c: IndexReplica.Child) {
        val s = DdnSession.get(this) ?: return
        val (box, edit) = ui.field(R.string.new_album_hint)
        box.setPadding(ui.dp(20), ui.dp(8), ui.dp(20), 0)
        MaterialAlertDialogBuilder(this).setTitle(R.string.ddn_new_album).setView(box)
            .setPositiveButton(R.string.cobalt_ok) { _, _ ->
                val name = edit.text?.toString()?.trim()?.takeIf { it.isNotEmpty() } ?: return@setPositiveButton
                thread {
                    val r = runCatching { s.galleryAlbum(name) }
                    main.post {
                        r.onSuccess { move(c, it, getString(R.string.ddn_moved_to_album, name)) }
                            .onFailure { Toast.makeText(this, DdnErrors.text(this, it), Toast.LENGTH_LONG).show() }
                    }
                }
            }
            .setNegativeButton(R.string.cobalt_cancel, null).show()
    }

    /** Show in folder: Files at the file's folder, the Gallery, or the album it is in. */
    private fun showInFolder(c: IndexReplica.Child, place: Place) {
        startActivity(folderExtras(Intent(this, DdnActivity::class.java), place))
    }

    private fun folderExtras(i: Intent, place: Place): Intent {
        when {
            place.inGallery && place.folders.isEmpty() -> i.putExtra(DdnActivity.START, "gallery")
            place.inGallery -> i.putExtra(DdnActivity.START, "album").putExtra(DdnActivity.ALBUM_ID, place.folders.last().first).putExtra(DdnActivity.ALBUM_NAME, place.folders.last().second)
            else -> i.putExtra(DdnActivity.START, "files")
                .putStringArrayListExtra(DdnActivity.PATH_IDS, ArrayList(place.folders.map { it.first }))
                .putStringArrayListExtra(DdnActivity.PATH_NAMES, ArrayList(place.folders.map { it.second }))
        }
        return i
    }

    /** Show in folder's screen for a file (tests; off the main thread). */
    internal fun folderIntentForTest(s: DdnSession, c: IndexReplica.Child): Intent = folderExtras(Intent(this, DdnActivity::class.java), placeOf(s, c))

    /** Info: name, type, size, dimensions, when it was taken / added, camera, location (map), where it is, the AI description: the sheet. */
    private fun showInfo(c: IndexReplica.Child) {
        if (current()?.id != c.id) return
        openSheet()
    }

    private fun openMap(lat: Double, lon: Double) {
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, ViewerInfo.geoUri(lat, lon))) }
            .onFailure { runCatching { startActivity(Intent(Intent.ACTION_VIEW, ViewerInfo.webMapUri(lat, lon))) } }
    }

    /** The lines of Info; `meta` read from the file itself (null: not read). Off the main thread. */
    internal fun infoLines(s: DdnSession, c: IndexReplica.Child, meta: ViewerInfo.Meta? = null): List<String> {
        val acct = s.acct.accountId
        val db = DdnAi.Db(this)
        val fmt = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT, java.util.Locale("pl"))
        val out = ArrayList<String>()
        out += getString(R.string.viewer_info_name, c.name)
        out += getString(R.string.ddn_info_type, DdnDocumentsProvider.mimeOf(c.name))
        out += getString(R.string.ddn_info_size, Formatter.formatFileSize(this, c.size ?: 0))
        meta?.let { out += ViewerInfo.lines(this, it) }
        // The town of the position (from the list inside the app).
        meta?.takeIf { it.lat != null && it.lon != null }?.let { m -> DdnPlaces.towns(this)?.near(m.lat!!, m.lon!!)?.let { out += getString(R.string.ddn_info_town, it.label) } }
        // When it was taken: the manifest (set by the uploader), the phone's table, else the picture's EXIF.
        val taken = c.manifestRef?.let { db.taken(acct)[it] } ?: meta?.taken
        taken?.let { out += getString(R.string.ddn_info_taken, fmt.format(java.util.Date(it))) }
        if (c.createdAt > 0) out += getString(R.string.ddn_info_added, fmt.format(java.util.Date(c.createdAt)))
        // Where: the folder chain up to the Drive's root or the Gallery.
        val place = placeOf(s, c)
        val base = getString(if (place.inGallery) R.string.ddn_gallery else R.string.ddn_files)
        out += getString(R.string.ddn_info_where, (listOf(base) + place.folders.map { it.second }).joinToString(" / "))
        // Opened from the Gallery: whether this photo has its copy in the account and on this phone.
        DdnGalleryState.infoLine(this, c.id)?.let { out += it }
        c.manifestRef?.let { db.record(acct, it) }?.let { rec ->
            out += ""
            out += getString(R.string.ddn_info_ai, rec.description)
            if (rec.tags.isNotEmpty()) out += getString(R.string.ddn_info_tags, rec.tags.joinToString(", "))
        }
        return out
    }

    /** Delete = to the trash, asked first; the viewer moves on to the next file (or closes when it was the last). */
    private fun askTrash(c: IndexReplica.Child) {
        val s = DdnSession.get(this) ?: return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.ddn_to_trash)
            .setMessage(getString(R.string.ddn_to_trash_ask, c.name))
            .setPositiveButton(R.string.ddn_to_trash) { _, _ ->
                thread {
                    val r = runCatching { s.moveToTrash(listOf(c.id)) }
                    main.post {
                        r.onSuccess {
                            Toast.makeText(this, if (it == "applied") getString(R.string.ddn_moved_to_trash) else getString(R.string.ddn_trash_not_done, it), Toast.LENGTH_SHORT).show()
                            if (it == "applied") { trashedForTest = c.id; dropped(c) }
                        }.onFailure { Toast.makeText(this, DdnErrors.text(this, it), Toast.LENGTH_LONG).show() }
                    }
                }
            }
            .setNegativeButton(R.string.cobalt_cancel, null)
            .show()
    }

    /** A file left this list (trash, the Safe): the next one takes its page. */
    private fun dropped(c: IndexReplica.Child) {
        val at = items.indexOfFirst { it.id == c.id }
        if (at < 0) return
        items = items.filter { it.id != c.id }
        pending = items
        sheetFor = null
        if (sheetOpen) { sheetAnim?.cancel(); sheetOpen = false; sheetBack.isEnabled = false; pager.isUserInputEnabled = true; setSheet(0f) }
        if (items.isEmpty()) return finish()
        deactivate()
        fullAt = -1
        pages.notifyItemRemoved(at)
        main.post { activate(pager.currentItem) }
    }

    /** The file's pieces are on a channel removed on Discord (its webhook answers 401 / 404). */
    private fun gone(e: Throwable): Boolean {
        var x: Throwable? = e
        while (x != null) {
            if (x is io.github.magiszonekk.discordrive.core.ServerException && (x.status == 404 || x.status == 401)) return true
            x = x.cause
        }
        return false
    }

    private fun unavailable(h: Pages.H) {
        if (active === h) { player?.release(); player = null }
        h.box.removeAllViews()
        h.box.addView(centerNote(getString(R.string.ddn_file_unavailable), null), FrameLayout.LayoutParams(-1, -1))
    }

    override fun onStop() {
        super.onStop()
        player?.pause()
    }

    override fun onDestroy() {
        main.removeCallbacks(hide)
        player?.release()
        player = null
        super.onDestroy()
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    internal fun movedForTest(now: IndexReplica.Child) = moved(now)
    internal fun currentForTest(): IndexReplica.Child? = current()
    internal fun textForTest(): String = active?.box?.findViewWithTag<TextView>("ddn-viewer-note")?.text?.toString()
        ?: holderAt(pager.currentItem)?.box?.findViewWithTag<TextView>("ddn-viewer-note")?.text?.toString() ?: ""
    /** The icons of the top bar (labels), left to right after the name. */
    internal fun actionsForTest(): List<String> = icons.filter { it.visibility == View.VISIBLE }.map { it.contentDescription.toString() }
    internal fun showControlsForTest(): Boolean = playerView()?.let { setChrome(true); it.showController(); true } ?: false
    /** A video's seek bar and time are on screen, below the top bar and above the navigation bar (null: no video / controls yet). */
    internal fun controlsClearForTest(): Boolean? = VideoFit.clear(playerView(), top)
    /** The current page shows the loading spinner (its whole photo is still coming). */
    internal fun loadingForTest(): Boolean = holderAt(pager.currentItem)?.box?.findViewWithTag<View>(LOADING)?.isShown == true
    /** The current page shows its whole photo (not only the preview). */
    internal fun fullShownForTest(): Boolean = fullAt >= 0 && fullAt == pager.currentItem
    internal fun hasPictureForTest(): Boolean = (holderAt(pager.currentItem)?.box?.getChildAt(0) as? ImageView)?.drawable is android.graphics.drawable.BitmapDrawable
    internal fun chromeShownForTest(): Boolean = chromeOn && top.visibility == View.VISIBLE
    internal fun tapForTest() = toggleChrome()
    internal fun sheetOpenForTest(): Boolean = sheetOpen && sheetP >= 1f
    internal fun sheetClosedForTest(): Boolean = !sheetOpen && sheetP <= 0f
    internal fun sheetTextForTest(): String = (0 until sheetBody.childCount).mapNotNull { (sheetBody.getChildAt(it) as? TextView)?.text }.joinToString("\n")
    internal fun pageImageForTest(): ZoomableImageView? = pageImg()
    internal fun pagerTopForTest(): Int = IntArray(2).also { pager.getLocationOnScreen(it) }[1]
    internal fun pageForTest(): Int = pager.currentItem
    internal fun pagesForTest(): Int = pages.itemCount
    internal fun titleForTest(): String = info.text.toString()
    internal fun playingForTest(): String? = activeId?.takeIf { player != null }
    /** A finger drag across the pager (the swipe path of a real gesture). `dx` < 0: to the next file. */
    // A swipe in steps (one call per frame, as a finger would): begin, move, end; then the pager settles by itself.
    internal fun dragBeginForTest(): Boolean = pager.beginFakeDrag()
    internal fun dragByForTest(dx: Float): Boolean = pager.isFakeDragging && pager.fakeDragBy(dx)
    internal fun dragEndForTest(): Boolean = pager.isFakeDragging && pager.endFakeDrag()
    internal fun scrollStateForTest(): Int = pager.scrollState
    @Volatile internal var trashedForTest: String? = null

    companion object {
        /** The height of the soft fade above the Info sheet's edge. */
        private const val SHADE_DP = 28
        /** Saved state: the page shown and whether the Info sheet was open (a rotation keeps both). */
        private const val STATE_PAGE = "ddn-viewer-page"
        private const val STATE_SHEET = "ddn-viewer-sheet"
        /** What a move did, in words: "noop" = it was already there (no other device is to blame). */
        fun moveOutcome(c: android.content.Context, outcome: String, done: String): String = when (outcome) {
            "applied" -> done
            "noop" -> c.getString(R.string.ddn_move_noop)
            else -> c.getString(R.string.ddn_trash_not_done, outcome)
        }

        /** The list the viewer was opened from (set by the caller just before starting it). */
        @Volatile var pending: List<IndexReplica.Child>? = null
        /** Whole photos up to this size are shown in full; larger ones stay on the preview. */
        const val FULL_IMAGE_MAX = 40L * 1024 * 1024
        private const val LOADING = "ddn-viewer-loading"
        private const val LOADING_AFTER_MS = 300L
        /** Tests: hold the whole photo back this long, so the spinner can be seen. */
        @Volatile internal var fullDelayForTest = 0L
        /** The bar hides after this long without a touch (a video's controls use the same). */
        const val HIDE_MS = 3000L
    }
}

/**
 * Media3 reads a discordrive file: each read takes bytes from the current fragment (fetched and decrypted
 * when needed), so playback and seeking fetch only the fragments they touch. One fragment is kept.
 */
class DdnDataSource(private val s: DdnSession, private val ref: String, private val size: Long) : BaseDataSource(true) {
    private var uri: Uri? = null
    private var pos = 0L
    private var left = 0L
    private var frag: ByteArray? = null
    private var fragIndex = -1
    private var chunkSize = 0L

    override fun open(dataSpec: DataSpec): Long {
        uri = dataSpec.uri
        transferInitializing(dataSpec)
        chunkSize = s.files.manifest(ref).second.chunkSize
        pos = dataSpec.position
        left = if (dataSpec.length != C.LENGTH_UNSET.toLong()) dataSpec.length else size - pos
        transferStarted(dataSpec)
        return left
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (left <= 0) return C.RESULT_END_OF_INPUT
        val i = (pos / chunkSize).toInt()
        if (i != fragIndex) {
            frag = s.files.fragmentPlain(ref, i)
            fragIndex = i
        }
        val f = frag!!
        val inFrag = (pos - i * chunkSize).toInt()
        val n = minOf(length.toLong(), left, (f.size - inFrag).toLong()).toInt()
        if (n <= 0) return C.RESULT_END_OF_INPUT
        System.arraycopy(f, inFrag, buffer, offset, n)
        pos += n
        left -= n
        bytesTransferred(n)
        return n
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        if (uri != null) {
            uri = null
            transferEnded()
        }
    }
}

/** Test helper: the player's seek bar and position text are laid out, visible, below `top` (when shown) and inside the player's padding. */
internal object VideoFit {
    fun clear(pv: PlayerView?, top: View): Boolean? {
        pv ?: return null
        val seek = pv.findViewById<View>(androidx.media3.ui.R.id.exo_progress) ?: return null
        val pos = pv.findViewById<View>(androidx.media3.ui.R.id.exo_position) ?: return null
        if (!seek.isShown || seek.height == 0) return null
        fun rect(v: View) = IntArray(2).also { v.getLocationOnScreen(it) }.let { android.graphics.Rect(it[0], it[1], it[0] + v.width, it[1] + v.height) }
        val p = rect(pv)
        val floor = p.bottom - pv.paddingBottom
        val ceiling = if (top.isShown) rect(top).bottom else p.top
        return listOf(seek, pos).all { v -> rect(v).let { r -> r.bottom <= floor && r.top >= ceiling } }
    }
}
