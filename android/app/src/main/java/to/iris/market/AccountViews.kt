package to.iris.market

import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.activity.compose.BackHandler
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import org.json.JSONObject

private val clockFormat = object : ThreadLocal<Pair<java.util.Locale, java.text.DateFormat>>() {}
private val shortDayFormat = object : ThreadLocal<Pair<java.util.Locale, java.text.SimpleDateFormat>>() {}

private fun clock(date:java.util.Date):String {
    val locale = java.util.Locale.getDefault()
    val cached = clockFormat.get()
    val fmt = if (cached != null && cached.first == locale) cached.second
        else java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT, locale).also { clockFormat.set(locale to it) }
    return fmt.format(date)
}
private fun shortDay(date:java.util.Date):String {
    val locale = java.util.Locale.getDefault()
    val cached = shortDayFormat.get()
    val fmt = if (cached != null && cached.first == locale) cached.second
        else java.text.SimpleDateFormat(android.text.format.DateFormat.getBestDateTimePattern(locale,"dMMM"),locale).also { shortDayFormat.set(locale to it) }
    return fmt.format(date)
}
/** For lists: the clock today, the date before that. */
internal fun messageTime(seconds:Long)=java.util.Date(seconds*1000).let {if(android.text.format.DateUtils.isToday(it.time))clock(it) else shortDay(it)}
/** Beside a message: the clock, with the date in front when it is not from today. */
internal fun messageMoment(seconds:Long)=java.util.Date(seconds*1000).let {if(android.text.format.DateUtils.isToday(it.time))clock(it) else shortDay(it)+", "+clock(it)}
private data class InboxThread(val conversation:Conversation,val key:String,val context:MessageContext?,val messages:List<Message>) {
    val id:String get()=conversation.id+"|"+key
    val latestActivity:Long get()=messages.maxOfOrNull {it.createdAt} ?: 0L
}

internal data class MessageViewportItem(val id:String,val offset:Int,val size:Int)
internal fun visibleIncomingMessages(items:List<MessageViewportItem>,start:Int,end:Int,incoming:Set<String>):List<String> = items.filter { item ->
    val shown=minOf(item.offset+item.size,end)-maxOf(item.offset,start)
    item.id in incoming&&item.size>0&&shown>=minOf(24,maxOf(1,item.size/2))
}.map {it.id}
internal fun messageDeliveryLabel(value:String?)=when(value){"pending"->"Pending";"queued"->"Queued";"sent"->"Sent";"delivered"->"Delivered";"seen"->"Seen";"failed"->"Not sent";else->""}
private val messageEmoji=listOf("❤️","👍","😂","🎉","😮","😢")
private val INBOX_GROUP_OPTIONS = listOf(true to "Threads", false to "People")

/** A view-scoped read lease. Lifecycle loss stops new batches and notification suppression. */
internal class VisibleThreadReads(
    private val peer:String,private val key:String,
    private val accountAllowed:()->Boolean,
    private val setActiveContext:(String?,String?)->Unit,
    private val markRead:(List<String>,(Boolean)->Unit)->Unit
) {
    private var visible=false
    private var closed=false
    private var inflight=false
    private var incoming:List<String> = emptyList()
    private val marked=mutableSetOf<String>()
    fun update(active:Boolean,ids:List<String>) {
        val allowed=active&&!closed&&accountAllowed()
        if(visible&&!allowed)setActiveContext(null,null)
        visible=allowed;incoming=ids
        if(allowed){setActiveContext(peer,key);markNext()}
    }
    private fun markNext() {
        if(!visible||closed||inflight||!accountAllowed())return
        val batch=incoming.filterNot {it in marked}.take(256)
        if(batch.isEmpty())return
        marked.addAll(batch);inflight=true
        markRead(batch){success->
            inflight=false
            if(accountAllowed()){if(success)markNext() else marked.removeAll(batch.toSet())}
        }
    }
    fun close(){update(false,emptyList());closed=true}
}

/** Pre-indexed order & listing titles so inbox thread rendering is O(1) per row. */
private class InboxContextTitles(
    private val orderTitles: Map<String, String>,
    private val listingTitles: Map<String, String>,
) {
    fun titleFor(context: MessageContext?): String {
        context?.orderId?.let { id ->
            val title = orderTitles[id].orEmpty()
            return if (title.isEmpty()) "Order" else "Order · $title"
        }
        val address = context?.listing ?: return "Conversation"
        val coordinate = address.removePrefix("30402:")
        return listingTitles[coordinate]?.takeIf { it.isNotEmpty() } ?: "Listing inquiry"
    }

    companion object {
        fun build(state: MarketSnapshot): InboxContextTitles {
            val orders = HashMap<String, String>(state.orders.size)
            for (order in state.orders) {
                val title = order.items.map { it.title.trim() }.filter { it.isNotEmpty() }.joinToString(", ")
                if (title.isNotEmpty()) orders[order.id] = title
            }
            // Orders of the same thing from the same person differ by when they were made.
            state.orders.groupBy { Triple(it.buyer, it.seller, orders[it.id]) }.forEach { (key, same) ->
                if (same.size > 1 && key.third != null) for (order in same) orders[order.id] = "${key.third} · ${messageMoment(order.createdAt)}"
            }
            val listings = HashMap<String, String>(state.listings.size + (state.savedListings?.size ?: 0) + (state.profileListings?.listings?.size ?: 0))
            for (listing in state.listings) {
                val title = listing.title.trim()
                if (title.isNotEmpty()) listings.putIfAbsent(listing.id, title)
            }
            state.savedListings?.forEach { listing ->
                val title = listing.title.trim()
                if (title.isNotEmpty()) listings.putIfAbsent(listing.id, title)
            }
            state.profileListings?.listings?.forEach { listing ->
                val title = listing.title.trim()
                if (title.isNotEmpty()) listings.putIfAbsent(listing.id, title)
            }
            return InboxContextTitles(orders, listings)
        }
    }
}

@Composable fun InboxView(state:MarketSnapshot,model:MarketModel,busy:Boolean,openOrder:(String)->Unit,visible:Boolean=true,openProfile:(String)->Unit={}) {
    var selected by remember(state.publicKey) { mutableStateOf<String?>(null) }
    var selectedThread by remember(state.publicKey) { mutableStateOf("*") }
    var selectedContext by remember(state.publicKey) { mutableStateOf<MessageContext?>(null) }
    val preferences=androidx.compose.ui.platform.LocalContext.current.getSharedPreferences("market-display",android.content.Context.MODE_PRIVATE)
    var groupByThreads by remember { mutableStateOf(preferences.getBoolean("message-threads",true)) }
    val contextTitles = remember(state.orders, state.listings, state.savedListings, state.profileListings) {
        InboxContextTitles.build(state)
    }
    val threads = remember(state.conversations, groupByThreads) {
        state.conversations.flatMap { c ->
            if(!groupByThreads)listOf(InboxThread(c,"*",null,c.messages))
            else if(c.messages.isEmpty())listOf(InboxThread(c,"general",null,emptyList()))
            else c.messages.groupBy { it.threadKey }.map { (key,messages) -> InboxThread(c,key,messages.first().context?:messages.first().orderId?.let(MessageContext::order),messages) }
        }.sortedWith(compareByDescending<InboxThread> {it.latestActivity}.thenBy {it.id})
    }
    // Search by person name or message text.
    var search by remember { mutableStateOf("") }
    val shownThreads = remember(threads, search, state.people) {
        val query = search.trim()
        if (query.isEmpty()) threads else threads.filter { thread ->
            val name = state.people[thread.conversation.id]?.displayName ?: thread.conversation.name
            name.contains(query, ignoreCase = true) || thread.messages.any { it.text.contains(query, ignoreCase = true) }
        }
    }
    var pasted by remember { mutableStateOf("") };var showConnect by remember { mutableStateOf(false) }
    val clipboard=LocalClipboardManager.current
    val route by model.pushRoute.collectAsStateWithLifecycle()
    val lifecycle=LocalLifecycleOwner.current.lifecycle
    var resumed by remember(lifecycle){mutableStateOf(lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))}
    DisposableEffect(lifecycle){val observer=LifecycleEventObserver {_,_->resumed=lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)};lifecycle.addObserver(observer);onDispose {lifecycle.removeObserver(observer)}}
    LaunchedEffect(route,state.revision,visible,resumed){
        val pending=route
        if(visible&&resumed&&pending!=null&&pending.orderID==null&&state.conversations.any {it.id==pending.peerID}){
            val messages=state.conversations.first {it.id==pending.peerID}.messages
            // Goes on with an earlier conversation about the same listing, or starts one.
            val about=pending.listing?.let { if(it.startsWith("38383:"))it else "30402:$it" }?.let { listing -> messages.lastOrNull {it.context?.listing==listing}?.context ?: MessageContext(java.util.UUID.randomUUID().toString(),listing=listing) }
            val key=about?.key ?: pending.threadID?.let {"thread:$it"} ?: "general"
            selected=pending.peerID;selectedThread=key
            selectedContext=about ?: messages.firstOrNull {it.threadKey==key}?.context ?: pending.threadID?.let {MessageContext(it)}
            model.consumePushRoute()
        }
    }
    val conversation = remember(state.conversations, selected) { state.conversations.firstOrNull { it.id == selected } }
    if(conversation != null) {
        val scopedConversation = remember(conversation, selectedThread) {
            if (selectedThread == "*") conversation else conversation.copy(messages = conversation.messages.filter { it.threadKey == selectedThread })
        }
        BackHandler { selected=null }
        ConversationView(scopedConversation,state.people[conversation.id] ?: PublicPerson.unnamed(conversation.id),model,busy,openOrder,selectedContext,state.publicKey,selectedThread,visible,contextTitles.titleFor(selectedContext),openProfile){selected=null};return
    }
    Column(Modifier.fillMaxSize().padding(horizontal=22.dp)) {
        Row(Modifier.padding(top=15.dp,bottom=8.dp).fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {
            Text("Inbox",style=MaterialTheme.typography.headlineMedium)
        }
        PrivateMatchesLink(state, model, busy)
        Row(horizontalArrangement=Arrangement.spacedBy(8.dp),modifier=Modifier.padding(top=8.dp)) {
            INBOX_GROUP_OPTIONS.forEach { (threads,label) -> FilterChip(selected=groupByThreads==threads,onClick={groupByThreads=threads;preferences.edit().putBoolean("message-threads",threads).apply()},label={Text(label)}) }
        }
        Row(horizontalArrangement=Arrangement.spacedBy(8.dp),modifier=Modifier.padding(vertical=12.dp)) {
            // New chat, as in Iris Chat: share your invitation, or join with someone else's.
            OutlinedButton(onClick={showConnect=!showConnect;if(showConnect&&!state.demo&&state.invite.isNullOrBlank())model.action("create_invite")},shape=CircleShape) { Icon(Icons.Filled.PersonAdd,null,Modifier.size(18.dp));Spacer(Modifier.width(6.dp));Text("New chat") }
        }
        if(state.conversations.isNotEmpty()) {
            val focusManager = LocalFocusManager.current
            val keyboardController = LocalSoftwareKeyboardController.current
            OutlinedTextField(
                value = search,
                onValueChange = { search = it },
                label = { Text("Search people and messages") },
                trailingIcon = if (search.isNotEmpty()) {
                    { IconButton(onClick = { search = ""; focusManager.clearFocus(); keyboardController?.hide() }) { Icon(Icons.Filled.Close, "Clear search") } }
                } else null,
                modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
                singleLine = true,
                shape = RoundedCornerShape(14.dp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus(); keyboardController?.hide() }),
                colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line, focusedBorderColor = Forest, unfocusedContainerColor = White, focusedContainerColor = White),
            )
        }
        LazyColumn(verticalArrangement=Arrangement.spacedBy(10.dp),contentPadding=PaddingValues(bottom=30.dp)) {
            if(showConnect) item {
                Column(verticalArrangement=Arrangement.spacedBy(10.dp), modifier = Modifier.padding(bottom = 8.dp)) {
                    Text("Invite someone",fontWeight=FontWeight.SemiBold)
                    Text("Let them scan this code, or send them the link. Your chat stays private.",color=Muted,style=MaterialTheme.typography.bodySmall)
                    val invite=state.invite
                    if(invite.isNullOrBlank()) Text(if(state.demo)"Invitations are unavailable in preview mode." else "Preparing your invitation…",color=Muted,style=MaterialTheme.typography.bodySmall)
                    else {
                        state.inviteQr?.let { MarketQr(it, "Invitation QR code") }
                        val context=androidx.compose.ui.platform.LocalContext.current
                        Row(horizontalArrangement=Arrangement.spacedBy(10.dp)) {
                            Button(onClick={context.startActivity(android.content.Intent.createChooser(android.content.Intent(android.content.Intent.ACTION_SEND).setType("text/plain").putExtra(android.content.Intent.EXTRA_TEXT,invite),"Share invitation"))},modifier=Modifier.weight(1f)) { Icon(Icons.Filled.Share,null,Modifier.size(18.dp));Spacer(Modifier.width(6.dp));Text("Share") }
                            OutlinedButton(onClick={clipboard.setText(AnnotatedString(invite))},modifier=Modifier.weight(1f)) { Icon(Icons.Filled.ContentCopy,null,Modifier.size(18.dp));Spacer(Modifier.width(6.dp));Text("Copy link") }
                        }
                    }
                    HorizontalDivider(Modifier.padding(vertical=6.dp))
                    Text("Have an invitation?",fontWeight=FontWeight.SemiBold)
                    fun join() { if (!state.demo && pasted.isNotBlank() && !busy) model.command(JSONObject().put("type","accept_invite").put("invite",pasted.trim())){pasted="";showConnect=false} }
                    MarketField(pasted,{val whole=PastedText.isInvitation(pasted,it);pasted=it;if(whole)join()},"Paste invitation link")
                    Button(enabled=!state.demo && pasted.isNotBlank() && !busy,onClick=::join,modifier=Modifier.fillMaxWidth()) { Text("Join chat") }
                    Spacer(Modifier.height(6.dp))
                }
            }
            if(state.deviceHistory?.asking?.isNotEmpty()==true || state.deviceHistory?.receiving==true || state.serverCopy?.reading==true)item { DeviceHistoryCard(state.deviceHistory,model,busy,state.serverCopy?.reading==true) }
            if(state.escrowInvites.isNotEmpty())item { EscrowCardsView(state,model) }
            if(state.conversations.isEmpty())item { EmptyView("No conversations",if(state.deviceHistory?.waiting==true)"New messages appear here. "+DeviceHistory.ELSEWHERE else "Open a listing to send a private enquiry, or connect with an invitation.",Icons.Filled.Forum) }
            items(shownThreads,key={it.id}) { thread ->
                val c=thread.conversation
                Surface(color=White,shape=RoundedCornerShape(20.dp),modifier=Modifier.fillMaxWidth().clickable{selected=c.id;selectedThread=thread.key;selectedContext=thread.context}) {
                    Row(Modifier.padding(16.dp),horizontalArrangement=Arrangement.spacedBy(10.dp)) {
                    Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(6.dp)) {
                        if(isPrivateMatch(c.id)) PrivateMatchRow(c.name,thread.messages.lastOrNull()?.line ?: "No messages")
                        else UserRow(state.people[c.id] ?: PublicPerson.unnamed(c.id),thread.messages.lastOrNull()?.preview ?: "No messages",47.dp)
                        if(groupByThreads&&!isPrivateMatch(c.id))Text(contextTitles.titleFor(thread.context),color=Muted,style=MaterialTheme.typography.bodySmall,maxLines=1,overflow=TextOverflow.Ellipsis,modifier=Modifier.padding(start=59.dp))
                    }
                    Column(horizontalAlignment=Alignment.End,verticalArrangement=Arrangement.spacedBy(8.dp),modifier=Modifier.padding(top=3.dp)) {
                        if(thread.latestActivity>0)Text(messageTime(thread.latestActivity),color=Muted,style=MaterialTheme.typography.labelSmall)
                        if(thread.messages.hasUnread)Box(Modifier.size(9.dp).background(Action,CircleShape).semantics {contentDescription="Unread messages"})
                    }
                    }
                }
            }
        }
    }
}

@Composable fun ConversationView(c:Conversation,person:PublicPerson,model:MarketModel,busy:Boolean,openOrder:(String)->Unit,context:MessageContext?=null,accountID:String="",threadKey:String="*",visible:Boolean=true,contextTitle:String="Conversation",openProfile:(String)->Unit={},back:()->Unit) {
    // Alias chats have no account behind them: no profile, timers, escrow or reactions.
    val isMatch=isPrivateMatch(c.id)
    val lifecycle=LocalLifecycleOwner.current.lifecycle
    val reads=remember(model,accountID,c.id,threadKey){VisibleThreadReads(c.id,threadKey,
        accountAllowed={accountID.isNotBlank()&&model.state.value.publicKey==accountID&&!model.state.value.demo},
        setActiveContext={peer,key->if(model.state.value.publicKey==accountID)model.setActivePushContext(peer,key)},
        markRead={ids,complete->model.markMessagesRead(ids,complete)})}
    val listState=rememberLazyListState()
    val escrowState by model.state.collectAsStateWithLifecycle()
    var reactionTarget by remember {mutableStateOf<String?>(null)}
    var visibleIncoming by remember {mutableStateOf<List<String>>(emptyList())}
    val incomingSet = remember(c.messages) { c.messages.mapNotNullTo(HashSet()) { if (it.mine) null else it.id } }
    val currentIncoming by rememberUpdatedState(incomingSet)
    val currentlyVisible by rememberUpdatedState(visible&&reactionTarget==null)
    DisposableEffect(lifecycle,reads){
        val observer=LifecycleEventObserver {_,_->reads.update(currentlyVisible&&lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED),visibleIncoming)}
        lifecycle.addObserver(observer)
        onDispose {lifecycle.removeObserver(observer);reads.close()}
    }
    // Somebody may collect a code while its chat is open.
    val sent = remember(c.messages) { c.messages.any { it.mine && it.cashu?.status == "unverified" } }
    LaunchedEffect(lifecycle, c.id, sent, visible) {
        if (sent && visible) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                model.checkSent(c.id)
                repeat(WalletWords.LOOKS) { delay(WalletWords.LOOK_AGAIN); model.checkSent(c.id) }
            }
        }
    }
    LaunchedEffect(listState, reads) {
        snapshotFlow {
            val layout=listState.layoutInfo
            visibleIncomingMessages(layout.visibleItemsInfo.map {MessageViewportItem(it.key.toString(),it.offset,it.size)},layout.viewportStartOffset,layout.viewportEndOffset,currentIncoming)
        }.distinctUntilChanged().collect {ids->visibleIncoming=ids;reads.update(currentlyVisible&&lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED),ids)}
    }
    LaunchedEffect(visible,reactionTarget,visibleIncoming,reads){reads.update(visible&&reactionTarget==null&&lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED),visibleIncoming)}
    fun react(id:String,emoji:String){if(!visible||!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)||model.state.value.publicKey!=accountID)return;model.command(JSONObject().put("type","toggle_reaction").put("peer_id",c.id).put("message_id",id).put("emoji",emoji));reactionTarget=null}
    val draftKey=remember(accountID, escrowState.publicKey, c.id, context?.key) {
        NativeMessageDrafts.key(accountID.ifBlank {escrowState.publicKey},c.id,context?.key ?: "general")
    }
    val chatMessages = remember(escrowState.conversations, c.id) {
        escrowState.conversations.firstOrNull { it.id == c.id }?.messages.orEmpty()
    }
    val onlyNotices = remember(chatMessages) {
        chatMessages.isNotEmpty() && chatMessages.all { it.id.startsWith("notice-") }
    }
    // Pictures from somebody you never answered wait for a tap.
    val answered = remember(chatMessages) { chatMessages.any { it.mine } }
    val reversedMessages = remember(c.messages) { c.messages.asReversed() }
    Column(Modifier.fillMaxSize().padding(horizontal=18.dp).imePadding()) {
        Row(verticalAlignment=Alignment.CenterVertically) {
            IconButton(onClick=back){Icon(Icons.Filled.ArrowBack,"Back to inbox")}
            Box(Modifier.weight(1f)) { if(isMatch) PrivateMatchRow(c.name,null) else UserRow(person,"Private conversation",32.dp) }
        }
        if(isMatch) PrivateMatchChatBanner(escrowState,model,busy,c.id,openProfile)
        context?.orderId?.let { id -> TextButton(onClick={openOrder(id)}) { Text(contextTitle) } }
        if(context?.listing!=null)Text(contextTitle,color=Muted,style=MaterialTheme.typography.bodySmall,modifier=Modifier.padding(vertical=8.dp))
        if (isMatch) Unit
        else if (onlyNotices) {
            Text("New chat messages use your Market profile.",color=Muted,style=MaterialTheme.typography.bodySmall)
        } else { ChatTimerControl(escrowState,model,c.id) }
        // Counted from the newest message, so it stays in view when the keyboard opens.
        LazyColumn(Modifier.weight(1f).fillMaxWidth(),state=listState,reverseLayout=true,contentPadding=PaddingValues(vertical=18.dp),verticalArrangement=Arrangement.spacedBy(10.dp,Alignment.Top)) {
            items(reversedMessages,key={it.id}) { m ->
                Row(Modifier.fillMaxWidth(),horizontalArrangement=if(m.mine) Arrangement.End else Arrangement.Start) {
                    Surface(color=if(m.mine) Action else White,contentColor=if(m.mine) OnInk else Ink,
                        shape=RoundedCornerShape(19.dp),modifier=Modifier.widthIn(max=290.dp)) {
                        Column(Modifier.padding(horizontal=15.dp,vertical=12.dp)) {
                            if (m.cashu != null) {
                                PaymentMessage(m.cashu, m.mine, refund = m.refund)
                                if (m.words.isNotEmpty()) Text(m.words, Modifier.padding(top = 6.dp), style = MaterialTheme.typography.bodyLarge)
                            }
                            else if (m.text.isEmpty() && m.files.isNotEmpty()) Unit
                            else if (!m.mine && !m.id.startsWith("notice-") && !m.escrow)
                                TranslatedText(m.words) { Text(it, style = MaterialTheme.typography.bodyLarge) }
                            else Text(m.words, style = MaterialTheme.typography.bodyLarge)
                            m.files.forEach { file -> Spacer(Modifier.height(6.dp)); ChatFileView(file, m.mine || answered, model) }
                            m.orderId?.takeIf { it != context?.orderId }?.let { id -> TextButton(onClick={openOrder(id)},colors=ButtonDefaults.textButtonColors(contentColor=if(m.mine) OnInk else Ink)) { Text("View order") } }
                            Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(6.dp)) {
                                if(m.createdAt>0)Text(messageMoment(m.createdAt),style=MaterialTheme.typography.labelSmall)
                                if(m.mine)Text(messageDeliveryLabel(m.delivery),style=MaterialTheme.typography.labelSmall)
                                if(m.id.startsWith("notice-")) Text("Anonymous notice",style=MaterialTheme.typography.labelSmall) else if(!isMatch) Box {
                                    IconButton(onClick={reactionTarget=m.id},enabled=!busy,modifier=Modifier.size(28.dp)){Icon(Icons.Filled.AddReaction,"React to message",Modifier.size(16.dp))}
                                    DropdownMenu(expanded=reactionTarget==m.id,onDismissRequest={reactionTarget=null}){messageEmoji.forEach {emoji->DropdownMenuItem(text={Text(emoji)},onClick={react(m.id,emoji)})}}
                                }
                            }
                            if(m.reactions.isNotEmpty())Row(Modifier.horizontalScroll(rememberScrollState()),horizontalArrangement=Arrangement.spacedBy(5.dp)) {
                                m.reactions.forEach {reaction->FilterChip(selected=reaction.reactedByMe,onClick={react(m.id,reaction.emoji)},enabled=!busy,
                                    modifier=Modifier.semantics {contentDescription="${reaction.emoji}, ${reaction.count} reactions. ${if(reaction.reactedByMe)"Selected; tap to remove" else "Tap to react"}"},label={Text("${reaction.emoji} ${reaction.count}")})}
                            }
                        }
                    }
                }
            }
            if(!isMatch && context?.orderId==null && escrowState.escrowInvites.isNotEmpty())item { EscrowCardsView(escrowState,model,c.id,context?.listing) }
        }
        val newest=c.messages.lastOrNull()
        LaunchedEffect(newest?.id) {
            // Somebody reading further up is left alone.
            if(newest?.mine==true||listState.firstVisibleItemIndex<=1)listState.animateScrollToItem(0)
        }
        ConversationComposer(
            peerId = c.id,
            draftKey = draftKey,
            context = context,
            isMatch = isMatch,
            demo = escrowState.demo,
            busy = busy,
            model = model,
        )
    }
}

/** Isolated composer scope so collecting messageDrafts never recomposes the message list. */
@Composable private fun ConversationComposer(
    peerId: String,
    draftKey: NativeMessageDrafts.Key,
    context: MessageContext?,
    isMatch: Boolean,
    demo: Boolean,
    busy: Boolean,
    model: MarketModel,
) {
    val drafts by model.messageDrafts.collectAsStateWithLifecycle()
    val message = drafts[draftKey].orEmpty()
    val photos = remember(draftKey) { mutableStateListOf<ChatPhotoDraft>() }
    var sendingPhotos by remember(draftKey) { mutableStateOf(false) }
    var photoProblem by remember(draftKey) { mutableStateOf<String?>(null) }
    val sender = rememberCoroutineScope()
    photoProblem?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    if (photos.isNotEmpty()) ChatPhotoStrip(photos, sendingPhotos)
    Row(Modifier.fillMaxWidth().padding(bottom = 12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
        if (!isMatch) ChatPhotoButton(photos, !sendingPhotos && !demo) { photoProblem = it }
        OutlinedTextField(value = message, onValueChange = { model.setMessageDraft(draftKey, it) }, placeholder = { Text("Write a message") }, modifier = Modifier.weight(1f),
            shape = RoundedCornerShape(23.dp), maxLines = 4, colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = Line))
        FilledIconButton(enabled = (message.isNotBlank() || photos.isNotEmpty()) && !sendingPhotos && !busy && draftKey.account == model.state.value.publicKey, onClick = send@{
            if (draftKey.account != model.state.value.publicKey) return@send
            val pending = model.messageDrafts.value[draftKey].orEmpty()
            fun deliver(text: String, sent: () -> Unit) = model.command(JSONObject().put("type", "send_message").put("peer_id", peerId).put("text", text).apply { context?.let { put("context", it.json()) } }) { model.finishMessageDraft(draftKey, pending, true); sent() }
            photoProblem = null
            if (photos.isEmpty()) { deliver(pending.trim()) {}; return@send }
            sendingPhotos = true
            sender.launch {
                try {
                    photos.forEachIndexed { index, photo -> if (photo.link == null) photo.link = model.sendPrivatePhoto(photo.file, index + 1, draftKey.account) }
                    deliver((listOf(pending.trim()) + photos.mapNotNull { it.link }).filter { it.isNotEmpty() }.joinToString("\n")) { photos.clear() }
                } catch (e: kotlinx.coroutines.CancellationException) { throw e }
                catch (_: Exception) { photoProblem = "Could not send the photo. It is still here, so try again." }
                finally { sendingPhotos = false }
            }
        }) { Icon(Icons.Filled.ArrowUpward, "Send message") }
    }
}

@Composable private fun SettingsRow(icon: ImageVector, title: String, subtitle: String? = null, enabled: Boolean = true, open: () -> Unit) =
    Row(Modifier.fillMaxWidth().clickable(enabled = enabled, role = Role.Button, onClick = open).alpha(if (enabled) 1f else .45f).heightIn(min = 52.dp).padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            if (subtitle != null) Text(subtitle, color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        Icon(Icons.Filled.ChevronRight, null, tint = Muted)
    }

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun ProfileView(state:MarketSnapshot,busy:Boolean,settings:()->Unit,switchMode:()->Unit,model:MarketModel,appearance:Appearance,changeAppearance:(Appearance)->Unit,openProfile:()->Unit,openTransport:()->Unit = {},openWallet:()->Unit = {},offerEscrow:()->Unit = {}) {
    var signIn by remember {mutableStateOf(false)}
    val context = LocalContext.current
    var mapCacheMiB by remember(context) { mutableIntStateOf(MapStoragePreferences.cacheMiB(context)) }
    var mapCleared by remember { mutableStateOf(false) }
    val parsed = state.parsedSettings
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal=24.dp).padding(bottom=35.dp),verticalArrangement=Arrangement.spacedBy(16.dp)) {
        Spacer(Modifier.height(7.dp))
        Text("Settings",style=MaterialTheme.typography.headlineMedium)
        Row(verticalAlignment=Alignment.CenterVertically,modifier=Modifier.padding(vertical=10.dp)) {
            UserAvatar(state.people[state.publicKey] ?: PublicPerson.unnamed(state.publicKey),70.dp)
            Spacer(Modifier.width(17.dp));Column { Text(if(state.demo) "Preview profile" else if(state.profileNameRequired) "Your profile" else (state.people[state.publicKey] ?: PublicPerson.unnamed(state.publicKey)).displayName,style=MaterialTheme.typography.titleLarge,fontWeight=FontWeight.SemiBold)
                if(state.demo) Text("Sample listings",color=Muted,style=MaterialTheme.typography.bodySmall) }
        }
        OutlinedButton(onClick={signIn=true},enabled=!state.demo) {Icon(Icons.Filled.Login,null);Spacer(Modifier.width(8.dp));Text(if(state.profileNameRequired) "Set up profile" else "Use another profile")}
        if(!state.demo&&!state.canSign) Text("Sign in with your profile key to publish listings.",color=Muted,style=MaterialTheme.typography.bodySmall)
        var renaming by remember { mutableStateOf(false) }
        val ownName = (state.people[state.publicKey] ?: PublicPerson.unnamed(state.publicKey)).displayName
        if (!state.demo && state.canSign && !state.profileNameRequired) SettingsRow(Icons.Filled.Edit, "Your name", ownName) { renaming = true }
        if (renaming) MarketSheet({ renaming = false }) { ProfileSetupView(model, busy, ownName) { renaming = false } }
        var backup by remember { mutableStateOf(false) }
        if (rememberCanBackUp(model, state.publicKey)) SettingsRow(Icons.Filled.Key, "Back up your profile", "The only way back in if you lose this phone") { backup = true }
        if (backup) ProfileBackupView(model, state.publicKey) { backup = false }
        SettingsRow(Icons.Filled.AccountBalanceWallet,"Wallet","Pay, get paid and add money",enabled=!state.demo&&!state.profileNameRequired,open=openWallet)
        SettingsRow(Icons.Filled.DirectionsCar,"Transport","Find work, manage jobs and offer your service",open=openTransport)
        SettingsRow(Icons.Filled.AccountCircle,"My listings",open=openProfile)
        key(state.publicKey) { PrivateMatchingSettings(state, model, busy) }
        val escrowEnabled = state.escrowUi
        Row(
            modifier=Modifier.fillMaxWidth().toggleable(value=escrowEnabled, enabled=!busy, role=Role.Switch) { enabled ->
                model.command(JSONObject().put("type","set_settings").put("settings",JSONObject(state.settings).put("escrow_ui",enabled)))
            }.padding(vertical=8.dp),
            horizontalArrangement=Arrangement.spacedBy(12.dp), verticalAlignment=Alignment.CenterVertically
        ) {
            Column(Modifier.weight(1f)) {
                Text("Protected payments",style=MaterialTheme.typography.titleMedium)
                Text("Money stays locked until the buyer has the order. An escrow provider helps if something goes wrong.",style=MaterialTheme.typography.bodySmall,color=Muted)
            }
            Switch(checked=escrowEnabled,onCheckedChange=null)
        }
        if(escrowEnabled&&state.canSign&&!state.demo) OutlinedButton(onClick=offerEscrow) { Text("Offer escrow services") }
        Column {
            Text("Appearance",fontWeight=FontWeight.Medium)
            Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                Appearance.entries.forEach { option ->
                    FilterChip(selected=appearance==option,onClick={changeAppearance(option)},
                        label={Text(option.name)},shape=CircleShape)
                }
            }
        }
        TranslationSettings()
        NativePushToggle(model,state)
        val receiptSettings=remember(state.settings){JSONObject(state.settings)}
        val personalizeHome = receiptSettings.optBoolean("personalize_home", true)
        val personalSummary = state.personalHome ?: PersonalHomeSummary()
        Text("Home suggestions", style = MaterialTheme.typography.titleMedium)
        Row(
            modifier = Modifier.fillMaxWidth().toggleable(value = personalizeHome, enabled = !busy, role = Role.Switch) { value ->
                model.command(JSONObject().put("type", "set_settings").put("settings", JSONObject(state.settings).put("personalize_home", value)))
            }.padding(vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(Modifier.weight(1f)) {
                Text("Personalize Home from your activity")
                Text(personalSummary.statusText(personalizeHome), color = Muted, style = MaterialTheme.typography.bodySmall)
            }
            Switch(checked = personalizeHome, onCheckedChange = null)
        }
        if (personalSummary.hasData) {
            OutlinedButton(enabled = !busy, onClick = { model.resetPersonalization() }) {
                Text("Reset learned taste")
            }
        }
        Text("Message receipts",style=MaterialTheme.typography.titleMedium)
        listOf("send_delivery_receipts" to "Send delivery receipts","send_read_receipts" to "Send read receipts").forEach {(key,label)->
            Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically) {Text(label,Modifier.weight(1f));Switch(checked=receiptSettings.optBoolean(key,true),enabled=!busy&&!state.demo,onCheckedChange={value->model.command(JSONObject().put("type","set_settings").put("settings",JSONObject(state.settings).put(key,value)))})}
        }

        val localModel by model.localModelState.collectAsStateWithLifecycle()
        if(parsed.aiEnabled) Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) {
            if(NativeAIReadiness.isLocal(parsed.aiProvider) && localModel.phase in setOf(LocalModelPhase.VERIFYING,LocalModelPhase.LOADING,LocalModelPhase.REVIEWING)) {
                TextButton(onClick=model::cancelLocalAI){Text("Stop")}
            } else TextButton(enabled=!busy&&!state.demo,onClick={model.ai("check_ai")}){Text(if(NativeAIReadiness.isLocal(parsed.aiProvider)) "Check model" else "Test connection")}
        }
        if(NativeAIReadiness.isLocal(parsed.aiProvider) && localModel.phase==LocalModelPhase.REVIEWING) {
            Text("Reviewing ${localModel.reviewed} of ${localModel.total}",color=Muted,style=MaterialTheme.typography.bodySmall)
        }
        Row(Modifier.fillMaxWidth().padding(vertical=7.dp),verticalAlignment=Alignment.CenterVertically) {
            Icon(Icons.Filled.Favorite,null,tint=Forest);Spacer(Modifier.width(12.dp));Text("Saved listings",Modifier.weight(1f));Text(state.savedCount.toString(),fontWeight=FontWeight.SemiBold)
        }
        HorizontalDivider(color=Line)
        Row(Modifier.fillMaxWidth().clickable(onClick=settings).padding(vertical=10.dp),verticalAlignment=Alignment.CenterVertically) {
            Icon(Icons.Filled.Settings,null,tint=Forest);Spacer(Modifier.width(12.dp));Text("AI settings",Modifier.weight(1f));Icon(Icons.Filled.ChevronRight,null,tint=Muted)
        }
        HorizontalDivider(color=Line)
        Column { ChatTimerControl(state,model) }
        state.deviceHistory?.declined?.takeIf { it.isNotEmpty() }?.let { declined ->
            TextButton(onClick = { model.shareHistory(declined, true) }, modifier = Modifier.testTag("sendHistory")) { Icon(Icons.Filled.Devices, null, Modifier.size(20.dp)); Spacer(Modifier.width(10.dp)); Text("Send earlier orders and messages to your other ${if (declined.size == 1) "device" else "devices"}") }
        }
        HorizontalDivider(color=Line)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Map storage", style = MaterialTheme.typography.titleMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                MapStoragePreferences.cacheOptions.forEach { limit ->
                    FilterChip(
                        selected = mapCacheMiB == limit,
                        onClick = { mapCacheMiB = limit; mapCleared = false; MapStoragePreferences.setCacheMiB(context, limit) },
                        label = { Text("$limit MB") },
                        shape = CircleShape,
                    )
                }
            }
            OutlinedButton(onClick = { MapStoragePreferences.clearDownloadedMaps(); mapCleared = true }) {
                Text("Clear downloaded maps")
            }
            Text(
                if (mapCleared) "Downloaded maps cleared." else "Map files download on demand. Markers show approximate locations shared by authors.",
                color = Muted,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        HorizontalDivider(color=Line)
        AppUpdatesView(model.updates, state.demo)
        HorizontalDivider(color=Line)
        OutlinedButton(onClick=switchMode,modifier=Modifier.fillMaxWidth(),shape=RoundedCornerShape(15.dp)) { Text(if(state.demo) "Open live market" else "Open Preview") }
    }
    if (signIn) MarketSheet({ signIn = false }) {
        if (state.profileNameRequired) ProfileSetupView(model, busy) { signIn = false } else AccountSignInView(model, busy) { signIn = false }
    }
}


/** Draw a square QR with a four-module quiet zone and an accessible label. */
@Composable internal fun MarketQr(modules: List<List<Boolean>>, description: String) {
    if (modules.isEmpty() || modules.size > 177) return
    androidx.compose.foundation.Canvas(Modifier.size(240.dp).background(Color.White, RoundedCornerShape(16.dp)).padding(12.dp).semantics { contentDescription = description }) {
        val count = modules.size; val step = size.minDimension / (count + 8)
        modules.forEachIndexed { y, row -> row.forEachIndexed { x, dark -> if (dark) drawRect(Color.Black, androidx.compose.ui.geometry.Offset((x + 4) * step, (y + 4) * step), androidx.compose.ui.geometry.Size(step, step)) } }
    }
}
