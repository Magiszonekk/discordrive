package io.github.magiszonekk.discordrive.core

import java.time.LocalDate

/**
 * The map behind the timeline's scrubber (the bar at the edge of the Gallery's grid): where on the bar a row
 * of the list is, and which row a finger at some height of the bar means. Pure logic (no Android), so it is
 * tested on the JVM; the list is a newest-first sequence of day headers and photos, built once per redraw.
 *
 * A day header takes a whole line of the grid, a photo one cell (1 / [columns] of a line): the bar's height is
 * measured in lines, so a day with three photos is as short on it as it is on the screen. Every query is
 * O(log days): the Gallery of 50 000 photos answers in microseconds while a finger drags.
 *
 * @param headAt positions of the day headers in the list, ascending (the list starts with one)
 * @param headDay the day of each header as an epoch day, [NO_DATE] for the "no date" group (last)
 * @param rowCount rows of the list (headers and photos)
 * @param columns cells per line of the grid
 * @param viewportRows rows of the grid that fit on one screen (the handle reaches the bottom on the last one)
 * @param lead rows in front of the first day header that are not part of the timeline (the Gallery's memories
 *   card): the bar does not count them, the top of the bar is the top of the list, and the first day is below them
 */
class TimelineScrub(headAt: IntArray, private val headDay: LongArray, val rowCount: Int, val columns: Int, private val viewportRows: Int = 1, private val lead: Int = 0) {
    /** The headers' places counted from the first day (the lead rows cut off): the timeline's own coordinates. */
    private val headAt: IntArray = IntArray(headAt.size) { headAt[it] - lead }
    /** Rows of the timeline itself (what the bar measures). */
    private val rows: Int = rowCount - lead

    init {
        require(headAt.size == headDay.size) { "one day per header" }
        require(columns >= 1) { "columns" }
        require(lead in 0..rowCount && (headAt.isEmpty() || headAt[0] >= lead)) { "lead" }
    }

    /** A calendar month: the scrubber's bubble says "lis 2024". */
    data class Month(val year: Int, val month: Int)

    /** The first header of a month (the month's newest day) and where it is in the list. */
    data class MonthStart(val month: Month, val position: Int)

    val headCount: Int get() = headAt.size

    /** The whole timeline in lines × [columns] (headers count as a full line; the lead rows are not in it). */
    val total: Long = weightBefore(rows)

    /** How far the first visible row can travel: the scrollable part of the bar (the rest is the screen). */
    private val room: Long = (total - weightBefore(viewportRows.coerceAtLeast(1).coerceAtMost(rows))).coerceAtLeast(0)

    /** Headers before [position]. */
    private fun headsBefore(position: Int): Int {
        var lo = 0; var hi = headAt.size
        while (lo < hi) { val mid = (lo + hi) ushr 1; if (headAt[mid] < position) lo = mid + 1 else hi = mid }
        return lo
    }

    /** Where the row at [position] (counted from the first day) starts, in cells of the grid from there. */
    fun weightBefore(position: Int): Long = position.toLong() + headsBefore(position).toLong() * (columns - 1)

    /** Index of the header of the day that holds [position] (-1: before the first header; the lead rows count as the first day). */
    private fun headIndexAt(listPosition: Int): Int {
        val position = (listPosition - lead).coerceAtLeast(0)
        var lo = 0; var hi = headAt.size
        while (lo < hi) { val mid = (lo + hi) ushr 1; if (headAt[mid] <= position) lo = mid + 1 else hi = mid }
        return lo - 1
    }

    /**
     * The thumb's place on the bar, 0 (top) … 1 (bottom), when the list shows rows [first]..[last]: the last
     * screen puts it at the bottom though the first visible row is not the last one. The inverse of [positionAt]
     * down to the header of the day: taking the handle without moving must not move the list by a day.
     */
    fun thumbAt(first: Int, last: Int): Float {
        if (rows <= 0 || room <= 0) return 0f
        val a = weightBefore((first - lead).coerceIn(0, rows))
        return (a.toFloat() / room).coerceIn(0f, 1f)
    }

    /**
     * The row to scroll to for a finger at [fraction] of the bar: the first row of the day that is there
     * (the list jumps from day to day, a day's header at the top). The scale is [room], the same one [thumbAt]
     * uses, so grabbing a still handle does not jump to another day or month.
     */
    fun positionAt(fraction: Float): Int {
        if (rowCount == 0) return 0
        if (room <= 0) return if (fraction > 0.5f) (headAt.lastOrNull()?.plus(lead)) ?: rowCount - 1 else 0
        if (headAt.isEmpty()) return ((fraction.coerceIn(0f, 1f) * room).toInt() + lead).coerceIn(0, rowCount - 1)
        val target = Math.round(fraction.coerceIn(0f, 1f) * room).toLong()
        // The last header that starts at or before the target (weights grow with the index).
        var lo = 0; var hi = headAt.size
        while (lo < hi) {
            val mid = (lo + hi) ushr 1
            if (headAt[mid].toLong() + mid.toLong() * (columns - 1) <= target) lo = mid + 1 else hi = mid
        }
        // The first day: the top of the list (the lead rows, if any, are above it).
        return if (lo <= 1) 0 else headAt[lo - 1] + lead
    }

    /** The day shown at [position] as an epoch day; null: the "no date" group (or no headers). */
    fun dayAt(position: Int): Long? {
        val h = headIndexAt(position)
        return if (h < 0 || headDay[h] == NO_DATE) null else headDay[h]
    }

    /** The month shown at [position]; null: the "no date" group. */
    fun monthAt(position: Int): Month? = dayAt(position)?.let { monthOf(it) }

    /** Every month of the list, newest first, with the position of its first header (the "no date" group left out). */
    fun months(): List<MonthStart> {
        val out = ArrayList<MonthStart>()
        var last: Month? = null
        for (i in headAt.indices) {
            if (headDay[i] == NO_DATE) continue
            val m = monthOf(headDay[i])
            if (m != last) { out += MonthStart(m, headAt[i] + lead); last = m }
        }
        return out
    }

    companion object {
        /** The "no date" group's key (as in the list's headers). */
        const val NO_DATE = Long.MIN_VALUE

        fun monthOf(epochDay: Long): Month = LocalDate.ofEpochDay(epochDay).let { Month(it.year, it.monthValue) }
    }
}
