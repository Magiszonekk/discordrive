package io.github.magiszonekk.discordrive.core

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * The Gallery's memories, worked out on the device from the dates the photos are shown under (no network, nothing
 * stored or synced: the same photos and the same day give the same memories on every device). Pure logic (no
 * Android), so it is tested on the JVM; the screen turns the result into a row of cards above the timeline.
 *
 * Two kinds:
 *  - "On this day": the photos made on today's calendar day in earlier years, one memory per year;
 *  - groups: photos made close together in time (a trip, an event): a pause longer than [Params.gapMs] starts a new group.
 */
object Memories {
    /** A photo: its id and the moment it is shown under (ms); `at` <= 0 = no date, such a photo is in no memory. */
    class Photo(val id: String, val at: Long)

    enum class Kind { ON_THIS_DAY, GROUP }

    /**
     * One memory. [ids] are in the order the photos were made (oldest first). [from]..[to]: the days it spans (one day
     * for "on this day"). [yearsAgo]: whole years back for "on this day", 0 for a group.
     */
    data class Memory(val kind: Kind, val ids: List<String>, val from: LocalDate, val to: LocalDate, val yearsAgo: Int) {
        /** Stable between redraws of the same photos (the screen can keep its scroll position). */
        val key: String get() = "${kind.name}:${from}:${ids.first()}"
    }

    /**
     * Whether the cards on the screen already are [cards]. A photo archived or moved out of a card leaves the
     * card's [Memory.key] as it was (its first photo is unchanged), so the key alone would keep the old card —
     * with its old count — on the screen until the tab is switched.
     */
    fun sameCards(cards: List<Memory>, shown: List<Memory>): Boolean =
        cards.size == shown.size && cards.zip(shown).all { (a, b) -> a.key == b.key && a.ids == b.ids }

    /**
     * How groups are cut. A pause longer than [gapMs] ends a group; a group longer than [maxDays] is not an event
     * (everyday photos, one after another, would chain for months), so it is cut again at shorter pauses, down to
     * [minGapMs], and what is still too long is dropped. A group needs [minPhotos]; [limit] newest are kept.
     */
    data class Params(
        val gapMs: Long = DAY_MS,
        val minGapMs: Long = 6 * HOUR_MS,
        val maxDays: Int = 21,
        val minPhotos: Int = 12,
        val limit: Int = 12,
    )

    private const val HOUR_MS = 3_600_000L
    private const val DAY_MS = 24 * HOUR_MS

    /**
     * The photos made on [today]'s day (month and day) in earlier years, the nearest year first. A photo of
     * 29 February is shown on 28 February in a year without one. Today's own photos and any from the future are not
     * memories.
     */
    fun onThisDay(photos: List<Photo>, today: LocalDate, zone: ZoneId): List<Memory> {
        val byYear = java.util.TreeMap<Int, MutableList<Photo>>()
        val leapless = !today.isLeapYear && today.monthValue == 2 && today.dayOfMonth == 28
        val m = today.monthValue; val d = today.dayOfMonth
        for (p in photos) {
            if (p.at <= 0) continue
            val day = Instant.ofEpochMilli(p.at).atZone(zone).toLocalDate()
            val same = (day.monthValue == m && day.dayOfMonth == d) || (leapless && day.monthValue == 2 && day.dayOfMonth == 29)
            if (!same || day.year >= today.year) continue
            byYear.getOrPut(day.year) { ArrayList() } += p
        }
        // Nearest year first (the biggest year number).
        return byYear.descendingMap().map { (year, list) ->
            list.sortWith(compareBy<Photo> { it.at }.thenBy { it.id })
            val first = Instant.ofEpochMilli(list.first().at).atZone(zone).toLocalDate()
            Memory(Kind.ON_THIS_DAY, list.map { it.id }, first, first, today.year - year)
        }
    }

    /**
     * The groups of photos made close together, the newest group first. Photos made after [notAfter] are left out:
     * what is still being shot is not a memory yet.
     */
    fun groups(photos: List<Photo>, zone: ZoneId, params: Params = Params(), notAfter: Long = Long.MAX_VALUE): List<Memory> {
        val sorted = photos.filter { it.at in 1..notAfter }.sortedWith(compareBy<Photo> { it.at }.thenBy { it.id })
        val out = ArrayList<IntRange>()
        cut(sorted, 0, sorted.size, params.gapMs, params, zone, out)
        // Newest first; the limit keeps the newest.
        return out.sortedByDescending { sorted[it.last].at }.take(params.limit).map { r ->
            val ids = ArrayList<String>(r.last - r.first + 1)
            for (i in r) ids += sorted[i].id
            Memory(Kind.GROUP, ids, sorted[r.first].at.day(zone), sorted[r.last].at.day(zone), 0)
        }
    }

    private fun Long.day(zone: ZoneId): LocalDate = Instant.ofEpochMilli(this).atZone(zone).toLocalDate()

    /** Cuts sorted[lo, hi) at pauses longer than `gap`; keeps the pieces that qualify, cuts the too long ones again. */
    private fun cut(sorted: List<Photo>, lo: Int, hi: Int, gap: Long, p: Params, zone: ZoneId, out: MutableList<IntRange>) {
        if (hi - lo < p.minPhotos) return
        var start = lo
        for (i in lo until hi) {
            val end = i == hi - 1 || sorted[i + 1].at - sorted[i].at > gap
            if (!end) continue
            val count = i - start + 1
            if (count >= p.minPhotos) {
                val days = java.time.temporal.ChronoUnit.DAYS.between(sorted[start].at.day(zone), sorted[i].at.day(zone)) + 1
                if (days <= p.maxDays) out += start..i
                else if (gap / 2 >= p.minGapMs) cut(sorted, start, i + 1, gap / 2, p, zone, out)
            }
            start = i + 1
        }
    }

    /** "12 sierpnia 2023", "12–15 sierpnia 2023", "28 lipca – 2 sierpnia 2023", "30 grudnia 2023 – 2 stycznia 2024". */
    fun rangeLabel(from: LocalDate, to: LocalDate, locale: Locale): String {
        fun f(pattern: String, d: LocalDate) = DateTimeFormatter.ofPattern(pattern, locale).format(d)
        return when {
            from == to -> f("d MMMM yyyy", from)
            from.year == to.year && from.month == to.month -> "${from.dayOfMonth}–${f("d MMMM yyyy", to)}"
            from.year == to.year -> "${f("d MMMM", from)} – ${f("d MMMM yyyy", to)}"
            else -> "${f("d MMMM yyyy", from)} – ${f("d MMMM yyyy", to)}"
        }
    }
}
