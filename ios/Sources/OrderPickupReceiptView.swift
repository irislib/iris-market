import SwiftUI

enum HandoffSheet: Hashable, Identifiable {
    case authority(MarketOrderHandoff), acknowledgment, scanPickup, receipt(String?), scanReceipt
    var id: Self { self }
    var isReceipt: Bool { if case .receipt = self { return true }; return false }
    var title: String {
        switch self {
        case .authority(let handoff): return handoff.codeName
        case .acknowledgment: return "pickup acknowledgment"
        case .scanPickup: return "pickup code"
        case .receipt, .scanReceipt: return "pickup receipt"
        }
    }
    var heading: String { title.prefix(1).uppercased() + title.dropFirst() }
    var isScanner: Bool {
        switch self {
        case .scanPickup, .scanReceipt: return true
        case .authority(let handoff): return handoff.action == "scan"
        default: return false
        }
    }
    func request(orderID: String, scanned: String? = nil) -> [String: Any] {
        var request: [String: Any] = ["order_id": orderID]
        switch self {
        case .authority(let handoff):
            request["type"] = scanned == nil ? "show_order_handoff" : "verify_order_handoff"
            request["kind"] = handoff.kind
            request["pass"] = scanned
        case .acknowledgment: request["type"] = "acknowledge_order_pickup"
        case .scanPickup:
            request["type"] = "verify_order_handoff"
            request["kind"] = "pickup"
            request["pass"] = scanned
        case .receipt(let reference):
            request["type"] = "show_pickup_receipt"
            request["reference"] = reference
        case .scanReceipt:
            request["type"] = "verify_pickup_receipt"
            request["receipt"] = scanned
        }
        return request
    }
}

struct OrderPickupReceiptView: View {
    let order: MarketOrder
    let confirm: () -> Void
    let present: (HandoffSheet) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if order.pickupReceiptRole != nil || order.pickupReceipt != nil { receiptSection }
            if let earlier = order.previousPickupReceipts, !earlier.isEmpty {
                DisclosureGroup("Earlier pickup receipts") {
                    ForEach(earlier, id: \.reference) { receipt in
                        VStack(alignment: .leading, spacing: 4) {
                            receiptTime("Collected", receipt.collectedAt)
                            receiptTime("Handed over", receipt.confirmedAt)
                            Button("Show earlier receipt QR") { present(.receipt(receipt.reference)) }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private var receiptSection: some View {
        if let receipt = order.pickupReceipt, receipt.state != "confirmed" {
            let expiry = Date(timeIntervalSince1970: TimeInterval(receipt.collectedAt) + 121)
            TimelineView(.explicit([Date(), expiry].sorted())) { context in currentPickup(fresh: context.date < expiry) }
        } else {
            currentPickup(fresh: true)
        }
    }

    /// The order page offers collecting, confirming and scanning. This folds the signed record away.
    @ViewBuilder private func currentPickup(fresh: Bool) -> some View {
        let receipt = order.pickupReceipt
        let role = order.pickupReceiptRole
        let active = ["accepted", "in-transit"].contains(order.status)
        let confirmed = receipt?.state == "confirmed"
        if receipt != nil || role != "merchant" && active {
            DisclosureGroup("Pickup receipt") {
                VStack(alignment: .leading, spacing: 10) {
                    if let receipt { receiptTime("Collected", receipt.collectedAt) }
                    if confirmed, let at = receipt?.confirmedAt {
                        receiptTime("Handed over", at)
                        Button("Show receipt QR") { present(.receipt(nil)) }
                    } else {
                        Text(receipt == nil ? "It appears here after the handover. If a phone is offline, scan it from the other person’s screen." : role == "merchant" && !fresh ? "Ask the collector to show a fresh pickup receipt." : "Waiting for the handover to be confirmed.").font(.subheadline).foregroundStyle(.secondary)
                        if role == "collector" && active {
                            if receipt != nil && fresh { Button("Show pickup receipt") { present(.acknowledgment) } }
                            else if receipt != nil { Button("Ask for the receipt again") { confirm() } }
                            else if order.escrowTradeId != nil || order.deliveryRequest != nil && order.status == "in-transit" { Button("I’ve picked it up") { confirm() } }
                            if let handoff = order.handoffs?.first(where: { $0.kind == "pickup" && $0.action == "show" }) {
                                Button("Show pickup code") { present(.authority(handoff)) }
                            }
                        }
                        if role == "collector" || role == "observer" { Button("Scan receipt QR") { present(.scanReceipt) } }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
            }
        }
    }

    private func receiptTime(_ label: String, _ time: Int64) -> some View {
        let date = Date(timeIntervalSince1970: TimeInterval(time))
        return Label(label + " · " + date.formatted(date: .abbreviated, time: .shortened), systemImage: "checkmark.circle.fill")
            .font(.subheadline)
    }
}
