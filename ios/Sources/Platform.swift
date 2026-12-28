import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Small presentation adapters shared by the iOS and macOS targets.
enum MarketPlatform {
    #if os(macOS)
    /// Nearly the whole screen, as a photo is opened to be seen large.
    static var photoWindow: CGSize {
        let space = (NSApp.keyWindow?.screen ?? NSScreen.main)?.visibleFrame.size ?? CGSize(width: 1200, height: 800)
        return CGSize(width: (space.width * 0.85).rounded(), height: (space.height * 0.85).rounded())
    }
    #endif
    static func copyToClipboard(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }

    static func copyPaymentToClipboard(_ token: String) {
        #if os(macOS)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        let item = NSPasteboardItem()
        item.setString(token, forType: .string)
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
        pasteboard.writeObjects([item])
        let changeCount = pasteboard.changeCount
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) {
            if NSPasteboard.general.changeCount == changeCount {
                NSPasteboard.general.clearContents()
            }
        }
        #else
        UIPasteboard.general.setItems([["public.utf8-plain-text": token]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
        #endif
    }

    static func openExternalURL(_ url: URL) {
        #if os(macOS)
        NSWorkspace.shared.open(url)
        #else
        UIApplication.shared.open(url)
        #endif
    }
}

extension View {
    /// The page's own color behind the title, also above web content.
    @ViewBuilder func marketPlainBar() -> some View {
        #if os(macOS)
        self
        #else
        toolbarBackground(MarketTheme.paper, for: .navigationBar)
        #endif
    }
    @ViewBuilder func marketInlineTitle() -> some View {
        #if os(macOS)
        self
        #else
        navigationBarTitleDisplayMode(.inline)
        #endif
    }

    @ViewBuilder func marketNoAutocapitalization() -> some View {
        #if os(macOS)
        self
        #else
        textInputAutocapitalization(.never)
        #endif
    }

    @ViewBuilder func marketDecimalKeyboard() -> some View {
        #if os(macOS)
        self
        #else
        keyboardType(.decimalPad)
        #endif
    }

    @ViewBuilder func marketURLKeyboard() -> some View {
        #if os(macOS)
        self
        #else
        keyboardType(.URL)
        #endif
    }

    /// The page has room to scroll only once the keyboard stands there.
    @ViewBuilder func marketKeyboardShown(_ action: @escaping () -> Void) -> some View {
        #if os(macOS)
        self
        #else
        onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { _ in action() }
        #endif
    }

    @ViewBuilder func marketKeyboardDismissal() -> some View {
        #if os(macOS)
        self
        #else
        scrollDismissesKeyboard(.interactively)
        #endif
    }

    @ViewBuilder func marketWindowFrame() -> some View {
        #if os(macOS)
        frame(minWidth: 720, minHeight: 600)
        #else
        self
        #endif
    }

    @ViewBuilder func marketSheetFrame() -> some View {
        #if os(macOS)
        frame(minWidth: 480, idealWidth: 580, minHeight: 540, idealHeight: 660)
        #else
        self
        #endif
    }
}
