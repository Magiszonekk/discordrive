package com.discordrive.gallery

import android.content.Context
import io.github.magiszonekk.discordrive.core.GalleryBackup
import io.github.magiszonekk.discordrive.core.IndexReplica
import io.github.magiszonekk.discordrive.core.Memories
import java.time.LocalDate
import java.time.ZoneId

/**
 * The cards above the Gallery's timeline ("On this day", trips and events): worked out here, on the phone, from the
 * dates the photos are shown under (taken, else added). Nothing is stored or sent; the same photos on another phone
 * give the same cards. Only the account's own photos of the timeline (no archived, none from private albums).
 */
object DdnMemories {
    /** A card: the memory, its photos in the order they were made, and the one shown on the card. */
    class Card(val memory: Memories.Memory, val items: List<IndexReplica.Child>, val cover: IndexReplica.Child)

    /** The Gallery shows this many photos (the newest); memories look further back than that. */
    const val SHOWN = 5000

    private const val POOL = 500_000

    private data class Key(val account: String, val headSeq: Long, val dates: Int, val locked: Int, val day: LocalDate, val shown: Int)
    private class Kept(val key: Key, val cards: List<Card>, val at: Long)
    @Volatile private var last: Kept? = null

    /** A library growing under a running upload changes the index on every photo: the cards are not redone more often than this. */
    private const val KEEP_MS = 60_000L

    /**
     * Off the main thread. [shown] = what the Gallery loaded (up to [SHOWN] newest); a longer timeline is read again in
     * full, since "on this day" is mostly from years back. [dates]: manifestRef → taken (0 = none).
     */
    fun cards(c: Context, s: DdnSession, shown: List<IndexReplica.Child>, dates: Map<String, Long>, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault(), fresh: Boolean = false): List<Card> {
        val locked = DdnPrivate.all(c)
        val key = Key(s.acct.accountId, s.headSeq, dates.size, locked.hashCode(), today, shown.size)
        val now = System.currentTimeMillis()
        last?.let {
            if (it.key == key) return it.cards
            // The same account and day, the index only grew: the cards of a minute ago do.
            if (!fresh && it.key.account == key.account && it.key.day == key.day && it.key.locked == key.locked && now - it.at < KEEP_MS) return it.cards
        }
        val pool = if (shown.size < SHOWN) shown else s.media(POOL, null, locked, GalleryView.TIMELINE)
        val out = build(pool, dates, today, zone)
        last = Kept(key, out, now)
        return out
    }

    /** The cards of a list of photos (pure; the tests call it). */
    fun build(pool: List<IndexReplica.Child>, dates: Map<String, Long>, today: LocalDate, zone: ZoneId): List<Card> {
        val own = pool.filter { !it.isFolder && !GalleryBackup.isLocal(it.id) }
        // Only photos whose date is known: the day a photo was added says nothing about when it was made (a whole
        // library sent in one day would be one "memory"). Dates of photos from other devices arrive in the background.
        val photos = own.mapNotNull { p -> p.manifestRef?.let { dates[it] }?.takeIf { it > 0 }?.let { Memories.Photo(p.id, it) } }
        // What was made in the last two days is still being shot, not a memory.
        val settled = today.minusDays(2).atStartOfDay(zone).toInstant().toEpochMilli()
        val memories = Memories.onThisDay(photos, today, zone) + Memories.groups(photos, zone, notAfter = settled)
        if (memories.isEmpty()) return emptyList()
        val want = HashSet<String>().apply { memories.forEach { addAll(it.ids) } }
        val byId = HashMap<String, IndexReplica.Child>()
        for (p in own) if (p.id in want) byId[p.id] = p
        return memories.mapNotNull { m ->
            val items = m.ids.mapNotNull { byId[it] }
            if (items.isEmpty()) null else Card(m, items, coverOf(items))
        }
    }

    /** The middle photo whose picture is not hidden (a trip's middle is rarely the blurry first shot); else the first. */
    internal fun coverOf(items: List<IndexReplica.Child>): IndexReplica.Child {
        val good = items.filter { !it.thumbHidden && DdnSession.isImage(it.name) }
        return if (good.isNotEmpty()) good[good.size / 2] else items.first()
    }
}
