package io.github.magiszonekk.discordrive.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets

/** The name of a photo's place from its GPS position: the list shipped with the app, and a tiny list for the edges. */
class PlacesTest {
    /** The real list (the file the app ships). */
    private val real: Places by lazy {
        val f = generateSequence(File("").absoluteFile) { it.parentFile }.map { File(it, "app/src/main/assets/places/cities.bin") }.first { it.exists() }
        Places(f.readBytes())
    }

    private fun town(lat: Double, lon: Double) = real.near(lat, lon)

    @Test
    fun bigCitiesAndTheirSurroundings() {
        assertEquals("Kraków, Polska", town(50.0617, 19.9373)?.label)
        // A district is its city: Nowa Huta is Kraków, Wilanów is Warszawa.
        assertEquals("Kraków", town(50.0720, 20.0370)?.display)
        assertEquals("Warszawa", town(52.2318, 21.0060)?.display)
        assertEquals("Warszawa", town(52.165, 21.09)?.display)
        assertEquals("Paryż, Francja", town(48.8584, 2.2945)?.label)
        assertEquals("Nowy Jork", town(40.758, -73.9855)?.display)
        assertEquals("Tokio, Japonia", town(35.659, 139.7006)?.label)
    }

    @Test
    fun smallTownsBesideABigCityKeepTheirName() {
        assertEquals("Wieliczka", town(49.9871, 20.0645)?.display)
        assertEquals("Pruszków", town(52.17, 20.8)?.display)
        assertEquals("Zakopane", town(49.2992, 19.9496)?.display)
        assertEquals("Sopot", town(54.4416, 18.5601)?.display)
        assertEquals("Gdynia", town(54.5189, 18.5305)?.display)
    }

    @Test
    fun nothingNearbyIsNoPlace() {
        assertNull(town(0.0, 0.0))
        assertNull(town(-80.0, 0.0))
        assertNull(town(89.9, 10.0))
        assertNull(town(54.9, 18.9))
        // A mountain 16 km from the nearest town is still that town's; the open sea is not.
        assertNotNull(town(49.1795, 20.088))
    }

    @Test
    fun positionsOutsideTheGlobeAreNoPlace() {
        assertNull(town(91.0, 0.0))
        assertNull(town(0.0, 181.0))
        assertNull(town(Double.NaN, 0.0))
    }

    @Test
    fun theEdgesOfTheGlobe() {
        // Near the date line the longitude wraps: Suva is found from both sides of its own longitude, and a point
        // across the line (far from it) is no place.
        assertEquals("Suwa, Fidżi", town(-18.14, 178.44)?.label)
        assertNull(town(-18.14, -179.99))
        // Two towns either side of the line are each other's neighbours: the distance wraps.
        assertEquals(22.2, Places.km(0.0, 179.9, 0.0, -179.9), 0.5)
        // The poles: no town, no crash.
        assertNull(town(-90.0, 0.0))
        assertNull(town(90.0, 0.0))
    }

    @Test
    fun polishNameWhenTheListHasOneElseTheOriginal() {
        val t = town(52.5163, 13.3777)!!
        assertEquals("Berlin", t.display)
        val prague = town(50.0755, 14.4378)!!
        assertEquals("Praga, Czechy", prague.label)
        // A town with no Polish name keeps the one of its country.
        val local = town(49.7, 20.0)!!
        assertTrue(local.display.isNotEmpty())
    }

    @Test
    fun photosAreGroupedByTownMostFirst() {
        fun p(id: String, lat: Double, lon: Double) = Places.Point(id, Math.round(lat * 1e5).toInt(), Math.round(lon * 1e5).toInt())
        val points = listOf(
            p("a", 50.0617, 19.9373), p("b", 50.0720, 20.0370), p("c", 50.0640, 19.9450),
            p("d", 52.2318, 21.0060), p("e", 52.2400, 21.0100),
            p("sea", 54.9, 18.9),
            p("f", 49.2992, 19.9496),
        )
        val g = real.group(points)
        assertEquals(listOf("Kraków", "Warszawa", "Zakopane"), g.map { it.town.display })
        assertEquals(listOf(3, 2, 1), g.map { it.ids.size })
        assertEquals(setOf("a", "b", "c"), g[0].ids.toSet())
        assertTrue(g.none { "sea" in it.ids })
        val c = real.countries(g)
        assertEquals(listOf("Polska"), c.map { it.name })
        assertEquals(6, c[0].ids.size)
    }

    @Test
    fun theSearchTextHasTheTownAndTheCountryInBothLanguages() {
        val t = town(48.8584, 2.2945)!!
        val s = Search.fold(real.searchText(t))
        assertTrue("paryz" in s && "paris" in s && "francja" in s && "france" in s, s)
    }

    @Test
    fun aCutFileIsRefused() {
        val ok = real
        assertTrue(ok.size > 60_000)
        val bad = ByteBuffer.allocate(20).put("DDNP".toByteArray(StandardCharsets.US_ASCII)).put(1).putInt(5).array()
        val e = runCatching { Places(bad) }.exceptionOrNull()
        assertTrue(e is IllegalArgumentException, "$e")
        assertTrue(runCatching { Places(ByteArray(3)) }.exceptionOrNull() is IllegalArgumentException)
    }

    @Test
    fun distanceIsRight() {
        // Warszawa – Kraków is about 252 km.
        assertEquals(252.0, Places.km(52.2297, 21.0122, 50.0647, 19.9450), 3.0)
        assertEquals(0.0, Places.km(10.0, 20.0, 10.0, 20.0), 1e-9)
    }

    @Test
    fun lookupIsFast() {
        fun p(i: Int) = Places.Point("p$i", ((i * 7919) % 17_000_000) - 8_500_000 + 4_000_000, ((i * 104729) % 34_000_000) - 17_000_000)
        val pts = (0 until 50_000).map(::p)
        real.group(pts.take(2000))
        val t0 = System.nanoTime()
        real.group(pts)
        val ms = (System.nanoTime() - t0) / 1_000_000
        println("places: 50k photos grouped in $ms ms")
        assertTrue(ms < 3000, "too slow: $ms ms")
    }
}
