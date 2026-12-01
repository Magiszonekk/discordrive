package com.discordrive.gallery

import android.content.Context
import io.github.magiszonekk.discordrive.core.IndexReplica
import io.github.magiszonekk.discordrive.core.Places
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Where the account's photos were taken: the GPS position of each (its EXIF, read from the head the manifest
 * carries, so no fragment is downloaded), kept in the phone's table by manifestRef, and the town it belongs to,
 * worked out from the list of towns inside the app ([Places]). Nothing leaves the phone: no geocoder, no map
 * tiles. The positions are read in the background, a few hundred at a time, and only once per version.
 */
object DdnPlaces {
    @Volatile private var list: Places? = null

    /** The list of towns shipped with the app (null if the asset cannot be read: places are then simply absent). */
    fun towns(c: Context): Places? = list ?: synchronized(this) {
        list ?: runCatching { c.applicationContext.assets.open("places/cities.bin").use { Places(it.readBytes()) } }
            .onFailure { android.util.Log.w("ddn-ui", "places list: ${it.message}") }.getOrNull().also { list = it }
    }

    /** A photo's position (1e-5 degrees) from the start of its file; null for no position (also 0, 0 = unreadable). */
    fun positionOf(head: ByteArray): Pair<Int, Int>? {
        val exif = runCatching { android.media.ExifInterface(head.inputStream()) }.getOrNull() ?: return null
        val ll = FloatArray(2).takeIf { exif.getLatLong(it) } ?: return null
        if (ll[0].isNaN() || ll[1].isNaN() || (ll[0] == 0f && ll[1] == 0f)) return null
        return Math.round(ll[0] * 1e5).toInt() to Math.round(ll[1] * 1e5).toInt()
    }

    /** Photos (not videos) whose position has not been looked at yet. */
    fun missing(c: Context, s: DdnSession, items: List<IndexReplica.Child>): List<IndexReplica.Child> {
        val known = DdnAi.Db(c).placeKnown(s.acct.accountId)
        return items.filter { !it.isFolder && DdnSession.isImage(it.name) && it.manifestRef != null && it.manifestRef !in known }
    }

    /**
     * Reads the positions of up to `budget` of `todo` (four manifests at a time) and stores them; returns how many
     * were stored. A read that fails (the network) stores nothing: the photo is tried again next time.
     * [stop] is asked between reads.
     */
    fun fill(c: Context, s: DdnSession, todo: List<IndexReplica.Child>, budget: Int = 200, stop: () -> Boolean = { false }): Int {
        val acct = s.acct.accountId
        val db = DdnAi.Db(c)
        val pool = Executors.newFixedThreadPool(4)
        val done = java.util.concurrent.atomic.AtomicInteger()
        try {
            for (it in todo.take(budget)) {
                pool.execute {
                    if (stop()) return@execute
                    val ref = it.manifestRef ?: return@execute
                    runCatching { s.files.head(ref) }.onSuccess { head ->
                        val p = head?.let(::positionOf)
                        synchronized(db) { db.putPlace(acct, ref, p?.first, p?.second) }
                        done.incrementAndGet()
                    }
                }
            }
        } finally {
            pool.shutdown()
            pool.awaitTermination(10, TimeUnit.MINUTES)
        }
        return done.get()
    }

    /** What the Places view shows: the photos by town and by country. */
    class View(val towns: List<Places.Group>, val countries: List<Places.CountryGroup>, val withPosition: Int)

    /** Off the main thread: the account's photos by town, from the positions stored so far. */
    fun view(c: Context, s: DdnSession, items: List<IndexReplica.Child>): View? {
        val p = towns(c) ?: return null
        val pos = DdnAi.Db(c).places(s.acct.accountId)
        val points = ArrayList<Places.Point>()
        for (it in items) { val ll = it.manifestRef?.let(pos::get) ?: continue; points += Places.Point(it.id, ll.first, ll.second) }
        val groups = p.group(points)
        return View(groups, p.countries(groups), points.size)
    }

    /** manifestRef → the words a search for a place matches (town and country), for the photos that have a position. */
    fun searchWords(c: Context, account: String): Map<String, String> {
        val p = towns(c) ?: return emptyMap()
        val memo = HashMap<Int, String>()
        val out = HashMap<String, String>()
        for ((ref, ll) in DdnAi.Db(c).places(account)) {
            val t = p.near(ll.first / 1e5, ll.second / 1e5) ?: continue
            out[ref] = memo.getOrPut(t.index) { p.searchText(t) }
        }
        return out
    }
}
