package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Test

class NativeSettingsCommitTest {
    private val stored = mapOf("relays" to listOf("wss://relay.damus.io"), "currency" to "USD", "send_read_receipts" to false,
        "personalize_home" to false, "escrow_ui" to true, "image_proxy" to mapOf("enabled" to false), "ai" to mapOf("provider" to "compatible"))

    @Test fun editorSaveKeepsChangedMessageServers() {
        // The editor opened before a receipt toggle elsewhere, so its other fields are stale.
        val requested = mapOf("relays" to listOf("ws://127.0.0.1:7777"), "currency" to "EUR", "send_read_receipts" to true,
            "personalize_home" to true, "escrow_ui" to false, "image_proxy" to mapOf("enabled" to true), "ai" to mapOf("provider" to "litert"))
        val saved = NativeSettingsCommit.editorSave(stored, requested)
        assertEquals(listOf("ws://127.0.0.1:7777"), saved["relays"])
        assertEquals("EUR", saved["currency"])
        assertEquals(mapOf("enabled" to true), saved["image_proxy"])
        assertEquals(mapOf("provider" to "litert"), saved["ai"])
        // Fields the editor does not own keep their latest stored value.
        assertEquals(false, saved["send_read_receipts"])
        assertEquals(false, saved["personalize_home"])
        assertEquals(true, saved["escrow_ui"])
    }

    @Test fun personalHomeSummaryStatusTextCoversAllStages() {
        val empty = PersonalHomeSummary()
        assertEquals("Off. Home uses public social connections, freshness and location.", empty.statusText(enabled = false))
        assertEquals("Learns locally from listings you open, save or order. Never leaves this device.", empty.statusText(enabled = true))
        val collecting = PersonalHomeSummary(stage = "insufficient-data", engaged = 1, hasData = true)
        assertEquals("1 listing so far. It starts after you open 2, or save or order 1.", collecting.statusText(enabled = true))
        val prior = PersonalHomeSummary(stage = "prior", engaged = 3, hasData = true)
        assertEquals("Based on 3 listings you opened, saved or ordered. It learns more as you go.", prior.statusText(enabled = true))
        val personal = PersonalHomeSummary(stage = "personalized", engaged = 12, purchases = 2, categories = 3, hasData = true)
        assertEquals("Based on 12 listings in 3 categories. This stays on your device.", personal.statusText(enabled = true))
    }

    @Test fun editorSaveAllowsAnEmptyServerList() {
        val saved = NativeSettingsCommit.editorSave(stored, mapOf("relays" to emptyList<String>()))
        assertEquals(emptyList<String>(), saved["relays"])
        assertEquals("USD", saved["currency"])
    }
}
