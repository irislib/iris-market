import SwiftUI
import CryptoKit
import Translation
#if os(iOS)
import UIKit
#endif

struct MarketTranslationPreferences: Equatable, Hashable {
    let target: String
    let targetCode: String
    let reading: Set<String>
    let automatic: Bool
    let downloadsAllowed: Bool

    static func resolve(preferredLanguages: [String], target: String, reading: String, automatic: Bool, demo: Bool) -> Self {
        let destination = target.isEmpty ? (preferredLanguages.first ?? Locale.current.identifier) : target
        return Self(
            target: destination,
            targetCode: MarketLanguages.code(destination),
            reading: MarketLanguages.reading(reading, target: destination, preferences: preferredLanguages),
            automatic: automatic,
            downloadsAllowed: !demo
        )
    }
}

private enum MarketPreferredLanguagesKey: EnvironmentKey {
    static var defaultValue: [String] { Locale.preferredLanguages }
}

private enum MarketDemoModeKey: EnvironmentKey {
    static let defaultValue = false
}

private enum MarketTranslationPreferencesKey: EnvironmentKey {
    static var defaultValue: MarketTranslationPreferences {
        MarketTranslationPreferences.resolve(
            preferredLanguages: Locale.preferredLanguages,
            target: "",
            reading: "system",
            automatic: false,
            demo: false
        )
    }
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
    var marketTranslationPreferences: MarketTranslationPreferences {
        get { self[MarketTranslationPreferencesKey.self] }
        set { self[MarketTranslationPreferencesKey.self] = newValue }
    }
}

/// Bounded in-memory cache of completed translations and resolved outcomes (including negative
/// same-language / undetermined outcomes) for instant rehydration when lazy lists recycle views.
@MainActor
final class MarketTranslationStateCache {
    static let shared = MarketTranslationStateCache()

    enum Entry {
        case none
        case resolved(source: Locale.Language, installed: Bool, translated: [AttributedString]?)
    }

    struct Key: Hashable {
        let fieldsDigest: SHA256.Digest
        let sampleDigest: SHA256.Digest
        let target: String
        let reading: Set<String>
        let downloadsAllowed: Bool
    }

    private var entries: [Key: Entry] = [:]
    private var order: [Key] = []
    private let limit = 512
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

    func get(_ key: Key) -> Entry? {
        entries[key]
    }

    func put(_ key: Key, entry: Entry) {
        if entries[key] == nil {
            if entries.count >= limit, !order.isEmpty {
                let removeCount = limit / 4
                for old in order.prefix(removeCount) { entries.removeValue(forKey: old) }
                order.removeFirst(min(removeCount, order.count))
            }
            order.append(key)
        }
        entries[key] = entry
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

    @Environment(\.marketTranslationPreferences) private var prefs

    var body: some View {
        if #available(iOS 18, macOS 15, *) {
            let truncatedContext = context.isEmpty ? "" : String(context.prefix(1400))
            let plainText: String = {
                if fields.count == 1 { return String(fields[0].characters) }
                return fields.map { String($0.characters) }.joined(separator: "\n")
            }()
            let sample = truncatedContext.isEmpty ? String(plainText.prefix(1400)) : truncatedContext
            let fieldsDigest = SHA256.hash(data: Data(plainText.utf8))
            let sampleDigest = sample == plainText ? fieldsDigest : SHA256.hash(data: Data(sample.utf8))
            let cacheKey = MarketTranslationStateCache.Key(
                fieldsDigest: fieldsDigest,
                sampleDigest: sampleDigest,
                target: prefs.target,
                reading: prefs.reading,
                downloadsAllowed: prefs.downloadsAllowed
            )
            let input = TranslationInput(
                fields: fields,
                sample: sample,
                cacheKey: cacheKey,
                prefs: prefs
            )
            OnDeviceTranslation(input: input, content: content).id(TranslationViewID(cacheKey: cacheKey, automatic: prefs.automatic))
        } else {
            content(fields)
        }
    }
}

private struct TranslationViewID: Hashable {
    let cacheKey: MarketTranslationStateCache.Key
    let automatic: Bool
}

private struct TranslationInput {
    let fields: [AttributedString]
    let sample: String
    let cacheKey: MarketTranslationStateCache.Key
    let prefs: MarketTranslationPreferences
}

@available(iOS 18, macOS 15, *)
private struct OnDeviceTranslation<Content: View>: View {
    let input: TranslationInput
    let content: ([AttributedString]) -> Content
    @State private var source: Locale.Language?
    @State private var configuration: TranslationSession.Configuration?
    @State private var translated: [AttributedString]?
    @State private var showingOriginal = false
    @State private var failed = false
    @State private var cachedInstalled = false
    @State private var resolved = false

    init(input: TranslationInput, content: @escaping ([AttributedString]) -> Content) {
        self.input = input
        self.content = content
        if let cached = MarketTranslationStateCache.shared.get(input.cacheKey) {
            switch cached {
            case .none:
                _source = State(initialValue: nil)
                _translated = State(initialValue: nil)
                _cachedInstalled = State(initialValue: false)
                _resolved = State(initialValue: true)
            case .resolved(let source, let installed, let translated):
                _source = State(initialValue: source)
                _translated = State(initialValue: translated)
                _cachedInstalled = State(initialValue: installed)
                _resolved = State(initialValue: true)
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            content(showingOriginal ? input.fields : (translated ?? input.fields))
            if let source {
                if let translated {
                    Button(showingOriginal ? "Show translation" : "Show original") { showingOriginal.toggle() }
                        .accessibilityValue(showingOriginal ? "Original" : "Translated from \(MarketLanguages.name(source.minimalIdentifier))")
                        .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                    if !input.prefs.automatic && !showingOriginal && translated != input.fields {
                        Button("Always translate into \(MarketLanguages.name(input.prefs.targetCode))") {
                            UserDefaults.standard.set(true, forKey: MarketLanguages.automaticKey)
                        }.buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                    }
                } else if configuration == nil {
                    Button(failed ? "Retry translation" : "Translate") { start(source) }
                        .accessibilityLabel(failed ? "Retry translation" : "Translate from \(MarketLanguages.name(source.minimalIdentifier))")
                        .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                }
            }
        }.task {
            if resolved {
                if input.prefs.automatic, let source, cachedInstalled, translated == nil {
                    start(source)
                }
                return
            }
            if let cached = MarketTranslationStateCache.shared.get(input.cacheKey) {
                resolved = true
                switch cached {
                case .none:
                    return
                case .resolved(let cachedSource, let installed, let cachedTranslated):
                    source = cachedSource
                    cachedInstalled = installed
                    translated = cachedTranslated
                    if input.prefs.automatic && installed && cachedTranslated == nil { start(cachedSource) }
                    return
                }
            }
            let outcome = await MarketLanguageWorker.shared.detect(
                contentKey: input.sample,
                contentDigest: input.cacheKey.sampleDigest,
                target: input.prefs.target,
                targetCode: input.prefs.targetCode,
                reading: input.prefs.reading,
                downloadsAllowed: input.prefs.downloadsAllowed
            )
            guard !Task.isCancelled else { return }
            resolved = true
            guard let outcome else {
                MarketTranslationStateCache.shared.put(input.cacheKey, entry: .none)
                return
            }
            let installed = outcome.status == .installed
            source = outcome.source
            cachedInstalled = installed
            MarketTranslationStateCache.shared.put(input.cacheKey, entry: .resolved(source: outcome.source, installed: installed, translated: translated))
            // Scrolling never initiates a model download. A tap can open Apple's consent sheet.
            if input.prefs.automatic && installed && translated == nil { start(outcome.source) }
        }
        .translationTask(configuration) { session in
            do {
                let document = await MarketLanguageWorker.shared.tokenize(input.fields)
                let result = try await document.translated(using: session)
                try Task.checkCancellation()
                translated = result
                cachedInstalled = true
                if let source {
                    MarketTranslationStateCache.shared.put(input.cacheKey, entry: .resolved(source: source, installed: true, translated: result))
                    await MarketLanguageWorker.shared.markInstalled(source: source, target: input.prefs.target)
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
        configuration = .init(source: source, target: Locale.Language(identifier: input.prefs.target))
    }
}
