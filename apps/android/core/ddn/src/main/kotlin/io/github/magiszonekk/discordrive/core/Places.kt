package io.github.magiszonekk.discordrive.core

import java.nio.ByteBuffer
import java.util.Locale
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * The name of the place a photo was taken in, from its GPS position, worked out on the phone from a list of
 * towns shipped with the app (no network, nothing sent anywhere: the position never leaves the phone). Pure
 * logic (no Android), so it is tested on the JVM.
 *
 * The list (assets/places/cities.bin, built by tools/build-places.py from GeoNames, CC BY 4.0) holds the towns
 * of 5000+ inhabitants, sorted by latitude: a lookup is a binary search and a scan of the ~28 km band around
 * the position.
 *
 * The town of a position is the nearest one, except that a large city (200 000+ inhabitants) close enough
 * wins over a small one beside it: Nowa Huta is Kraków, not a suburb. Farther than [MAX_KM] from every town
 * (a sea, a desert) the photo has no place.
 */
class Places(private val data: ByteArray) {
    private val buf = ByteBuffer.wrap(data)
    val size: Int
    private val blobAt: Int

    init {
        require(data.size >= HEADER && data[0] == 'D'.code.toByte() && data[1] == 'D'.code.toByte() && data[2] == 'N'.code.toByte() && data[3] == 'P'.code.toByte()) { "not a places file" }
        require(data[4].toInt() == 1) { "unsupported places file version ${data[4]}" }
        size = buf.getInt(5)
        val end = HEADER + size.toLong() * REC
        require(end + 4 <= data.size) { "places file is cut" }
        blobAt = (end + 4).toInt()
        require(buf.getInt(end.toInt()) == data.size - blobAt) { "places file is cut" }
    }

    /** A town. [index] is its place in the file (stable for one file). */
    class Town(val index: Int, val name: String, val polish: String?, val country: String, val population: Long, val km: Double) {
        /** The name shown: Polish when the list has one. */
        val display: String get() = polish ?: name
        /** The country in Polish ("Polska"). */
        val countryName: String get() = countryName(country)
        /** "Kraków, Polska". */
        val label: String get() = "$display, $countryName"
    }

    private fun latE5(i: Int) = buf.getInt(HEADER + i * REC)
    private fun lonE5(i: Int) = buf.getInt(HEADER + i * REC + 4)

    private fun text(offset: Int): String {
        var e = blobAt + offset
        while (data[e].toInt() != 0) e++
        return String(data, blobAt + offset, e - (blobAt + offset), Charsets.UTF_8)
    }

    /** The first record whose latitude is >= [lat] (1e-5 degrees). */
    private fun lowerBound(lat: Int): Int {
        var lo = 0; var hi = size
        while (lo < hi) { val mid = (lo + hi) ushr 1; if (latE5(mid) < lat) lo = mid + 1 else hi = mid }
        return lo
    }

    private fun townAt(i: Int, km: Double): Town {
        val o = HEADER + i * REC
        val cc = String(data, o + 8, 2, Charsets.US_ASCII)
        val pop = buf.getInt(o + 10).toLong() and 0xFFFFFFFFL
        val name = text(buf.getInt(o + 14))
        val pl = buf.getInt(o + 18)
        return Town(i, name, if (pl == -1) null else text(pl), cc, pop, km)
    }

    /** The town of a position (degrees), or null when no town is within [MAX_KM]. */
    fun near(lat: Double, lon: Double): Town? {
        if (lat.isNaN() || lon.isNaN() || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
        val la = Math.round(lat * 1e5).toInt()
        var i = lowerBound(la - BAND_E5)
        var nearest = -1; var nearestKm = Double.MAX_VALUE
        var big = -1; var bigKm = 0.0; var bigPop = 0L
        // Within MAX_KM the longitude differs by at most this (the date line wraps; near a pole every longitude is near).
        val cosLat = cos(lat * Math.PI / 180)
        val dLonE5 = if (cosLat < 0.05) Int.MAX_VALUE else (MAX_KM / (111.0 * cosLat) * 1e5).toInt() + 1
        val lo = Math.round(lon * 1e5).toInt()
        while (i < size && latE5(i) <= la + BAND_E5) {
            val dl = Math.abs(lonE5(i) - lo).let { if (it > 18_000_000) 36_000_000 - it else it }
            if (dl > dLonE5) { i++; continue }
            val km = km(lat, lon, latE5(i) / 1e5, lonE5(i) / 1e5)
            if (km <= MAX_KM) {
                if (km < nearestKm) { nearest = i; nearestKm = km }
                val pop = buf.getInt(HEADER + i * REC + 10).toLong() and 0xFFFFFFFFL
                if (pop >= BIG && km <= min(BIG_KM, 10 * sqrt(pop / 1e6)) && pop > bigPop) { big = i; bigKm = km; bigPop = pop }
            }
            i++
        }
        return when {
            big >= 0 -> townAt(big, bigKm)
            nearest >= 0 -> townAt(nearest, nearestKm)
            else -> null
        }
    }

    /** A photo with a position, as the places screen has it: its ID and the position in 1e-5 degrees. */
    class Point(val id: String, val latE5: Int, val lonE5: Int)

    /** A town and the photos taken in it. */
    class Group(val town: Town, val ids: List<String>)

    /** Photos by town, the town with the most photos first (then by name). Photos with no town are left out. */
    fun group(points: List<Point>): List<Group> {
        // Positions a few metres apart are the same town: one lookup for each 0.001 degree (~100 m).
        val memo = HashMap<Long, Town?>()
        val byTown = LinkedHashMap<Int, Pair<Town, ArrayList<String>>>()
        for (p in points) {
            val key = (p.latE5 / 100).toLong() * 4_000_000L + (p.lonE5 / 100)
            val t = memo.getOrPut(key) { near(p.latE5 / 1e5, p.lonE5 / 1e5) } ?: continue
            byTown.getOrPut(t.index) { t to ArrayList() }.second += p.id
        }
        return byTown.values.map { Group(it.first, it.second) }
            .sortedWith(compareByDescending<Group> { it.ids.size }.thenBy { Search.fold(it.town.display) })
    }

    /** Photos by country (the country with the most photos first). */
    class CountryGroup(val country: String, val ids: List<String>) { val name: String get() = countryName(country) }

    fun countries(groups: List<Group>): List<CountryGroup> =
        groups.groupBy { it.town.country }.map { (cc, gs) -> CountryGroup(cc, gs.flatMap { it.ids }) }
            .sortedWith(compareByDescending<CountryGroup> { it.ids.size }.thenBy { Search.fold(it.name) })

    /** What a search for a place matches: the town and the country, in Polish and as the list names them. */
    fun searchText(t: Town): String = listOfNotNull(t.polish, t.name, t.countryName, Locale("", t.country).getDisplayCountry(Locale.ENGLISH)).joinToString(" ")

    companion object {
        private const val HEADER = 9
        /** lat 4, lon 4, country 2, population 4, name 4, Polish name 4. */
        private const val REC = 22
        /** Farther than this from every town, a photo has no place. */
        const val MAX_KM = 25.0
        private const val BAND_E5 = 25_000
        private const val BIG = 200_000L
        private const val BIG_KM = 15.0

        fun km(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
            val r = Math.PI / 180
            val dLat = (lat2 - lat1) * r
            val dLon = (lon2 - lon1) * r
            val a = sin(dLat / 2).let { it * it } + cos(lat1 * r) * cos(lat2 * r) * sin(dLon / 2).let { it * it }
            return 12742.0 * asin(min(1.0, sqrt(a)))
        }

        /** "Polska" for "PL" (the app's texts are Polish); the code itself when the system does not know it. */
        fun countryName(cc: String): String = Locale("", cc).getDisplayCountry(Locale("pl")).ifEmpty { cc }
    }
}
