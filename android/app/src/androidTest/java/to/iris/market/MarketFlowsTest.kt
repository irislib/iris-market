package to.iris.market

import android.content.Intent
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeTrue
import androidx.compose.ui.test.*
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test

class MarketFlowsTest {
    @get:Rule val compose = createEmptyComposeRule()
    private lateinit var activity: ActivityScenario<MainActivity>
    @Before fun openPreview() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra("demo", true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity = ActivityScenario.launch(intent)
        compose.waitUntil(15_000) { compose.onAllNodesWithTag("listingFilters").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("listingFilters").performClick()
        if(compose.onAllNodesWithTag("resetPhotoFilter").filter(isEnabled()).fetchSemanticsNodes().isNotEmpty()) compose.onNodeWithTag("resetPhotoFilter").performClick()
        // Nothing in the preview has a photo, so the photo filter must not empty the first page.
        compose.onNodeWithTag("hasPhotosFilter").assertIsOff()
        compose.onNodeWithText("Done").performClick()
        compose.waitUntil(15_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Selling").assertIsSelected()
        compose.onNodeWithText("Everything").assertDoesNotExist()
    }
    @After fun close() { activity.close() }
    private fun openSettings() {
        compose.onNodeWithContentDescription("Menu").performClick()
        compose.onNode(hasText("Settings") and hasClickAction()).performClick()
    }
    private fun chosenExpiry(label: String) = compose.onNode(hasText(label) and hasClickAction() and hasAnyAncestor(hasTestTag("listingExpiry")))
    private fun capture(name: String) {
        compose.waitForIdle()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val directory = java.io.File(instrumentation.targetContext.getExternalFilesDir(null), "native-evidence").apply { mkdirs() }
        val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot()) { "Could not capture native screen" }
        try {
            java.io.File(directory, "$name.png").outputStream().use { output ->
                check(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output))
            }
        } finally { bitmap.recycle() }
    }

    @Test fun searchAndSavedListingStayUsable() {
        compose.onNodeWithText("Preview").assertIsDisplayed()
        if (compose.onAllNodesWithContentDescription("Unsave A little more green").fetchSemanticsNodes().isNotEmpty()) {
            compose.onNodeWithContentDescription("Unsave A little more green").performClick()
            compose.waitForIdle()
        }
        compose.onNodeWithContentDescription("Save A little more green").performClick()
        compose.onNodeWithText("Saved",useUnmergedTree=false).performClick()
        compose.onNodeWithText("A little more green").assertIsDisplayed()
        compose.onNodeWithContentDescription("Unsave A little more green").performClick()
        compose.onNodeWithText("Home").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("nothing-will-match-this-phrase")
        compose.onNodeWithText("A little more green").assertExists()
        compose.onNode(hasSetTextAction()).performImeAction()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("No matches").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Clear search").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
    }
    @Test fun deletingTheLastSearchCharacterRestoresTheFeed() {
        val field = compose.onNode(hasSetTextAction())
        field.performTextInput("nothing-will-match-this-phrase")
        field.performImeAction()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("No matches").fetchSemanticsNodes().isNotEmpty() }
        field.performTextClearance()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
        capture("search-cleared-feed")
    }
    @Test fun privateMatchingRequiresTheLiveMarket() {
        compose.onNodeWithContentDescription("Menu").performClick()
        compose.onNodeWithText("Settings").performClick()
        compose.onNodeWithText("Find a match privately").performScrollTo().assertIsNotEnabled()
    }
    @Test fun buyingFilterAndBrowseResetUseTwoClearChoices() {
        compose.onNodeWithText("Buying").performClick().assertIsSelected()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A ride across town").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("A little more green").assertDoesNotExist()
        capture("buying-request")
        if(compose.onAllNodesWithContentDescription("Unsave A ride across town").fetchSemanticsNodes().isNotEmpty()) compose.onNodeWithContentDescription("Unsave A ride across town").performClick()
        compose.onNodeWithContentDescription("Save A ride across town").performClick()
        compose.onNodeWithText("Saved").performClick()
        compose.onNodeWithText("A ride across town").assertIsDisplayed()
        capture("saved-buying-request")
        compose.onNodeWithContentDescription("Unsave A ride across town").performClick()
        compose.onNodeWithText("Home").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Selling").assertIsSelected()
    }
    @Test fun orderHistoryHasClearPurchaseSaleTransportViews() {
        compose.onNodeWithText("Orders").performClick()
        compose.onNodeWithText("Purchases").assertIsSelected()
        compose.onNodeWithText("No purchases yet").assertIsDisplayed()
        compose.onNodeWithText("Sales").performClick().assertIsSelected()
        compose.onNodeWithText("No sales yet").assertIsDisplayed()
        compose.onNodeWithText("Transport").performClick().assertIsSelected()
        compose.onNodeWithText("Deliver parcels or drive people, with your own prices and hours. Jobs you take appear here.").assertIsDisplayed()
        compose.onNodeWithText("Archived").performScrollTo().performClick().assertIsSelected()
        compose.onNodeWithText("Nothing archived").assertIsDisplayed()
    }
    @Test fun relativeExpiryPresetsStayOptionalInComposer() {
        compose.onNodeWithText("A little more green").performClick()
        compose.onNodeWithTag("listingExpiryDetail").performScrollTo().assertTextEquals("No expiry")
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { it() }
        compose.waitUntil(5_000) { compose.onAllNodesWithTag("listingExpiryDetail").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithContentDescription("Create listing").performClick()
        compose.onNodeWithTag("listingExpiry").assertDoesNotExist()
        compose.onNodeWithText("More options").performScrollTo().performClick()
        compose.onNodeWithTag("listingExpiry").performScrollTo()
        chosenExpiry("90 days").performClick()
        compose.onNodeWithText("1 week").performClick()
        chosenExpiry("1 week").assertExists()
        capture("relative-expiry-week")
        chosenExpiry("1 week").performClick()
        compose.onNodeWithText("Never").performClick()
        chosenExpiry("Never").assertExists()
        compose.onNodeWithTag("publishListing").performScrollTo().assertIsNotEnabled()
    }
    @Test fun creationIsExplicitlyDisabledInPreview() {
        compose.onNodeWithContentDescription("Create listing").performClick()
        compose.onNodeWithText("Title").performTextInput("My reading chair")
        compose.onNodeWithText("Description").performTextInput("A cared-for oak chair.")
        compose.onNodeWithTag("publishListing").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithText("Preview mode: publishing is turned off.").assertExists()
        // A look at it needs neither a profile nor the live market.
        compose.onNodeWithTag("reviewListing").performScrollTo().performClick()
        compose.onNodeWithTag("listingReview").assertExists()
        compose.onNodeWithTag("publishListing").performScrollTo().assertIsNotEnabled()
    }
    @Test fun aiSandboxInputsStaySeparateFromFeed() {
        openSettings()
        compose.onNode(hasText("AI settings") and hasClickAction()).performScrollTo().performClick()
        compose.onNodeWithText("Test search").performScrollTo().performTextReplacement("human edible products")
        compose.onNodeWithText("Example listing").performScrollTo().performTextReplacement("Fresh apples. Fresh eating apples from our orchard, sold by the kilogram.")
        compose.onNodeWithTag("aiSandboxTest").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithTag("aiSandboxResult").assertDoesNotExist()
        capture("ai-sandbox-editable-preview")
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { it() }
        compose.waitUntil(5_000) {compose.onAllNodesWithText("Test search").fetchSemanticsNodes().isEmpty()}
        compose.onNode(hasText("AI settings") and hasClickAction()).performScrollTo().performClick()
        compose.onNodeWithText("Test search").performScrollTo().assertTextContains("bicycle")
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { it() }
        compose.onNodeWithText("Home").performClick()
        compose.onNodeWithText("A little more green").assertExists()
    }
    @Test fun aiSettingsAndAppearancePersist() {
        openSettings()
        compose.onNodeWithText("Dark").performClick().assertIsSelected()
        activity.recreate()
        openSettings()
        compose.onNodeWithText("Dark").assertIsSelected()
        compose.onNodeWithText("Light").performClick().assertIsSelected()
        compose.onNodeWithText("System").performClick().assertIsSelected()
        compose.onNode(hasText("AI settings") and hasClickAction()).performScrollTo().performClick()
        compose.onNodeWithText("Interests").assertDoesNotExist()
        compose.onNodeWithText("Save settings").assertDoesNotExist()
        val providerLabels = NativePreferences.providers.map { it.label }
        val providerButton = providerLabels.map { hasText(it) }.reduce { left, right -> left or right }
        compose.onNode(providerButton).performScrollTo().performClick()
        compose.onAllNodesWithText("Groq · free quota").onLast().performClick()
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { dismiss -> dismiss() }
        compose.waitUntil(5_000) { compose.onAllNodesWithText("AI settings").fetchSemanticsNodes().size == 1 }
        compose.onNode(hasText("AI settings") and hasClickAction()).performScrollTo().performClick()
        compose.onNodeWithText("Groq · free quota").assertExists()
        capture("provider-autosaved")
        compose.onNode(providerButton).performScrollTo().performClick()
        compose.onAllNodesWithText("On device · Compact search").onLast().performClick()
        compose.onNodeWithText("Searches listings on this device. Home shows all listings.").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("API key").assertDoesNotExist()
        capture("compact-search-settings")
        compose.onNode(providerButton).performScrollTo().performClick()
        compose.onAllNodesWithText("On device · Gemma 4").onLast().performClick()
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { dismiss -> dismiss() }
        compose.waitUntil(5_000) { compose.onAllNodesWithText("AI settings").fetchSemanticsNodes().size == 1 }
    }
    @Test fun profileAndSharedSearchKeepPreviewOffline() {
        compose.onNodeWithText("A little more green").performClick()
        compose.onNodeWithContentDescription("View author").performScrollTo().performClick()
        compose.onNodeWithText("Known",substring=true).assertDoesNotExist()
        compose.onNodeWithText("Followers",substring=true).performClick().assertIsSelected()
        capture("profile-followers-no-known-tab")
        compose.onNodeWithText("Following",substring=true).performClick()
        compose.onNodeWithText("Some connections are unavailable.").assertDoesNotExist()
        compose.onNodeWithText("Profiles are unavailable in offline preview.").assertDoesNotExist()
        compose.onNodeWithText("Done").performClick()
        compose.onNodeWithContentDescription("AI search").assertDoesNotExist()
        compose.onNodeWithContentDescription("Show map").assertIsNotEnabled()
    }
    @Test fun keyboardSubmitsSearchWithoutAnAIButton() {
        val search = compose.onNode(hasSetTextAction())
        search.performTextInput("no-such-preview-listing-783")
        compose.onNodeWithText("A little more green").assertExists()
        search.performImeAction()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("No matches").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Clear search").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("AI search").assertDoesNotExist()
        capture("search-without-ai-button")
    }

    @Test fun allResultsUsesTextSearchWithAnUnavailableModel() {
        compose.onNodeWithTag("listingFilters").performClick()
        compose.onNodeWithText("AI settings").performScrollTo().performClick()
        val providers=NativePreferences.providers.map { hasText(it.label) }.reduce { left,right -> left or right }
        compose.onNode(providers).performScrollTo().performClick()
        compose.onAllNodesWithText("Groq · free quota").onLast().performClick()
        val enabled=compose.onNodeWithTag("enableAI")
        if(enabled.fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.ToggleableState]!=androidx.compose.ui.state.ToggleableState.On) enabled.performClick()
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsActions.Dismiss)).performSemanticsAction(SemanticsActions.Dismiss) { it() }
        compose.waitUntil(5_000) {compose.onAllNodesWithText("Test search").fetchSemanticsNodes().isEmpty()}
        // The choice is remembered, so an earlier run may have left all results on.
        if(compose.onAllNodesWithText("Show AI selected").fetchSemanticsNodes().isEmpty()) compose.onNodeWithTag("resultView").performClick()
        compose.onNodeWithTag("resultView").assertTextContains("Show AI selected")
        val search=compose.onNode(hasSetTextAction())
        search.performTextInput("no-such-preview-listing-783")
        search.performImeAction()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("No matches").fetchSemanticsNodes().isNotEmpty() }
        capture("all-results-text-search")
    }

    @Test fun homePhotoDefaultKeepsSearchAndSavedWithoutPhotos() {
        compose.onNodeWithTag("listingFilters").performClick()
        compose.onNodeWithTag("listingFiltersSheet").assertExists()
        compose.onNodeWithTag("hasPhotosFilter").assertIsOff().performClick().assertIsOn()
        compose.onNodeWithText("Reset").assertIsEnabled().performClick()
        compose.onNodeWithTag("hasPhotosFilter").assertIsOff()
        compose.onNodeWithTag("hasPhotosFilter").performClick().assertIsOn()
        compose.onNodeWithTag("listingFiltersSheet").assertExists()
        capture("filters-sheet-automatic-photos")
        compose.onNodeWithText("Done").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isEmpty() }
        capture("home-photo-filter-offers-the-others")
        // Someone who asked for photos is told there are others, and can see them with one tap.
        compose.onNodeWithText("Show them").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(hasSetTextAction()).performTextInput("green")
        compose.onNode(hasSetTextAction()).performImeAction()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isNotEmpty() }
        if(compose.onAllNodesWithContentDescription("Unsave A little more green").fetchSemanticsNodes().isNotEmpty()) compose.onNodeWithContentDescription("Unsave A little more green").performClick()
        compose.onNodeWithContentDescription("Save A little more green").performClick()
        compose.onNodeWithTag("listingFilters").performClick()
        compose.onNodeWithTag("hasPhotosFilter").assertIsOff().performClick().assertIsOn()
        compose.onNodeWithTag("listingFiltersSheet").assertExists()
        compose.onNodeWithText("Done").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A little more green").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("Saved").performClick()
        compose.onNodeWithText("A little more green").assertExists()
        capture("saved-no-photo-remains-visible")
        compose.onNodeWithContentDescription("Unsave A little more green").performClick()
    }

    @Test fun freshProfileNameEntryDoesNotWaitForRelay() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("freshProfile") == "1")
        activity.close()
        activity=ActivityScenario.launch(Intent(ApplicationProvider.getApplicationContext(),MainActivity::class.java).putExtra("demo",false).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        compose.waitUntil(10_000) { compose.onAllNodesWithText("What should we call you?").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Your name").performTextInput("Kind Lantern")
        compose.onNodeWithText("Continue").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("What should we call you?").fetchSemanticsNodes().isEmpty() }
        activity.recreate()
        compose.waitUntil(10_000) { compose.onAllNodesWithText("Home").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("What should we call you?").assertDoesNotExist()
    }

}
