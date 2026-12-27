import SwiftUI

/// The clock, with the date in front when the message is not from today.
func messageMoment(_ seconds: Int64) -> String {
    let date = Date(timeIntervalSince1970: Double(seconds)), time = date.formatted(date: .omitted, time: .shortened)
    return Calendar.current.isDateInToday(date) ? time : date.formatted(.dateTime.day().month(.abbreviated)) + ", " + time
}
/// For lists: the clock today, the date before that.
func messageTime(_ seconds: Int64) -> String {
    let date = Date(timeIntervalSince1970: Double(seconds))
    return Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened) : date.formatted(.dateTime.day().month(.abbreviated))
}
private struct InboxThread: Identifiable {
    let conversation: MarketConversation
    let key: String
    let context: MarketMessageContext?
    let messages: [MarketMessage]
    let id: String
    let latestActivity: Int64
    let hasUnread: Bool
    init(conversation: MarketConversation, key: String, context: MarketMessageContext?, messages: [MarketMessage]) {
        self.conversation = conversation
        self.key = key
        self.context = context
        self.messages = messages
        self.id = conversation.id + "|" + key
        self.latestActivity = messages.reduce(Int64(0)) { max($0, $1.createdAt) }
        self.hasUnread = messages.hasUnread
    }
}

private struct InboxContextTitles {
    let orderTitles: [String: String]
    let listingTitles: [String: String]
    init(snapshot: MarketSnapshot) {
        var orders: [String: String] = [:]
        orders.reserveCapacity(snapshot.orders.count)
        for order in snapshot.orders where orders[order.id] == nil {
            orders[order.id] = order.items.map(\.title)
                .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                .joined(separator: ", ")
        }
        // Orders of the same thing from the same person differ by when they were made.
        let same = Dictionary(grouping: snapshot.orders) { [$0.buyer, $0.seller, orders[$0.id] ?? ""] }
        for group in same.values where group.count > 1 { for order in group where orders[order.id]?.isEmpty == false { orders[order.id]! += " · " + messageMoment(order.createdAt) } }
        orderTitles = orders

        var listings: [String: String] = [:]
        listings.reserveCapacity(snapshot.listings.count + (snapshot.savedListings?.count ?? 0) + (snapshot.profileListings?.listings.count ?? 0))
        func record(_ items: [MarketListing]) {
            for listing in items where listings[listing.id] == nil {
                listings[listing.id] = listing.title.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        record(snapshot.listings)
        if let saved = snapshot.savedListings { record(saved) }
        if let profile = snapshot.profileListings?.listings { record(profile) }
        listingTitles = listings
    }
    func title(for context: MarketMessageContext?) -> String {
        if let id = context?.orderId {
            let title = orderTitles[id] ?? ""
            return title.isEmpty ? "Order" : "Order · " + title
        }
        guard let address = context?.listing else { return "Conversation" }
        let coordinate = address.hasPrefix("30402:") ? String(address.dropFirst(6)) : address
        let title = listingTitles[coordinate] ?? ""
        return title.isEmpty ? "Listing inquiry" : title
    }
}

/// Resolve only already available titles; opening the inbox never fetches a listing.
private func inboxContextTitle(_ context: MarketMessageContext?, snapshot: MarketSnapshot) -> String {
    if let id = context?.orderId {
        let title = snapshot.orders.first(where: { $0.id == id })?.items.map(\.title).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: ", ") ?? ""
        return title.isEmpty ? "Order" : "Order · " + title
    }
    guard let address = context?.listing else { return "Conversation" }
    let coordinate = address.hasPrefix("30402:") ? String(address.dropFirst(6)) : address
    let title = (snapshot.listings.first(where: { $0.id == coordinate })
        ?? snapshot.savedListings?.first(where: { $0.id == coordinate })
        ?? snapshot.profileListings?.listings.first(where: { $0.id == coordinate }))?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return title.isEmpty ? "Listing inquiry" : title
}

/// A private conversation someone starts from a listing or a profile.
struct NewChat: Identifiable, Hashable {
    let peer: String
    var context: MarketMessageContext?
    var id: String { peer + "|" + (context?.key ?? "general") }
    static func person(_ peer: String) -> Self { .init(peer: peer) }
    /// Goes on with an earlier conversation about the same listing, or starts one.
    static func about(_ listing: MarketListing, snapshot: MarketSnapshot) -> Self {
        let reference = listing.id.hasPrefix("38383:") ? listing.id : "30402:" + listing.id
        let earlier = snapshot.conversations.first { $0.id == listing.author }?.messages.last { $0.context?.listing == reference }?.context
        return .init(peer: listing.author, context: earlier ?? .init(threadId: UUID().uuidString.lowercased(), listing: reference))
    }
}

struct NewChatView: View {
    @EnvironmentObject private var store: MarketStore
    let chat: NewChat
    var body: some View {
        ConversationView(conversation: store.snapshot.conversations.first { $0.id == chat.peer } ?? MarketConversation(id: chat.peer, name: "Conversation", messages: []),
            context: chat.context, threadKey: chat.context?.key ?? "general").marketSheetScope()
    }
}

private final class InboxCache {
    private var revision: UInt64 = .max
    private var publicKey = ""
    private var grouping = ""
    private var titles: InboxContextTitles?
    private var threads: [InboxThread] = []

    func resolve(snapshot: MarketSnapshot, grouping: String) -> (titles: InboxContextTitles, threads: [InboxThread]) {
        if let titles, self.revision == snapshot.revision, self.publicKey == snapshot.publicKey, self.grouping == grouping {
            return (titles, threads)
        }
        let nextTitles = InboxContextTitles(snapshot: snapshot)
        let nextThreads: [InboxThread]
        if snapshot.conversations.isEmpty {
            nextThreads = []
        } else {
            nextThreads = snapshot.conversations.flatMap { conversation -> [InboxThread] in
                if grouping == "people" { return [InboxThread(conversation: conversation, key: "*", context: nil, messages: conversation.messages)] }
                let groups = Dictionary(grouping: conversation.messages, by: \.threadKey)
                if groups.isEmpty { return [InboxThread(conversation: conversation, key: "general", context: nil, messages: [])] }
                return groups.map { key, messages in
                    InboxThread(conversation: conversation, key: key, context: messages.first?.context ?? messages.first?.orderId.map(MarketMessageContext.order), messages: messages)
                }
            }.sorted { $0.latestActivity == $1.latestActivity ? $0.id < $1.id : $0.latestActivity > $1.latestActivity }
        }
        self.revision = snapshot.revision
        self.publicKey = snapshot.publicKey
        self.grouping = grouping
        self.titles = nextTitles
        self.threads = nextThreads
        return (nextTitles, nextThreads)
    }
}

struct InboxView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var showInvitation = false
    @State private var selected: InboxThread?
    @AppStorage("market.messageGrouping") private var grouping = "threads"
    @State private var search = ""
    @State private var cache = InboxCache()
    @FocusState private var searchFocused: Bool
    /// Threads matching the search by person name, thread title or message text.
    private func filteredThreads(_ all: [InboxThread], titles: InboxContextTitles) -> [InboxThread] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return all }
        return all.filter { thread in
            let name = store.snapshot.people[thread.conversation.id]?.displayName ?? thread.conversation.name
            if name.localizedCaseInsensitiveContains(query) || titles.title(for: thread.context).localizedCaseInsensitiveContains(query) { return true }
            return thread.messages.contains { $0.text.localizedCaseInsensitiveContains(query) }
        }
    }
    var body: some View {
        let resolved = cache.resolve(snapshot: store.snapshot, grouping: grouping)
        let titles = resolved.titles
        let visibleThreads = store.snapshot.conversations.isEmpty ? [] : filteredThreads(resolved.threads, titles: titles)
        ScrollView {
            VStack(alignment: .leading, spacing: 23) {
                HStack(alignment: .firstTextBaseline) { Text("Inbox").marketFont(size: 30, weight: .medium).tracking(-1); Spacer(); Button { showInvitation = true } label: { Image(systemName: "square.and.pencil").marketFont(size: 20) }.accessibilityLabel("Connect with an invitation") }
                DeviceHistoryCard()
                PrivateMatchesLink().id(store.snapshot.publicKey)
                EscrowInboxCards()
                Picker("Group conversations", selection: $grouping) { Text("Threads").tag("threads"); Text("People").tag("people") }.pickerStyle(.segmented)
                if !store.snapshot.conversations.isEmpty {
                    HStack {
                        Image(systemName: "magnifyingglass").foregroundStyle(MarketTheme.muted)
                        TextField("Search people and messages", text: $search)
                            .textFieldStyle(.plain)
                            .submitLabel(.search)
                            .focused($searchFocused)
                            .onSubmit { searchFocused = false }
                            .accessibilityIdentifier("inboxSearch")
                        if !search.isEmpty {
                            Button { search = ""; searchFocused = false } label: {
                                Image(systemName: "xmark.circle.fill").foregroundStyle(MarketTheme.muted)
                            }.buttonStyle(.plain).accessibilityLabel("Clear search")
                        }
                    }
                        .padding(12).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                }
                if store.snapshot.conversations.isEmpty {
                    MarketEmptyState(symbol: "bubble.left.and.bubble.right", title: "No conversations", description: store.snapshot.deviceHistory?.waiting == true ? "New messages appear here. " + DeviceHistory.elsewhere : "Send a private enquiry from a listing or exchange an invitation.")
                    Button { showInvitation = true } label: { Text("Connect with an invitation") }.buttonStyle(PrimaryButton())
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(visibleThreads) { thread in
                            Button { selected = thread } label: {
                                HStack(alignment: .top, spacing: 10) {
                                VStack(alignment: .leading, spacing: 6) {
                                    if isPrivateMatch(thread.conversation.id) {
                                        PrivateMatchRow(title: thread.conversation.name, subtitle: thread.messages.last?.line ?? "No messages")
                                    } else {
                                    UserRow(person: store.snapshot.people[thread.conversation.id] ?? .unnamed(thread.conversation.id), subtitle: thread.messages.last?.preview ?? "No messages", size: 48)
                                    }
                                    if grouping == "threads" && !isPrivateMatch(thread.conversation.id) { Text(titles.title(for: thread.context)).marketFont(size: 12).foregroundStyle(MarketTheme.muted).lineLimit(1).padding(.leading, 60) }
                                }
                                VStack(alignment: .trailing, spacing: 9) {
                                    if thread.latestActivity > 0 { Text(messageTime(thread.latestActivity)).marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
                                    if thread.hasUnread { Circle().fill(MarketTheme.action).frame(width: 9, height: 9).accessibilityElement().accessibilityLabel("Unread messages") }
                                }.padding(.top, 5)
                                }.padding(.vertical, 17).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                            Divider().overlay(MarketTheme.line)
                        }
                    }
                }
            }.padding(23)
        }.marketKeyboardDismissal().foregroundStyle(MarketTheme.ink)
            .marketPage(isPresented: $showInvitation) { InvitationView().marketSheetScope() }
            .marketPage(item: $selected) { thread in ConversationView(conversation: thread.conversation, context: thread.context, threadKey: thread.key).id(store.snapshot.publicKey + "|" + thread.id).marketSheetScope() }
            .onAppear { store.refreshInbox(); openPushConversation() }
            .onChange(of: store.pushRoute) { _ in openPushConversation() }
            .onChange(of: store.snapshot.revision) { _ in openPushConversation() }
            .onChange(of: store.activeSheetCount) { _ in openPushConversation() }
            .onChange(of: scenePhase) { _ in openPushConversation() }
            .onChange(of: store.snapshot.publicKey) { _ in selected = nil }
    }
    private func openPushConversation() {
        guard scenePhase == .active, store.ready, !store.demo, let route = store.pushRoute, route.orderID == nil,
              store.activeSheetCount == 0 || selected != nil,
              let conversation = store.snapshot.conversations.first(where: { $0.id == route.peerID }) else { return }
        let key = route.threadID.map { "thread:" + $0 } ?? "general"
        let context = conversation.messages.first(where: { $0.threadKey == key })?.context ?? route.threadID.map { MarketMessageContext(threadId: $0) }
        selected = InboxThread(conversation: conversation, key: key, context: context, messages: conversation.messages.filter { $0.threadKey == key })
        store.consumePushRoute()
    }
}

/// New chat, as in Iris Chat: share your invitation (QR, share, copy), or join with someone else's.
struct InvitationView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var input = ""
    private func join() {
        let link = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !link.isEmpty, !store.busy, !store.demo else { return }
        store.command(["type": "accept_invite", "invite": link]) { if $0 { dismiss() } }
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(spacing: 14) {
                        Text("Invite someone").marketFont(size: 17, weight: .semibold).frame(maxWidth: .infinity, alignment: .leading)
                        Text("Let them scan this code, or send them the link. Your chat stays private.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).frame(maxWidth: .infinity, alignment: .leading)
                        if let invite = store.snapshot.invite, !invite.isEmpty {
                            MarketQRCode(text: invite, label: "Invitation QR code")
                            HStack(spacing: 12) {
                                ShareLink(item: invite) { Label("Share", systemImage: "square.and.arrow.up").frame(maxWidth: .infinity) }.buttonStyle(PrimaryButton())
                                Button { MarketPlatform.copyToClipboard(invite) } label: { Label("Copy link", systemImage: "doc.on.doc").frame(maxWidth: .infinity) }.buttonStyle(PrimaryButton(dark: false))
                            }
                        } else if store.demo {
                            Text("Invitations are unavailable in preview mode.").marketFont(size: 12).foregroundStyle(MarketTheme.muted)
                        } else {
                            ProgressView("Preparing your invitation…").frame(maxWidth: .infinity).padding(.vertical, 30)
                        }
                    }
                    Rectangle().fill(MarketTheme.line).frame(height: 1)
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Have an invitation?").marketFont(size: 17, weight: .semibold)
                        TextField("Paste invitation link", text: $input, prompt: Text("Paste invitation link").foregroundColor(MarketTheme.muted), axis: .vertical).lineLimit(1...4).marketFont(size: 14).marketNoAutocapitalization().autocorrectionDisabled().padding(12).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 12)).accessibilityIdentifier("inviteInput")
                            .onChange(of: input) { [input] in if PastedText.isInvitation(input, $0) { join() } }
                        Button { join() } label: { Text("Join chat").frame(maxWidth: .infinity) }.buttonStyle(PrimaryButton()).disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || store.busy || store.demo)
                    }
                    MarketInlineError()
                }.padding(25)
            }.background(MarketTheme.paper).navigationTitle("New chat").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .confirmationAction) { MarketDoneButton { dismiss() } } }
                // An invitation is local until shared; prepare one as soon as the screen opens.
                .task { if !store.demo && (store.snapshot.invite ?? "").isEmpty { store.command(["type": "create_invite"]) } }
        }
    }
}

private struct MessageFramesKey: PreferenceKey {
    static var defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) { value.merge(nextValue(), uniquingKeysWith: { _, next in next }) }
}

struct ConversationView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let conversation: MarketConversation
    @Environment(\.scenePhase) private var scenePhase
    @State private var appeared = false
    @State private var foreground = false
    @State private var displayedAccount = ""
    @Environment(\.marketSheetID) private var sheetID
    @State private var viewportIncoming = Set<String>()
    @State private var reactionMessageID: String?
    @State private var markedIDs = Set<String>()
    @State private var markingRead = false
    var context: MarketMessageContext? = nil
    var threadKey = "*"
    @State private var orderID: String?
    /// Alias chats have no account behind them: no profile, timers, escrow or reactions.
    private var isMatch: Bool { isPrivateMatch(conversation.id) }
    private func resolveCurrent() -> MarketConversation {
        store.snapshot.conversations.first(where: { $0.id == conversation.id }) ?? MarketConversation(id: conversation.id, name: conversation.name, messages: [])
    }
    private func messages(in current: MarketConversation) -> [MarketMessage] {
        threadKey == "*" ? current.messages : current.messages.filter { $0.threadKey == threadKey }
    }
    private func incomingIDs(in visibleMessages: [MarketMessage]) -> [String] {
        visibleMessages.filter { !$0.mine && $0.unread == true && viewportIncoming.contains($0.id) }.map(\.id)
    }
    var body: some View {
        let current = resolveCurrent()
        let visibleMessages = messages(in: current)
        let answered = current.messages.contains(where: \.mine)
        let person = store.snapshot.people[current.id] ?? .unnamed(current.id)
        let sentMoney = visibleMessages.contains { $0.mine && $0.cashu?.status == "unverified" }
        let readTrackingEnabled = !store.demo && store.ready
        let currentIncomingIDs = incomingIDs(in: visibleMessages)
        MarketNavigationContainer {
            VStack(spacing: 0) {
                #if os(macOS)
                HStack(spacing: 8) {
                    MarketPageBackButton()
                    if isMatch { PrivateMatchRow(title: current.name, subtitle: nil).accessibilityAddTraits(.isHeader) } else {
                    UserAvatar(person: person, size: 32)
                    UserName(person: person)
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                    }
                    Spacer(minLength: 0)
                }
                .foregroundStyle(MarketTheme.ink)
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
                #endif
                if isMatch {
                    PrivateMatchChatBanner(chatID: conversation.id).padding(.horizontal, 18).padding(.top, 8)
                }
                if let id = context?.orderId {
                    Button { orderID = id } label: { Text(inboxContextTitle(context, snapshot: store.snapshot)).marketFont(size: 14, weight: .medium).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.vertical, 12) }
                } else if context?.listing != nil { Text(inboxContextTitle(context, snapshot: store.snapshot)).marketFont(size: 13).foregroundStyle(MarketTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.vertical, 12) }
                ScrollViewReader { proxy in
                    GeometryReader { viewport in
                    ScrollView {
                        LazyVStack(spacing: 13) {
                            if isMatch {
                                Label("Private match", systemImage: "lock.fill").marketFont(size: 11).foregroundStyle(MarketTheme.muted).padding(.vertical, 15)
                            } else {
                            Label("Private conversation", systemImage: "lock.fill").marketFont(size: 11).foregroundStyle(MarketTheme.muted).padding(.vertical, 15)
                            if !current.messages.isEmpty && current.messages.allSatisfy({$0.id.hasPrefix("notice-")}) {
                                Text("New chat messages use your Market profile.").font(.caption).foregroundStyle(MarketTheme.muted)
                            } else { ChatTimerControl(peer:conversation.id) }
                            }
                            if context?.orderId == nil && !isMatch {
                                EscrowInboxCards(peer: conversation.id, listing: context?.listing)
                            }
                            ForEach(visibleMessages) { message in
                                HStack {
                                    if message.mine { Spacer(minLength: 42) }
                                    VStack(alignment: .leading, spacing: 12) {
                                        if let payment = message.cashu {
                                            PaymentMessageView(payment: payment, mine: message.mine, refund: message.refund == true)
                                            if !message.words.isEmpty { Text(message.words).marketFont(size: 15).lineSpacing(3) }
                                        } else if message.mine || message.id.hasPrefix("notice-") {
                                            if !message.text.isEmpty { Text(message.words).marketFont(size: 16).lineSpacing(3) }
                                        } else if !message.text.isEmpty {
                                            MarketTranslation(fields: [AttributedString(message.words)]) { Text($0[0]).marketFont(size: 16).lineSpacing(3) }
                                        }
                                        ForEach(message.files ?? [], id: \.self) { ChatFileView(file: $0, open: message.mine || answered) }
                                        if let id = message.orderId, id != context?.orderId { Button("View order") { orderID = id }.marketFont(size: 13, weight: .semibold) }
                                        messageFooter(message)
                                        if !(message.reactions ?? []).isEmpty {
                                            HStack(spacing: 6) {
                                                ForEach(message.reactions ?? [], id: \.emoji) { reaction in
                                                    reactionButton(reaction, on: message.id)
                                                }
                                            }
                                        }
                                    }.padding(.horizontal, 16).padding(.vertical, 13)
                                        .foregroundStyle(MarketTheme.ink).background(message.mine ? MarketTheme.mint : MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
                                    if !message.mine { Spacer(minLength: 42) }
                                }.id(message.id)
                                    .background {
                                        if readTrackingEnabled && !message.mine && message.unread == true && !markedIDs.contains(message.id) {
                                            GeometryReader { row in Color.clear.preference(key: MessageFramesKey.self, value: [message.id: row.frame(in: .named("messageViewport"))]) }
                                        }
                                    }
                            }
                        }.padding(.horizontal, 21).padding(.bottom, 16)
                    }.coordinateSpace(name: "messageViewport")
                        .onPreferenceChange(MessageFramesKey.self) { frames in
                            guard readTrackingEnabled else { return }
                            let unreadIncoming = Set(visibleMessages.lazy.filter { !$0.mine && $0.unread == true && !markedIDs.contains($0.id) }.map(\.id))
                            let next = frames.isEmpty || unreadIncoming.isEmpty ? Set<String>() : NativeMessagePresentation.visibleIncoming(frames: frames, viewport: viewport.size, incoming: unreadIncoming)
                            if next != viewportIncoming { viewportIncoming = next }
                        }
                        .marketStartsAtEnd()
                        .onAppear { if let last = visibleMessages.last { proxy.scrollTo(last.id, anchor: .bottom) } }
                        .onChange(of: visibleMessages.count) { _ in if let last = visibleMessages.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } } }
                    }
                }
                MarketInlineError().padding(.horizontal, 18)
                ChatComposerBar(peerID: conversation.id, context: context, threadKey: threadKey, isMatch: isMatch)
            }.background(MarketTheme.paper).navigationTitle("").marketInlineTitle()
                #if os(macOS)
                // An order opened from here needs its own Back button.
                .navigationBarBackButtonHidden(orderID == nil)
                #else
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        if isMatch { PrivateMatchRow(title: current.name, subtitle: nil) } else { UserRow(person: person, size: 30) }
                    }
                    ToolbarItem(placement: .cancellationAction) { MarketDoneButton { dismiss() } }
                }
                #endif
                .marketPage(isPresented: Binding(get: { orderID != nil }, set: { if !$0 { orderID = nil } })) { if let orderID { OrderDetailView(orderID: orderID).marketSheetScope() } }
                .onAppear { displayedAccount = store.snapshot.publicKey; appeared = true; foreground = scenePhase == .active; updateVisibleReadState() }
                .onDisappear { appeared = false; foreground = false; clearActiveContext() }
                // Somebody may collect a code while its chat is open.
                .task(id: sentMoney && scenePhase == .active) {
                    guard sentMoney, scenePhase == .active else { return }
                    store.checkSent(conversation.id)
                    for _ in 0..<WalletWords.looks { do { try await Task.sleep(nanoseconds: WalletWords.lookAgain) } catch { return }; store.checkSent(conversation.id) }
                }
                .onChange(of: store.activeSheetID) { _ in updateVisibleReadState() }
                .onChange(of: store.profileSetupRequested) { _ in updateVisibleReadState() }
                .onChange(of: currentIncomingIDs) { _ in updateVisibleReadState() }
                .onChange(of: scenePhase) { value in foreground = value == .active; updateVisibleReadState() }
                .onChange(of: reactionMessageID) { _ in updateVisibleReadState() }
                .onChange(of: orderID) { _ in updateVisibleReadState() }
                .onChange(of: store.snapshot.publicKey) { _ in appeared = false; clearActiveContext(); dismiss() }
        }
    }
    private var foregroundVisible: Bool {
        appeared && foreground && orderID == nil && reactionMessageID == nil && !store.profileSetupRequested && (sheetID == nil ? store.activeSheetCount == 0 : store.activeSheetID == sheetID) && !store.demo && store.ready && !displayedAccount.isEmpty && displayedAccount == store.snapshot.publicKey && store.snapshot.conversations.contains(where: { $0.id == conversation.id })
    }
    private func reactionButton(_ reaction: NativeMessageReaction, on message: String) -> some View {
        Button { react(message, emoji: reaction.emoji) } label: { Text("\(reaction.emoji) \(reaction.count)").marketFont(size: 12) }
            .buttonStyle(.bordered).disabled(store.busy || store.demo).tint(reaction.reactedByMe ? MarketTheme.green : MarketTheme.muted)
            .accessibilityLabel("\(reaction.emoji), \(reaction.count) reactions")
            .accessibilityValue(reaction.reactedByMe ? "Selected. Tap to remove your reaction." : "Tap to react.")
    }
    private func react(_ id: String, emoji: String) {
        guard appeared, foreground, orderID == nil, !store.profileSetupRequested, (sheetID == nil ? store.activeSheetCount == 0 : store.activeSheetID == sheetID), !store.demo, displayedAccount == store.snapshot.publicKey else { return }
        store.command(["type": "toggle_reaction", "peer_id": conversation.id, "message_id": id, "emoji": emoji])
    }
    private func messageFooter(_ message: MarketMessage) -> some View {
        HStack(spacing: 6) {
            if message.createdAt > 0 { Text(messageMoment(message.createdAt)) }
            if message.mine { Text(NativeMessagePresentation.delivery(message.delivery)) }
            Spacer(minLength: 4)
            if message.id.hasPrefix("notice-") { Text("Anonymous notice") } else if isMatch { EmptyView() } else {
            Button { reactionMessageID = message.id } label: { Image(systemName: "face.smiling") }
                .buttonStyle(.plain).accessibilityLabel("React to message").disabled(store.demo || store.busy)
                .popover(isPresented: Binding(get: { reactionMessageID == message.id }, set: { if !$0 { reactionMessageID = nil } })) {
                    HStack(spacing: 12) {
                        ForEach(NativeMessagePresentation.emoji, id: \.self) { emoji in
                            Button { react(message.id, emoji: emoji); reactionMessageID = nil } label: { Text(emoji).font(.title2) }.buttonStyle(.plain).accessibilityLabel("React " + emoji)
                        }
                    }.padding(20)
                }
            }
        }.marketFont(size: 10).foregroundStyle(MarketTheme.muted)
    }
    private func clearActiveContext() {
        if store.activePushPeerID == conversation.id && store.activePushThreadID == threadKey { store.setActivePushContext(peerID: nil, threadID: nil) }
    }
    private func updateVisibleReadState() {
        guard foregroundVisible else { clearActiveContext(); return }
        store.setActivePushContext(peerID: conversation.id, threadID: threadKey)
        guard !markingRead else { return }
        let current = resolveCurrent()
        let visibleMessages = messages(in: current)
        let batch = Array(incomingIDs(in: visibleMessages).filter { !markedIDs.contains($0) }.prefix(256))
        guard !batch.isEmpty else { return }
        let account = displayedAccount
        markingRead = true; markedIDs.formUnion(batch)
        store.command(["type": "mark_messages_read", "message_ids": batch]) { success in
            markingRead = false
            guard account == store.snapshot.publicKey else { return }
            if success { updateVisibleReadState() } else { markedIDs.subtract(batch) }
        }
    }
}

/// Isolated composer bar so typing and photo staging never invalidate the message list.
private struct ChatComposerBar: View {
    @EnvironmentObject private var store: MarketStore
    let peerID: String
    let context: MarketMessageContext?
    let threadKey: String
    let isMatch: Bool
    @State private var displayedAccount = ""
    @State private var appeared = false
    @State private var draftText = ""
    @State private var loadedDraftKey: NativeMessageDrafts.Key?
    @State private var photos: [ChatPhotoDraft] = []
    @State private var sendingPhotos = false
    @State private var photoProblem: String?

    private var draftKey: NativeMessageDrafts.Key {
        .init(account: displayedAccount, peer: peerID, context: context?.key ?? threadKey)
    }
    private var nothingToSend: Bool { draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && photos.isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            if let photoProblem { Text(photoProblem).font(.footnote).foregroundStyle(.red).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18) }
            if !photos.isEmpty { ChatPhotoStrip(photos: $photos, sending: sendingPhotos) }
            HStack(spacing: 10) {
                if !isMatch { ChatPhotoButton(photos: $photos, problem: $photoProblem).disabled(sendingPhotos || store.demo) }
                TextField("Write a message…", text: $draftText, prompt: Text("Write a message…").foregroundColor(MarketTheme.muted), axis: .vertical).lineLimit(1...5).padding(14).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20)).accessibilityIdentifier("messageInput")
                Button { send() } label: { Image(systemName: "arrow.up").marketFont(size: 18, weight: .semibold).foregroundStyle(MarketTheme.onAction).frame(width: 44, height: 44).background(MarketTheme.action, in: Circle()).opacity(nothingToSend ? 0.4 : 1) }.disabled(nothingToSend || sendingPhotos || store.busy || store.demo).accessibilityLabel("Send message")
            }.padding(16)
        }
        .onAppear { displayedAccount = store.snapshot.publicKey; loadDraft(); appeared = true }
        .onDisappear { persistDraft(); appeared = false }
        .onChange(of: draftText) { value in
            guard let key = loadedDraftKey, key == draftKey, displayedAccount == store.snapshot.publicKey else { return }
            store.messageDrafts[key] = value
        }
        .onChange(of: peerID) { _ in
            persistDraft()
            if appeared { loadDraft() }
        }
        .onChange(of: store.snapshot.publicKey) { _ in appeared = false }
    }

    private func loadDraft() {
        let key = draftKey
        guard !key.account.isEmpty else { return }
        loadedDraftKey = key
        draftText = store.messageDrafts[key]
    }
    private func persistDraft() {
        guard let key = loadedDraftKey, displayedAccount == store.snapshot.publicKey else { return }
        store.messageDrafts[key] = draftText
    }
    private func send() {
        let pending = draftText
        let key = draftKey
        guard !key.account.isEmpty, key.account == store.snapshot.publicKey else { return }
        store.messageDrafts[key] = pending
        var request: [String: Any] = ["type": "send_message", "peer_id": peerID, "text": pending]
        if let context, let value = try? MarketJSON.object(context) { request["context"] = value }
        guard !photos.isEmpty else {
            store.command(request) { sent in
                store.messageDrafts.sent(pending, for: key, success: sent)
                if sent && draftText == pending && loadedDraftKey == key { draftText = "" }
            }
            return
        }
        sendingPhotos = true; photoProblem = nil
        Task {
            do {
                for index in photos.indices where photos[index].link == nil {
                    photos[index].link = try await store.sendPrivatePhoto(photos[index].file, number: index + 1, expectedOwner: key.account)
                }
                guard key.account == store.snapshot.publicKey else { return }
                request["text"] = ([pending.trimmingCharacters(in: .whitespacesAndNewlines)] + photos.compactMap(\.link)).filter { !$0.isEmpty }.joined(separator: "\n")
                store.command(request) { sent in
                    store.messageDrafts.sent(pending, for: key, success: sent)
                    if sent && draftText == pending && loadedDraftKey == key { draftText = "" }
                    if sent { photos = [] }
                    sendingPhotos = false
                }
            } catch { sendingPhotos = false; photoProblem = "Could not send the photo. It is still here, so try again." }
        }
    }
}


/// An alias chat is labeled by its match, never by a person.
struct PrivateMatchRow: View {
    let title: String
    let subtitle: String?
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "theatermasks.fill").marketFont(size: subtitle == nil ? 15 : 20).foregroundStyle(MarketTheme.onAction)
                .frame(width: subtitle == nil ? 30 : 48, height: subtitle == nil ? 30 : 48).background(MarketTheme.action, in: Circle())
            VStack(alignment: .leading, spacing: 3) {
                Text(title).marketFont(size: 16, weight: .semibold).lineLimit(1)
                if let subtitle { Text(subtitle).marketFont(size: 14).foregroundStyle(MarketTheme.muted).lineLimit(1) }
            }
        }.accessibilityElement(children: .combine)
    }
}
