package com.discordrive.gallery

import android.content.Context
import android.graphics.Matrix
import android.graphics.RectF
import android.util.AttributeSet
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.VelocityTracker
import androidx.appcompat.widget.AppCompatImageView

/**
 * Gallery-style zoomable image: pinch-to-zoom, drag-to-pan, double-tap toggle.
 * Cooperates with a horizontal pager — while zoomed it keeps the gesture
 * (disallows parent intercept) so panning the photo doesn't flip pages.
 * A single tap is forwarded via [onSingleTap] (used to toggle the chrome).
 */
class ZoomableImageView @JvmOverloads constructor(context: Context, attrs: AttributeSet? = null) :
    AppCompatImageView(context, attrs) {

    var onSingleTap: (() -> Unit)? = null

    /**
     * A mostly vertical drag at 1× (not zoomed): the total distance since the finger went down, in px. The viewer
     * follows it (down = close, up = the Info sheet). Null: this view has no such gesture (the wallpaper cropper).
     */
    var onVerticalDrag: ((Float) -> Unit)? = null

    /** The finger went up (or the gesture was cut off: 0, 0): the total distance and the vertical speed in px/s. */
    var onVerticalEnd: ((Float, Float) -> Unit)? = null

    /** 0: not decided yet, 1: this touch is a vertical drag, -1: it is not (a horizontal swipe, a pan, a pinch). */
    private var vMode = 0
    private var vDy = 0f
    private var vDownX = 0f
    private var vDownY = 0f
    private var tracker: VelocityTracker? = null

    /**
     * Wallpaper-cropper mode: the base scale center-CROPS (fills the viewport,
     * no bars) instead of fit-centering, and panning works already at base
     * scale — the visible viewport is the crop the user is choosing.
     */
    var fillViewport = false
        set(value) {
            field = value
            resetBase()
        }

    private val baseMatrix = Matrix() // fit-center
    private val drawMatrix = Matrix() // base + user zoom/pan
    private val values = FloatArray(9)
    private val maxScale = 5f

    private val scaleDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                val rel = relativeScale()
                var factor = detector.scaleFactor
                if (rel * factor < 1f) factor = 1f / rel
                if (rel * factor > maxScale) factor = maxScale / rel
                drawMatrix.postScale(factor, factor, detector.focusX, detector.focusY)
                applyMatrix()
                return true
            }
        },
    )

    private val gestureDetector = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                onSingleTap?.invoke()
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (relativeScale() > 1.05f) {
                    drawMatrix.set(baseMatrix)
                } else {
                    drawMatrix.postScale(2.5f, 2.5f, e.x, e.y)
                }
                applyMatrix()
                return true
            }

            override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dX: Float, dY: Float): Boolean {
                // not zoomed → a vertical drag is the viewer's (close / Info), the rest is the pager's swipe (in fill
                // mode the image sticks out on one axis even at base scale, so panning is always ours)
                if (!fillViewport && relativeScale() <= 1.01f) {
                    // The distance since the finger went DOWN, not since the previous event (onScroll's e1 is the
                    // previous event): a step would move the photo back to the start every frame and it would
                    // jitter between two places.
                    if (vMode == 0) {
                        vMode = if (onVerticalDrag != null && Math.abs(e2.y - vDownY) > Math.abs(e2.x - vDownX) * 1.3f) 1 else -1
                        if (vMode == 1) parent?.requestDisallowInterceptTouchEvent(true)
                    }
                    if (vMode != 1) return false
                    vDy = e2.y - vDownY
                    onVerticalDrag?.invoke(vDy)
                    return true
                }
                drawMatrix.postTranslate(-dX, -dY)
                applyMatrix()
                parent?.requestDisallowInterceptTouchEvent(true)
                return true
            }
        },
    )

    init {
        scaleType = ScaleType.MATRIX
    }

    override fun setImageBitmap(bm: android.graphics.Bitmap?) {
        super.setImageBitmap(bm)
        resetBase()
    }

    override fun setImageDrawable(drawable: android.graphics.drawable.Drawable?) {
        super.setImageDrawable(drawable)
        resetBase()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        resetBase()
    }

    @Suppress("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        // Claim the gesture BEFORE the pager can intercept: a zoomed photo must
        // pan in every direction, never flip pages (the old code only disallowed
        // interception inside onScroll — after the pager had already stolen the
        // horizontal move). A second finger (pinch) also claims the gesture, so
        // zooming can't be hijacked mid-pinch.
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                vMode = 0; vDy = 0f
                vDownX = event.x; vDownY = event.y
                tracker?.recycle(); tracker = VelocityTracker.obtain()
                if (relativeScale() > 1.01f) parent?.requestDisallowInterceptTouchEvent(true)
            }
            MotionEvent.ACTION_POINTER_DOWN -> {
                // A second finger: a pinch, not a drag (the viewer lets go of the page where it is).
                if (vMode == 1) { onVerticalEnd?.invoke(0f, 0f) }
                vMode = -1
                parent?.requestDisallowInterceptTouchEvent(true)
            }
        }
        tracker?.addMovement(event)
        scaleDetector.onTouchEvent(event)
        gestureDetector.onTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            if (vMode == 1) {
                val t = tracker
                t?.computeCurrentVelocity(1000)
                if (event.actionMasked == MotionEvent.ACTION_CANCEL) onVerticalEnd?.invoke(0f, 0f) else onVerticalEnd?.invoke(vDy, t?.yVelocity ?: 0f)
            }
            vMode = 0
            tracker?.recycle(); tracker = null
            if (relativeScale() <= 1.01f) parent?.requestDisallowInterceptTouchEvent(false)
        }
        return true
    }

    private fun resetBase() {
        val d = drawable ?: return
        val vw = width.toFloat()
        val vh = height.toFloat()
        val dw = d.intrinsicWidth.toFloat()
        val dh = d.intrinsicHeight.toFloat()
        if (vw <= 0 || vh <= 0 || dw <= 0 || dh <= 0) return
        val scale = if (fillViewport) maxOf(vw / dw, vh / dh) else minOf(vw / dw, vh / dh)
        baseMatrix.reset()
        baseMatrix.postScale(scale, scale)
        baseMatrix.postTranslate((vw - dw * scale) / 2f, (vh - dh * scale) / 2f)
        drawMatrix.set(baseMatrix)
        imageMatrix = drawMatrix
    }

    /**
     * Renders exactly what the viewport shows into a bitmap (the WYSIWYG crop
     * for "set as wallpaper"). View-sized, so it matches the screen resolution.
     */
    fun renderVisible(): android.graphics.Bitmap? {
        val d = drawable ?: return null
        if (width <= 0 || height <= 0) return null
        val bitmap = android.graphics.Bitmap.createBitmap(width, height, android.graphics.Bitmap.Config.ARGB_8888)
        val canvas = android.graphics.Canvas(bitmap)
        canvas.concat(drawMatrix)
        d.draw(canvas)
        return bitmap
    }

    /** Tests: zoom in as a double tap does / back to the whole photo; the zoom now. */
    internal fun zoomForTest() { drawMatrix.postScale(2.5f, 2.5f, width / 2f, height / 2f); applyMatrix() }
    internal fun unzoomForTest() { drawMatrix.set(baseMatrix); applyMatrix() }
    internal fun zoomNowForTest(): Float = relativeScale()

    /** Current scale relative to the fit-center base (1f = fully zoomed out). */
    private fun relativeScale(): Float {
        drawMatrix.getValues(values)
        val cur = values[Matrix.MSCALE_X]
        baseMatrix.getValues(values)
        val base = values[Matrix.MSCALE_X]
        return if (base != 0f) cur / base else 1f
    }

    private fun applyMatrix() {
        clampToBounds()
        imageMatrix = drawMatrix
    }

    /** Keeps the image inside the view: pinned to edges when zoomed, centered otherwise. */
    private fun clampToBounds() {
        val d = drawable ?: return
        val rect = RectF(0f, 0f, d.intrinsicWidth.toFloat(), d.intrinsicHeight.toFloat())
        drawMatrix.mapRect(rect)
        var dx = 0f
        var dy = 0f
        val vw = width.toFloat()
        val vh = height.toFloat()
        dx = if (rect.width() <= vw) (vw - rect.width()) / 2f - rect.left
        else rect.left.let { if (it > 0) -it else 0f } + (if (rect.right < vw) vw - rect.right else 0f)
        dy = if (rect.height() <= vh) (vh - rect.height()) / 2f - rect.top
        else rect.top.let { if (it > 0) -it else 0f } + (if (rect.bottom < vh) vh - rect.bottom else 0f)
        drawMatrix.postTranslate(dx, dy)
    }
}
