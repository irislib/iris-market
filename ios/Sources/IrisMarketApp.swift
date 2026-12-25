import SwiftUI

@main
struct IrisMarketApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(MarketPushDelegate.self) private var pushDelegate
    #endif
    @State private var preferredLanguages = Locale.preferredLanguages
    @AppStorage("market.appearance") private var appearance = "system"
    @StateObject private var store = MarketStore(demo: ProcessInfo.processInfo.arguments.contains("--demo"))
    @Environment(\.scenePhase) private var phase
    #if DEBUG && os(macOS)
    init() { MarketUpdateHarness.startWhenLaunched() }
    #endif
    var body: some Scene {
        WindowGroup("Iris Market") {
            MarketRootView().environmentObject(store).dynamicTypeSize(...DynamicTypeSize.accessibility2).marketKeyboardDismissal().preferredColorScheme(MarketAppearance(rawValue: appearance)?.colorScheme).tint(MarketTheme.green).marketWindowFrame()
                .environment(\.marketPreferredLanguages, preferredLanguages)
                .environment(\.marketDemoMode, store.demo)
                .onReceive(NotificationCenter.default.publisher(for: NSLocale.currentLocaleDidChangeNotification)) { _ in
                    preferredLanguages = Locale.preferredLanguages
                    Task { await MarketLanguageWorker.shared.invalidateAvailability() }
                }
                .onChange(of: phase) { value in
                    if value == .active {
                        preferredLanguages = Locale.preferredLanguages
                        store.startPolling()
                        #if os(macOS)
                        MarketUpdateModel.shared.checkIfDue(preview: store.demo)
                        #endif
                    } else {
                        #if os(macOS)
                        store.rest()
                        #else
                        if store.locationShare.order == nil { store.stopPolling() } else { store.rest() }
                        #endif
                    }
                }
                #if os(macOS)
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in store.startPolling() }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in store.rest() }
                .onChange(of: store.waitingForMe + store.unreadThreads) { NSApplication.shared.dockTile.badgeLabel = $0 > 0 ? String($0) : nil }
                .task { MarketUpdateModel.shared.checkIfDue(preview: store.demo) }
                #endif
        }
        #if os(macOS)
        .defaultSize(width: 1000, height: 760)
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .toolbar) {
                DisplayCurrencyPicker(store: store).pickerStyle(.menu)
            }
        }
        #endif
    }
}
