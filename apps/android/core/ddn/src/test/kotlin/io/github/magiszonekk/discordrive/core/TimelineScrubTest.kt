package io.github.magiszonekk.discordrive.core

import io.github.magiszonekk.discordrive.core.TimelineScrub.Month
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.LocalDate

class TimelineScrubTest {
    private fun day(y: Int, m: Int, d: Int) = LocalDate.of(y, m, d).toEpochDay()

    /** A newest-first list the way the grid builds it: a header, then the day's photos. */
    private class Built(val map: TimelineScrub, val days: List<Long>, val at: List<Int>)

    private fun build(counts: List<Pair<Long, Int>>, columns: Int = 4, undated: Int = 0, viewportRows: Int = 1): Built {
        val at = ArrayList<Int>(); val days = ArrayList<Long>(); var n = 0
        for ((d, c) in counts) { at += n; days += d; n += 1 + c }
        if (undated > 0) { at += n; days += TimelineScrub.NO_DATE; n += 1 + undated }
        return Built(TimelineScrub(at.toIntArray(), days.toLongArray(), n, columns, viewportRows), days, at)
    }

    @Test fun dragToTheTopIsTheFirstDayAndToTheBottomTheLastOne() {
        val b = build(listOf(day(2024, 11, 5) to 8, day(2024, 10, 20) to 3, day(2023, 1, 2) to 40))
        assertEquals(0, b.map.positionAt(0f))
        assertEquals(b.at.last(), b.map.positionAt(1f))
        // Out of range fractions do not throw.
        assertEquals(0, b.map.positionAt(-3f))
        assertEquals(b.at.last(), b.map.positionAt(7f))
    }

    @Test fun twentyPercentLandsOnTheFirstDayOfThatPartOfTheTimeline() {
        // 20 days of 12 photos, 4 columns: a header is a line (4 cells), a photo one cell.
        val counts = (0 until 20).map { day(2024, 11, 20) - it to 12 }
        // A one-row screen: the bar is 320 - 4 cells (the first screen stays on top).
        val b = build(counts)
        val to = b.map.positionAt(0.203f)
                assertEquals(b.at[4], to)
        assertEquals(day(2024, 11, 16), b.map.dayAt(to))
        // Just before the boundary it is still the 4th day.
        assertEquals(b.at[3], b.map.positionAt(0.1999f))
    }

    @Test fun aShortDayIsShortOnTheBarToo() {
        // One photo a day for a week, then a day of 400 photos: the week takes a small part of the bar.
        val b = build((0 until 7).map { day(2024, 11, 30) - it to 1 } + listOf(day(2024, 11, 1) to 400))
        assertTrue(b.map.positionAt(0.05f) < b.at[7], "the first 5 % are still in the week")
        assertEquals(b.at[7], b.map.positionAt(0.99f), "the big day is the last header")
        assertEquals(b.at[7], b.map.positionAt(0.5f))
    }

    @Test fun thumbFollowsTheScrollAndSitsAtTheBottomOnTheLastScreen() {
        val b = build((0 until 10).map { day(2024, 11, 20) - it to 12 }, viewportRows = 31)
        val m = b.map
        assertEquals(0f, m.thumbAt(0, 30))
        // The last screen (the last row visible): the bottom, though the first visible row is far from the last.
        assertEquals(1f, m.thumbAt(m.rowCount - 31, m.rowCount - 1))
        val mid = m.thumbAt(b.at[5], b.at[5] + 30)
        assertTrue(mid > 0.3f && mid < 0.7f, "middle: $mid")
        // Everything fits on a screen: nothing to scrub, the thumb stays on top.
        assertEquals(0f, m.thumbAt(0, m.rowCount - 1))
    }

    @Test fun monthsAreTheFirstHeaderOfEachMonthNewestFirst() {
        val b = build(listOf(
            day(2024, 11, 5) to 2, day(2024, 11, 2) to 2,
            day(2024, 10, 31) to 2, day(2024, 10, 1) to 2,
            day(2023, 12, 31) to 2,
        ), undated = 3)
        val months = b.map.months()
        assertEquals(listOf(Month(2024, 11), Month(2024, 10), Month(2023, 12)), months.map { it.month })
        assertEquals(listOf(b.at[0], b.at[2], b.at[4]), months.map { it.position })
        // A row inside a day: its month; a row of the group without a date: none.
        assertEquals(Month(2024, 10), b.map.monthAt(b.at[3] + 1))
        assertNull(b.map.monthAt(b.at.last() + 1))
        assertNull(b.map.dayAt(b.at.last()))
    }

    @Test fun takingTheHandleDoesNotJumpADayForAnyWindow() {
        // The bug: thumbAt divided by total-shown while positionAt multiplied by total: 15-day jumps.
        for (viewport in listOf(1, 7, 31, 60)) {
            for (days in listOf(10, 100, 400)) {
                val b = build((0 until days).map { day(2024, 11, 30) - it to 1 }, columns = 4, viewportRows = viewport)
                // The first visible row can be at most this far down; beyond it the last screen clamps to 1.
                for (first in 0..(b.map.rowCount - viewport).coerceAtLeast(0) step 7) {
                    val last = minOf(b.map.rowCount - 1, first + viewport - 1)
                    val got = b.map.positionAt(b.map.thumbAt(first, last))
                    val head = b.at.last { it <= first }.toInt()
                     assertEquals(head, got, "viewport=$viewport days=$days first=$first")
                }
            }
        }
    }

    @Test fun noHeadersEmptyAndTheTimeZoneFreeDays() {
        val fits = build(listOf(day(2024, 11, 5) to 2, day(2024, 10, 31) to 2, day(2024, 10, 1) to 2), viewportRows = 31)
        assertEquals(0, fits.map.positionAt(0f))
        assertEquals(fits.at.last(), fits.map.positionAt(1f))
        val empty = TimelineScrub(IntArray(0), LongArray(0), 0, 4)
        assertEquals(0, empty.positionAt(0.5f))
        assertEquals(0f, empty.thumbAt(0, 0))
        assertTrue(empty.months().isEmpty())
        // Rows without headers (a list that is not by days): a straight proportion.
        val flat = TimelineScrub(IntArray(0), LongArray(0), 101, 4)
        assertEquals(50, flat.positionAt(0.5f))
        // One photo: one header.
        val one = build(listOf(day(2020, 2, 29) to 1))
        assertEquals(0, one.map.positionAt(1f))
        assertEquals(Month(2020, 2), one.map.monthAt(1))
    }

    @Test fun fiftyThousandPhotosAnswerQuicklyAndEveryFractionIsAHeaderInOrder() {
        // 50 000 photos over ~2 000 days (25 a day).
        val b = build((0 until 2000).map { day(2024, 11, 30) - it to 25 }, columns = 4)
        assertEquals(2000 * 26, b.map.rowCount)
        val t0 = System.nanoTime()
        var prev = -1
        for (i in 0..10_000) {
            val p = b.map.positionAt(i / 10_000f)
            assertTrue(p >= prev, "monotonic: $prev then $p at $i")
            assertTrue(p in b.at, "a header")
            prev = p
        }
        val ms = (System.nanoTime() - t0) / 1_000_000
        println("10 001 lookups over 50 000 photos: $ms ms")
        assertTrue(ms < 500, "lookups took $ms ms")
        assertEquals(b.at.last(), prev)
        // 2 000 days back from 2024-11-30: 66 calendar months, each once.
        assertEquals(b.days.map { TimelineScrub.monthOf(it) }.distinct().size, b.map.months().size)
    }

    @Test fun leadRowsAboveTheFirstDayAreNotOnTheBar() {
        // A card row at position 0 (the Gallery's memories), then the same list as without it, shifted by one.
        val days = (0 until 10).map { day(2024, 11, 20) - it to 12 }
        val plain = build(days, viewportRows = 31)
        val at = plain.at.map { it + 1 }
        val led = TimelineScrub(at.toIntArray(), plain.days.toLongArray(), plain.map.rowCount + 1, 4, 31, lead = 1)
        // The bar measures the timeline only: same total, same thumb for the same part of it.
        assertEquals(plain.map.total, led.total)
        assertEquals(0f, led.thumbAt(0, 30))
        assertEquals(1f, led.thumbAt(led.rowCount - 31, led.rowCount - 1))
        assertEquals(plain.map.thumbAt(plain.at[5], plain.at[5] + 30), led.thumbAt(at[5], at[5] + 30))
        // The top of the bar is the top of the list (the cards), the next days are the same ones shifted by the lead.
        assertEquals(0, led.positionAt(0f))
        for (f in listOf(0.2f, 0.5f, 0.99f, 1f)) {
            val want = plain.map.positionAt(f)
            assertEquals(if (want == 0) 0 else want + 1, led.positionAt(f), "at $f")
        }
        // The card row counts as the first day's part of the list (its bubble says the newest month).
        assertEquals(plain.map.dayAt(0), led.dayAt(0))
        assertEquals(plain.map.dayAt(plain.at[3] + 2), led.dayAt(at[3] + 2))
        assertEquals(plain.map.months().map { it.month }, led.months().map { it.month })
        assertEquals(plain.map.months().drop(1).map { it.position + 1 }, led.months().drop(1).map { it.position })
    }
}
