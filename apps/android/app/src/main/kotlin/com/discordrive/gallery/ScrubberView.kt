package com.discordrive.gallery

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import androidx.core.content.res.ResourcesCompat
import androidx.core.graphics.ColorUtils
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.magiszonekk.discordrive.core.TimelineScrub

/**
 * The timeline's scrubber (Gallery, albums): a handle at the right edge of the grid that follows the scroll and
 * can be dragged; while it is held a bubble beside it says the month the list is at ("lis 2024"), and the list
 * jumps from day to day. It covers the grid but takes only the touches that start on the handle (the rest go to
 * the grid); the handle shows while the grid scrolls and fades after a moment. Where the handle sits and what
 * a finger means is [TimelineScrub]'s (pure, tested on the JVM); this view draws and moves the list.
 */
class ScrubberView(context: Context) : View(context) {
    private val main = Handler(Looper.getMainLooper())
    private var list: RecyclerView? = null
    private var scrub: TimelineScrub? = null
    private var label: (Int) -> String = { "" }

    private val density = resources.displayMetrics.density
    private fun dp(v: Float) = v * density
    private fun sp(v: Float) = android.util.TypedValue.applyDimension(android.util.TypedValue.COMPLEX_UNIT_SP, v, resources.displayMetrics)
    /** The handle at rest and held (the held one is a little thicker: it reads as taken). */
    private val handleW = dp(6f)
    private val handleWHeld = dp(8f)
    private val handleH = dp(52f)
    /** The touch target: the few dp at the very edge, no wider than a sliver of the last cell. */
    private val grab = dp(12f)

    // The scrubber sits on photos, light and dark, so it is drawn the way the copy-state badge is: the scrim's
    // blue-black fill carries it over light photos and a light rim over dark ones (same in both modes).
    private val cFill = context.getColor(R.color.cobalt_scrubber)
    private val cRim = context.getColor(R.color.cobalt_scrubber_rim)
    private val cTrack = context.getColor(R.color.cobalt_scrubber_track)
    private val cTrackRim = context.getColor(R.color.cobalt_scrubber_track_rim)
    private val cAccent = context.getColor(R.color.cobalt_accent)
    private val cOnScrim = context.getColor(R.color.cobalt_on_scrim)
    private val cDim = context.getColor(R.color.cobalt_scrubber_dim)

    private val handlePaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val bubblePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { setShadowLayer(dp(10f), 0f, dp(2f), 0x66000000) }
    /** The month in Space Grotesk, the year beside it in JetBrains Mono (as in the headers of the web gallery). */
    private val monthPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        textSize = sp(16f); color = cOnScrim
        ResourcesCompat.getFont(context, R.font.space_grotesk_semibold)?.let { typeface = it } ?: run { isFakeBoldText = true }
    }
    private val yearPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        textSize = sp(13f); color = cDim; fontFeatureSettings = "tnum"
        ResourcesCompat.getFont(context, R.font.jetbrains_mono_medium)?.let { typeface = it }
    }
    private val rect = RectF()

    private var thumb = 0f
    private var shown = 0f
    /** 0 at rest, 1 held: the handle's thickness, colour and the track's fade follow it. */
    private var grip = 0f
    private var held = false
    /** While selecting, the grid owns every touch (including the edge): no scrubber. */
    private var bypassed = false
    private var bubble = ""
    private var bubbleMonth = ""
    private var bubbleYear = ""
    /** Where the finger took the list last (for the tests): a position of the list, -1 before the first drag. */
    var targetPosition = -1
        private set

    private val fade = ValueAnimator.ofFloat(0f, 1f).apply { duration = 160; addUpdateListener { shown = it.animatedValue as Float; invalidate() } }
    private val press = ValueAnimator.ofFloat(0f, 1f).apply { duration = 120; addUpdateListener { grip = it.animatedValue as Float; invalidate() } }
    private val hide = Runnable { if (!held) fadeTo(0f) }

    private val onScroll = object : RecyclerView.OnScrollListener() {
        override fun onScrolled(rv: RecyclerView, dx: Int, dy: Int) { if (!held) { follow(); if (dy != 0) poke() } }
    }

    /** Takes the list and its map (null: nothing to scrub, the view is gone). */
    fun attach(rv: RecyclerView, map: TimelineScrub?, monthLabel: (Int) -> String) {
        if (list !== rv) { list?.removeOnScrollListener(onScroll); rv.addOnScrollListener(onScroll); list = rv }
        scrub = map
        label = monthLabel
        // One day is not a timeline: nothing to jump to, no handle.
        visibility = if (map != null && map.headCount >= 2) View.VISIBLE else View.GONE
        // The grid gets its layout manager right after this: the handle is placed once it is laid out.
        post { follow() }
    }

    fun detach() { scrub = null; visibility = View.GONE }

    /** Selection turns the handle off: a tap at the edge toggles a cell instead of moving the list. */
    fun bypass(v: Boolean) {
        bypassed = v
        if (v) { held = false; bubble = ""; bubbleMonth = ""; bubbleYear = ""; gripTo(0f) }
        visibility = if (!v && scrub != null) View.VISIBLE else View.GONE
        invalidate()
    }

    private fun follow() {
        val s = scrub ?: return
        val lm = list?.layoutManager as? GridLayoutManager ?: return
        val first = lm.findFirstVisibleItemPosition()
        val last = lm.findLastVisibleItemPosition()
        if (first < 0) return
        thumb = s.thumbAt(first, last)
        invalidate()
    }

    private fun poke() { fadeTo(1f); main.removeCallbacks(hide); main.postDelayed(hide, 1400) }

    private fun fadeTo(v: Float) { fade.cancel(); fade.setFloatValues(shown, v); fade.start() }

    private fun gripTo(v: Float) { press.cancel(); press.setFloatValues(grip, v); press.start() }

    /** [c] with its alpha scaled by [k] (the fade of the whole scrubber). */
    private fun fadeColor(c: Int, k: Float) = (c and 0x00FFFFFF) or ((Color.alpha(c) * k.coerceIn(0f, 1f)).toInt() shl 24)

    private fun trackTop() = paddingTop + dp(4f)
    private fun trackRoom() = (height - paddingTop - paddingBottom - dp(8f) - handleH).coerceAtLeast(1f)
    private fun handleTop() = trackTop() + thumb * trackRoom()

    private fun onHandle(x: Float, y: Float): Boolean {
        if (bypassed || scrub == null || (shown < 0.3f && !held)) return false
        val top = handleTop()
        return x >= width - grab && y >= top - dp(6f) && y <= top + handleH + dp(6f)
    }

    override fun onTouchEvent(e: MotionEvent): Boolean {
        val s = scrub ?: return false
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (!onHandle(e.x, e.y)) return false
                held = true
                main.removeCallbacks(hide)
                parent?.requestDisallowInterceptTouchEvent(true)
                fadeTo(1f)
                gripTo(1f)
                performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
                // Taking the handle must not move the list: the thumb already says which day it is at.
                grabOffset = e.y - (handleTop() + handleH / 2)
                return true
            }
            MotionEvent.ACTION_MOVE -> { if (held) drag(e.y, s); return held }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (!held) return false
                held = false
                bubble = ""; bubbleMonth = ""; bubbleYear = ""
                gripTo(0f)
                parent?.requestDisallowInterceptTouchEvent(false)
                follow()
                poke()
                invalidate()
                return true
            }
        }
        return held
    }

    /** The finger's offset from the handle's centre at the moment it was taken; no jump on DOWN. */
    private var grabOffset = 0f

    /** The finger is at [y]: the handle goes there and the list to the day under it. */
    private fun drag(y: Float, s: TimelineScrub) {
        val f = ((y - grabOffset - trackTop() - handleH / 2) / trackRoom()).coerceIn(0f, 1f)
        thumb = f
        val to = s.positionAt(f)
        targetPosition = to
        bubble = label(to)
        // "lis 2024" is drawn as two voices; a label without a year ("Bez daty") is all month.
        val cut = bubble.lastIndexOf(' ')
        val yearAt = if (cut > 0 && bubble.length - cut - 1 == 4 && bubble.substring(cut + 1).all { it.isDigit() }) cut else -1
        bubbleMonth = if (yearAt > 0) bubble.substring(0, yearAt) else bubble
        bubbleYear = if (yearAt > 0) bubble.substring(yearAt + 1) else ""
        (list?.layoutManager as? GridLayoutManager)?.scrollToPositionWithOffset(to, 0)
        invalidate()
    }

    /** The bubble's text now (empty while the handle is not held). */
    fun bubbleText(): String = bubble
    fun handleVisible(): Boolean = shown > 0.3f || held

    /** A tap on the handle: the finger takes it without moving it. */
    internal fun takeForTest() {
        shown = 1f
        val t = android.os.SystemClock.uptimeMillis()
        dispatchTouchEvent(MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, width - grab / 2, handleTop() + handleH / 2, 0))
        dispatchTouchEvent(MotionEvent.obtain(t, t + 1, MotionEvent.ACTION_MOVE, width - grab / 2, handleTop() + handleH / 2, 0))
    }

    /** A drag from the handle to [fraction] of the track and back up: what a finger does, for the tests. */
    internal fun dragForTest(fraction: Float) {
        val s = scrub ?: return
        shown = 1f
        val x = width - grab / 2
        val t = android.os.SystemClock.uptimeMillis()
        // Take the handle where it is: a DOWN alone must not move the list.
        val startY = handleTop() + handleH / 2
        dispatchTouchEvent(MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, x, startY, 0))
        val y = trackTop() + handleH / 2 + fraction.coerceIn(0f, 1f) * trackRoom() + (startY - (trackTop() + handleH / 2 + thumb * trackRoom()))
        dispatchTouchEvent(MotionEvent.obtain(t, t + 1, MotionEvent.ACTION_MOVE, x, startY, 0))
        dispatchTouchEvent(MotionEvent.obtain(t, t + 17, MotionEvent.ACTION_MOVE, x, y, 0))
    }

    internal fun releaseForTest() {
        val t = android.os.SystemClock.uptimeMillis()
        dispatchTouchEvent(MotionEvent.obtain(t, t + 32, MotionEvent.ACTION_UP, width - grab / 2, handleTop() + handleH / 2, 0))
    }

    override fun onDraw(c: Canvas) {
        if (scrub == null) return
        val a = if (held) 1f else shown
        if (a <= 0.01f) return
        val right = width - dp(4f)
        val top = handleTop()
        val w = handleW + (handleWHeld - handleW) * grip

        // The track: a hairline over the full run of the handle, only while it is held (at rest the grid is not
        // crossed by a line; held, it says how far the finger can go). Dark core, light rim, so it reads on both.
        if (grip > 0.01f) {
            val tx = right - handleWHeld / 2
            rect.set(tx - dp(1f), trackTop() + handleH / 2, tx + dp(1f), trackTop() + handleH / 2 + trackRoom())
            handlePaint.color = fadeColor(cTrack, grip)
            c.drawRoundRect(rect, dp(1f), dp(1f), handlePaint)
            rimPaint.strokeWidth = dp(0.5f)
            rimPaint.color = fadeColor(cTrackRim, grip)
            c.drawRoundRect(rect, dp(1f), dp(1f), rimPaint)
        }

        // The handle: the scrim's blue-black pill with a light rim at rest; held, a little thicker and the accent
        // (rim brighter). The rim keeps it on dark photos, the fill on light ones.
        handlePaint.color = fadeColor(ColorUtils.blendARGB(cFill, cAccent, grip), a)
        rect.set(right - w, top, right, top + handleH)
        c.drawRoundRect(rect, w / 2, w / 2, handlePaint)
        rimPaint.strokeWidth = dp(1f)
        rimPaint.color = fadeColor(ColorUtils.blendARGB(cRim, 0xE6FFFFFF.toInt(), grip), a)
        rect.inset(dp(0.5f), dp(0.5f))
        c.drawRoundRect(rect, w / 2, w / 2, rimPaint)

        if (!held || bubble.isEmpty()) return
        // The bubble to the left of the handle, at its height; kept inside the view. A dark card with a light rim
        // and a soft shadow (it lies on photos): the month in Space Grotesk, the year after it in mono, dimmer.
        val fm = monthPaint.fontMetrics
        val gap = if (bubbleYear.isEmpty()) 0f else dp(6f)
        val tw = monthPaint.measureText(bubbleMonth) + gap + (if (bubbleYear.isEmpty()) 0f else yearPaint.measureText(bubbleYear))
        val padX = dp(14f)
        val bh = maxOf(dp(40f), fm.descent - fm.ascent + dp(16f))
        val bw = tw + 2 * padX
        val bRight = right - handleWHeld - dp(12f)
        val bTop = (top + handleH / 2 - bh / 2).coerceIn(dp(4f), (height - bh - dp(4f)).coerceAtLeast(dp(4f)))
        val r = dp(10f)
        bubblePaint.color = cFill or 0xFF000000.toInt()
        rect.set(bRight - bw, bTop, bRight, bTop + bh)
        c.drawRoundRect(rect, r, r, bubblePaint)
        rimPaint.strokeWidth = dp(1f)
        rimPaint.color = cRim
        rect.inset(dp(0.5f), dp(0.5f))
        c.drawRoundRect(rect, r, r, rimPaint)
        val base = bTop + bh / 2 - (fm.ascent + fm.descent) / 2
        val x0 = bRight - bw + padX
        c.drawText(bubbleMonth, x0, base, monthPaint)
        if (bubbleYear.isNotEmpty()) c.drawText(bubbleYear, x0 + monthPaint.measureText(bubbleMonth) + gap, base, yearPaint)
    }

    override fun onDetachedFromWindow() {
        main.removeCallbacks(hide)
        fade.cancel()
        list?.removeOnScrollListener(onScroll)
        list = null
        super.onDetachedFromWindow()
    }
}
