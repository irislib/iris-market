import SwiftUI

/// Whether the buyer's money is locked until they have the order, and who helps if something goes wrong.
@MainActor final class OrderPaymentChoice: ObservableObject {
    struct Request: Equatable { let listing: String; let checkout: EscrowCheckout; let provider: String
        static func == (a: Self, b: Self) -> Bool { a.checkout.id == b.checkout.id } }
    @Published var protected = false
    @Published var otherProvider = false
    /// Shows the suggested provider's profile.
    @Published var about = false
    @Published var error: String?
    @Published fileprivate(set) var sending: Request?
    /// The suggested provider.
    @Published fileprivate(set) var provider: EscrowDefault?
    /// The order has no total in sats yet, so the next page asks for it.
    @Published fileprivate var needsAmount = false
    @Published fileprivate var decided = false
    /// Paying directly is never the silent default: the buyer chooses it, or is asked to.
    var undecided: Bool { !decided && !protected }
    func ready() -> Bool { error = undecided ? "Choose how you want to pay." : nil; return !undecided }
    /// Stays the same for this checkout, so trying again never creates a second order.
    fileprivate let tradeID = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "").lowercased()
    /// The payment page comes first, instead of sending the order in one step.
    var choosesProvider: Bool { protected && (otherProvider || provider == nil || needsAmount) }
    var nextTitle: String { otherProvider || provider == nil ? "Choose escrow provider" : "Continue" }
    func send(_ listing: String, _ checkout: EscrowCheckout) {
        guard let provider, sending == nil else { return }
        error = nil; sending = Request(listing: listing, checkout: checkout, provider: provider.profile)
    }
}

struct OrderPaymentChoiceView: View {
    @EnvironmentObject private var store: MarketStore
    @ObservedObject var choice: OrderPaymentChoice
    let listing: MarketListing
    let quantity: Int
    let delivery: MarketDeliveryCost?
    /// The total in sats, when the prices or today's rate give one.
    private var sats: UInt64? { store.sats(listing, quantity: quantity, delivery: delivery) }
    private var suggested: EscrowDefault? {
        guard let value = store.snapshot.escrowDefault, value.profile != listing.author, value.profile != store.snapshot.publicKey else { return nil }
        return value
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Payment").font(.headline)
            let helper = suggested.flatMap { choice.otherProvider ? nil : $0.name } ?? "An escrow provider"
            option(true, "Protected payment", "Your money is locked until \(listing.isTransportService ? "the job is done" : "you have your order"). Something wrong? \(helper) helps settle it.").accessibilityIdentifier("protectedPayment")
            if choice.protected, let suggested {
                VStack(alignment: .leading, spacing: 2) {
                    Text(choice.otherProvider ? "You choose the provider next." : suggested.notice).font(.caption).foregroundStyle(MarketTheme.muted)
                    if !choice.otherProvider {
                        Button { choice.about = true } label: { link("About \(suggested.name)") }
                    }
                    Button { choice.otherProvider.toggle() } label: { link(choice.otherProvider ? "Use \(suggested.name)" : "Use another escrow provider") }
                    if !choice.otherProvider, let sats, !["SAT", "SATS", "TESTSAT", "TESTSATS"].contains(listing.currency.uppercased()) {
                        Text("You will lock \(sats.formatted()) sats at today’s rate.").font(.caption).foregroundStyle(MarketTheme.muted)
                    }
                    if !choice.otherProvider, sats == nil {
                        Text("\((Double(listing.price) ?? 0) > 0 ? "Today’s exchange rate isn’t available right now." : "This has no fixed price.") Next, you set the amount in sats.").font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("amountNext")
                    }
                }.padding(.horizontal, 6)
            }
            option(false, listing.isTransportService ? "Pay them directly" : "Pay the seller directly", "Choose this only if you trust \(listing.isTransportService ? "them" : "the seller"). Nobody can help you get the money back.").accessibilityIdentifier("directPayment")
            if let error = choice.error { Text(error).marketFont(size: 13).foregroundStyle(.red) }
        }
        .onAppear { sync() }.onChange(of: suggested) { _ in sync() }.onChange(of: sats) { _ in sync() }.onChange(of: store.snapshot.settings.escrowUi) { _ in sync() }
    }
    private func link(_ title: String) -> some View {
        Text(title).marketFont(size: 13, weight: .semibold).frame(minHeight: 36, alignment: .leading).contentShape(Rectangle())
    }
    private func sync() {
        choice.provider = suggested; choice.needsAmount = sats == nil
        if !choice.decided { choice.protected = store.snapshot.settings.escrowUi }
    }
    private func option(_ value: Bool, _ title: String, _ detail: String) -> some View {
        let selected = choice.protected == value && !choice.undecided
        return Button { choice.decided = true; choice.protected = value; choice.error = nil } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle").marketFont(size: 20).foregroundStyle(MarketTheme.ink)
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).marketFont(size: 15, weight: .semibold).foregroundStyle(MarketTheme.ink)
                    Text(detail).marketFont(size: 13).foregroundStyle(MarketTheme.muted).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
            }.padding(15).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 16))
                .overlay { RoundedRectangle(cornerRadius: 16).stroke(selected ? MarketTheme.ink : MarketTheme.line, lineWidth: selected ? 2 : 1) }
                .contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityElement(children: .combine).accessibilityAddTraits(selected ? .isSelected : [])
    }
}

extension View {
    /// The provider's profile over the whole page: on the Mac, a page opened from inside a scrolling form never settles.
    func escrowProviderPage(_ choice: OrderPaymentChoice) -> some View {
        marketPage(isPresented: Binding(get: { choice.about }, set: { choice.about = $0 })) {
            if let provider = choice.provider { AuthorProfileView(author: provider.profile).marketSheetScope() }
        }
    }
}

/// When money moves, said before the button that sends the order.
struct OrderPaymentTiming: View {
    let protected: Bool
    var trip = false
    /// The order offers no protection, so the page has not said yet who holds the money.
    var direct = false
    /// More than one item, which no payment protection covers together.
    var several = false
    var body: some View {
        if direct { Text("You pay \(trip ? "them" : "the seller") directly\(several ? " for several items in one order" : ""). Order only if you trust them: nobody can help you get the money back.").marketFont(size: 13).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("paidDirectly") }
        Text(protected ? "You pay only after \(trip ? "they accept" : "the seller accepts")." : "\(trip ? "They confirm" : "The seller confirms") your request first. No payment is taken here.").marketFont(size: 13).foregroundStyle(MarketTheme.muted)
    }
}

/// Sends the reviewed order with the suggested provider, then opens it.
struct OrderPaymentSender: View {
    @ObservedObject var choice: OrderPaymentChoice
    let onOrder: (String) -> Void
    @State private var created: String?
    var body: some View {
        if let request = choice.sending {
            HStack { ProgressView().controlSize(.small); Text("Sending your order…").marketFont(size: 13).foregroundStyle(MarketTheme.muted) }
            EscrowOrderRequest(listingID: request.listing, provider: request.provider, tradeID: choice.tradeID, checkout: request.checkout, onOrder: { created = $0 }) { error in
                choice.sending = nil
                // The order page finishes an invitation that could not be sent yet.
                if let created { onOrder(created) } else { choice.error = error ?? "Could not send this order. Try again." }
            }.id(request.checkout.id)
        }
    }
}

extension MarketStore {
    /// An order total in whole sats, when the prices or today's rate give one.
    func sats(_ listing: MarketListing, quantity: Int, delivery: MarketDeliveryCost? = nil) -> UInt64? {
        func whole(_ price: String, _ currency: String, _ shown: (amount: Double, currency: String)?) -> Double? {
            guard let amount = shown?.amount ?? Double(price), amount.isFinite, amount >= 0 else { return nil }
            let currency = (shown?.currency ?? currency).uppercased()
            if ["SAT", "SATS", "TESTSAT", "TESTSATS"].contains(currency) { return amount.rounded(.down) }
            guard let rate = snapshot.satsDisplayPrice, rate.currency.uppercased() == currency, rate.amount > 0 else { return nil }
            return (amount / rate.amount).rounded()
        }
        guard quantity > 0, let each = whole(listing.price, listing.currency, listing.displayPrice.map { ($0.amount, $0.currency) }), each >= 1 else { return nil }
        var total = each * Double(quantity)
        if let delivery {
            guard let extra = whole(delivery.price, delivery.currency, delivery.shown.map { ($0.amount, $0.currency) }) else { return nil }
            total += extra
        }
        return total <= 1_000_000_000_000 ? UInt64(total) : nil
    }
}
