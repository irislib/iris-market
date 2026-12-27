import SwiftUI

/// An optional locked copy of this person's orders and messages on our server.
struct ServerCopy: Decodable, Equatable {
    struct Other: Decodable, Equatable, Identifiable {
        var entry: String
        var at: Double
        var removing = false
        var id: String { entry }
    }
    var on = false
    var saving = false
    var savedAt: Double?
    var failed = false
    /// Turned off, but the server still has it.
    var leaving = false
    /// Earlier orders and messages are coming in from a copy.
    var reading = false
    /// Another device kept a copy, and nobody has said yet whether this one goes on with it.
    var offer = false
    var others: [Other] = []

    /// How it is going, or nothing while there is nothing to say.
    var line: String? {
        if on && failed { return "The copy could not be saved yet. This device tries again by itself." }
        if saving { return "Saving the copy…" }
        if on && savedAt != nil { return "Saved. New orders and messages follow within a minute." }
        if leaving { return failed ? "The copy is turned off as soon as a server answers." : "Turning the copy off…" }
        return nil
    }
}

/// Somebody who kept a copy on another device is asked once whether this one goes on with it.
struct ServerCopyOfferCard: View {
    @EnvironmentObject private var store: MarketStore
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Keep your copy going?", systemImage: "lock.icloud.fill").marketFont(size: 16, weight: .semibold)
            Text("Your other device kept a locked copy of your orders and messages online. This device doesn’t yet.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("Keep a copy") { store.command(["type": "set_server_copy", "on": true]) }.buttonStyle(PrimaryButton()).accessibilityIdentifier("keepServerCopy")
                Button("Not now") { store.command(["type": "decline_server_copy"]) }.buttonStyle(PrimaryButton(dark: false)).accessibilityIdentifier("declineServerCopy")
            }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
    }
}

/// Turns the copy on or off, and deletes what other devices left there.
struct ServerCopyView: View {
    @EnvironmentObject private var store: MarketStore
    let copy: ServerCopy
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Toggle(isOn: Binding(get: { copy.on }, set: { store.command(["type": "set_server_copy", "on": $0]) })) {
                Text("Keep a locked copy of my orders and messages online").marketFont(size: 16, weight: .semibold).fixedSize(horizontal: false, vertical: true)
            }.tint(MarketTheme.green).accessibilityIdentifier("serverCopy")
            small("Your 12 words then bring those back too, even if you lose this device. Only your words open it. Servers see that you keep a copy, its size and when it changes. Turning it off throws away the key: the locked files may stay online, but nobody can open them.")
            if let line = copy.line { small(line).accessibilityIdentifier("serverCopyLine") }
            ForEach(copy.others) { other in
                small("Another device saved a copy on \(Date(timeIntervalSince1970: other.at).formatted(date: .long, time: .omitted)).")
                Button(other.removing ? "Turning it off…" : "Turn it off") { store.command(["type": "remove_server_copy", "entry": other.entry]) }
                    .marketFont(size: 15, weight: .semibold).disabled(other.removing)
            }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 18))
            .onAppear { store.command(["type": "look_for_copies"]) }
    }
    private func small(_ text: String) -> some View { Text(text).marketFont(size: 13).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true) }
}
