import SwiftUI

struct ConnectionBadge: View {
    let connection: MarketConnection
    var body: some View {
        if let badge = connection.badge {
            Image(systemName: "checkmark.seal.fill")
                .foregroundColor(badge == "following" ? .blue : badge == "trusted" ? .orange : MarketTheme.muted)
                .accessibilityLabel(connection.description)
        } else if let distance = connection.followDistance {
            Text("\(distance) away").font(.caption2).foregroundStyle(MarketTheme.muted).accessibilityLabel(connection.description)
        }
    }
}

struct AuthorProfileView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var author: String
    @State private var history: [String] = []
    @State private var selection: String?
    @State private var selectedListing: MarketListing?
    @State private var page = UUID()
    @State private var chat: NewChat?
    private let onClose: (() -> Void)?
    init(author: String, onClose: (() -> Void)? = nil) { _author = State(initialValue: author); self.onClose = onClose }
    private var profile: PublicMarketProfile? { store.snapshot.profile?.person.author == author ? store.snapshot.profile : nil }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let profile {
                        HStack(spacing: 15) {
                            UserAvatar(person: profile.person, size: 64)
                            VStack(alignment: .leading, spacing: 7) {
                                UserName(person: profile.person).font(.title2.weight(.semibold))
                                Text(profile.person.connection.followDistance == nil ? "No known connections" : profile.person.connection.description).font(.caption).foregroundStyle(MarketTheme.muted)
                            }
                        }
                        if author != store.snapshot.publicKey {
                            Button {
                                store.command(["type": "contact", "author": author]) { if $0 { chat = .person(author) } }
                            } label: { Label("Message", systemImage: "bubble.left.fill") }
                                .buttonStyle(PrimaryButton(dark: false)).disabled(store.demo || store.busy || !store.snapshot.messagingReady).accessibilityIdentifier("messageProfile")
                        }
                        if !profile.about.isEmpty { MarketTranslation(fields: [ProfileText.linked(profile.about)]) { Text($0[0]).font(.body).textSelection(.enabled) } }
                        if let website = profile.website, let url = URL(string: website) { Link(website, destination: url).font(.subheadline).lineLimit(2) }
                        let known = uniqueKnown(profile)
                        if !known.isEmpty {
                            KnownFollowersLine(people: Array(known.prefix(3)), total: max(known.count, profile.person.connection.followedByFriends), open: { history.append(author); switchAuthor($0) }, showFollowers: { selectFollowers() })
                        }
                        let followers: [MarketPerson]? = selection == "followers" ? orderedFollowers(profile) : nil
                        let followersCount: Int? = profile.followersLoaded == true ? (followers?.count ?? uniqueFollowersCount(profile)) : nil
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                connectionControl("Listings", count: nil, value: "listings")
                                connectionControl("Collections", count: nil, value: "collections")
                                connectionControl("Following", count: profile.followingCount, value: "following")
                                connectionControl("Followers", count: followersCount, value: "followers")
                            }
                        }
                        if selection == "collections" {
                            let feed = store.snapshot.profileListings.flatMap { $0.author == author ? $0 : nil }
                            ProfileCollectionsView(
                                feed: feed, snapshot: store.snapshot, author: author, open: { selectedListing = $0 },
                                saveItem: { store.save($0) }, select: openCollection, retry: { store.command(["type": "load_profile", "author": author]) },
                                more: loadMore, publish: { request, done in
                                    guard store.snapshot.publicKey == author, store.snapshot.canSign, !store.demo else { done(false); return }
                                    store.command(request, completion: done)
                                }
                            ).id(author + store.snapshot.publicKey)
                        } else if let selection {
                            if !store.demo && !profile.loading && (!profile.graphContextLoaded || profile.error != nil) {
                                HStack {
                                    Text("Some connections are unavailable.").font(.caption).foregroundStyle(MarketTheme.muted)
                                    Spacer()
                                    Button("Retry") { store.command(["type": "load_profile", "author": author]) }.font(.caption)
                                }
                            }
                            let people = selection == "following" ? profile.following : (followers ?? [])
                            if people.isEmpty { Text("No connections to show yet.").font(.subheadline).foregroundStyle(MarketTheme.muted).padding(.vertical, 12) }
                            LazyVStack(alignment: .leading, spacing: 20) {
                                ForEach(people) { person in
                                    Button { history.append(author); switchAuthor(person.author) } label: {
                                        UserRow(person: person, subtitle: person.connection.description)
                                    }.buttonStyle(.plain)
                                }
                            }
                        } else {
                            let feed = store.snapshot.profileListings.flatMap { $0.author == author ? $0 : nil }
                            let authorListings = feed?.listings ?? []
                            Text("Listings").font(.headline).accessibilityIdentifier("profileListings")
                            if authorListings.isEmpty { Text("No listings to show yet.").font(.subheadline).foregroundStyle(MarketTheme.muted).padding(.vertical, 12) }
                            LazyVGrid(columns: marketListingColumns, spacing: 22) {
                                ForEach(authorListings) { listing in
                                    ListingCard(listing: listing, open: { selectedListing = listing }, save: { store.save(listing) })
                                }
                            }
                            if let issue = feed?.error {
                                HStack { Text(issue).font(.caption).foregroundStyle(MarketTheme.muted); Spacer(); Button("Retry") { loadMore() } }
                            } else if feed?.canLoadMore == true {
                                Button("Load more") { loadMore() }.frame(maxWidth: .infinity).disabled(feed?.loading == true).accessibilityIdentifier("profileLoadMore")
                            }
                        }
                        if selection != "collections" { ReviewsView(target: author) }
                    } else { UserRow(person: .unnamed(author)) }
                }.padding(23)
            }.background(MarketTheme.paper).navigationTitle("Profile").marketInlineTitle()
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { if !history.isEmpty { Button("Back") { switchAuthor(history.removeLast()) } } }
                    ToolbarItem(placement: .confirmationAction) { MarketDoneButton { if let onClose { onClose() } else { dismiss() } } }
                }
                .marketPage(item: $chat) { NewChatView(chat: $0) }
                .marketPage(item: $selectedListing) { listing in ListingDetailView(listing: listing).marketSheetScope() }
                .task(id: author) { store.showProfile(author, on: page) }
                .onDisappear { cancelFollowers(); store.leaveProfile(on: page) }
        }
    }
    private func uniqueKnown(_ profile: PublicMarketProfile) -> [MarketPerson] {
        var seen = Set<String>()
        return profile.followedByKnown.filter { seen.insert($0.author).inserted }
    }
    private func uniqueFollowersCount(_ profile: PublicMarketProfile) -> Int {
        var seen = Set<String>()
        seen.reserveCapacity(profile.followedByKnown.count + profile.followers.count)
        for person in profile.followedByKnown { seen.insert(person.author) }
        for person in profile.followers { seen.insert(person.author) }
        return seen.count
    }
    private func orderedFollowers(_ profile: PublicMarketProfile) -> [MarketPerson] {
        let people = profile.followedByKnown + profile.followers
        let byAuthor = Dictionary(people.map { ($0.author, $0) }, uniquingKeysWith: { first, _ in first })
        return NativeProfileConnections.ordered(known: profile.followedByKnown.map(\.author), followers: profile.followers.map(\.author)).compactMap { byAuthor[$0] }
    }
    private func openCollection(_ id: String?) {
        guard store.snapshot.profileListings?.author == author else { return }
        var request: [String: Any] = ["type": "open_collection", "author": author]
        if let id { request["identifier"] = id }
        store.command(request)
    }
    private func selectFollowers() {
        if selection == "collections" { openCollection(nil) }
        selection = "followers"
        if profile?.followersLoaded != true, profile?.followersLoading != true { loadFollowers() }
    }
    private func loadFollowers() { guard !store.demo else { return }; store.command(["type": "load_profile_followers", "author": author]) }
    private func cancelFollowers() { store.command(["type": "cancel_profile_followers", "author": author]) }
    private func switchAuthor(_ next: String) { cancelFollowers(); selection = nil; author = next }
    private func loadMore() { store.command(["type": "load_more_profile_listings", "author": author]) }
    private func connectionControl(_ label: String, count: Int?, value: String) -> some View {
        let selected = selection == value || (selection == nil && value == "listings")
        return Button {
            // Tabs stay selected when tapped again; Listings is the default view.
            let next = value == "listings" ? nil : value
            if selection == "followers" && next != "followers" { cancelFollowers() }
            if selection == "collections" && next != "collections" { openCollection(nil) }
            selection = next
            if next == "followers", profile?.followersLoaded != true, profile?.followersLoading != true { loadFollowers() }
        } label: {
            HStack(spacing: 5) { Text(label); if let count { Text("\(count)").fontWeight(.semibold).opacity(0.75) } }
                .marketFont(size: 13, weight: .medium).padding(.horizontal, 14).padding(.vertical, 10)
                .foregroundStyle(selected ? MarketTheme.onAction : MarketTheme.ink)
                .background(selected ? MarketTheme.action : MarketTheme.surface, in: Capsule())
        }.buttonStyle(.plain).accessibilityIdentifier("profile\(label)")
            .accessibilityAddTraits(selected ? .isSelected : [])
    }

}

/// The same profile components as follower rows, with wrapping for small screens.
struct KnownFollowersLine: View {
    let people: [MarketPerson]
    let total: Int
    let open: (String) -> Void
    let showFollowers: () -> Void
    var body: some View {
        ProfileInlineLayout(spacing: 4) {
            Text("Followed by").foregroundStyle(MarketTheme.muted)
            ForEach(Array(people.enumerated()), id: \.element.author) { index, person in
                HStack(spacing: 2) {
                    Button { open(person.author) } label: {
                        HStack(spacing: 4) { UserAvatar(person: person, size: 20); UserName(person: person) }
                    }.buttonStyle(.plain)
                    if index < people.count - 1 { Text(",").foregroundStyle(MarketTheme.muted) }
                }
            }
            let remaining = NativeProfileConnections.remaining(total: total, displayed: people.count)
            if remaining > 0 { Button("and \(remaining) others", action: showFollowers).buttonStyle(.plain) }
        }.font(.caption).accessibilityIdentifier("profileFollowedBy")
    }
}

private struct ProfileInlineLayout: Layout {
    var spacing: CGFloat
    private func arrange(_ subviews: Subviews, width: CGFloat) -> (CGSize, [CGPoint]) {
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, used: CGFloat = 0
        var positions: [CGPoint] = []
        for view in subviews {
            let size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0 && x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            positions.append(CGPoint(x: x, y: y)); x += size.width + spacing
            used = max(used, x - spacing); rowHeight = max(rowHeight, size.height)
        }
        return (CGSize(width: used, height: y + rowHeight), positions)
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(subviews, width: proposal.width ?? 300).0
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let positions = arrange(subviews, width: bounds.width).1
        for (view, point) in zip(subviews, positions) { view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: ProposedViewSize(width: bounds.width, height: nil)) }
    }
}

/// Profile descriptions show web addresses and Nostr profile ids as links.
enum ProfileText {
    private static let linkPattern = try! NSRegularExpression(pattern: #"https?://[^\s<>"']+[^\s<>"'.,;:!?)\]]|(?:nostr:)?(?:npub|nprofile)1[02-9ac-hj-np-z]{20,}"#, options: [.caseInsensitive])
    static func linked(_ text: String) -> AttributedString {
        var result = AttributedString(text)
        for match in linkPattern.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let range = Range(match.range, in: text), let attributed = Range(range, in: result) else { continue }
            let value = String(text[range])
            let target = value.lowercased().hasPrefix("http") ? value : "https://market.iris.to/" + value.replacingOccurrences(of: "nostr:", with: "", options: .caseInsensitive)
            if let url = URL(string: target) { result[attributed].link = url }
        }
        return result
    }
}
