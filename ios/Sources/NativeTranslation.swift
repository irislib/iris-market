import Foundation
import CryptoKit
import NaturalLanguage
import Translation

enum MarketLanguages {
    static let automaticKey = "market.translation.automatic"
    static let targetKey = "market.translation.target"
    static let readingKey = "market.translation.reading"

    static func name(_ tag: String) -> String { Locale.current.localizedString(forIdentifier: tag) ?? tag }

    static func code(_ tag: String) -> String {
        let language = Locale.Language(identifier: tag)
        let base = language.languageCode?.identifier ?? tag.lowercased()
        if let script = language.script, script != Locale.Language(identifier: base).script {
            return base + "-" + script.identifier
        }
        return base
    }

    static func reading(_ stored: String, target: String, preferences: [String] = Locale.preferredLanguages) -> Set<String> {
        let tags = stored == "system" ? preferences : stored.split(separator: ",").map(String.init)
        return Set(tags.map(code)).subtracting([code(target)])
    }

    static func source(for sample: String, target: String, reading: Set<String>) -> Locale.Language? {
        let recognizer = NLLanguageRecognizer()
        guard let raw = detectLanguageTag(in: sample, using: recognizer) else { return nil }
        return resolveSource(detectedRaw: raw, target: target, reading: reading)
    }

    static func detectLanguageTag(in sample: String, using recognizer: NLLanguageRecognizer) -> String? {
        let letters = sample.unicodeScalars.filter(CharacterSet.letters.contains)
        guard letters.count >= 5 else { return nil }
        recognizer.reset()
        recognizer.processString(sample)
        guard let best = recognizer.languageHypotheses(withMaximum: 1).first, best.value >= 0.75 else { return nil }
        let source = code(best.key.rawValue)
        if letters.count < 12 && sample.split(whereSeparator: { !$0.isLetter }).count < 2 &&
            !["zh", "ja", "ko", "th"].contains(Locale.Language(identifier: source).languageCode?.identifier ?? "") { return nil }
        return best.key.rawValue
    }

    static func resolveSource(detectedRaw: String, target: String, reading: Set<String>) -> Locale.Language? {
        resolveSource(detectedRaw: detectedRaw, targetCode: code(target), reading: reading)
    }

    static func resolveSource(detectedRaw: String, targetCode: String, reading: Set<String>) -> Locale.Language? {
        let source = code(detectedRaw)
        guard source != targetCode, !reading.contains(source) else { return nil }
        return Locale.Language(identifier: detectedRaw)
    }
}

/// Dedicated background actor for regex tokenization, language identification, and availability caching
/// so scrolling cards and chat rows never run NLLanguageRecognizer or regex passes on `@MainActor`.
actor MarketLanguageWorker {
    static let shared = MarketLanguageWorker()

    private enum CachedDetection {
        case undetermined
        case language(String)
    }

    private struct AvailabilityKey: Hashable {
        let source: String
        let target: String
    }

    private let recognizer = NLLanguageRecognizer()
    private var detectedCache: [SHA256.Digest: CachedDetection] = [:]
    private var detectedOrder: [SHA256.Digest] = []
    private let detectedLimit = 512

    private var availabilityCache: [AvailabilityKey: Any] = [:]
    private var availabilityLocaleID = ""
    private let availabilityLimit = 128

    func invalidateAvailability() {
        if #available(iOS 18, macOS 15, *) {
            availabilityCache.removeAll(keepingCapacity: true)
        }
        availabilityLocaleID = Locale.current.identifier
    }

    private func detectRawTag(for contentKey: String, digest: SHA256.Digest) -> String? {
        if let cached = detectedCache[digest] {
            if case .language(let tag) = cached { return tag }
            return nil
        }
        let sample = MarketTranslationDocument([AttributedString(contentKey)]).pieces
            .flatMap { $0 }
            .filter(\.translate)
            .map(\.text)
            .joined(separator: " ")
        let raw = MarketLanguages.detectLanguageTag(in: sample, using: recognizer)
        if detectedCache.count >= detectedLimit, !detectedOrder.isEmpty {
            let removeCount = detectedLimit / 4
            for old in detectedOrder.prefix(removeCount) {
                detectedCache.removeValue(forKey: old)
            }
            detectedOrder.removeFirst(min(removeCount, detectedOrder.count))
        }
        detectedCache[digest] = raw.map(CachedDetection.language) ?? .undetermined
        detectedOrder.append(digest)
        return raw
    }

    @available(iOS 18, macOS 15, *)
    func markInstalled(source: Locale.Language, target: String) {
        let targetLang = Locale.Language(identifier: target)
        let key = AvailabilityKey(source: source.minimalIdentifier, target: targetLang.minimalIdentifier)
        availabilityCache[key] = LanguageAvailability.Status.installed
    }

    @available(iOS 18, macOS 15, *)
    func detect(contentKey: String, contentDigest: SHA256.Digest? = nil, target: String, targetCode: String? = nil, reading: Set<String>, downloadsAllowed: Bool) async -> (source: Locale.Language, status: LanguageAvailability.Status)? {
        let digest = contentDigest ?? SHA256.hash(data: Data(contentKey.utf8))
        let resolvedTargetCode = targetCode ?? MarketLanguages.code(target)
        guard let raw = detectRawTag(for: contentKey, digest: digest),
              let detected = MarketLanguages.resolveSource(detectedRaw: raw, targetCode: resolvedTargetCode, reading: reading) else { return nil }
        let currentLocale = Locale.current.identifier
        if availabilityLocaleID != currentLocale {
            availabilityCache.removeAll(keepingCapacity: true)
            availabilityLocaleID = currentLocale
        }
        let targetLang = Locale.Language(identifier: target)
        let availKey = AvailabilityKey(source: detected.minimalIdentifier, target: targetLang.minimalIdentifier)
        let status: LanguageAvailability.Status
        if let cached = availabilityCache[availKey] as? LanguageAvailability.Status {
            status = cached
        } else {
            let queried = await LanguageAvailability().status(from: detected, to: targetLang)
            if availabilityCache.count >= availabilityLimit {
                availabilityCache.removeAll(keepingCapacity: true)
            }
            availabilityCache[availKey] = queried
            status = queried
        }
        guard status == .installed || (status == .supported && downloadsAllowed) else { return nil }
        return (detected, status)
    }

    func tokenize(_ fields: [AttributedString]) -> MarketTranslationDocument {
        MarketTranslationDocument(fields)
    }
}

// The translator receives prose only. Link targets, payment tokens and numeric identifiers
// keep their original spelling; only markup already present in the source is reapplied.
struct MarketTranslationDocument {
    struct Piece {
        let text: String
        let attributes: AttributeContainer
        let translate: Bool
    }
    private static let protected = try! NSRegularExpression(
        pattern: #"(?i)(?:[a-z][a-z0-9+.-]*://|nostr:|lightning:|bitcoin:|mailto:|cashu[ab]|ln(?:bc|tb|bcrt)\d|(?:npub|nsec|nprofile|note|nevent|naddr|ncryptsec)1)[^\s]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b[\p{L}\d_-]*\d[\p{L}\d_.,:/-]*|[\da-f]{32,}"#
    )
    let pieces: [[Piece]]
    init(_ fields: [AttributedString]) {
        pieces = fields.map { field in
            field.runs.flatMap { run -> [Piece] in
                let text = String(field[run.range].characters)
                let source = text as NSString
                var parts: [Piece] = []
                func append(_ value: String, prose: Bool) {
                    guard !value.isEmpty else { return }
                    parts.append(Piece(text: value, attributes: run.attributes, translate: prose && value.unicodeScalars.contains(where: CharacterSet.letters.contains)))
                }
                // Keep whitespace around protected spans when models trim their input.
                func appendProse(_ range: NSRange) {
                    let value = source.substring(with: range)
                    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty, let content = value.range(of: trimmed) else { append(value, prose: false); return }
                    append(String(value[..<content.lowerBound]), prose: false)
                    append(trimmed, prose: true)
                    append(String(value[content.upperBound...]), prose: false)
                }
                var start = 0
                for match in Self.protected.matches(in: text, range: NSRange(location: 0, length: source.length)) {
                    appendProse(NSRange(location: start, length: match.range.location - start))
                    append(source.substring(with: match.range), prose: false)
                    start = NSMaxRange(match.range)
                }
                appendProse(NSRange(location: start, length: source.length - start))
                return parts
            }
        }
    }

    @available(iOS 18, macOS 15, *)
    func translated(using session: TranslationSession) async throws -> [AttributedString] {
        let requests = pieces.flatMap { $0 }.filter(\.translate).enumerated().map {
            TranslationSession.Request(sourceText: $0.element.text, clientIdentifier: String($0.offset))
        }
        let responses = try await session.translations(from: requests)
        var replacements: [Int: String] = [:]
        for response in responses {
            if let id = response.clientIdentifier.flatMap(Int.init), !response.targetText.isEmpty { replacements[id] = response.targetText }
        }
        guard requests.count == replacements.count else { throw CocoaError(.coderValueNotFound) }
        var index = 0
        return pieces.map { field in
            field.reduce(into: AttributedString()) { result, part in
                let text = part.translate ? replacements[index] ?? part.text : part.text
                if part.translate { index += 1 }
                result += AttributedString(text, attributes: part.attributes)
            }
        }
    }
}
