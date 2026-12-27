package to.iris.market

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

internal class ProfileCollectionsState {
    var expanded by mutableStateOf<String?>(null)
    var editing by mutableStateOf(false)
    var original by mutableStateOf<ProfileCollection?>(null)
    var editTitle by mutableStateOf("")
    var editSelected by mutableStateOf<List<String>>(emptyList())
    val editSelectedSet by derivedStateOf { editSelected.toHashSet() }
    var editSubmitting by mutableStateOf(false)
    var editError by mutableStateOf<String?>(null)
    private var cachedCandidatesKey: List<Any?>? = null
    private var cachedCandidates: List<ProfileCollection.Member> = emptyList()

    fun candidatesFor(feed: ProfileListings?, savedListings: List<Listing>?): List<ProfileCollection.Member> {
        val key = listOf(original?.eventId, feed?.listings, feed?.collections, savedListings)
        if (cachedCandidatesKey == key) return cachedCandidates
        val eligible = (feed?.listings.orEmpty() + savedListings.orEmpty()).filter { it.status == "active" && it.id.startsWith(it.author + ":") }
        val current = feed?.collections?.firstOrNull { it.eventId == original?.eventId } ?: original
        val resolved = (current?.members.orEmpty() + eligible.map { ProfileCollection.Member(it.id, it) }).distinctBy { it.id }
        cachedCandidatesKey = key
        cachedCandidates = resolved
        return resolved
    }

    fun startEdit(collection: ProfileCollection?) {
        original = collection
        editTitle = collection?.title.orEmpty()
        editSelected = collection?.members.orEmpty().map { it.id }
        editSubmitting = false
        editError = null
        editing = true
    }

    fun closeEdit() {
        editing = false
    }
}

@Composable
internal fun rememberProfileCollectionsState(author: String, publicKey: String): ProfileCollectionsState =
    remember(author, publicKey) { ProfileCollectionsState() }

/** Lazily emits profile collections and editor items directly into the parent [LazyVerticalGrid]. */
internal fun LazyGridScope.profileCollectionsItems(
    author: String,
    feed: ProfileListings?,
    state: MarketSnapshot,
    model: MarketModel,
    ui: ProfileCollectionsState,
    open: (Listing) -> Unit,
) {
    val owner = author == state.publicKey && state.canSign && !state.demo
    if (ui.editing && owner) {
        collectionEditorItems(ui, feed, state, model, author)
        return
    }
    item(key = "collections-header", span = { GridItemSpan(maxLineSpan) }) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("Collections", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            if (owner) TextButton(onClick = { ui.startEdit(null) }) { Text("New collection") }
        }
    }
    if (feed?.collectionsError != null) {
        item(key = "collections-error", span = { GridItemSpan(maxLineSpan) }) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(feed.collectionsError, style = MaterialTheme.typography.bodySmall, color = Muted)
                TextButton(onClick = { model.command(JSONObject().put("type", "load_profile").put("author", author)) }) { Text("Retry") }
            }
        }
    } else if (feed?.collections.isNullOrEmpty()) {
        item(key = "collections-empty", span = { GridItemSpan(maxLineSpan) }) {
            Text("No public collections yet.", color = Muted)
        }
    }
    feed?.collections.orEmpty().forEach { collection ->
        val isOpen = ui.expanded == collection.identifier
        item(key = "collection-${collection.identifier}", span = { GridItemSpan(maxLineSpan) }) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    Modifier.fillMaxWidth().clickable {
                        ui.expanded = if (isOpen) null else collection.identifier
                        model.openCollection(author, ui.expanded)
                    }.padding(vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(collection.title, style = MaterialTheme.typography.titleMedium)
                        val count = collection.members.size
                        Text(
                            if (collection.delivery == "queued") "Queued to publish" else "$count ${if (count == 1) "listing" else "listings"}",
                            style = MaterialTheme.typography.bodySmall,
                            color = Muted,
                        )
                    }
                    Icon(if (isOpen) Icons.Filled.ExpandLess else Icons.Filled.ExpandMore, if (isOpen) "Collapse collection" else "Open collection")
                }
                if (isOpen && owner) {
                    TextButton(onClick = { ui.startEdit(collection) }) { Text("Edit collection") }
                }
            }
        }
        if (isOpen) {
            val resolved = collection.members.mapNotNull { it.listing }
            items(resolved, key = { "collection-${collection.identifier}-member-${it.id}" }, span = { GridItemSpan(maxLineSpan) }) { listing ->
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    ListingCard(listing, state.demo, { open(listing) }, { model.save(listing.id) }, compact = true)
                    val seller = state.people[listing.author] ?: PublicPerson.unnamed(listing.author)
                    Text("Listed by ${seller.displayName}", style = MaterialTheme.typography.bodySmall, color = Muted)
                }
            }
            val missing = collection.members.size - resolved.size
            if (missing > 0) {
                item(key = "collection-${collection.identifier}-missing", span = { GridItemSpan(maxLineSpan) }) {
                    Text(
                        if (missing == 1) "1 listing unavailable" else "$missing listings unavailable",
                        style = MaterialTheme.typography.bodySmall,
                        color = Muted,
                    )
                }
            }
        }
        item(key = "collection-${collection.identifier}-divider", span = { GridItemSpan(maxLineSpan) }) {
            HorizontalDivider()
        }
    }
}

private fun LazyGridScope.collectionEditorItems(
    ui: ProfileCollectionsState,
    feed: ProfileListings?,
    state: MarketSnapshot,
    model: MarketModel,
    author: String,
) {
    val original = ui.original
    val candidates = ui.candidatesFor(feed, state.savedListings)
    val selectedSet = ui.editSelectedSet
    val name = ui.editTitle.trim()
    val tooLong = name.codePointCount(0, name.length) > 160

    item(key = "collection-editor-header", span = { GridItemSpan(maxLineSpan) }) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(if (original == null) "New collection" else "Edit collection", style = MaterialTheme.typography.titleMedium)
            OutlinedTextField(ui.editTitle, { ui.editTitle = it }, Modifier.fillMaxWidth(), label = { Text("Collection name") }, singleLine = true, enabled = !ui.editSubmitting)
            if (tooLong) Text("Use a name of 160 characters or fewer.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            Text(
                "Choose from your listings and saved items. Only the items you select will appear in this public collection.",
                style = MaterialTheme.typography.bodyMedium,
                color = Muted,
            )
            if (candidates.isEmpty()) Text("Save a listing or post your own to start a collection.")
        }
    }
    items(candidates, key = { "collection-candidate-${it.id}" }, span = { GridItemSpan(maxLineSpan) }) { member ->
        val checked = member.id in selectedSet
        Row(
            Modifier.fillMaxWidth().toggleable(
                value = checked,
                role = Role.Checkbox,
                enabled = !ui.editSubmitting && (checked || ui.editSelected.size < 64),
                onValueChange = { ui.editSelected = if (checked) ui.editSelected - member.id else ui.editSelected + member.id },
            ).padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Checkbox(checked, onCheckedChange = null)
            Column {
                Text(member.listing?.title ?: "Unavailable listing", style = MaterialTheme.typography.bodyMedium)
                member.listing?.let {
                    val seller = state.people[it.author] ?: PublicPerson.unnamed(it.author)
                    Text(seller.displayName, style = MaterialTheme.typography.bodySmall, color = Muted)
                }
            }
        }
    }
    item(key = "collection-editor-footer", span = { GridItemSpan(maxLineSpan) }) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (ui.editSelected.size == 64) Text("64 listings selected · collection limit reached.", style = MaterialTheme.typography.bodySmall, color = Muted)
            if (feed?.canLoadMore == true) TextButton(
                enabled = !ui.editSubmitting && !feed.loading,
                onClick = { model.command(JSONObject().put("type", "load_more_profile_listings").put("author", author)) },
            ) { Text("Load more of my listings") }
            ui.editError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                TextButton(onClick = ui::closeEdit, enabled = !ui.editSubmitting) { Text("Cancel") }
                Button(enabled = !ui.editSubmitting && name.isNotEmpty() && !tooLong && ui.editSelected.isNotEmpty(), onClick = {
                    val request = JSONObject().put("type", "save_collection").put("title", name).put("listing_ids", JSONArray(ui.editSelected))
                    original?.let { request.put("identifier", it.identifier).put("previous_event_id", it.eventId) }
                    ui.editSubmitting = true
                    ui.editError = null
                    model.saveCollection(author, request, { ui.editSubmitting = false; ui.closeEdit() }, { ui.editSubmitting = false; ui.editError = it })
                }) { Text("Publish collection") }
            }
        }
    }
}
