package to.iris.market

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ViewList
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import org.json.JSONObject
import to.iris.market.core.listingLink

private val LOCAL_INFERENCE_PHASES = setOf(LocalModelPhase.VERIFYING, LocalModelPhase.LOADING, LocalModelPhase.REVIEWING)

private data class BrowseListingStats(
    val matchCount: Int,
    val anyPhotos: Boolean,
    val unavailableCount: Int,
    val hasUnreviewed: Boolean,
)

@Composable
private fun rememberListLayout(): MutableState<Boolean> {
    val context = LocalContext.current
    val prefs = remember(context) { context.getSharedPreferences("market-browse", android.content.Context.MODE_PRIVATE) }
    return remember(prefs) {
        val backing = mutableStateOf(prefs.getBoolean("listLayout", false))
        object : MutableState<Boolean> by backing {
            override var value: Boolean
                get() = backing.value
                set(next) {
                    if (backing.value != next) {
                        backing.value = next
                        prefs.edit().putBoolean("listLayout", next).apply()
                    }
                }
        }
    }
}

@Composable
private fun BrowseViewModeControl(
    selected: Int,
    includeMap: Boolean,
    mapEnabled: Boolean,
    onSelect: (Int) -> Unit,
) {
    val options = buildList {
        add(Triple(Icons.Filled.GridView, "Show as grid", true))
        add(Triple(Icons.AutoMirrored.Filled.ViewList, "Show as list", true))
        if (includeMap) add(Triple(Icons.Filled.Map, "Show map", mapEnabled))
    }
    Surface(color = White, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, Line)) {
        Row(Modifier.padding(3.dp), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
            options.forEachIndexed { index, (icon, description, enabled) ->
                val active = selected == index
                Box(
                    Modifier
                        .size(width = 36.dp, height = 32.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (active) Action else Color.Transparent)
                        .semantics { contentDescription = description }
                        .selectable(selected = active, enabled = enabled, role = Role.Tab) { onSelect(index) },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        icon,
                        contentDescription = null,
                        tint = if (active) OnInk else if (enabled) Muted else Muted.copy(alpha = 0.35f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun BrowseView(state: MarketSnapshot, model: MarketModel, busy: Boolean,
    selected: (Listing) -> Unit, settings: () -> Unit, photoFilter: Boolean?, changePhotoFilter: (Boolean?) -> Unit) {
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    fun dismissKeyboard() {
        focusManager.clearFocus(force = true)
        keyboardController?.hide()
    }
    val scrollDismissKeyboard = remember(focusManager, keyboardController) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (available.y != 0f) dismissKeyboard()
                return Offset.Zero
            }
        }
    }
    var query by remember { mutableStateOf(state.query) }
    // Home, or a page above it, can end a search that wasn't changed here. The box then says so too.
    var asked by remember { mutableStateOf(state.query) }
    LaunchedEffect(state.query) { if (state.query != asked) { asked = state.query; query = state.query } }
    fun editQuery(value: String) {
        if (query.isNotBlank() && value.isBlank()) { asked = ""; model.filter("", state.side) }
        query = value
    }
    // Back leaves a search before it leaves the app.
    BackHandler(query.isNotBlank()) { editQuery("") }
    val showAll = state.showAllResults
    var listLayout by rememberListLayout()
    var showMap by remember { mutableStateOf(false) }
    var sortMenu by remember { mutableStateOf(false) }
    var filtersSheet by remember { mutableStateOf(false) }
    DisposableEffect(Unit) { model.setBrowseVisible(true); onDispose { model.setBrowseVisible(false) } }
    val parsed = state.parsedSettings
    val localModel by model.localModelState.collectAsStateWithLifecycle()
    val localInference = NativeAIReadiness.isLocal(parsed.aiProvider) && localModel.phase in LOCAL_INFERENCE_PHASES
    val localReady = NativeAIReadiness.localReady(localModel.phase)
    val aiSearch = NativeAIReadiness.isOn(parsed.aiEnabled, parsed.aiProvider, parsed.aiModel, parsed.aiBaseUrl, localReady, state.demo)
    val homeFeed = state.homeFilterActive(localReady)
    val canCurate = homeFeed || parsed.aiEnabled && state.aiSearch && state.query.isNotBlank()
    val searching = localInference || state.searchDiscovery?.loading == true || canCurate && busy
    val listingStats = remember(state.listings) {
        var matches = 0
        var photos = false
        var unavailable = 0
        var unreviewed = false
        for (listing in state.listings) {
            if (listing.matchesSearch) matches++
            if (!photos && !listing.imageUrl.isNullOrEmpty()) photos = true
            if (listing.relevanceUnavailable) unavailable++
            if (!unreviewed && listing.externalOrder == null && listing.relevanceShow == null) unreviewed = true
        }
        BrowseListingStats(matches, photos, unavailable, unreviewed)
    }
    val matchCount = if (canCurate) listingStats.matchCount else 0
    val anyPhotos = listingStats.anyPhotos
    val hasUnreviewed = listingStats.hasUnreviewed
    val unavailableCount = listingStats.unavailableCount
    val photoChoice = NativePhotoFilter.resolved(photoFilter, searching || state.status == "Connecting") { anyPhotos }
    val wantsPhotos = NativePhotoFilter.wantsPhotos(photoChoice,state.query,state.side,showMap)
    // A failed Home review never leaves the feed empty: fall back to every listing, as Show all would.
    val homeFallback = homeFeed && state.error != null
    val onlyMatches = canCurate && !showAll && !homeFallback
    val hasMatching = if (onlyMatches) listingStats.matchCount > 0 else state.listings.isNotEmpty()
    val loadingListings = NativePhotoFilter.loading(state.loadingListings, searching, state.query.isBlank()) && !state.demo
    val order = remember { FeedOrder() }
    val orderKey = listOf(state.query, state.side, state.sort, showAll, state.networkOnly, photoFilter, showMap, state.feedOrder).joinToString("|")
    val visibleListings = remember(state.listings, orderKey, onlyMatches, wantsPhotos) {
        val eligible = if (!onlyMatches && !wantsPhotos) state.listings else state.listings.filter { listing ->
            (!onlyMatches || listing.matchesSearch) && NativePhotoFilter.includes(listing.imageUrl,photoChoice,state.query,state.side,showMap,listing.isBitcoinOffer || listing.isTransport || listing.mine)
        }
        order.arrange(eligible, orderKey, { it.id }, { it.justPosted && state.query.isBlank() })
    }
    val mappedCount = remember(visibleListings) { visibleListings.count { it.hasMapLocation() } }
    val mapFitKey = "${state.query}|${state.side}|${state.networkOnly}|$onlyMatches|$wantsPhotos"
    Box(Modifier.fillMaxSize().pointerInput(Unit) { detectTapGestures(onTap = { dismissKeyboard() }) }) {
    LazyVerticalGrid(columns = listingColumns(listLayout), horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp), contentPadding = PaddingValues(start=22.dp,end=22.dp,bottom=90.dp),
        modifier = Modifier.fillMaxSize().nestedScroll(scrollDismissKeyboard)) {
        item(span = { GridItemSpan(maxLineSpan) }) {
            Column {
                Spacer(Modifier.height(14.dp))
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(if (state.query.isBlank()) "Listings" else "Search results", style = MaterialTheme.typography.headlineMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Box {
                        IconButton(onClick = { dismissKeyboard(); sortMenu = true }, modifier = Modifier.size(38.dp)) { Icon(Icons.Filled.Sort,"Sort listings",tint=Forest) }
                        DropdownMenu(expanded=sortMenu,onDismissRequest={sortMenu=false}) {
                            listOf("suggested" to "Relevance", "newest" to "Newest").forEach { (value,label) -> DropdownMenuItem(text={Text(label)},onClick={model.command(JSONObject().put("type","set_sort").put("sort",value));sortMenu=false}) }
                        }
                    }
                    BrowseViewModeControl(
                        selected = if (showMap && !state.demo) 2 else if (listLayout) 1 else 0,
                        includeMap = true,
                        mapEnabled = !state.demo,
                        onSelect = { mode ->
                            dismissKeyboard()
                            when (mode) {
                                0 -> { showMap = false; listLayout = false }
                                1 -> { showMap = false; listLayout = true }
                                2 -> if (!state.demo) showMap = true
                            }
                        },
                    )
                    IconButton(onClick = { dismissKeyboard(); model.action("refresh") }, enabled = !busy, modifier = Modifier.size(38.dp)) { Icon(Icons.Filled.Refresh, "Refresh listings", tint=Forest,modifier=Modifier.size(21.dp)) }
                }
                Spacer(Modifier.height(16.dp))
                OutlinedTextField(value = query, onValueChange = ::editQuery, placeholder = { Text("Search listings") },
                    leadingIcon = { Icon(Icons.Filled.Search, null, tint = Forest) },
                    trailingIcon = { Row(verticalAlignment = Alignment.CenterVertically) {
                        if(query.isNotBlank()) IconButton(onClick={editQuery("")},modifier=Modifier.size(36.dp)) { Icon(Icons.Filled.Close,"Clear search") }
                    } },
                    keyboardOptions=KeyboardOptions(imeAction=ImeAction.Search), keyboardActions=KeyboardActions(onSearch={
                        dismissKeyboard()
                        when(NativeAIReadiness.searchAction(!showAll&&parsed.aiEnabled,aiSearch,busy,localInference,query)) {
                            NativeAISearchAction.WAIT -> Unit
                            NativeAISearchAction.SETTINGS -> settings()
                            NativeAISearchAction.AI -> { asked = query; model.searchAI(query,state.side) }
                            NativeAISearchAction.TEXT -> { asked = query; model.filter(query,state.side) }
                        }
                    }),
                    singleLine = true, shape = RoundedCornerShape(18.dp), modifier = Modifier.fillMaxWidth(),
                    colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Forest,
                        unfocusedContainerColor = White, focusedContainerColor = White))
                if(NativeAIReadiness.isLocal(parsed.aiProvider)&&!localModel.available&&!localInference) {
                    Text("The on-device model is not ready. Open AI settings to download or check it.",color=Muted,style=MaterialTheme.typography.bodySmall)
                }
                if(searching) Column(Modifier.fillMaxWidth()) {
                    if(localModel.phase==LocalModelPhase.REVIEWING && localModel.total>0) {
                        LinearProgressIndicator(progress={localModel.reviewed.toFloat()/localModel.total},modifier=Modifier.fillMaxWidth())
                    }
                    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                        Text(when(localModel.phase) {
                            LocalModelPhase.VERIFYING -> "Checking model"
                            LocalModelPhase.LOADING -> "Loading model"
                            else -> "Searching…"
                        },Modifier.weight(1f),color=Muted,style=MaterialTheme.typography.bodySmall)
                        TextButton(onClick=model::cancelLocalAI) { Icon(Icons.Filled.Stop,null,Modifier.size(16.dp));Spacer(Modifier.width(6.dp));Text("Stop") }
                    }
                }
                Spacer(Modifier.height(14.dp))
                Row(Modifier.fillMaxWidth(),horizontalArrangement = Arrangement.spacedBy(8.dp),verticalAlignment=Alignment.CenterVertically) {
                    listOf("offer" to "Selling", "request" to "Buying").forEach { (value,label) ->
                        FilterChip(selected = state.side == value, onClick = { dismissKeyboard(); model.filter(state.query, value, state.aiSearch) }, label = { Text(label) },
                            leadingIcon = if (state.side == value) {{ Icon(Icons.Filled.Check, null, Modifier.size(16.dp)) }} else null,
                            shape = CircleShape, colors = FilterChipDefaults.filterChipColors(selectedContainerColor = Action,
                                selectedLabelColor = OnInk, selectedLeadingIconColor = OnInk), border = FilterChipDefaults.filterChipBorder(
                                enabled=true, selected=state.side==value, borderColor=Line, selectedBorderColor=Action))
                    }
                    Spacer(Modifier.weight(1f))
                    // On a phone held sideways the add button floats over the end of this row.
                    val sideways=LocalConfiguration.current.screenHeightDp<480
                    TextButton(onClick={ dismissKeyboard(); filtersSheet=true },modifier=Modifier.padding(end=if(sideways) 72.dp else 0.dp).testTag("listingFilters")) {
                        val active=listOf(wantsPhotos,canCurate && !showAll,!state.demo && state.networkOnly).count {it}
                        Text(if(active==0) "Filters" else "Filters ($active)")
                    }
                }
                if (parsed.aiEnabled) Surface(color = Mint, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth().padding(top = 5.dp)) {
                    Row(Modifier.padding(start = 12.dp, end = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                        if(canCurate) Icon(Icons.Filled.AutoAwesome, null, Modifier.size(16.dp), tint = Forest)
                        Spacer(Modifier.width(8.dp))
                        if(canCurate) Text(if (state.error != null) "Search paused" else if (loadingListings && visibleListings.isEmpty()) "Loading…" else if (matchCount == 0 && (state.searchDiscovery?.hasMore == true || hasUnreviewed)) "No matches yet" else "$matchCount ${if (matchCount == 1) "match" else "matches"}",
                            Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = Forest)
                        if(!canCurate) Spacer(Modifier.weight(1f))
                        TextButton(onClick={ dismissKeyboard(); if(showAll && !aiSearch) settings() else model.selectResultView(!showAll) }, modifier=Modifier.testTag("resultView")) {
                            Text(if(showAll) "Show AI selected" else "Show all")
                        }
                    }
                }
                if (canCurate && unavailableCount > 0) {
                    Text("AI couldn’t review $unavailableCount listings. Choose Show all to search by text.", style=MaterialTheme.typography.bodySmall,color=Muted)
                }
                if (state.error != null) Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                    Text("Couldn’t complete that action.",color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall,modifier=Modifier.weight(1f))
                    TextButton(onClick={ dismissKeyboard(); settings() }) { Text("Settings") }
                }
            }
        }
        if (showMap && !state.demo) item(span={GridItemSpan(maxLineSpan)}) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val mapSummary = when {
                    visibleListings.isEmpty() && state.status.startsWith("Offline") -> "You’re offline · only saved listings are available."
                    visibleListings.isEmpty() && loadingListings -> "Loading listings…"
                    visibleListings.isEmpty() && (!(canCurate && !showAll) || homeFallback) && !searching && state.networkOnly -> "No listings from people in your network."
                    visibleListings.isEmpty() -> if (searching) "" else if (state.query.isBlank()) "No listings yet." else "No matching listings."
                    mappedCount == 0 -> if (visibleListings.size == 1) "This listing doesn’t have a map location." else "None of these ${visibleListings.size} listings have a map location."
                    mappedCount < visibleListings.size -> "$mappedCount of ${visibleListings.size} listings have a map location."
                    else -> "$mappedCount ${if (mappedCount == 1) "listing" else "listings"} on map."
                }
                if (mapSummary.isNotEmpty()) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(mapSummary, color = Muted, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f).testTag("mapResultSummary"))
                    if (visibleListings.isEmpty() && !loadingListings && (!(canCurate && !showAll) || homeFallback) && !searching && state.networkOnly) {
                        TextButton(onClick = { model.filter(state.query, state.side, state.aiSearch, networkOnly = false, remembered = true) }) { Text("Show everyone") }
                    }
                }
                MarketMapView(visibleListings, { dismissKeyboard(); selected(it) }, Modifier.fillMaxWidth().height(440.dp).clip(RoundedCornerShape(20.dp)), fitKey = mapFitKey) { cells -> model.command(JSONObject().put("type","set_map_area").put("cells",cells)) }
            }
        }
        if (!showMap && visibleListings.isEmpty() && loadingListings) item(span={GridItemSpan(maxLineSpan)}) {
            Column(Modifier.fillMaxWidth().padding(vertical = 90.dp).testTag("loadingListings"), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
                CircularProgressIndicator(Modifier.size(30.dp), strokeWidth = 3.dp)
                Text("Loading listings…", color = Muted)
            }
        } else if (!showMap && visibleListings.isEmpty() && wantsPhotos && hasMatching) item(span={GridItemSpan(maxLineSpan)}) {
            // The photo filter starts on, so say so instead of claiming there is nothing here.
            EmptyView("No listings with photos", "There are listings without photos.", Icons.Filled.Photo, "Show them") { changePhotoFilter(false) }
        } else if (!showMap && visibleListings.isEmpty() && !state.demo && state.status.startsWith("Offline")) item(span={GridItemSpan(maxLineSpan)}) {
            EmptyView("You’re offline", "No message servers are set up, so only saved listings are available. Add a server in Settings under Connection details.", Icons.Filled.CloudOff)
        } else if (!showMap && visibleListings.isEmpty() && (!(canCurate && !showAll) || homeFallback) && !searching && !state.demo && state.networkOnly) item(span={GridItemSpan(maxLineSpan)}) {
            EmptyView(if(state.query.isBlank()) "No listings yet" else "No matches", "Only showing listings from people in your network.", Icons.Filled.Storefront, "Show everyone") {
                model.filter(state.query, state.side, state.aiSearch, networkOnly=false, remembered = true)
            }
        } else if (!showMap && visibleListings.isEmpty()) item(span={GridItemSpan(maxLineSpan)}) {
            EmptyView(if(canCurate && !showAll && state.error != null) "Search paused" else if(searching || canCurate && !showAll && (state.searchDiscovery?.hasMore == true || hasUnreviewed)) "No matches yet" else if(canCurate && !showAll) "No matching listings" else if(state.query.isBlank()) "No listings yet" else "No matches",
                if(canCurate && !showAll && state.error != null) "Check your AI settings, then try again." else if(searching) "New matches appear here as they arrive." else if(canCurate && !showAll && (state.searchDiscovery?.hasMore == true || hasUnreviewed)) "Load more to keep searching, or choose Show all." else if(canCurate && !showAll) "Choose Show all or change your AI settings." else if(state.query.isBlank()) "Sell something or post what you want to buy." else "Try a different search or clear the filters.",
                Icons.Filled.Storefront)
        }
        if(!showMap) items(visibleListings, key={it.id}) { listing ->
            DisposableEffect(listing.id) { order.appeared(listing.id); onDispose { order.disappeared(listing.id) } }
            ListingCard(listing, state.demo, { dismissKeyboard(); selected(listing) }, {model.save(listing.id)}, compact=listLayout)
        }
        // A list this short says what it leaves out.
        if (!showMap && visibleListings.size in 1..7 && (!(canCurate && !showAll) || homeFallback) && !searching && !state.demo && state.networkOnly) item(span={GridItemSpan(maxLineSpan)}) {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Text("Only showing listings from people in your network.", color = Muted, style = MaterialTheme.typography.bodySmall)
                TextButton(onClick = { model.filter(state.query, state.side, state.aiSearch, networkOnly = false, remembered = true) }, modifier = Modifier.testTag("showEveryoneToo")) { Text("Show everyone") }
            }
        }
        if(!showMap && !(loadingListings && visibleListings.isEmpty()) && (state.searchDiscovery?.hasMore == true || canCurate && hasUnreviewed)) item(span={GridItemSpan(maxLineSpan)}) {
            OutlinedButton(onClick=model::continueSearch,enabled=!searching&&!busy,modifier=Modifier.fillMaxWidth().height(52.dp).testTag("loadMoreListings")) { Text(if(searching) "Loading…" else "Load more", fontWeight = FontWeight.SemiBold) }
        }
    }
    }
    if(filtersSheet) MarketSheet({ filtersSheet = false }, whole = false) {
        var homeEnabled by remember { mutableStateOf(parsed.aiCurateFeedDefaultTrue) }
        var homePrompt by remember { mutableStateOf(parsed.aiInterests) }
        Column(Modifier.fillMaxWidth().imePadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal=24.dp).padding(bottom=24.dp).testTag("listingFiltersSheet")) {
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                Text("Filters",style=MaterialTheme.typography.headlineSmall,modifier=Modifier.weight(1f))
                TextButton(onClick={model.saveHomeFilter(homeEnabled,homePrompt);filtersSheet=false}) { Text("Done") }
            }
            if(canCurate && !showAll) Text("AI selection is on.", style=MaterialTheme.typography.bodySmall, color=Muted)
            if(state.relatedSearchTerms.isNotEmpty()) {
                Text("Also searched for",style=MaterialTheme.typography.titleSmall)
                Text(state.relatedSearchTerms.joinToString(" · "),modifier=Modifier.padding(bottom=12.dp))
            }
            if (!state.demo) Row(Modifier.fillMaxWidth(), verticalAlignment=Alignment.CenterVertically) {
                Text("In my network", modifier=Modifier.weight(1f))
                Switch(checked=state.networkOnly, onCheckedChange={model.filter(state.query, state.side, state.aiSearch, networkOnly=it, remembered = true)},
                    modifier=Modifier.semantics { contentDescription="In my network" }.testTag("networkFilter"))
            }
            if (parsed.aiProvider == CompactSearchFiles.PROVIDER) {
                Text("Compact search reviews submitted searches. Home shows all listings.", style=MaterialTheme.typography.bodySmall, color=Muted)
            } else {
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
                Text("Home feed",modifier=Modifier.weight(1f))
                Switch(checked=homeEnabled,onCheckedChange={homeEnabled=it},modifier=Modifier.testTag("homeFeedFilter"))
            }
            OutlinedTextField(value=homePrompt,onValueChange={homePrompt=it.take(1000)},label={Text("What would you like to see?")},
                minLines=3,maxLines=6,modifier=Modifier.fillMaxWidth().testTag("homeFeedPrompt"))
            Text("Uses your selected AI when enabled. Search keeps its own query.",style=MaterialTheme.typography.bodySmall,color=Muted,modifier=Modifier.padding(vertical=8.dp))
            }
            Surface(color=MaterialTheme.colorScheme.surfaceContainerLow,shape=RoundedCornerShape(16.dp),modifier=Modifier.padding(vertical=16.dp)) {
                Row(Modifier.fillMaxWidth().padding(horizontal=16.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically) {
                    Text("Has photos",style=MaterialTheme.typography.bodyLarge,modifier=Modifier.weight(1f))
                    Switch(checked=wantsPhotos,onCheckedChange=changePhotoFilter,
                        modifier=Modifier.semantics { contentDescription="Has photos" }.testTag("hasPhotosFilter"))
                }
            }
            TextButton(onClick={filtersSheet=false;settings()}) { Text("AI settings") }
            TextButton(onClick={
                changePhotoFilter(null)
                if (!state.networkOnly) model.filter(state.query, state.side, state.aiSearch, networkOnly=true, remembered = true)
            },enabled=photoFilter!=null || !state.networkOnly,modifier=Modifier.testTag("resetPhotoFilter")) {
                Text("Reset")
            }
        }
    }
}

@Composable fun ListingCard(listing: Listing, demo: Boolean, open: () -> Unit, save: () -> Unit, compact:Boolean=false) {
    val art: @Composable (Modifier) -> Unit = { modifier ->
        Box(modifier.clip(RoundedCornerShape(20.dp))) {
            ListingArt(listing, demo, Modifier.fillMaxSize(), edge = if (compact) 260 else 480)
            IconButton(onClick=save, modifier=Modifier.align(Alignment.TopEnd).padding(7.dp).size(34.dp)
                .background(White.copy(alpha=.92f),CircleShape)) {
                Icon(if(listing.saved) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder,
                    if(listing.saved) "Unsave ${listing.title}" else "Save ${listing.title}", tint=Ink, modifier=Modifier.size(20.dp))
            }
            if(!compact && listing.side == "request") Surface(color=Action, shape=CircleShape,
                modifier=Modifier.align(Alignment.BottomStart).padding(9.dp)) {
                Text("BUYING", color=OnInk, style=MaterialTheme.typography.labelSmall,
                    letterSpacing=1.sp,modifier=Modifier.padding(horizontal=9.dp,vertical=4.dp))
            }
        }
    }
    val labels: @Composable () -> Unit = {
        val reading = if (listing.externalOrder == null) rememberTranslation(listOf(listing.title), listing.title + "\n" + listing.description)
            else ReadingTranslation(listOf(listing.title))
        Text(reading.text.first(), fontWeight=FontWeight.Medium, fontSize=15.sp, lineHeight=20.sp,maxLines=2,overflow=TextOverflow.Ellipsis)
        TranslationControl(reading)
        Spacer(Modifier.height(5.dp))
        Row(verticalAlignment=Alignment.CenterVertically) {
            Text(listing.displayPrice, fontSize=17.sp, fontWeight=FontWeight.Bold)
            if(listing.side == "request" && listing.price.isNotBlank() && !listing.isBitcoinOffer) Text(" budget", fontSize=11.sp,color=Muted)
        }
        listing.externalOrder?.let { Text(it.methods,color=Muted,style=MaterialTheme.typography.bodySmall,maxLines=1,overflow=TextOverflow.Ellipsis) }
        listing.escrow?.bitcoinTerms?.let { Text(it,color=Muted,style=MaterialTheme.typography.bodySmall) }
        if(listing.placeLabel.isNotBlank()) Row(verticalAlignment=Alignment.CenterVertically,modifier=Modifier.padding(top=5.dp)) {
            Icon(Icons.Filled.LocationOn,null,Modifier.size(12.dp),tint=Muted); Spacer(Modifier.width(3.dp))
            Text(listing.placeLabel,color=Muted,fontSize=12.sp,maxLines=1,overflow=TextOverflow.Ellipsis)
        }
        listing.relevance?.takeIf { it.isNotBlank() }?.let {
            Text(it,color=Forest,fontSize=11.sp,maxLines=2,modifier=Modifier.padding(top=5.dp))
        }
    }
    val clickable=Modifier.fillMaxWidth().clickable(onClick=open)
    if(compact) Row(clickable,verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
        art(Modifier.size(86.dp)); Column(Modifier.weight(1f)) { labels() }
    } else Column(clickable) { art(Modifier.fillMaxWidth().aspectRatio(1f)); Spacer(Modifier.height(10.dp)); labels() }

}

/** A phone held sideways, or a tablet, fits more next to each other, so whole listings stay on the screen. */
@Composable private fun listingColumns(list: Boolean): GridCells {
    val width = LocalConfiguration.current.screenWidthDp
    return GridCells.Fixed(if (list) maxOf(1, width / 440) else maxOf(2, width / 220))
}

@Composable fun SavedView(state: MarketSnapshot, model: MarketModel, selected: (Listing)->Unit) {
    var listLayout by rememberListLayout()
    val saved = remember(state.savedListings, state.listings) { state.savedListings ?: state.listings.filter { it.saved } }
    LazyVerticalGrid(columns=listingColumns(listLayout),horizontalArrangement=Arrangement.spacedBy(14.dp),verticalArrangement=Arrangement.spacedBy(20.dp),
        contentPadding=PaddingValues(start=22.dp,end=22.dp,bottom=90.dp)) {
        item(span={GridItemSpan(maxLineSpan)}) {
            Column(Modifier.padding(top=16.dp,bottom=10.dp)) {
                Row(verticalAlignment=Alignment.CenterVertically) {
                    Text("Saved listings",style=MaterialTheme.typography.headlineMedium,modifier=Modifier.weight(1f))
                    BrowseViewModeControl(selected = if (listLayout) 1 else 0, includeMap = false, mapEnabled = false, onSelect = { listLayout = it == 1 })
                }
            }
        }
        if(saved.isEmpty()) item(span={GridItemSpan(maxLineSpan)}) {
            EmptyView("No saved listings","Tap the heart on a listing to keep it here.",Icons.Filled.Favorite)
        }
        items(saved,key={it.id}) { item -> ListingCard(item,state.demo,{selected(item)},{model.save(item.id)},compact=listLayout) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable fun ListingDetail(listing: Listing, demo: Boolean, model: MarketModel, busy: Boolean, person: PublicPerson?, openProfile:(String)->Unit, buy:()->Unit, viewBasket:(()->Unit)?=null, variations: ListingVariations? = null, justPublished: Boolean = false, close: () -> Unit = {}, onSelectVariation: ((Listing) -> Unit)? = null) {
    val clipboard=LocalClipboardManager.current
    val context=LocalContext.current
    val link=remember(listing.id,demo) { if(demo||listing.externalOrder!=null) null else runCatching { listingLink(listing.id) }.getOrNull() }
    val share={ link?.let { context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_SUBJECT,listing.title).putExtra(Intent.EXTRA_TEXT,it),"Share listing")) }; Unit }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(listing.id) {
        if (listing.variationGroupId != null) model.loadVariations(listing.id)
    }
    DisposableEffect(listing.variationGroupId) {
        val groupId = listing.variationGroupId
        onDispose {
            if (groupId != null) model.closeVariations(groupId)
        }
    }
    DisposableEffect(listing.id, listing.mine) {
        if (listing.mine) {
            onDispose {}
        } else {
            model.recordListingView(listing.id)
            var activeMs = 0L
            var resumedAt = if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) SystemClock.elapsedRealtime() else 0L
            val pause = {
                if (resumedAt > 0L) {
                    activeMs = (activeMs + (SystemClock.elapsedRealtime() - resumedAt).coerceAtLeast(0L)).coerceAtMost(45_000L)
                    resumedAt = 0L
                }
            }
            val observer = LifecycleEventObserver { _, event ->
                when (event) {
                    Lifecycle.Event.ON_RESUME -> if (resumedAt == 0L) resumedAt = SystemClock.elapsedRealtime()
                    Lifecycle.Event.ON_PAUSE, Lifecycle.Event.ON_STOP -> pause()
                    else -> Unit
                }
            }
            lifecycle.addObserver(observer)
            onDispose {
                lifecycle.removeObserver(observer)
                pause()
                if (activeMs >= 4_000L) model.recordListingView(listing.id, activeMs)
            }
        }
    }
    var showEscrow by remember(listing.id) { mutableStateOf(false) }
    // Whoever has already sent an offer comes back to that one instead of a new form.
    val snapshotState = model.state.collectAsStateWithLifecycle()
    val snapshot = snapshotState.value
    val sentOffer by remember(listing.id) { derivedStateOf { snapshotState.value.run { unorderedTrades.firstOrNull { !it.past && it.listing.removePrefix("30402:")==listing.id && it.participants[2]!=publicKey }?.id } } }
    var openedOffer by remember(listing.id) { mutableStateOf<String?>(null) }
    if(showEscrow) EscrowDialog(model,listing.id.takeIf { openedOffer==null },openedOffer){showEscrow=false}
    var editing by remember(listing.id) { mutableStateOf(false) }
    // News about posting it is old once its owner changed it.
    var edited by remember(listing.id) { mutableStateOf(false) }
    if(editing) ListingEditView(listing,model,busy,saved={ editing=false;edited=true }) { editing=false }
    val gone=!listing.mine&&snapshot.isGone(listing.id)
    val buyable=!listing.mine&&!gone&&listing.side=="offer"&&!listing.isBitcoinOffer&&listing.externalOrder==null
    Column(Modifier.fillMaxWidth()) {
    Column(Modifier.weight(1f,fill=false).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal=24.dp).padding(bottom=if(buyable)16.dp else 30.dp)) {
        if(justPublished&&!edited&&listing.mine) ListingIsLive(snapshot,waiting=listing.delivery=="queued")
        if(gone) Surface(Modifier.fillMaxWidth().padding(bottom=16.dp).testTag("listingGone"),color=MaterialTheme.colorScheme.surfaceContainerHighest,shape=RoundedCornerShape(18.dp)) {
            Column(Modifier.padding(16.dp),verticalArrangement=Arrangement.spacedBy(4.dp)) {
                Text("No longer available",fontWeight=FontWeight.SemiBold)
                Text("You can still message ${snapshot.person(listing.author).displayName}.",color=Muted,style=MaterialTheme.typography.bodyMedium)
            }
        }
        if(listing.externalOrder==null) key(listing.id) { ListingPhotosView(listing,demo) }
        Spacer(Modifier.height(14.dp))
        Row(Modifier.fillMaxWidth().heightIn(min=48.dp),verticalAlignment=Alignment.CenterVertically) {
            Text(if(listing.isBitcoinOffer) (if(listing.side=="request") "BUYING BITCOIN" else "SELLING BITCOIN") else if(listing.side=="request") "BUYING" else listing.kindLabel.uppercase(),Modifier.weight(1f),color=Forest,style=MaterialTheme.typography.labelSmall,letterSpacing=1.5.sp)
            if(link!=null&&!listing.mine) IconButton(onClick=share,modifier=Modifier.testTag("shareListing")) { Icon(Icons.Filled.Share,"Share listing") }
        }
        val fields = listOf(listing.title, listing.description)
        val reading = if (listing.externalOrder == null) rememberTranslation(fields) else ReadingTranslation(fields)
        Spacer(Modifier.height(8.dp));Text(reading.text.first(),style=MaterialTheme.typography.headlineMedium)
        TranslationControl(reading)
        Spacer(Modifier.height(9.dp));Text(listing.displayPrice,fontSize=29.sp,fontWeight=FontWeight.SemiBold)
        if(listing.isGoodsOffer)listing.deliveryCost?.let { Text(it.sentence,Modifier.testTag("listingDeliveryCost"),color=Muted) }
        if (variations != null && variations.choices.isNotEmpty() && onSelectVariation != null) {
            ListingVariationsSection(variations, listing, onSelectVariation)
        }
        listing.escrow?.bitcoinTerms?.let { Text(it,color=Muted,style=MaterialTheme.typography.bodySmall) }
        if(listing.placeLabel.isNotBlank()) Row(Modifier.padding(top=12.dp),verticalAlignment=Alignment.CenterVertically) {
            Icon(Icons.Filled.LocationOn,null,Modifier.size(17.dp),tint=Muted);Spacer(Modifier.width(5.dp));Text(listing.placeLabel,color=Muted)
        }
        val protection=listing.protection
        if(!demo&&!gone&&protection!=null) Row(Modifier.padding(top=12.dp,bottom=6.dp).testTag("protectedPaymentAvailable")) {
            Icon(Icons.Filled.VerifiedUser,null,Modifier.size(18.dp),tint=Forest);Spacer(Modifier.width(7.dp))
            Column { Text(if(listing.mine) "You offer protected payment" else "Protected payment available",fontWeight=FontWeight.SemiBold,style=MaterialTheme.typography.bodyMedium);Text(protection,color=Muted,style=MaterialTheme.typography.bodyMedium) }
        }
        var expiryNow by remember(listing.id) { mutableLongStateOf(System.currentTimeMillis()/1000) }
        if (listing.expiresAt != null) {
            LaunchedEffect(listing.id, listing.expiresAt, lifecycle) {
                lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                    while (true) {
                        expiryNow = System.currentTimeMillis() / 1000
                        kotlinx.coroutines.delay(60_000)
                    }
                }
            }
        }
        Text(NativeListingExpiry.detail(listing.expiresAt,expiryNow),color=Muted,style=MaterialTheme.typography.bodySmall,modifier=Modifier.testTag("listingExpiryDetail"))
        if(listing.externalOrder!=null) Text(listing.externalOrder.platform, color=Muted)
        else TextButton(onClick={openProfile(listing.author)},modifier=Modifier.fillMaxWidth().padding(top=12.dp).semantics { contentDescription = "View author" }) {
            UserRow(person ?: PublicPerson.unnamed(listing.author))
        }
        Spacer(Modifier.height(22.dp));HorizontalDivider(color=Line);Spacer(Modifier.height(21.dp))
        if(listing.externalOrder!=null) Text(listing.description)
        else { ListingDescription(reading.text[1]); ReviewsView(if(listing.aboutPerson)listing.author else listing.reviewAddress,model,product=!listing.aboutPerson) }
        Spacer(Modifier.height(24.dp))
        if(demo) Text("Sample listing · Preview stays on this device.",color=Muted,style=MaterialTheme.typography.bodySmall)
        else if(listing.mine) Text(if(listing.delivery == "queued") "Your listing · Waiting to send" else if(listing.delivery == "failed") "Your listing · Not sent" else "Your listing",color=Muted,style=MaterialTheme.typography.bodySmall)
        Spacer(Modifier.height(14.dp))
        if(listing.mine&&!demo) OwnListingActions(share.takeIf { link!=null },busy,edit={ editing=true }.takeIf { !listing.isBitcoinOffer }) { model.command(JSONObject().put("type","close").put("id",listing.id),close) }
        else Row(horizontalArrangement=Arrangement.spacedBy(10.dp)) {
            OutlinedButton(onClick={model.save(listing.id)},modifier=Modifier.weight(1f).height(51.dp),shape=RoundedCornerShape(15.dp)) {
                Icon(if(listing.saved) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder,null,Modifier.size(18.dp));Spacer(Modifier.width(6.dp))
                Text(if(listing.saved) "Saved" else "Save")
            }
            if(listing.externalOrder!=null) OutlinedButton(onClick={clipboard.setText(AnnotatedString(listing.externalOrder.link))},modifier=Modifier.weight(1f).height(51.dp)) { Text("Copy link") }
            else if(listing.isBitcoinOffer||listing.side!="offer") Button(enabled=!busy&&!demo&&!listing.mine,onClick={ model.openConversation(listing.author,listing.id) },modifier=Modifier.weight(1.35f).height(51.dp),shape=RoundedCornerShape(15.dp)) {
                Text(if(!listing.isBitcoinOffer) "Respond" else if(listing.side=="offer") "Message seller" else "Message buyer")
            }
        }
        if(!listing.mine && !demo && listing.side=="offer" && !listing.isBitcoinOffer) TextButton(enabled=!busy,onClick={
            model.openConversation(listing.author,listing.id)
        },modifier=Modifier.fillMaxWidth()) { Text(if (NativeTransportType.classify(listing.tags) == null) "Message seller" else "Message") }
        if (!demo && !gone && !listing.mine && listing.externalOrder == null && listing.side == "offer")
            key(listing.id, model.state.value.publicKey) { MerchantNoticeButton(listing.id, model) }
        if(!listing.mine && !demo && !gone && listing.escrow!=null && (listing.isBitcoinOffer || listing.side=="request") && snapshot.escrowUi)
            OutlinedButton(onClick={openedOffer=sentOffer;showEscrow=true},modifier=Modifier.fillMaxWidth()){Text(if(sentOffer==null)"Arrange protected payment" else "See your protected payment")}
    }
    // Buying stays in reach however long the page is, as on iPhone.
    if(buyable) {
        HorizontalDivider(color=Line)
        // Side by side the words would be cut off for people with large text.
        val large=androidx.compose.ui.platform.LocalDensity.current.fontScale>1.3f
        BuyingBar(large) { side ->
            val transport=NativeTransportType.classify(listing.tags)
            // A basket orders several listings from one seller together.
            if(!demo&&transport==null&&listing.price.isNotBlank()) {
                val inBasket=snapshot.basket.any { group -> group.items.any { it.listing.id==listing.id } }
                OutlinedButton(enabled=if(inBasket) viewBasket!=null else !busy,onClick={
                    if(inBasket) viewBasket?.invoke() else model.command(JSONObject().put("type","add_to_basket").put("id",listing.id))
                },modifier=side(1.2f).heightIn(min=51.dp),shape=RoundedCornerShape(15.dp),contentPadding=PaddingValues(horizontal=10.dp)) {
                    Icon(Icons.Filled.ShoppingBasket,null,Modifier.size(18.dp));Spacer(Modifier.width(6.dp))
                    Text(if(!inBasket) "Add to basket" else if(viewBasket!=null) "View basket" else "In basket",maxLines=1)
                }
            } else Text(listing.displayPrice,side(1f),fontSize=20.sp,fontWeight=FontWeight.SemiBold,maxLines=1,overflow=TextOverflow.Ellipsis)
            Button(enabled=!busy&&!demo,onClick=buy,modifier=side(1f).heightIn(min=51.dp).testTag("buyListing"),shape=RoundedCornerShape(15.dp)) { Text(transport?.requestLabel ?: "Buy") }
        }
    }
    }
}

@Composable private fun BuyingBar(stacked: Boolean, content: @Composable (side: (Float) -> Modifier) -> Unit) {
    val around = Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 24.dp, vertical = 12.dp)
    if (stacked) Column(around, verticalArrangement = Arrangement.spacedBy(8.dp)) { content { Modifier.fillMaxWidth() } }
    else Row(around, horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) { content { Modifier.weight(it) } }
}

/** Whoever posts it does not claim more than the servers have confirmed. */
@Composable private fun ListingIsLive(state: MarketSnapshot, waiting: Boolean) = Surface(Modifier.fillMaxWidth().padding(bottom = 16.dp).testTag("listingIsLive"), color = Mint, shape = RoundedCornerShape(18.dp)) {
    Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(if (waiting) Icons.Filled.Schedule else Icons.Filled.CheckCircle, null, tint = Forest)
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(if (waiting) "Sending your listing…" else "Your listing is live", fontWeight = FontWeight.SemiBold)
            Text(if (waiting) "It goes out as soon as you’re connected. You can leave this page." else if (state.people[state.publicKey]?.connection?.distance == null) "Share it with the people you want to reach. Others find it once someone in their network follows you." else "Orders and questions arrive in your inbox.", color = Muted, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable private fun OwnListingActions(share: (() -> Unit)?, busy: Boolean, edit: (() -> Unit)?, close: () -> Unit) {
    var closing by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        if (share != null) MarketButton("Share listing", Modifier.testTag("shareOwnListing"), onClick = share)
        if (edit != null) { Spacer(Modifier.height(10.dp)); MarketButton("Edit listing", Modifier.testTag("editListing"), primary = false, enabled = !busy, onClick = edit) }
        TextButton({ closing = true }, enabled = !busy) { Text("Mark as unavailable") }
    }
    if (closing) AlertDialog({ closing = false }, title = { Text("Mark this listing as unavailable?") }, text = { Text("People can no longer order it. Orders you already have stay open.") },
        confirmButton = { TextButton({ closing = false; close() }) { Text("Mark as unavailable") } }, dismissButton = { TextButton({ closing = false }) { Text("Cancel") } })
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ListingVariationsSection(
    variations: ListingVariations,
    current: Listing,
    onSelect: (Listing) -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().padding(top = 14.dp).testTag("listingVariations"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        val chipColors = FilterChipDefaults.filterChipColors(
            selectedContainerColor = Action,
            selectedLabelColor = OnInk,
        )
        val chipBorder = FilterChipDefaults.filterChipBorder(
            enabled = true,
            selected = false,
            borderColor = Line,
            selectedBorderColor = Action,
        )
        if (variations.axes.isNotEmpty()) {
            variations.axes.forEach { axis ->
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        axis.name,
                        color = Muted,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        axis.options.forEach { option ->
                            val selected = if (current.id == variations.activeId) {
                                option.selected
                            } else {
                                current.specs.firstOrNull { it.name == axis.name }?.value == option.value
                            }
                            FilterChip(
                                selected = selected,
                                onClick = {
                                    variations.listingFor(option.listingId)?.let { target ->
                                        if (target.id != current.id) onSelect(target)
                                    }
                                },
                                label = { Text(option.value) },
                                shape = CircleShape,
                                colors = chipColors,
                                border = chipBorder,
                            )
                        }
                    }
                }
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    "Options",
                    color = Muted,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    variations.choices.forEach { choice ->
                        FilterChip(
                            selected = choice.listing.id == current.id,
                            onClick = { if (choice.listing.id != current.id) onSelect(choice.listing) },
                            label = { Text(choice.label) },
                            shape = CircleShape,
                            colors = chipColors,
                            border = chipBorder,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MerchantNoticeButton(listingId: String, model: MarketModel) {
    var status by remember { mutableStateOf("") }
    var requested by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf(false) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(listingId, requested, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            try {
                val shouldSend = requested && !sent
                status = model.merchantNotice(listingId, shouldSend)
                if (shouldSend) sent = true
                while (status == "queued") {
                    delay(2000)
                    status = model.merchantNotice(listingId, false)
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (requested) { requested = false; sent = false; problem = true }
            }
        }
    }
    when (status) {
        "available" -> {
            OutlinedButton(onClick = { problem = false; requested = true }, enabled = !requested,
                modifier = Modifier.fillMaxWidth().testTag("merchantNotice")) { Text("Notify seller anonymously") }
            Text("Sends “Someone wants to buy from you on market.iris.to. Open Iris Market to set up private messaging.”",
                color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        "queued" -> Text("Sending the notice…", color = Muted)
        "sent" -> Text("Notice sent.", color = Muted)
    }
    if (problem) Text("Could not save the notice. Try again.", color = MaterialTheme.colorScheme.error)
}
