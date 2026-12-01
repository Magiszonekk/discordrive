package io.github.magiszonekk.discordrive.core

import io.github.magiszonekk.discordrive.core.Memories.Kind
import io.github.magiszonekk.discordrive.core.Memories.Photo
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale

class MemoriesTest {
    private val warsaw = ZoneId.of("Europe/Warsaw")
    private val tokyo = ZoneId.of("Asia/Tokyo")
    private val la = ZoneId.of("America/Los_Angeles")

    private fun at(y: Int, m: Int, d: Int, h: Int = 12, min: Int = 0, zone: ZoneId = warsaw) =
        LocalDateTime.of(y, m, d, h, min).atZone(zone).toInstant().toEpochMilli()

    private fun p(id: String, ms: Long) = Photo(id, ms)

    // ── on this day ──

    @Test fun samePartOfTheYearInEarlierYearsOneMemoryPerYearNearestFirst() {
        val photos = listOf(p("a", at(2023, 8, 15)), p("b", at(2021, 8, 15, 9)), p("c", at(2023, 8, 15, 18)), p("x", at(2023, 8, 16)))
        val m = Memories.onThisDay(photos, LocalDate.of(2026, 8, 15), warsaw)
        assertEquals(listOf(3, 5), m.map { it.yearsAgo })
        assertEquals(listOf("a", "c"), m[0].ids, "oldest first inside a year")
        assertEquals(listOf("b"), m[1].ids)
        assertTrue(m.all { it.kind == Kind.ON_THIS_DAY })
        assertEquals(LocalDate.of(2023, 8, 15), m[0].from)
    }

    @Test fun todaysOwnPhotosAndTheFutureAreNotMemories() {
        val photos = listOf(p("now", at(2026, 8, 15)), p("later", at(2027, 8, 15)))
        assertEquals(emptyList<Memories.Memory>(), Memories.onThisDay(photos, LocalDate.of(2026, 8, 15), warsaw))
    }

    @Test fun noDateIsNoMemory() {
        assertEquals(emptyList<Memories.Memory>(), Memories.onThisDay(listOf(p("a", 0), p("b", -5)), LocalDate.of(2026, 8, 15), warsaw))
    }

    @Test fun theDayIsTheOneOnTheClockOfThePhonesZone() {
        
        val ms = at(2023, 8, 15, 23, 30, warsaw)
        assertEquals(1, Memories.onThisDay(listOf(p("a", ms)), LocalDate.of(2026, 8, 15), warsaw).size)
        assertEquals(0, Memories.onThisDay(listOf(p("a", ms)), LocalDate.of(2026, 8, 15), tokyo).size)
        assertEquals(1, Memories.onThisDay(listOf(p("a", ms)), LocalDate.of(2026, 8, 16), tokyo).size)
        assertEquals(1, Memories.onThisDay(listOf(p("a", ms)), LocalDate.of(2026, 8, 15), la).size)
    }

    @Test fun leapDayIsShownOn28thInAYearWithoutIt() {
        val leap = listOf(p("l", at(2020, 2, 29)))
        assertEquals(listOf("l"), Memories.onThisDay(leap, LocalDate.of(2026, 2, 28), warsaw).single().ids)
        assertEquals(emptyList<Memories.Memory>(), Memories.onThisDay(leap, LocalDate.of(2026, 3, 1), warsaw))
        // In a leap year 29 February is its own day, and the 28th does not take it.
        assertEquals(emptyList<Memories.Memory>(), Memories.onThisDay(leap, LocalDate.of(2028, 2, 28), warsaw))
        assertEquals(8, Memories.onThisDay(leap, LocalDate.of(2028, 2, 29), warsaw).single().yearsAgo)
    }

    @Test fun anEmptyLibraryAndASinglePhotoAreFine() {
        assertEquals(emptyList<Memories.Memory>(), Memories.onThisDay(emptyList(), LocalDate.of(2026, 8, 15), warsaw))
        assertEquals(1, Memories.onThisDay(listOf(p("one", at(2025, 8, 15))), LocalDate.of(2026, 8, 15), warsaw).single().ids.size)
    }

    // ── groups ──

    private fun burst(prefix: String, start: Long, n: Int, stepMs: Long) = (0 until n).map { p("$prefix$it", start + it * stepMs) }

    private val hour = 3_600_000L

    @Test fun aPauseOverADayStartsANewGroupAndTheNewestComesFirst() {
        // A trip of 3 days (every hour for 3 days) and an evening a week later.
        val trip = burst("t", at(2024, 7, 10, 8), 40, hour)
        val evening = burst("e", at(2024, 7, 20, 18), 15, 10 * 60_000L)
        val g = Memories.groups(trip + evening, warsaw)
        assertEquals(2, g.size)
        assertEquals("e0", g[0].ids.first(), "newest first")
        assertEquals(15, g[0].ids.size)
        assertEquals(40, g[1].ids.size)
        assertEquals(LocalDate.of(2024, 7, 10), g[1].from)
        assertEquals(LocalDate.of(2024, 7, 11), g[1].to)
        assertTrue(g.all { it.kind == Kind.GROUP && it.yearsAgo == 0 })
    }

    @Test fun aPauseExactlyTheGapDoesNotSplitButOneMillisecondMoreDoes() {
        val a = burst("a", at(2024, 7, 10, 8), 12, 60_000L)
        val lastA = a.last().at
        val b = burst("b", lastA + 24 * hour, 12, 60_000L)
        assertEquals(1, Memories.groups(a + b, warsaw).size)
        val b2 = burst("b", lastA + 24 * hour + 1, 12, 60_000L)
        assertEquals(2, Memories.groups(a + b2, warsaw).size)
    }

    @Test fun smallGroupsAreNoMemoryAndTheOrderOfTheInputDoesNotMatter() {
        val few = burst("f", at(2024, 7, 10), 11, 60_000L)
        assertEquals(emptyList<Memories.Memory>(), Memories.groups(few, warsaw))
        val ok = burst("o", at(2024, 7, 10), 12, 60_000L)
        val shuffled = ok.reversed()
        assertEquals(Memories.groups(ok, warsaw).map { it.ids }, Memories.groups(shuffled, warsaw).map { it.ids })
        assertEquals(emptyList<Memories.Memory>(), Memories.groups(emptyList(), warsaw))
        assertEquals(emptyList<Memories.Memory>(), Memories.groups(listOf(p("one", at(2024, 1, 1))), warsaw))
    }

    @Test fun photosWithoutADateAreInNoGroup() {
        val dated = burst("d", at(2024, 7, 10), 12, 60_000L)
        val g = Memories.groups(dated + burst("n", 0, 50, 0), warsaw)
        assertEquals(1, g.size)
        assertTrue(g.single().ids.none { it.startsWith("n") })
    }

    @Test fun everydayPhotosChainingForMonthsAreCutAtShorterPausesNotOneGiantGroup() {
        // Every day, a burst of 15 photos in the evening, for 60 days: chained by 24 h gaps (the pause is < 24 h
        // every night), but the cut at 12 h / 6 h splits it into the days: each evening is its own memory.
        val photos = (0 until 60).flatMap { d -> burst("d$d-", at(2024, 3, 1, 18) + d * 24 * hour, 15, 5 * 60_000L) }
        val g = Memories.groups(photos, warsaw, Memories.Params(limit = 100))
        assertEquals(60, g.size)
        assertTrue(g.all { it.ids.size == 15 })
    }

    @Test fun aGroupOfPhotosEvery20HoursForAMonthIsNotAnEventAtAll() {
        // 20 h apart: never split by the 24 h cut, and the 12 h and 6 h cuts leave single photos (< 12): nothing.
        val photos = (0 until 36).map { p("p$it", at(2024, 3, 1, 8) + it * 20 * hour) }
        assertEquals(emptyList<Memories.Memory>(), Memories.groups(photos, warsaw))
    }

    @Test fun theLimitKeepsTheNewest() {
        val photos = (0 until 20).flatMap { d -> burst("g$d-", at(2024, 1, 1) + d * 5 * 24 * hour, 12, 60_000L) }
        val g = Memories.groups(photos, warsaw, Memories.Params(limit = 5))
        assertEquals(5, g.size)
        assertEquals("g19-0", g[0].ids.first())
        assertEquals("g15-0", g[4].ids.first())
    }

    @Test fun whatIsStillBeingShotIsNotYetAMemory() {
        val photos = burst("a", at(2024, 7, 10, 8), 12, 60_000L) + burst("b", at(2024, 7, 12, 8), 12, 60_000L)
        val g = Memories.groups(photos, warsaw, notAfter = at(2024, 7, 11))
        assertEquals(1, g.size)
        assertTrue(g.single().ids.first().startsWith("a"))
    }

    @Test fun aGroupAcrossMidnightIsOneGroupAndCountsTheDaysOfTheClock() {
        val g = Memories.groups(burst("n", at(2024, 7, 10, 23, 0), 13, 10 * 60_000L), warsaw)
        assertEquals(LocalDate.of(2024, 7, 10), g.single().from)
        assertEquals(LocalDate.of(2024, 7, 11), g.single().to)
    }

    @Test fun theSamePhotosInAnotherZoneKeepTheGroupsAndMoveTheDays() {
        val photos = burst("z", at(2024, 7, 10, 23, 0), 13, 10 * 60_000L)
        val w = Memories.groups(photos, warsaw).single()
        val t = Memories.groups(photos, tokyo).single()
        assertEquals(w.ids, t.ids)
        assertEquals(LocalDate.of(2024, 7, 11), t.from)
    }

    @Test fun theKeyIsStableAndDiffersByKindAndStart() {
        val photos = burst("k", at(2024, 7, 10), 12, 60_000L)
        assertEquals(Memories.groups(photos, warsaw).single().key, Memories.groups(photos.reversed(), warsaw).single().key)
        val d = Memories.onThisDay(listOf(p("k0", at(2023, 7, 10))), LocalDate.of(2024, 7, 10), warsaw).single()
        assertTrue(d.key != Memories.groups(photos, warsaw).single().key)
    }

    // ── labels ──

    @Test fun rangeLabels() {
        val pl = Locale("pl", "PL")
        assertEquals("15 sierpnia 2023", Memories.rangeLabel(LocalDate.of(2023, 8, 15), LocalDate.of(2023, 8, 15), pl))
        assertEquals("12–15 sierpnia 2023", Memories.rangeLabel(LocalDate.of(2023, 8, 12), LocalDate.of(2023, 8, 15), pl))
        assertEquals("28 lipca – 2 sierpnia 2023", Memories.rangeLabel(LocalDate.of(2023, 7, 28), LocalDate.of(2023, 8, 2), pl))
        assertEquals("30 grudnia 2023 – 2 stycznia 2024", Memories.rangeLabel(LocalDate.of(2023, 12, 30), LocalDate.of(2024, 1, 2), pl))
    }

    // ── a big library ──

    @Test fun fiftyThousandPhotosAreWorkedOutQuickly() {
        val rnd = java.util.Random(7)
        // 50 000 photos over 8 years: mostly singles, some events.
        val start = at(2018, 1, 1)
        val end = at(2026, 1, 1)
        val photos = ArrayList<Photo>(50_000)
        var i = 0
        while (photos.size < 50_000) {
            val base = start + (rnd.nextDouble() * (end - start)).toLong()
            val n = if (rnd.nextInt(10) == 0) 20 + rnd.nextInt(80) else 1 + rnd.nextInt(3)
            for (k in 0 until n) { if (photos.size < 50_000) photos += p("p${i++}", base + k * 2 * 60_000L) }
        }
        // Warm up (the JIT), then measure.
        repeat(2) { Memories.onThisDay(photos, LocalDate.of(2026, 8, 15), warsaw); Memories.groups(photos, warsaw) }
        val t0 = System.nanoTime()
        val od = Memories.onThisDay(photos, LocalDate.of(2026, 8, 15), warsaw)
        val t1 = System.nanoTime()
        val gr = Memories.groups(photos, warsaw)
        val t2 = System.nanoTime()
        println("memories 50k: onThisDay ${(t1 - t0) / 1_000_000} ms (${od.size} memories), groups ${(t2 - t1) / 1_000_000} ms (${gr.size} groups)")
        assertTrue((t1 - t0) / 1_000_000 < 1500, "onThisDay too slow")
        assertTrue((t2 - t1) / 1_000_000 < 1500, "groups too slow")
        assertTrue(gr.size <= 12)
    }

    @Test
    fun sameCardsLooksAtThePhotosNotOnlyTheKey() {
        val day = LocalDate.of(2024, 6, 1)
        val one = Memories.Memory(Memories.Kind.ON_THIS_DAY, listOf("a"), day, day, 2)
        val two = Memories.Memory(Memories.Kind.ON_THIS_DAY, listOf("a", "b"), day, day, 2)
        assertTrue(Memories.sameCards(listOf(one, two), listOf(one, two)))
        // A photo archived out of the card: the key (the first photo) is unchanged, the card is not the same.
        assertFalse(Memories.sameCards(listOf(two), listOf(one)))
        assertFalse(Memories.sameCards(listOf(one), listOf(one, two)))
        assertFalse(Memories.sameCards(listOf(two), listOf(one, two).reversed()))
        assertTrue(Memories.sameCards(emptyList(), emptyList()))
    }
}
