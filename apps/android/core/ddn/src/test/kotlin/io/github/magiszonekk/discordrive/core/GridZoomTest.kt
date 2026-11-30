package io.github.magiszonekk.discordrive.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class GridZoomTest {
    @Test fun theStepsGoFromBigCellsToTheMonths() {
        val cols = GridZoom.levels.map { it.columns }
        assertEquals(cols.sorted(), cols, "columns never shrink along the steps")
        assertEquals(2, GridZoom.levels.first().columns)
        assertTrue(GridZoom.levels.last().byMonth, "the last step groups by month")
        assertEquals(1, GridZoom.levels.count { it.byMonth }, "only the last one")
    }

    @Test fun withNothingStoredTheWidthDecidesAsBefore() {
        // 360 dp: 3 columns (the old rule max(3, width / 120)); 411 dp too; a 600 dp tablet: 5.
        assertEquals(3, GridZoom.levels[GridZoom.auto(360)].columns)
        assertEquals(3, GridZoom.levels[GridZoom.auto(411)].columns)
        assertEquals(5, GridZoom.levels[GridZoom.auto(600)].columns)
        // Very wide or very narrow: the nearest day step, never the months.
        assertEquals(6, GridZoom.levels[GridZoom.auto(1200)].columns)
        assertFalse(GridZoom.levels[GridZoom.auto(1200)].byMonth)
        assertEquals(3, GridZoom.levels[GridZoom.auto(200)].columns)
    }

    @Test fun aStoredStepWinsAndABrokenOneFallsBack() {
        assertEquals(0, GridZoom.resolve(0, 360))
        assertEquals(GridZoom.levels.lastIndex, GridZoom.resolve(GridZoom.levels.lastIndex, 360))
        assertEquals(GridZoom.auto(360), GridZoom.resolve(-1, 360))
        assertEquals(GridZoom.auto(360), GridZoom.resolve(99, 360))
    }

    @Test fun aPinchMovesOneStepAndStopsAtTheEnds() {
        assertEquals(2, GridZoom.step(1, out = true))
        assertEquals(0, GridZoom.step(1, out = false))
        assertEquals(0, GridZoom.step(0, out = false))
        assertEquals(GridZoom.levels.lastIndex, GridZoom.step(GridZoom.levels.lastIndex, out = true))
        // Reaching the months takes the steps one by one from the biggest cells.
        var l = 0; var n = 0
        while (!GridZoom.levels[l].byMonth) { l = GridZoom.step(l, out = true); n++ }
        assertEquals(GridZoom.levels.lastIndex, n)
    }

    @Test fun theFingersNeedToMoveALittleBeforeAStep() {
        assertEquals(0, GridZoom.direction(1f))
        assertEquals(0, GridZoom.direction(0.9f))
        assertEquals(0, GridZoom.direction(1.2f))
        assertEquals(1, GridZoom.direction(0.8f))
        assertEquals(1, GridZoom.direction(0.5f))
        assertEquals(-1, GridZoom.direction(1.25f))
        assertEquals(-1, GridZoom.direction(3f))
    }

    @Test fun theItemOnScreenStaysOnScreenAfterTheGridIsRebuilt() {
        // Days: [H a b H c d e]; months: [H a b c d e].
        val days = listOf(null, "a", "b", null, "c", "d", "e")
        val months = listOf(null, "a", "b", "c", "d", "e")
        assertEquals(3, GridZoom.anchorRow("c", days), "the first of its day: its header is the top")
        assertEquals(5, GridZoom.anchorRow("d", days))
        assertEquals(0, GridZoom.anchorRow("a", months))
        assertEquals(3, GridZoom.anchorRow("c", months), "no header above: the item itself")
        assertEquals(-1, GridZoom.anchorRow("zz", months), "gone: keep the position")
        assertEquals(-1, GridZoom.anchorRow(null, months))
        assertEquals(-1, GridZoom.anchorRow("a", emptyList()))
    }
}
