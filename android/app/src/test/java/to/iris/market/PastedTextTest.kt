package to.iris.market

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PastedTextTest {
    private val signer = "bunker://" + "ab".repeat(32) + "?relay=wss://relay.example&secret=x"

    @Test fun wholeLinksGoOnAndTypingWaits() {
        assertTrue(PastedText.isSignerLink("", " $signer\n"))
        assertFalse(PastedText.isSignerLink(signer.dropLast(1), signer))
        assertFalse(PastedText.isSignerLink("", signer.substringBefore("?")))
        assertTrue(PastedText.isInvitation("", "https://market.iris.to/invite#abc"))
        assertFalse(PastedText.isInvitation("https://market.iris.to/", "https://market.iris.to/i"))
        assertFalse(PastedText.isInvitation("", "come and see https://market.iris.to/invite"))
    }
}
