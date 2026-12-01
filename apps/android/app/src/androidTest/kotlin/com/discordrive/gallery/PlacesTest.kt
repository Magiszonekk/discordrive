package com.discordrive.gallery

import android.content.Intent
import android.graphics.Bitmap
import android.media.ExifInterface
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File

/** Places: the town of a photo's GPS position (the list inside the app), the stored positions, the screen. */
@RunWith(AndroidJUnit4::class)
class PlacesTest {
    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext

    /** A JPEG with a GPS position (and none when lat is null), as its first 64 KiB the manifest carries. */
    private fun jpeg(lat: String?, latRef: String = "N", lon: String = "", lonRef: String = "E"): ByteArray {
        val f = File(ctx.cacheDir, "places-test.jpg")
        f.outputStream().use { Bitmap.createBitmap(120, 90, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.JPEG, 80, it) }
        if (lat != null) ExifInterface(f.path).apply {
            setAttribute(ExifInterface.TAG_GPS_LATITUDE, lat); setAttribute(ExifInterface.TAG_GPS_LATITUDE_REF, latRef)
            setAttribute(ExifInterface.TAG_GPS_LONGITUDE, lon); setAttribute(ExifInterface.TAG_GPS_LONGITUDE_REF, lonRef)
            saveAttributes()
        }
        return f.readBytes().also { f.delete() }
    }

    @Test
    fun listIsReadFromTheApp() {
        val p = DdnPlaces.towns(ctx)
        assertNotNull(p)
        assertTrue(p!!.size > 60_000)
        assertEquals("Kraków, Polska", p.near(50.0617, 19.9373)?.label)
    }

    @Test
    fun positionFromExifBecomesATown() {
        // 50°3'42"N 19°56'14"E = Kraków's Main Square.
        val pos = DdnPlaces.positionOf(jpeg("50/1,3/1,42/1", lon = "19/1,56/1,14/1"))
        assertNotNull(pos)
        assertEquals(50.0617, pos!!.first / 1e5, 0.001)
        assertEquals(19.9372, pos.second / 1e5, 0.001)
        assertEquals("Kraków", DdnPlaces.towns(ctx)!!.near(pos.first / 1e5, pos.second / 1e5)?.display)
        // Southern and western hemispheres.
        val rio = DdnPlaces.positionOf(jpeg("22/1,54/1,30/1", latRef = "S", lon = "43/1,12/1,0/1", lonRef = "W"))!!
        assertTrue(rio.first < 0 && rio.second < 0)
        assertEquals("Rio de Janeiro", DdnPlaces.towns(ctx)!!.near(rio.first / 1e5, rio.second / 1e5)?.display)
    }

    @Test
    fun noPositionIsNoPlace() {
        assertNull(DdnPlaces.positionOf(jpeg(null)))
        // 0, 0 is what Android leaves of a position it could not read: not a place (the Atlantic).
        assertNull(DdnPlaces.positionOf(jpeg("0/1,0/1,0/1", lon = "0/1,0/1,0/1")))
        assertNull(DdnPlaces.positionOf(ByteArray(0)))
        assertNull(DdnPlaces.positionOf(ByteArray(100) { 7 }))
    }

    @Test
    fun theTableKeepsPositionsAndWhatWasLookedAt() {
        val db = DdnAi.Db(ctx)
        val acct = "acct-places-test"
        db.writableDatabase.delete("place", "account=?", arrayOf(acct))
        db.putPlace(acct, "r1", 5006170, 1993730)
        db.putPlace(acct, "r2", null, null)
        db.putPlace(acct, "r1", 5006170, 1993730)
        assertEquals(setOf("r1", "r2"), db.placeKnown(acct))
        assertEquals(mapOf("r1" to (5006170 to 1993730)), db.places(acct))
        assertTrue(db.places("another-account").isEmpty())
        db.writableDatabase.delete("place", "account=?", arrayOf(acct))
    }

    @Test
    fun screenOpensAndSwitchesBetweenTownsAndCountries() {
        // Without an account the screen stays open and empty; with one (left by an earlier test) it lists what the
        // phone knows. Either way it settles, has a note, and the two lists agree on the number of photos.
        val account = DdnAccount.load(ctx) != null
        ActivityScenario.launch<DdnPlacesActivity>(Intent(ctx, DdnPlacesActivity::class.java).putExtra(DdnPlacesActivity.KEEP_OPEN_FOR_TEST, true)).use { s ->
            var ready = false
            val t0 = System.currentTimeMillis()
            while (!ready && System.currentTimeMillis() - t0 < 60_000) { s.onActivity { ready = it.readyForTest() }; Thread.sleep(200) }
            assertTrue("ready", ready)
            var towns = listOf<Pair<String, Int>>(); var status = ""
            s.onActivity { towns = it.cardsForTest(); status = it.statusForTest() }
            assertTrue("a note is shown", status.isNotEmpty())
            if (!account) {
                assertTrue("no cards: $towns", towns.isEmpty())
                assertEquals(ctx.getString(R.string.ddn_places_empty), status)
            }
            var countries = listOf<Pair<String, Int>>()
            s.onActivity { it.showCountriesForTest(true) }
            s.onActivity { countries = it.cardsForTest() }
            assertEquals(towns.sumOf { it.second }, countries.sumOf { it.second })
            assertTrue(countries.size <= towns.size)
            s.onActivity { it.showCountriesForTest(false) }
        }
    }
}
