package com.discordrive.gallery

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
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
    private val handleW = dp(6f)
    private val handleH = dp(52f)
    /** The touch target at the edge: wider and taller than what is drawn (a finger, not a pointer). */
    private val grab = dp(40f)

    private val handlePaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bubblePaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 15f * resources.displayMetrics.scaledDensity; isFakeBoldText = true; fontFeatureSettings = "tnum" }
    private val rect = RectF()

    private var thumb = 0f
    private var shown = 0f
    private var held = false
    private var bubble = ""
    /** Where the finger took the list last (for the tests): a position of the list, -1 before the first drag. */
    var targetPosition = -1
        private set

    private val fade = ValueAnimator.ofFloat(0f, 1f).apply { duration = 160; addUpdateListener { shown = it.animatedValue as Float; invalidate() } }
    private val hide = Runnable { if (!held) fadeTo(0f) }

    private val onScroll = object : RecyclerView.OnScrollListener() {
        override fun onScrolled(rv: RecyclerView, dx: Int, dy: Int) { if (!held) { follow(); if (dy != 0) poke() } }
    }

    /** Takes the list and its map (null: nothing to scrub, the view is gone). */
    fun attach(rv: RecyclerView, map: TimelineScrub?, monthLabel: (Int) -> String) {
        if (list !== rv) { list?.removeOnScrollListener(onScroll); rv.addOnScrollListener(onScroll); list = rv }
        scrub = map
        label = monthLabel
        visibility = if (map != null && map.headCount > 0) View.VISIBLE else View.GONE
        // The grid gets its layout manager right after this: the handle is placed once it is laid out.
        post { follow() }
    }

    fun detach() { scrub = null; visibility = View.GONE }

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

    private fun trackTop() = paddingTop + dp(4f)
    private fun trackRoom() = (height - paddingTop - paddingBottom - dp(8f) - handleH).coerceAtLeast(1f)
    private fun handleTop() = trackTop() + thumb * trackRoom()

    private fun onHandle(x: Float, y: Float): Boolean {
        if (shown < 0.3f && !held) return false
        val top = handleTop()
        return x >= width - grab && y >= top - dp(12f) && y <= top + handleH + dp(12f)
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
                performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
                drag(e.y, s)
                return true
            }
            MotionEvent.ACTION_MOVE -> { if (held) drag(e.y, s); return held }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (!held) return false
                held = false
                bubble = ""
                parent?.requestDisallowInterceptTouchEvent(false)
                follow()
                poke()
                invalidate()
                return true
            }
        }
        return held
    }

    /** The finger is at [y]: the handle goes there and the list to the day under it. */
    private fun drag(y: Float, s: TimelineScrub) {
        val f = ((y - trackTop() - handleH / 2) / trackRoom()).coerceIn(0f, 1f)
        thumb = f
        val to = s.positionAt(f)
        targetPosition = to
        bubble = label(to)
        (list?.layoutManager as? GridLayoutManager)?.scrollToPositionWithOffset(to, 0)
        invalidate()
    }

    /** The bubble's text now (empty while the handle is not held). */
    fun bubbleText(): String = bubble
    fun handleVisible(): Boolean = shown > 0.3f || held

    /** A drag from the handle to [fraction] of the track and back up: what a finger does, for the tests. */
    internal fun dragForTest(fraction: Float) {
        val s = scrub ?: return
        shown = 1f
        val y = trackTop() + handleH / 2 + fraction.coerceIn(0f, 1f) * trackRoom()
        val x = width - grab / 2
        val t = android.os.SystemClock.uptimeMillis()
        // The handle is where the list says it is; take it from there.
        val startY = handleTop() + handleH / 2
        dispatchTouchEvent(MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, x, startY, 0))
        dispatchTouchEvent(MotionEvent.obtain(t, t + 16, MotionEvent.ACTION_MOVE, x, y, 0))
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
        val ink = context.getColor(R.color.cobalt_ink)
        val accent = context.getColor(R.color.cobalt_accent)
        val paper = context.getColor(R.color.cobalt_paper)
        handlePaint.color = if (held) accent else context.getColor(R.color.cobalt_muted)
        handlePaint.alpha = (a * (if (held) 255 else 200)).toInt()
        rect.set(right - handleW, top, right, top + handleH)
        c.drawRoundRect(rect, handleW / 2, handleW / 2, handlePaint)
        if (!held || bubble.isEmpty()) return
        // The bubble to the left of the handle, at its height; kept inside the view.
        textPaint.color = paper
        val tw = textPaint.measureText(bubble)
        val padX = dp(14f)
        val bh = dp(36f)
        val bw = tw + 2 * padX
        val bRight = right - handleW - dp(10f)
        val bTop = (top + handleH / 2 - bh / 2).coerceIn(dp(4f), (height - bh - dp(4f)).coerceAtLeast(dp(4f)))
        bubblePaint.color = ink
        rect.set(bRight - bw, bTop, bRight, bTop + bh)
        c.drawRoundRect(rect, bh / 2, bh / 2, bubblePaint)
        val fm = textPaint.fontMetrics
        c.drawText(bubble, bRight - bw + padX, bTop + bh / 2 - (fm.ascent + fm.descent) / 2, textPaint)
    }

    override fun onDetachedFromWindow() {
        main.removeCallbacks(hide)
        fade.cancel()
        list?.removeOnScrollListener(onScroll)
        list = null
        super.onDetachedFromWindow()
    }
}
