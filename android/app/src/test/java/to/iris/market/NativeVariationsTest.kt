package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeVariationsTest {
    private fun listing(
        id: String,
        title: String,
        isVariable: Boolean = false,
        variationOf: String? = null,
        specs: List<ListingSpec> = emptyList(),
    ) = Listing(
        id = id,
        author = "abc",
        title = title,
        description = "Soft hoodie",
        side = "offer",
        price = "100000",
        currency = "SATS",
        location = "",
        category = "Clothing",
        imageUrl = null,
        saved = false,
        mine = false,
        status = "active",
        delivery = "published",
        relevance = null,
        relevanceShow = null,
        isVariable = isVariable,
        variationOf = variationOf,
        specs = specs,
    )

    @Test
    fun variationGroupAndLookupMatchParentAndChildVariants() {
        val plain = listing("abc:chair", "Chair")
        assertNull(plain.variationGroupId)

        val parent = listing("abc:hoodie", "Genesis Hoodie", isVariable = true)
        assertEquals("abc:hoodie", parent.variationGroupId)

        val variant = listing(
            id = "abc:hoodie-m-charcoal",
            title = "Genesis Hoodie - M - Charcoal",
            variationOf = "abc:hoodie",
            specs = listOf(ListingSpec("Size", "M"), ListingSpec("Colour", "Charcoal")),
        )
        assertEquals("abc:hoodie", variant.variationGroupId)

        val variations = ListingVariations(
            activeId = variant.id,
            groupId = "abc:hoodie",
            loading = false,
            choices = listOf(VariationChoice(variant, "M / Charcoal")),
            axes = listOf(
                VariationAxis("Size", listOf(VariationAxisOption("M", variant.id, true))),
                VariationAxis("Colour", listOf(VariationAxisOption("Charcoal", variant.id, true))),
            ),
        )
        assertFalse(variations.loading)
        assertEquals(variant, variations.listingFor("abc:hoodie-m-charcoal"))
        assertNull(variations.listingFor("abc:missing"))
        assertTrue(variations.axes[0].options[0].selected)
        assertNotNull(variations.axes.firstOrNull { it.name == "Colour" })
    }
}
