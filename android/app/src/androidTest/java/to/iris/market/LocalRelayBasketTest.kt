package to.iris.market

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import to.iris.market.core.seedNewProfileRelays
import java.io.File

/**
 * Opt-in device test on a loopback relay (use `adb reverse`) that already holds two priced
 * listings from one seller: both go into the basket and leave as one order.
 */
class LocalRelayBasketTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Test fun twoListingsFromOneSellerBecomeOneOrder() {
        val args = InstrumentationRegistry.getArguments()
        val relay = args.getString("basketRelay")
        assumeTrue(relay != null)
        require(Regex("ws://127\\.0\\.0\\.1:[0-9]+").matches(relay!!))
        val first = args.getString("basketFirst") ?: "Wool scarf"
        val second = args.getString("basketSecond") ?: "Wool mittens"
        val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as Application
        val root = kotlin.io.path.createTempDirectory(app.cacheDir.toPath(), "basket-").toFile()
        val isolated = object : Application() {
            init { attachBaseContext(app) }
            override fun getFilesDir() = File(root, "files").apply { mkdirs() }
            override fun getNoBackupFilesDir() = File(root, "private").apply { mkdirs() }
        }
        seedNewProfileRelays(File(isolated.filesDir, "market").absolutePath, listOf(relay))
        val store = ViewModelStore()
        val model = ViewModelProvider(store, object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T: ViewModel> create(modelClass: Class<T>): T = MarketModel(isolated, false) as T
        })[MarketModel::class.java]
        val screen = mutableStateOf<Listing?>(null)
        val sale = mutableStateOf<MarketOrder?>(null)
        // Screenshots for visual review stay in this app's private cache.
        fun capture(name: String) {
            compose.waitForIdle()
            val image = checkNotNull(InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot())
            try {
                File(app.cacheDir, "basket-$name.png").outputStream().use { check(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)) }
            } finally { image.recycle() }
        }
        var opened: String? = null
        val scenario = ActivityScenario.launch(ComponentActivity::class.java)
        try {
            compose.waitUntil(20_000) { model.state.value.publicKey.isNotBlank() }
            var ready = false
            scenario.onActivity {
                model.command(JSONObject().put("type", "update_profile").put("name", "Grandma Check")) {
                    model.command(JSONObject().put("type", "set_filter").put("query", "").put("side", "offer").put("network_only", false)) { ready = true }
                }
            }
            compose.waitUntil(20_000) { ready }
            fun listing(title: String) = model.state.value.listings.firstOrNull { it.title == title }
            compose.waitUntil(45_000) { listing(first) != null && listing(second) != null }
            scenario.onActivity { activity ->
                activity.setContent {
                    val snapshot by model.state.collectAsState()
                    MarketTheme(false) {
                        Box(Modifier.fillMaxSize().systemBarsPadding()) {
                            val shown = screen.value
                            val acceptedSale = sale.value
                            if (acceptedSale != null) OrderDetail(acceptedSale, snapshot.copy(publicKey = acceptedSale.seller), model, false, {}) {}
                            else if (shown != null) ListingDetail(shown, false, model, false, null, {}, {}, viewBasket = { screen.value = null })
                            else OrdersView(snapshot, model, false) { opened = it }
                        }
                    }
                }
            }
            for (title in listOf(first, second)) {
                screen.value = listing(title)
                compose.onNodeWithText("Add to basket").performClick()
                compose.waitUntil(10_000) { compose.onAllNodesWithText("View basket").fetchSemanticsNodes().isNotEmpty() }
            }
            capture("listing")
            compose.onNodeWithText("View basket").performClick()
            compose.onNodeWithText("Basket").assertExists()
            compose.onNodeWithContentDescription("One more $second").performClick()
            compose.waitUntil(10_000) { model.state.value.basket.singleOrNull()?.count == 3 }
            compose.onNodeWithText("Total").assertExists()
            capture("orders")
            compose.onNodeWithTag("basketRequestOrder").performScrollTo().performClick()
            compose.onNodeWithText("3 items").assertExists()
            val ownDelivery = "I’ll arrange my own delivery"
            val destinationHint = requireNotNull(OrderFulfillment.BUYER_COURIER.checkoutNote)
            compose.onNodeWithText(destinationHint).assertDoesNotExist()
            compose.onNodeWithText(ownDelivery).performScrollTo().performClick().assertIsSelected()
            compose.onNodeWithText(destinationHint).performScrollTo().assertIsDisplayed()
            capture("buyer-arranges-delivery")
            args.getString("basketEscrowListing")?.let { title ->
                val item = model.state.value.basket.single().items.single { it.listing.title == title }.listing.id
                compose.onNodeWithTag("basketEscrow.$item").performScrollTo().assertIsEnabled()
                compose.onNodeWithText("Payment protection covers one listing at a time. Your other items stay in the basket.").performScrollTo().assertIsDisplayed()
                capture("escrow-one-item")
                assertEquals(3, model.state.value.basket.single().count)
            }
            compose.onNodeWithText("Pickup").performScrollTo().performClick().assertIsSelected()
            compose.onNodeWithText(destinationHint).assertDoesNotExist()
            compose.onNodeWithTag("requestBasketOrder").performScrollTo().performClick()
            compose.waitUntil(20_000) { opened != null }
            val order = model.state.value.orders.single { it.id == opened }
            assertEquals(listOf(first to 1, second to 2), order.items.map { it.title to it.quantity })
            assertEquals("pickup", order.fulfillment)
            assertEquals(emptyList<BasketGroup>(), model.state.value.basket)

            args.getString("basketEscrowListing")?.let { title ->
                screen.value = listing(title)
                compose.onNodeWithText("Protected payment available").performScrollTo().assertIsDisplayed()
                compose.onNodeWithText("Add to basket").performClick()
                compose.onNodeWithText("View basket").performClick()
                compose.onNodeWithTag("basketRequestOrder").performScrollTo().performClick()
                compose.onNodeWithText("1 item").assertExists()
                compose.onNodeWithTag("directPayment").performScrollTo().performClick().assertIsSelected()
                compose.onNodeWithText("Send order request").assertExists()
                compose.onNodeWithTag("protectedPayment").performScrollTo().performClick().assertIsSelected()
                compose.onNodeWithText("You pay only after the seller accepts.").assertExists()
                capture("payment-choice")
                compose.onNodeWithText("Choose escrow provider").performScrollTo().performClick()
                compose.waitUntil(20_000) { compose.onAllNodes(hasText("Protected payment") and hasAnyAncestor(isDialog()) and !hasAnyAncestor(hasTestTag("protectedPayment"))).fetchSemanticsNodes().isNotEmpty() }
                waitForEscrowScreen("document.querySelector('input[type=search]') !== null && document.body.innerText.includes('Escrow provider')")
                capture("escrow-provider-chooser")
                compose.onNodeWithText("Done").performClick()
                assertEquals(1, model.state.value.basket.single().count)
                compose.onNodeWithText("1 item").assertExists()
                compose.onNodeWithText("Cancel").performScrollTo().performClick()
            }

            args.getString("merchantParcel")?.let { title ->
                // Exercise the seller's review on an accepted-sale projection without sending a booking.
                sale.value = order.copy(status = "accepted", fulfillment = "buyer-courier")
                compose.onNodeWithText("Buyer arranges delivery").performScrollTo().assertIsDisplayed()
                capture("buyer-arranges-delivery-status")
                sale.value = order.copy(status = "accepted", fulfillment = "merchant-delivery", actions = listOf(OrderAction("book-courier", "Book a courier")))
                compose.onNodeWithTag("order.book-courier").performScrollTo().performClick()
                compose.onNodeWithText("Review delivery request").performScrollTo().assertIsNotEnabled()
                val fields = compose.onAllNodes(hasSetTextAction())
                fields[0].performScrollTo().performTextInput("Sample shop entrance")
                fields[1].performScrollTo().performTextInput("Sample reception")
                compose.onNodeWithText(title).performScrollTo().performClick()
                compose.onNodeWithText("Review delivery request").performScrollTo().performClick()
                compose.onNodeWithText("Send a private delivery request?").assertIsDisplayed()
                compose.onNodeWithText("Pickup: Sample shop entrance", substring = true).assertIsDisplayed()
                compose.onNodeWithText("Destination: Sample reception", substring = true).assertIsDisplayed()
                compose.onNodeWithText("Send request").assertIsEnabled()
                capture("merchant-delivery-review")
                compose.onAllNodesWithText("Cancel").filterToOne(hasAnyAncestor(isDialog())).performClick()
                compose.onNodeWithText("Review delivery request").assertExists()
                assertEquals(1, model.state.value.orders.size)
            }
        } finally {
            scenario.close()
            store.clear()
            root.deleteRecursively()
        }
    }
}
