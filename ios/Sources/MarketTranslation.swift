import SwiftUI
import Translation
#if os(iOS)
import UIKit
#endif

private enum MarketPreferredLanguagesKey: EnvironmentKey {
    static var defaultValue: [String] { Locale.preferredLanguages }
}

private enum MarketDemoModeKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var marketPreferredLanguages: [String] {
        get { self[MarketPreferredLanguagesKey.self] }
        set { self[MarketPreferredLanguagesKey.self] = newValue }
    }
    var marketDemoMode: Bool {
        get { self[MarketDemoModeKey.self] }
        set { self[MarketDemoModeKey.self] = newValue }
    }
}

/// Bounded in-memory cache of completed translations and resolved sources for instant rehydration
/// when `LazyVGrid`/`LazyVStack` recycles views on scroll.
@MainActor
final class MarketTranslationStateCache {
    static let shared = MarketTranslationStateCache()

    struct Entry {
        let source: Locale.Language
        let translated: [AttributedString]?
    }

    private struct Key: Hashable {
        let fields: [AttributedString]
        let target: String
    }

    private var entries: [Key: Entry] = [:]
    private var order: [Key] = []
    private let limit = 256
    #if os(iOS)
    private var memoryWarningObserver: NSObjectProtocol?
    #endif

    private init() {
        #if os(iOS)
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.clear() }
        }
        #endif
    }

    func get(fields: [AttributedString], target: String) -> Entry? {
        entries[Key(fields: fields, target: target)]
    }

    func put(fields: [AttributedString], target: String, source: Locale.Language, translated: [AttributedString]?) {
        let key = Key(fields: fields, target: target)
        if entries[key] == nil {
            if entries.count >= limit, !order.isEmpty {
                let removeCount = limit / 4
                for old in order.prefix(removeCount) { entries.removeValue(forKey: old) }
                order.removeFirst(min(removeCount, order.count))
            }
            order.append(key)
        }
        entries[key] = Entry(source: source, translated: translated)
    }

    func clear() {
        entries.removeAll(keepingCapacity: true)
        order.removeAll(keepingCapacity: true)
    }
}

@available(iOS 18, macOS 15, *)
struct MarketTranslationSettings: View {
    @Environment(\.marketPreferredLanguages) private var preferences
    @AppStorage(MarketLanguages.automaticKey) private var automatic = false
    @AppStorage(MarketLanguages.targetKey) private var target = ""
    @AppStorage(MarketLanguages.readingKey) private var reading = "system"
    @State private var supported: [String] = []
    @State private var expanded = false

    var body: some View {
        let device = preferences.first ?? Locale.current.identifier
        let destination = target.isEmpty ? device : target
        VStack(alignment: .leading, spacing: 14) {
            Label("Translation", systemImage: "character.bubble.fill").font(.subheadline.weight(.semibold))
            Picker("Translate into", selection: $target) {
                Text("Device language (\(MarketLanguages.name(device)))").tag("")
                ForEach(supported, id: \.self) { tag in Text(MarketLanguages.name(tag)).tag(tag) }
            }.pickerStyle(.menu)
            Toggle("Always translate into \(MarketLanguages.name(MarketLanguages.code(destination)))", isOn: $automatic)
            DisclosureGroup("Languages I read", isExpanded: $expanded) {
                let selected = MarketLanguages.reading(reading, target: destination, preferences: preferences)
                let codes = Set(supported.map(MarketLanguages.code)).union(selected)
                    .sorted { MarketLanguages.name($0).localizedCaseInsensitiveCompare(MarketLanguages.name($1)) == .orderedAscending }
                if reading != "system" {
                    Button("Use device languages") { reading = "system" }.font(.caption)
                }
                ForEach(codes.filter { $0 != MarketLanguages.code(destination) }, id: \.self) { code in
                    Toggle(MarketLanguages.name(code), isOn: Binding(get: { selected.contains(code) }, set: { value in
                        var next = MarketLanguages.reading(reading, target: destination, preferences: preferences)
                        if value { next.insert(code) } else { next.remove(code) }
                        reading = next.sorted().joined(separator: ",")
                    }))
                }
            }
        }.padding(20).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 23))
            .task {
                supported = await LanguageAvailability().supportedLanguages.map(\.minimalIdentifier)
                    .sorted { MarketLanguages.name($0).localizedCaseInsensitiveCompare(MarketLanguages.name($1)) == .orderedAscending }
            }
    }
}

struct MarketTranslation<Content: View>: View {
    let fields: [AttributedString]
    var context: String = ""
    @ViewBuilder var content: ([AttributedString]) -> Content

    @Environment(\.marketDemoMode) private var demo
    @Environment(\.marketPreferredLanguages) private var preferences
    @AppStorage(MarketLanguages.automaticKey) private var automatic = false
    @AppStorage(MarketLanguages.targetKey) private var target = ""
    @AppStorage(MarketLanguages.readingKey) private var reading = "system"

    var body: some View {
        if #available(iOS 18, macOS 15, *) {
            let destination = target.isEmpty ? (preferences.first ?? Locale.current.identifier) : target
            let read = MarketLanguages.reading(reading, target: destination, preferences: preferences)
            let input = TranslationInput(fields: fields, context: context, target: destination,
                                         reading: read, automatic: automatic, downloadsAllowed: !demo)
            OnDeviceTranslation(input: input, content: content).id(input)
        } else {
            content(fields)
        }
    }
}

private struct TranslationInput: Hashable {
    let fields: [AttributedString]
    let context: String
    let target: String
    let reading: Set<String>
    let automatic: Bool
    let downloadsAllowed: Bool
}

@available(iOS 18, macOS 15, *)
private struct OnDeviceTranslation<Content: View>: View {
    let input: TranslationInput
    let content: ([AttributedString]) -> Content
    @AppStorage(MarketLanguages.automaticKey) private var automatic = false
    @State private var source: Locale.Language?
    @State private var configuration: TranslationSession.Configuration?
    @State private var translated: [AttributedString]?
    @State private var showingOriginal = false
    @State private var failed = false

    init(input: TranslationInput, content: @escaping ([AttributedString]) -> Content) {
        self.input = input
        self.content = content
        let cached = MarketTranslationStateCache.shared.get(fields: input.fields, target: input.target)
        let validSource = cached.flatMap { entry -> Locale.Language? in
            let code = MarketLanguages.code(entry.source.minimalIdentifier)
            return code != MarketLanguages.code(input.target) && !input.reading.contains(code) ? entry.source : nil
        }
        _source = State(initialValue: validSource)
        _translated = State(initialValue: validSource != nil ? cached?.translated : nil)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            content(showingOriginal ? input.fields : (translated ?? input.fields))
            if let source {
                if let translated {
                    Button(showingOriginal ? "Show translation" : "Show original") { showingOriginal.toggle() }
                        .accessibilityValue(showingOriginal ? "Original" : "Translated from \(MarketLanguages.name(source.minimalIdentifier))")
                        .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                    if !input.automatic && !showingOriginal && translated != input.fields {
                        Button("Always translate into \(MarketLanguages.name(MarketLanguages.code(input.target)))") {
                            automatic = true
                        }.buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                    }
                } else if configuration == nil {
                    Button(failed ? "Retry translation" : "Translate") { start(source) }
                        .accessibilityLabel(failed ? "Retry translation" : "Translate from \(MarketLanguages.name(source.minimalIdentifier))")
                        .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                }
            }
        }.task {
            if let cached = MarketTranslationStateCache.shared.get(fields: input.fields, target: input.target) {
                let code = MarketLanguages.code(cached.source.minimalIdentifier)
                if code != MarketLanguages.code(input.target) && !input.reading.contains(code) {
                    if source == nil { source = cached.source }
                    if translated == nil, let cachedTranslated = cached.translated { translated = cachedTranslated }
                    if translated != nil { return }
                }
            }
            let text = String((input.context.isEmpty ? input.fields.map { String($0.characters) }.joined(separator: "\n") : input.context).prefix(1400))
            guard let resolved = await MarketLanguageWorker.shared.detect(
                contentKey: text,
                target: input.target,
                reading: input.reading,
                downloadsAllowed: input.downloadsAllowed
            ), !Task.isCancelled else { return }
            source = resolved.source
            MarketTranslationStateCache.shared.put(fields: input.fields, target: input.target, source: resolved.source, translated: translated)
            // Scrolling never initiates a model download. A tap can open Apple's consent sheet.
            if input.automatic && resolved.status == .installed && translated == nil { start(resolved.source) }
        }
        .translationTask(configuration) { session in
            do {
                let document = await MarketLanguageWorker.shared.tokenize(input.fields)
                let result = try await document.translated(using: session)
                try Task.checkCancellation()
                translated = result
                if let source {
                    MarketTranslationStateCache.shared.put(fields: input.fields, target: input.target, source: source, translated: result)
                    await MarketLanguageWorker.shared.markInstalled(source: source, target: input.target)
                }
            } catch {
                if !Task.isCancelled { failed = true }
            }
            if !Task.isCancelled { configuration = nil }
        }
        .onDisappear {
            configuration = nil
        }
    }

    private func start(_ source: Locale.Language) {
        failed = false
        configuration = .init(source: source, target: Locale.Language(identifier: input.target))
    }
}
