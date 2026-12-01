package io.github.magiszonekk.discordrive.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** Which attribute a phone may write to an instance of which rules version (rules 5: thumbnails; 6: favorites, archive). */
class AttrRulesTest {
    @Test
    fun minimumRules() {
        assertEquals(5, AccountSync.minRulesForAttr("thumbHidden"))
        assertEquals(6, AccountSync.minRulesForAttr("favorite"))
        assertEquals(6, AccountSync.minRulesForAttr("archived"))
    }

    @Test
    fun anInstanceOnRules5TakesThumbnailsButNotFavoritesOrTheArchive() {
        assertTrue(AccountSync.canWriteAttr(5, "thumbHidden"))
        assertFalse(AccountSync.canWriteAttr(5, "favorite"))
        assertFalse(AccountSync.canWriteAttr(5, "archived"))
        assertFalse(AccountSync.canWriteAttr(4, "thumbHidden"))
    }

    @Test
    fun anInstanceOnRules6OrNewerTakesAll() {
        for (v in listOf(6, 7)) for (a in listOf("thumbHidden", "favorite", "archived")) assertTrue(AccountSync.canWriteAttr(v, a), "$v $a")
    }

    @Test
    fun unknownAttributeAndMissingHealthAreRefused() {
        assertFalse(AccountSync.canWriteAttr(6, "bogus"))
        assertFalse(AccountSync.canWriteAttr(0, "favorite"))
    }
}
