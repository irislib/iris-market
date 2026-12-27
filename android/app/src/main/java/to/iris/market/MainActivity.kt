package to.iris.market

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.core.view.WindowCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle

class MainActivity : ComponentActivity() {
    companion object {
        internal const val INTERNAL_TOKEN_EXTRA = "market_internal_token"
        internal val INTERNAL_TOKEN: String = java.util.UUID.randomUUID().toString()
    }
    private fun isTrustedInternal(value: Intent?): Boolean =
        value?.getStringExtra(INTERNAL_TOKEN_EXTRA) == INTERNAL_TOKEN

    private val marketModel: MarketModel by lazy {
        val allowDemo = BuildConfig.DEBUG || isTrustedInternal(intent)
        ViewModelProvider(this, object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T =
                MarketModel(application, allowDemo && intent.getBooleanExtra("demo", false)) as T
        })[MarketModel::class.java]
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); enableEdgeToEdge()
        MarketPhotoCache.init(application)
        if (isTrustedInternal(intent)) marketModel.handlePushIntent(intent)
        setContent {
            val preferences = remember { getSharedPreferences("market-appearance", MODE_PRIVATE) }
            var appearance by remember { mutableStateOf(Appearance.entries.firstOrNull {
                it.name == preferences.getString("mode", Appearance.System.name)
            } ?: Appearance.System) }
            val dark = when (appearance) {
                Appearance.System -> isSystemInDarkTheme()
                Appearance.Light -> false
                Appearance.Dark -> true
            }
            SideEffect {
                WindowCompat.getInsetsController(window, window.decorView).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
            }
            MarketTheme(dark) {
                MarketAppView(marketModel, appearance, { value ->
                    appearance = value
                    preferences.edit().putString("mode", value.name).apply()
                }) { preview ->
                    startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                        .putExtra("demo", preview).putExtra(INTERNAL_TOKEN_EXTRA, INTERNAL_TOKEN))
                }
            }
        }
    }
    override fun onNewIntent(intent:Intent){super.onNewIntent(intent);setIntent(intent);if (isTrustedInternal(intent)) marketModel.handlePushIntent(intent)}
    override fun onResume() { super.onResume(); marketModel.setActive(true) }
    override fun onPause() { marketModel.setActive(false); super.onPause() }
    override fun onStop() { marketModel.onStop(); super.onStop() }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MarketAppView(model: MarketModel, appearance: Appearance, changeAppearance: (Appearance) -> Unit, switchMode: (Boolean) -> Unit) = TranslationHost {
    val state by model.state.collectAsStateWithLifecycle()
    val busy by model.busy.collectAsStateWithLifecycle()
    val notice by model.notice.collectAsStateWithLifecycle()
    val profileSetupRequested by model.profileSetupRequested.collectAsStateWithLifecycle()
    var tab by remember { mutableIntStateOf(0) }
    var selected by remember { mutableStateOf<Listing?>(null) }
    var reviewListing by remember { mutableStateOf<Listing?>(null) }
    var orderId by remember { mutableStateOf<String?>(null) }
    var profileAuthor by remember { mutableStateOf<String?>(null) }
    /** The form that is open, and the listing it just made live. */
    var posting by remember { mutableStateOf<NewListing?>(null) }
    var liveListing by remember { mutableStateOf<String?>(null) }
    var transport by remember { mutableStateOf<CourierSection?>(null) }
    var currencyExpanded by remember { mutableStateOf(false) }
    var menuExpanded by remember { mutableStateOf(false) }
    var settings by remember { mutableStateOf(false) }
    var walletOpen by remember { mutableStateOf(false) }
    var walletToken by remember { mutableStateOf<String?>(null) }
    var photoFilter by remember { mutableStateOf<Boolean?>(null) }
    val pushRoute by model.pushRoute.collectAsStateWithLifecycle()
    val lifecycle=LocalLifecycleOwner.current.lifecycle
    var resumed by remember(lifecycle){mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))}
    DisposableEffect(lifecycle){val observer=LifecycleEventObserver {_,_->resumed=lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)};lifecycle.addObserver(observer);onDispose {lifecycle.removeObserver(observer)}}
    LaunchedEffect(pushRoute,resumed,state.publicKey,state.revision){
        val route=pushRoute
        if(resumed&&!state.demo&&!state.profileNameRequired&&route!=null){
            selected=null;reviewListing=null;profileAuthor=null;posting=null;transport=null;settings=false;walletOpen=false;walletToken=null
            if(route.orderID!=null){tab=3;if(state.orders.any {it.id==route.orderID}){orderId=route.orderID;model.consumePushRoute()}}
            else {orderId=null;tab=2}
        }
    }
    // A name comes first, then straight on into the form.
    val compose = remember(state.demo, model) { { form: NewListing -> if (state.demo) posting = form else model.whenNamed { posting = form } } }
    EscrowBackground(state, model)
    val hasProfile = !state.demo && !state.profileNameRequired && state.publicKey.isNotBlank()
    val ownPerson = remember(state.publicKey, state.people) { state.people[state.publicKey] ?: PublicPerson.unnamed(state.publicKey) }
    val walletFormatter = remember(state.currency, state.satsDisplayPrice) {
        val currency = state.currency
        val rate = state.satsDisplayPrice
        { amount: String, mint: String, test: Boolean -> displayWalletAmount(amount, mint, currency, rate, test) }
    }
    val walletOpener = remember {
        { token: String? -> walletToken = token; walletOpen = true }
    }
    CompositionLocalProvider(LocalWalletAmountFormatter provides walletFormatter, LocalWalletOpener provides walletOpener) {
    Scaffold(
        containerColor = Cream,
        bottomBar = {
            NavigationBar(containerColor = Cream, tonalElevation = 0.dp, modifier = Modifier.background(Cream)) {
                listOf("Home" to Icons.Filled.Storefront, "Saved" to Icons.Filled.Favorite,
                    "Inbox" to Icons.Filled.ChatBubble, "Orders" to Icons.Filled.ReceiptLong).forEachIndexed { index, (label, icon) ->
                    NavigationBarItem(selected = tab == index, onClick = {
                        if (tab != index) {
                            model.consumePushRoute()
                            tab = index
                            if (index == 1) model.filter("", "all")
                            else if (index == 0) model.filter("", "offer")
                        }
                    }, icon = {
                        val waiting = when (index) { 2 -> state.unreadThreads + state.tradesWaiting(SeenTurns.ids()); 3 -> state.waitingForMe; else -> 0 }
                        BadgedBox(badge = { if (waiting > 0) Badge(Modifier.semantics { contentDescription = if (index == 2) { "$waiting new in your inbox" } else if (waiting == 1) "1 order waits for you" else "$waiting orders wait for you" }, containerColor = Action, contentColor = OnInk) { Text("$waiting") } }) { Icon(icon, label, Modifier.size(23.dp)) }
                    }, label = { Text(label) },
                        colors = NavigationBarItemDefaults.colors(selectedIconColor = Ink, selectedTextColor = Ink,
                            indicatorColor = Mint, unselectedIconColor = Muted, unselectedTextColor = Muted))
                }
            }
        }, floatingActionButton = {
            if (tab == 0 || tab == 1) FloatingActionButton(onClick = { compose(NewListing()) }, containerColor = Action,
                contentColor = OnInk, shape = CircleShape) { Icon(Icons.Filled.Add, "Create listing") }
        }
    ) { inset ->
        // What the keyboard covers starts below the tab bar, so only the rest is taken off.
        Column(Modifier.fillMaxSize().padding(inset).consumeWindowInsets(inset)) {
            OfflineNote()
            Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = if (LocalConfiguration.current.screenHeightDp < 480) 0.dp else 12.dp), verticalAlignment = Alignment.CenterVertically) {
                IrisMark(Modifier.size(27.dp)); Spacer(Modifier.width(9.dp))
                Text("iris market", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                if (state.demo) Surface(color = Sand, shape = CircleShape) {
                    Text("Preview", Modifier.padding(horizontal = 11.dp, vertical = 5.dp), style = MaterialTheme.typography.labelMedium)
                }
                Box {
                    IconButton(onClick = { menuExpanded = true }, modifier = Modifier.semantics { contentDescription = "Menu" }) {
                        if (hasProfile) UserAvatar(ownPerson, 34.dp) else Icon(Icons.Filled.MoreHoriz, null, tint = Muted)
                    }
                    DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
                        if (hasProfile) DropdownMenuItem(text = { Column { Text(ownPerson.displayName, maxLines=1); Text("View profile", style=MaterialTheme.typography.bodySmall, color=Muted) } }, leadingIcon = { UserAvatar(ownPerson, 32.dp) }, onClick = { menuExpanded = false; tab = 4 })
                        else if (!state.demo) DropdownMenuItem(text = { Text("Sign in") }, leadingIcon = { Icon(Icons.Filled.Person, null) }, onClick = { menuExpanded = false; model.requestProfileSetup() }, enabled=state.publicKey.isNotBlank())
                        HorizontalDivider()
                        DropdownMenuItem(text = { Text("Wallet") }, leadingIcon = { Icon(Icons.Filled.AccountBalanceWallet, null) }, onClick = { menuExpanded=false;walletToken=null;walletOpen=true }, enabled=!state.demo&&state.publicKey.isNotBlank())
                        DropdownMenuItem(text = { Text("Transport") }, leadingIcon = { Icon(Icons.Filled.DirectionsCar, null) }, onClick = { menuExpanded = false; transport = CourierSection.WORK })
                        DropdownMenuItem(text = { Text("Settings") }, leadingIcon = { Icon(Icons.Filled.Settings, null) }, onClick = { menuExpanded = false; tab = 5 })
                        DropdownMenuItem(text = { Text("AI settings") }, leadingIcon = { Icon(Icons.Filled.AutoAwesome, null) }, onClick = { menuExpanded = false; settings = true })
                        HorizontalDivider()
                        val currency = state.currency
                        DropdownMenuItem(text = { Text("Display currency · $currency") }, onClick = {
                            menuExpanded = false
                            currencyExpanded = true
                        })
                        Row(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            listOf(Appearance.Light to Icons.Filled.LightMode, Appearance.Dark to Icons.Filled.DarkMode, Appearance.System to Icons.Filled.BrightnessAuto).forEach { (mode, icon) ->
                                FilledIconToggleButton(checked = appearance == mode, onCheckedChange = { changeAppearance(mode) }) {
                                    Icon(icon, mode.name, Modifier.size(20.dp))
                                }
                            }
                        }
                    }
                    DropdownMenu(expanded = currencyExpanded, onDismissRequest = { currencyExpanded = false }) {
                        NativePreferences.currencies.forEach { currency ->
                            DropdownMenuItem(text = { Text(currency) }, onClick = {
                                currencyExpanded = false
                                val settings = org.json.JSONObject(state.settings).put("currency", currency)
                                model.command(org.json.JSONObject().put("type", "set_settings").put("settings", settings))
                            })
                        }
                    }
                }
            }
            // Back leads home first; only from there does it leave the app.
            BackHandler(tab != 0) { model.consumePushRoute(); model.filter("", "offer"); tab = 0 }
            when (tab) {
                0 -> BrowseView(state, model, busy, selected = { selected = it }, settings = { settings = true }, photoFilter=photoFilter, changePhotoFilter={photoFilter=it})
                1 -> SavedView(state, model, selected = { selected = it })
                2 -> InboxView(state, model, busy, openOrder = { orderId = it }, visible = orderId==null&&selected==null&&profileAuthor==null&&posting==null&&transport==null&&!settings&&!walletOpen&&!profileSetupRequested, openProfile = { profileAuthor = it })
                3 -> OrdersView(state, model, busy, openTransport = { transport = it }, offerEscrow = { compose(NewListing(provider = true)) }, openProfile = { profileAuthor = it }, opened = orderId, openOrder = { orderId = it })
                4 -> PublicProfileView(state.publicKey, state, model, openListing={selected=it}, message={author -> model.command(org.json.JSONObject().put("type","contact").put("author",author)) {tab=2} }) {tab=0}
                5 -> ProfileView(state, busy, { settings = true }, { switchMode(!state.demo) }, model, appearance, changeAppearance, openProfile={profileAuthor=state.publicKey},openTransport={transport=CourierSection.WORK},openWallet={walletToken=null;walletOpen=true},offerEscrow={compose(NewListing(provider=true))})
            }
        }
    }
    }
    if(walletOpen) MarketSheet({walletOpen=false;walletToken=null}, tall = true) {
        key(state.publicKey,state.demo) { WalletView(model,state,walletToken) {walletOpen=false;walletToken=null} }
    }
    // Listings and jobs open above this page, so closing them returns to it.
    transport?.let { section ->
        MarketSheet({ transport = null }, tall = true) {
            CourierWorkspaceView(state, model, section, openListing = { selected = it }, openOrder = { orderId = it }, offerService = { compose(NewListing(transport = it)) }) { transport = null }
        }
    }
    selected?.let { original ->
        val latest = state.latest(original.id)
        val listing = latest ?: original
        if (original.externalOrder != null) LaunchedEffect(latest?.id, latest?.expiresAt) {
            if (latest != null && latest.expiresAt != null) {
                val seconds = (latest.expiresAt - System.currentTimeMillis()/1000).coerceIn(0,Long.MAX_VALUE/1000)
                kotlinx.coroutines.delay(seconds * 1000)
            }
            selected = null
        }
        val variations = state.listingVariations?.takeIf { it.groupId == listing.variationGroupId && it.choices.isNotEmpty() }
        // Whoever opened it with “Book again” and booked nothing is back at that order.
        val leave = { selected = null; model.bookAgain?.let { orderId = it; tab = 3 }; model.bookAgain = null }
        MarketSheet(leave) {
            ListingDetail(listing, state.demo, model, busy, person=state.people[listing.author], variations=variations, onSelectVariation={ selected = it }, openProfile={ profileAuthor=it; selected=null }, buy={ reviewListing=listing; selected=null }, viewBasket={ selected = null; transport = null; tab = 3 }, justPublished = listing.id == liveListing, close = leave)
        }
    }
    profileAuthor?.let { author ->
        MarketSheet({profileAuthor=null}) {
            PublicProfileView(author,state,model,openListing={profileAuthor=null;selected=it}, message={ target -> model.openConversation(target) }) { profileAuthor=null }
        }
    }
    reviewListing?.let { listing ->
        // A whole page, so that a stray swipe never throws away what was typed.
        // Without an order, the listing is there again.
        val leave = { id: String? -> reviewListing = null; if (id == null) selected = listing else { orderId = id; tab = 3 } }
        FullPage({ leave(null) }) {
            OrderReview(state.latest(listing.id) ?: listing, state, model, busy, openProfile = { profileAuthor = it }, close = leave)
        }
    }
    orderId?.let { id ->
        MarketSheet({ orderId = null }, tall = true) {
            val order = state.orders.firstOrNull { it.id == id }
            // Another order opens at its top.
            if (order != null) key(id) { OrderDetail(order, state, model, busy, openProfile = { profileAuthor = it; orderId = null }, openOrder = { orderId = it }, findOther = { words -> orderId = null; tab = 0; model.filter(words, "offer") }, bookAgain = { orderId = null; selected = it }) { orderId = null } }
            else Column(Modifier.padding(24.dp)) { Text("This order is not available on this device yet."); TextButton(onClick = { orderId = null }) { Text("Done") } }
        }
    }
    // A whole page, so that a stray swipe never throws a draft away.
    posting?.let { form -> FullPage({ posting = null }) {
        PostListing(state, model, busy, form, published = { live -> posting = null; liveListing = live?.id; if (live != null) selected = live }) { posting = null }
    } }
    if (settings) MarketSheet({ settings = false }) {
        SettingsView(state, model, busy) { settings = false }
    }
    if (profileSetupRequested) MarketSheet(model::dismissProfileSetup) {
        ProfileSetupView(model, busy, close = model::dismissProfileSetup)
    }
    val approval by model.signerApproval.collectAsStateWithLifecycle()
    val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
    approval?.let { url ->
        AlertDialog(onDismissRequest=model::dismissSignerApproval, title={Text("Approve in your signer")},
            confirmButton={TextButton(onClick={ model.dismissSignerApproval(); uriHandler.openUri(url) }) {Text("Open signer")}},
            dismissButton={TextButton(onClick=model::dismissSignerApproval) {Text("Close")}})
    }
    notice?.let { text -> AlertDialog(onDismissRequest = model::dismissNotice,
        title = { Text("Couldn’t finish that") }, text = { Text(text) },
        confirmButton = { TextButton(onClick = model::dismissNotice) { Text("OK") } }) }
}

@Composable
fun ProfileSetupView(model: MarketModel, busy: Boolean, current: String? = null, close: () -> Unit) {
    val state by model.state.collectAsStateWithLifecycle()
    // The name to change, once there is a profile. Nothing means that this sets one up.
    val editing = current != null
    var name by remember(state.publicKey) { mutableStateOf(current.orEmpty()) }
    var existingProfile by remember { mutableStateOf(false) }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    LaunchedEffect(state.profileNameRequired) { if (!editing && !state.profileNameRequired && state.publicKey.isNotBlank()) close() }
    val ready = !busy && state.publicKey.isNotBlank() && !(editing && (name.isBlank() || name.trim() == current))
    fun submit() {
        if (!ready) return
        focusManager.clearFocus()
        keyboardController?.hide()
        model.command(org.json.JSONObject().put("type","update_profile").put("name",name.trim())) { close() }
    }
    if (existingProfile) {
        AccountSignInView(model, busy) { existingProfile = false }
    } else {
        Column(
            Modifier.fillMaxWidth().imePadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Box(Modifier.fillMaxWidth()) {
                Text("Your name", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.align(Alignment.Center))
                TextButton(onClick = { focusManager.clearFocus(); keyboardController?.hide(); close() }, modifier = Modifier.align(Alignment.CenterEnd)) { Text("Cancel") }
            }
            Column(
                Modifier.fillMaxWidth().widthIn(max = 420.dp).padding(top = 12.dp, bottom = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(20.dp),
            ) {
                IrisMark(Modifier.size(56.dp))
                Text("What should we call you?", style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(if (editing) "Your name" else "Your name (optional)") },
                    placeholder = { Text(NativeProfileNames.name(state.publicKey)) },
                    supportingText = { Text("Everyone sees this name." + if (editing) "" else " Leave it empty to be called ${NativeProfileNames.name(state.publicKey)}. You can change it later.") },
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                    colors = OutlinedTextFieldDefaults.colors(
                        unfocusedBorderColor = Line,
                        focusedBorderColor = Forest,
                        unfocusedContainerColor = White,
                        focusedContainerColor = White,
                    ),
                )
                Button(
                    enabled = ready,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    onClick = ::submit,
                ) { Text(if (editing) "Save" else "Continue") }
                if (!editing) TextButton(
                    onClick = { focusManager.clearFocus(); keyboardController?.hide(); existingProfile = true },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("I already have a profile") }
            }
        }
    }
}
