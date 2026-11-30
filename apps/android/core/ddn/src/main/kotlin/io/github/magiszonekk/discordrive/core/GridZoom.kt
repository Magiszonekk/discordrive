package io.github.magiszonekk.discordrive.core

/**
 * How dense the Gallery's grid is (the pinch gesture): a few steps from big cells to small ones, the last one
 * grouping the days by month. Pure logic (no Android), so it is tested on the JVM; the screen keeps only the
 * index of the step (per device) and asks here what it means.
 */
object GridZoom {
    /** One step: cells per line and whether the headers are days (false) or months (true). */
    data class Level(val columns: Int, val byMonth: Boolean)

    /** From the biggest cells to the smallest; the last step is the months. */
    val levels: List<Level> = listOf(Level(2, false), Level(3, false), Level(4, false), Level(5, false), Level(6, false), Level(6, true))

    /** The step the screen starts at when nothing is stored: the width-based column count of the plain grid. */
    fun auto(widthDp: Int): Int = levelNear(maxOf(3, widthDp / 120))

    /** The step with the day grouping whose column count is the nearest to [columns]. */
    private fun levelNear(columns: Int): Int =
        levels.indices.filter { !levels[it].byMonth }.minByOrNull { Math.abs(levels[it].columns - columns) } ?: 1

    /** The stored step (-1 or out of range: nothing stored, the width decides). */
    fun resolve(stored: Int, widthDp: Int): Int = if (stored in levels.indices) stored else auto(widthDp)

    /** One step of a pinch: [out] = fingers together (smaller cells, more of them), else bigger cells. Stays in range. */
    fun step(level: Int, out: Boolean): Int = (level + if (out) 1 else -1).coerceIn(0, levels.lastIndex)

    /**
     * The sum of the pinch's scale factors (the product of the ratios between the fingers' distances since the
     * last step) to a step: -1 = zoom in (≥ [IN]), +1 = zoom out (≤ [OUT]), 0 = not yet.
     */
    fun direction(accumulated: Float): Int = when {
        accumulated >= IN -> -1
        accumulated <= OUT -> 1
        else -> 0
    }

    /**
     * Where the list should scroll after the grid was rebuilt at another step, so that what the user looked at
     * stays on screen: [rowIds] is the new list (an item's id, null for a header), [anchor] the id of the first
     * item that was on screen. The header just above the item is taken too (the item is then at the top of its
     * group, as it was). -1: the item is gone (a filter, a refresh) - keep the position as it is.
     */
    fun anchorRow(anchor: String?, rowIds: List<String?>): Int {
        if (anchor == null) return -1
        val at = rowIds.indexOf(anchor)
        if (at < 0) return -1
        return if (at > 0 && rowIds[at - 1] == null) at - 1 else at
    }

    /**
     * The columns of a step on a screen: the step's own count, unless the grid is so low (a phone on its side)
     * that its cells would be taller than the grid divided by [MIN_ROWS]. Then the biggest step gets the count
     * that fits that many rows and each smaller step adds its own difference, so the steps stay different and in
     * order. [gridWidth] and [gridHeight] in the same unit (px); a grid not measured yet (0) keeps the step's count.
     */
    fun columns(level: Level, gridWidth: Int, gridHeight: Int): Int {
        if (gridWidth <= 0 || gridHeight <= 0) return level.columns
        val fit = Math.ceil((gridWidth * MIN_ROWS / gridHeight).toDouble()).toInt()
        val first = levels.first().columns
        return if (fit > first) fit + (level.columns - first) else level.columns
    }

    /** A grid shows at least this many rows of cells (the last one may be cut by the edge). */
    const val MIN_ROWS = 2f

    /** The fingers must have moved this much apart / together before the grid changes by a step. */
    const val IN = 1.25f
    const val OUT = 0.8f
}
