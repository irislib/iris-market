import Network
import SwiftUI
#if canImport(UIKit)
import UIKit
#else
import AppKit
#endif

enum MarketAppearance: String, CaseIterable {
    case system, light, dark
    var colorScheme: ColorScheme? { switch self { case .system: return nil; case .light: return .light; case .dark: return .dark } }
    var label: String { rawValue.capitalized }
}

private struct MarketFont: ViewModifier {
    @ScaledMetric private var size: CGFloat
    let weight: Font.Weight
    let design: Font.Design
    init(_ size: CGFloat, _ weight: Font.Weight, _ design: Font.Design) {
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body); self.weight = weight; self.design = design
    }
    func body(content: Content) -> some View { content.font(.system(size: size, weight: weight, design: design)) }
}
extension View {
    /// Text and symbols of this size, larger or smaller with the text size the person chose for their device.
    func marketFont(size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default) -> some View { modifier(MarketFont(size, weight, design)) }
}
enum MarketTheme {
    private static func adaptive(_ light: (Double, Double, Double), _ dark: (Double, Double, Double)) -> Color {
#if canImport(UIKit)
        return Color(UIColor { traits in
            let value = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: value.0, green: value.1, blue: value.2, alpha: 1)
        })
#else
        return Color(nsColor: NSColor(name: nil) { appearance in
            let value = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
            return NSColor(red: value.0, green: value.1, blue: value.2, alpha: 1)
        })
#endif
    }
    private static func rgb(_ hex: UInt) -> (Double, Double, Double) {
        (Double((hex >> 16) & 255) / 255, Double((hex >> 8) & 255) / 255, Double(hex & 255) / 255)
    }
    static let paper = adaptive(rgb(0xffffff), rgb(0x14161b))
    static let surface = adaptive(rgb(0xf7f7f8), rgb(0x1d2027))
    static let ink = adaptive(rgb(0x222222), rgb(0xeeeef2))
    static let muted = adaptive(rgb(0x686868), rgb(0xa5a8b3))
    static let mint = adaptive(rgb(0xf0eff4), rgb(0x2d293c))
    static let green = adaptive(rgb(0x252525), rgb(0xc2b5f5))
    static let line = adaptive(rgb(0xe5e5e7), rgb(0x343842))
    static let peach = adaptive(rgb(0xf3f3f5), rgb(0x292d36))
    static let action = adaptive(rgb(0x252525), rgb(0xc2b5f5))
    static let onAction = adaptive(rgb(0xffffff), rgb(0x252036))
    /// The system writes white on its paste button, and ignores it when that is hard to read.
    static let paste = adaptive(rgb(0x252525), rgb(0x5b5280))
    // Controls over listing photos retain a neutral, readable foreground.
    static let artworkInk = Color(white: 34.0 / 255)
}

/// How many things wait for this person.
struct MarketCountBadge: View {
    let count: Int
    var meaning = "waiting for you"
    var body: some View {
        Text(count > 99 ? "99+" : String(count)).marketFont(size: 11, weight: .bold).monospacedDigit().foregroundStyle(MarketTheme.onAction)
            .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18).background(MarketTheme.action, in: Capsule())
            .accessibilityLabel("\(count) \(meaning)")
    }
}

struct PrimaryButton: ButtonStyle {
    var dark = true
    var fullWidth = false
    private var maximumWidth: CGFloat {
        #if os(macOS)
        fullWidth ? .infinity : 320
        #else
        .infinity
        #endif
    }
    func makeBody(configuration: Configuration) -> some View {
        Surface(pressed: configuration.isPressed) {
            configuration.label.marketFont(size: 16, weight: .semibold).frame(maxWidth: maximumWidth).padding(.vertical, 17)
                .foregroundStyle(dark ? MarketTheme.onAction : MarketTheme.ink)
                .background(dark ? MarketTheme.action : MarketTheme.mint, in: RoundedRectangle(cornerRadius: 18))
        }
    }
    /// A button that cannot be used yet looks that way.
    private struct Surface<Label: View>: View {
        let pressed: Bool
        @ViewBuilder let label: Label
        @Environment(\.isEnabled) private var enabled
        var body: some View { label.opacity(enabled ? (pressed ? 0.75 : 1) : 0.4) }
    }
}

extension View {
    /// The one look of a text box outside a grouped form.
    func marketField() -> some View {
        textFieldStyle(.plain).padding(.horizontal, 16).padding(.vertical, 14)
            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
    }
}
struct MarketEmptyState: View {
    let symbol: String
    let title: String
    let description: String
    var action: String? = nil
    var onAction: () -> Void = {}
    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: symbol).marketFont(size: 32, weight: .light).foregroundStyle(MarketTheme.green)
                .frame(width: 82, height: 82).background(MarketTheme.mint.opacity(0.5), in: RoundedRectangle(cornerRadius: 27))
            Text(title).marketFont(size: 24, weight: .semibold).foregroundStyle(MarketTheme.ink)
            Text(description).marketFont(size: 15).foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center).lineSpacing(4).frame(maxWidth: 280)
            if let action { Button(action, action: onAction).marketFont(size: 15, weight: .semibold).foregroundStyle(MarketTheme.action).padding(.top, 4) }
        }.frame(maxWidth: .infinity).padding(.vertical, 48).padding(.horizontal, 24)
    }
}
struct ListingPlaceholder: View {
    var category = ""
    private var symbol: String {
        let name = category.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if name == "transport" { return "car.fill" }
        return ["service", "services", "help", "skills", "jobs", "delivery", "errands"].contains(name) ? "briefcase.fill" : "tag.fill"
    }
    var body: some View {
        GeometryReader { geometry in
            ZStack {
                Rectangle().fill(MarketTheme.surface)
                Image(systemName: symbol)
                    .marketFont(size: min(geometry.size.width, geometry.size.height) * (geometry.size.height < 160 ? 0.4 : 0.24))
                    .foregroundStyle(Color(white: 0.5).opacity(0.20))
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        }.accessibilityHidden(true)
    }
}

private struct MarketSheetIDKey: EnvironmentKey { static let defaultValue: UUID? = nil }
extension EnvironmentValues {
    var marketSheetID: UUID? { get { self[MarketSheetIDKey.self] } set { self[MarketSheetIDKey.self] = newValue } }
}
struct MarketSheetScope: ViewModifier {
    @EnvironmentObject private var store: MarketStore
    @State private var registered = false
    @State private var id = UUID()
    func body(content: Content) -> some View {
        content.environment(\.marketSheetID, id).onAppear {
            if !registered { registered = true; store.registerSheet(id) }
        }.onDisappear {
            if registered { registered = false; store.unregisterSheet(id) }
        }.sheet(isPresented: Binding(get: {
            store.profileSetupRequested && store.activeSheetID == id
        }, set: { if !$0 { store.dismissProfileSetup() } })) {
            ProfileNameEntryView().environmentObject(store).marketSheetFrame()
        }
    }
}
extension View {
    @ViewBuilder func marketSheetScope() -> some View {
        #if os(macOS)
        self
        #else
        // A sheet covers the note of the page below it.
        VStack(spacing: 0) { MarketOfflineNote(); self }.marketSheetFrame().modifier(MarketSheetScope())
        #endif
    }
}
struct MarketInlineError: View {
    @EnvironmentObject private var store: MarketStore
    var body: some View {
        MarketSignerApprovalLink()
        if let issue = store.alert {
            Text(issue).marketFont(size: 13).foregroundStyle(.red).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The same opposing exchange arrows as the web brand (web/icon.svg), drawn natively without a tile.
struct IrisMark: View {
    private static let center = CGPoint(x: 32, y: 32)
    private static func angle(_ point: CGPoint) -> Angle { .radians(atan2(point.y - center.y, point.x - center.x)) }
    /// One arrow; the other is the same shape turned half a circle about the centre.
    private var arrow: Path {
        Path { p in
            let outerStart = CGPoint(x: 10.14, y: 45.13), outerEnd = CGPoint(x: 39.88, y: 7.75)
            let innerStart = CGPoint(x: 36.33, y: 18.69), innerEnd = CGPoint(x: 20, y: 39.21)
            p.move(to: outerStart)
            // SwiftUI's y-down space flips arc direction: `clockwise: false` sweeps clockwise on screen, as the SVG does.
            p.addArc(center: Self.center, radius: 25.5, startAngle: Self.angle(outerStart), endAngle: Self.angle(outerEnd), clockwise: false)
            p.addLine(to: CGPoint(x: 41.49, y: 2.8))
            p.addLine(to: CGPoint(x: 47.13, y: 19.3))
            p.addLine(to: CGPoint(x: 34.72, y: 23.63))
            p.addLine(to: innerStart)
            p.addArc(center: Self.center, radius: 14, startAngle: Self.angle(innerStart), endAngle: Self.angle(innerEnd), clockwise: true)
            p.closeSubpath()
        }
    }
    private static let colors: [Color] = [0xF43F5E, 0xF75E34, 0xF98216, 0xFAB615, 0xB1CA2E, 0x33C658, 0x14BD9A, 0x0BB1D7, 0x2A93EB, 0x4F78F6, 0x7E62F6, 0xB750B6, 0xF43F5E].map { value in
        Color(red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255, blue: Double(value & 0xff) / 255)
    }
    var body: some View {
        GeometryReader { geometry in
            let scale = min(geometry.size.width, geometry.size.height) / 64
            let one = arrow, both = Path { p in p.addPath(one); p.addPath(one.applying(CGAffineTransform(translationX: 64, y: 64).rotated(by: .pi))) }
            AngularGradient(colors: Self.colors, center: .center)
                .frame(width: 64 * scale, height: 64 * scale)
                .mask(both.applying(CGAffineTransform(scaleX: scale, y: scale)).fill())
        }.accessibilityHidden(true)
    }
}

/// Whether this device has a connection at all.
@MainActor final class DeviceOnline: ObservableObject {
    static let shared = DeviceOnline()
    @Published private(set) var offline = false
    private let monitor = NWPathMonitor()
    private var change: Task<Void, Never>?
    private init() {
        monitor.pathUpdateHandler = { path in
            let offline = path.status == .unsatisfied
            Task { @MainActor in DeviceOnline.shared.changed(offline) }
        }
        monitor.start(queue: DispatchQueue(label: "to.iris.market.connection"))
    }
    /// Going from Wi-Fi to mobile data takes a moment and is no news.
    private func changed(_ value: Bool) {
        change?.cancel()
        change = Task { if value { try? await Task.sleep(nanoseconds: 2_000_000_000) }; if !Task.isCancelled, offline != value { offline = value } }
    }
}
/// The system's own paste button needs no permission. Reading the clipboard ourselves asks every time, and after a no it silently does nothing.
struct MarketPasteButton: View {
    let paste: (String) -> Void
    var body: some View {
        PasteButton(payloadType: String.self) { values in
            if let value = values.first { Task { @MainActor in paste(value) } }
        }.buttonBorderShape(.capsule).tint(MarketTheme.paste).accessibilityIdentifier("paste")
    }
}
struct MarketOfflineNote: View {
    @ObservedObject private var connection = DeviceOnline.shared
    var body: some View {
        if connection.offline {
            Label("You’re offline. What you send goes out later.", systemImage: "wifi.slash")
                .marketFont(size: 13, weight: .medium).foregroundStyle(MarketTheme.ink).padding(.horizontal, 16).padding(.vertical, 8).frame(maxWidth: .infinity)
                .background(MarketTheme.peach).accessibilityElement(children: .combine).accessibilityIdentifier("offlineNote")
        }
    }
}

struct MarketSignerApprovalLink: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.openURL) private var openURL
    var body: some View {
        if let url = store.signerApprovalURL {
            Button("Open signer to approve") { store.signerApprovalURL = nil; openURL(url) }
        }
    }
}

extension View {
    /// A chat opens at its newest message and keeps it in view when the keyboard comes up.
    @ViewBuilder func marketStartsAtEnd() -> some View {
        if #available(iOS 17, macOS 14, *) { defaultScrollAnchor(.bottom) } else { self }
    }
}
