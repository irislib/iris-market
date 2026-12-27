import SwiftUI

/// What this person's other devices have, or lack, of what came before they joined.
struct DeviceHistory: Decodable, Equatable {
    /// Signed in after this one, and nobody has said yet whether they get what came before.
    var asking: [String] = []
    var declined: [String] = []
    /// The earlier history is still on another device.
    var waiting = false
    var receiving = false
    static let elsewhere = "If you used Iris Market on another device, open it there to bring your earlier ones over."
}

@MainActor extension MarketStore {
    func shareHistory(with devices: [String], _ share: Bool) {
        for device in devices { command(["type": "share_history", "device": device, "share": share]) }
    }
}

/// Asks whether this person's other devices get what came before they joined.
struct DeviceHistoryCard: View {
    @EnvironmentObject private var store: MarketStore
    var body: some View {
        if let history = store.snapshot.deviceHistory, !history.asking.isEmpty {
            let one = history.asking.count == 1
            VStack(alignment: .leading, spacing: 12) {
                Label(one ? "You’re also signed in on another device" : "You’re also signed in on \(history.asking.count) other devices", systemImage: "laptopcomputer.and.iphone").marketFont(size: 16, weight: .semibold)
                Text("Send \(one ? "it" : "them") your earlier orders and messages? They include addresses, so say yes only if you signed in there yourself.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 10) {
                    Button("Send them") { store.shareHistory(with: history.asking, true) }.buttonStyle(PrimaryButton()).accessibilityIdentifier("sendHistory")
                    Button("Not now") { store.shareHistory(with: history.asking, false) }.buttonStyle(PrimaryButton(dark: false)).accessibilityIdentifier("keepHistory")
                }.disabled(store.busy)
            }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
        } else if store.snapshot.deviceHistory?.receiving == true || store.snapshot.serverCopy?.reading == true {
            HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Getting your earlier orders and messages…").marketFont(size: 14).foregroundStyle(MarketTheme.muted) }
        }
    }
}
