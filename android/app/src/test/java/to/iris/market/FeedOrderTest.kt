package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Test

class FeedOrderTest {
    private val order = FeedOrder()
    private fun show(items: String, key: String = "home", mine: String = "") =
        order.arrange(items.map { it.toString() }, key, { it }) { it in mine.map(Char::toString) }.joinToString("")

    @Test fun seenCardsStayAndNewOnesFollowThem() {
        assertEquals("abcdef", show("abcdef"))
        "ab".forEach { order.appeared(it.toString()) }
        assertEquals("a better match goes right below what was seen", "abxcdef", show("xbacdef"))
        "abx".forEach { order.disappeared(it.toString()) }
        order.appeared("c")
        assertEquals("what was scrolled past stays too", "abxcyfed", show("yfedcxba"))
        assertEquals("one that is gone leaves no gap", "abcyfed", show("yfedcba"))
        assertEquals("an own new listing comes first", "mabcyfed", show("yfedmcba", mine = "m"))
        assertEquals("and stays there", "mabcyfed", show("yfedcbam", mine = "m"))
    }

    @Test fun aFreshListStartsOver() {
        show("abcd")
        "ab".forEach { order.appeared(it.toString()) }
        assertEquals("nabcd", show("nabcd", "refreshed"))
        assertEquals("the cards still on screen hold their places again", "nabxcd", show("xnabcd", "refreshed"))
    }

    @Test fun nothingSeenMovesFreely() {
        show("abc")
        assertEquals("cba", show("cba"))
    }
}
