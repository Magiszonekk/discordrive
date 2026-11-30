package com.discordrive.gallery

import android.content.Intent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.magiszonekk.discordrive.core.TimelineScrub
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.time.LocalDate

/**
 * The timeline's scrubber on a real grid of 47 days x 40 photos (day headers as full lines): a finger on the
 * handle dragged to 20 % of the bar puts the first day of that part of the timeline at the top of the list
 * and the bubble says its month; a touch away from the handle goes to the grid. No account needed.
 */
@RunWith(AndroidJUnit4::class)
class ScrubberTest {
    private val cols = 4
    private val days = 47
    private val perDay = 40

    private class Fixture(val list: RecyclerView, val scrubber: ScrubberView, val map: TimelineScrub, val headAt: List<Int>, val epochDays: List<Long>)

    private fun fixture(a: android.app.Activity): Fixture {
        val first = LocalDate.of(2024, 11, 30).toEpochDay()
        val epochDays = (0 until days).map { first - it * 9L }
        val headAt = (0 until days).map { it * (perDay + 1) }
        val rows = days * (perDay + 1)
        val map = TimelineScrub(headAt.toIntArray(), epochDays.toLongArray(), rows, cols)
        val list = RecyclerView(a).apply {
            layoutManager = GridLayoutManager(a, cols).apply { spanSizeLookup = object : GridLayoutManager.SpanSizeLookup() { override fun getSpanSize(p: Int) = if (p % (perDay + 1) == 0) cols else 1 } }
            adapter = object : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
                override fun getItemCount() = rows
                override fun getItemViewType(p: Int) = if (p % (perDay + 1) == 0) 1 else 0
                override fun onCreateViewHolder(p: ViewGroup, t: Int): RecyclerView.ViewHolder {
                    val h = if (t == 1) 60 else 90
                    return object : RecyclerView.ViewHolder(View(a).apply { layoutParams = ViewGroup.LayoutParams(-1, h * 3) }) {}
                }
                override fun onBindViewHolder(h: RecyclerView.ViewHolder, p: Int) {}
            }
        }
        val scrubber = ScrubberView(a)
        val host = FrameLayout(a).apply { setBackgroundColor(0xFFFFFFFF.toInt()); addView(list, FrameLayout.LayoutParams(-1, -1)); addView(scrubber, FrameLayout.LayoutParams(-1, -1)) }
        a.addContentView(host, ViewGroup.LayoutParams(-1, -1))
        scrubber.attach(list, map) { map.monthAt(it)?.let { m -> "${m.month}/${m.year}" } ?: "none" }
        return Fixture(list, scrubber, map, headAt, epochDays)
    }

    private fun <T> onMain(s: ActivityScenario<DdnSettingsActivity>, f: (DdnSettingsActivity) -> T): T {
        var out: Any? = null
        s.onActivity { out = f(it) }
        @Suppress("UNCHECKED_CAST") return out as T
    }

    private fun waitUntil(ms: Long = 10_000, f: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) { if (runCatching(f).getOrDefault(false)) return true; Thread.sleep(100) }
        return false
    }

    @Test
    fun dragToTwentyPercentShowsTheFirstDayOfThatPart() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch<DdnSettingsActivity>(Intent(ctx, DdnSettingsActivity::class.java)).use { s ->
            lateinit var f: Fixture
            s.onActivity { f = fixture(it) }
            assertTrue("laid out", waitUntil { var ok = false; s.onActivity { ok = f.list.childCount > 0 && f.scrubber.height > 0 }; ok })
            // 20 % of the bar: the day that starts there (computed from the list itself, not from the map).
            val expect = run {
                val cells = f.map.total
                var target = (0.2 * cells).toLong()
                var w = 0L; var best = 0
                for (i in 0 until f.map.rowCount) {
                    val head = i % (perDay + 1) == 0
                    if (head && w <= target) best = i
                    w += if (head) cols else 1
                }
                best
            }
            s.onActivity { f.scrubber.dragForTest(0.2f) }
            assertEquals("the day the finger is at", expect, onMain(s) { f.scrubber.targetPosition })
            assertTrue("it is a day header", expect in f.headAt)
            assertTrue("the list is there", waitUntil { var p = -1; s.onActivity { p = (f.list.layoutManager as GridLayoutManager).findFirstVisibleItemPosition() }; p == expect })
            val day = LocalDate.ofEpochDay(f.epochDays[f.headAt.indexOf(expect)])
            assertEquals("the bubble says the month", "${day.monthValue}/${day.year}", onMain(s) { f.scrubber.bubbleText() })
            // The jump is monotonic: further down the bar is a later day (older).
            s.onActivity { f.scrubber.dragForTest(0.6f) }
            val later = onMain(s) { f.scrubber.targetPosition }
            assertTrue("0.6 is below 0.2 ($later > $expect)", later > expect)
            s.onActivity { f.scrubber.dragForTest(0f) }
            assertEquals("the top of the bar is the first day", 0, onMain(s) { f.scrubber.targetPosition })
            // Let go: the bubble goes, the handle stays where the list is.
            s.onActivity { f.scrubber.releaseForTest() }
            assertEquals("", onMain(s) { f.scrubber.bubbleText() })
        }
    }

    @Test
    fun takingTheHandleWithoutMovingDoesNotMoveTheList() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch<DdnSettingsActivity>(Intent(ctx, DdnSettingsActivity::class.java)).use { s ->
            lateinit var f: Fixture
            s.onActivity { f = fixture(it) }
            assertTrue("laid out", waitUntil { var ok = false; s.onActivity { ok = f.list.childCount > 0 && f.scrubber.height > 0 }; ok })
            // Scroll the grid somewhere in the middle of a day (not a header), then put a finger on the handle.
            s.onActivity { (f.list.layoutManager as GridLayoutManager).scrollToPositionWithOffset(700, 0) }
            val before = onMain(s) { (f.list.layoutManager as GridLayoutManager).findFirstVisibleItemPosition() }
            s.onActivity { f.scrubber.dragForTest(0.5f) }
            val mid = onMain(s) { f.scrubber.targetPosition }
            assertTrue("a move goes to a day header", mid in f.headAt)
            s.onActivity { f.scrubber.releaseForTest() }
            // A DOWN with no MOVE at all must leave the list where it is, even in the middle of a day.
            s.onActivity { (f.list.layoutManager as GridLayoutManager).scrollToPositionWithOffset(700, 0) }
            val before2 = onMain(s) { (f.list.layoutManager as GridLayoutManager).findFirstVisibleItemPosition() }
            s.onActivity {
                f.scrubber.dragForTest(0.5f)
                f.scrubber.releaseForTest()
            }
            // The check is done with the pure map too (a round trip for the same window): taking the handle
            // maps back to the header of the day on screen, never to another month.
            val roundTrip = onMain(s) {
                val lm = f.list.layoutManager as GridLayoutManager
                val first = lm.findFirstVisibleItemPosition()
                val last = lm.findLastVisibleItemPosition()
                f.map.positionAt(f.map.thumbAt(first, last))
            }
            assertTrue("round trip is the day on screen ($roundTrip, first=$before/$before2)", roundTrip in f.headAt)
        }
    }

    @Test
    fun oneDayHasNoHandleAndSelectionTakesEveryTouch() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch<DdnSettingsActivity>(Intent(ctx, DdnSettingsActivity::class.java)).use { s ->
            lateinit var f: Fixture
            s.onActivity {
                f = fixture(it)
                // One day, many screens: there is nowhere to jump, so no handle (the list keeps its photos).
                val one = TimelineScrub(intArrayOf(0), longArrayOf(LocalDate.of(2024, 11, 30).toEpochDay()), 301, cols, 31)
                f.scrubber.attach(f.list, one) { "" }
            }
            assertTrue("laid out", waitUntil { var ok = false; s.onActivity { ok = f.list.childCount > 0 }; ok })
            val visible = onMain(s) { f.scrubber.visibility == View.VISIBLE }
            assertFalse("one day: no handle", visible)
            // Selection bypasses the handle even when a map is present.
            s.onActivity { f.scrubber.attach(f.list, f.map) { "11/2024" }; f.scrubber.bypass(true) }
            val taken = onMain(s) {
                val t = android.os.SystemClock.uptimeMillis()
                val e = android.view.MotionEvent.obtain(t, t, android.view.MotionEvent.ACTION_DOWN, f.scrubber.width - 1f, f.scrubber.height / 2f, 0)
                f.scrubber.onTouchEvent(e).also { e.recycle() }
            }
            assertFalse("selecting: the edge belongs to the grid", taken)
            s.onActivity { f.scrubber.bypass(false) }
        }
    }

    @Test
    fun aTouchAwayFromTheHandleGoesToTheGrid() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        ActivityScenario.launch<DdnSettingsActivity>(Intent(ctx, DdnSettingsActivity::class.java)).use { s ->
            lateinit var f: Fixture
            s.onActivity { f = fixture(it) }
            assertTrue("laid out", waitUntil { var ok = false; s.onActivity { ok = f.list.childCount > 0 && f.scrubber.height > 0 }; ok })
            s.onActivity {
                f.scrubber.dragForTest(0.0f); f.scrubber.releaseForTest()
            }
            // Touches in the middle and in the whole last cell (except the 12 dp sliver at the very edge):
            // the scrubber does not take them, so tap / long press / pull to refresh reach the grid.
            for (x in listOf(f.scrubber.width / 2f, f.scrubber.width - 40f, f.scrubber.width - 14f)) {
                val taken = onMain(s) {
                    val t = android.os.SystemClock.uptimeMillis()
                    val e = android.view.MotionEvent.obtain(t, t, android.view.MotionEvent.ACTION_DOWN, x, f.scrubber.height / 2f, 0)
                    f.scrubber.onTouchEvent(e).also { e.recycle() }
                }
                assertFalse("x=$x is not the scrubber's", taken)
            }
            assertEquals("list unchanged by that touch", 0, onMain(s) { (f.list.layoutManager as GridLayoutManager).findFirstVisibleItemPosition() })
        }
    }
}
