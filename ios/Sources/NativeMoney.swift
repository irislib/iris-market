import Foundation

/// Presentation uses the existing cached price rate; the ledger remains exact sats.
enum NativeMoney {
    private struct FormatterKey: Hashable {
        let style: Int
        let currencyCode: String
        let fractionDigits: Int?
    }
    private static let formatterLock = NSLock()
    private static var cachedLocaleID = ""
    private static var formatters: [FormatterKey: NumberFormatter] = [:]
    private static let readablePattern = try! NSRegularExpression(pattern: #"^(\d+\.?\d*|\.\d+|\d+,(\d{0,2}|\d{4,})|0,\d{3})$"#)

    private static func resetFormattersIfLocaleChanged() {
        let localeID = Locale.current.identifier
        if cachedLocaleID != localeID || formatters.count > 128 {
            formatters.removeAll(keepingCapacity: true)
            cachedLocaleID = localeID
        }
    }

    static func decimal(_ value: Double, maxFractionDigits: Int = 2) -> String? {
        formatterLock.lock()
        defer { formatterLock.unlock() }
        resetFormattersIfLocaleChanged()
        let key = FormatterKey(style: Int(NumberFormatter.Style.decimal.rawValue), currencyCode: "", fractionDigits: maxFractionDigits)
        let formatter: NumberFormatter
        if let cached = formatters[key] {
            formatter = cached
        } else {
            let created = NumberFormatter()
            created.numberStyle = .decimal
            created.maximumFractionDigits = maxFractionDigits
            formatters[key] = created
            formatter = created
        }
        return formatter.string(from: NSNumber(value: value))
    }

    private static func currencyString(_ value: Double, code: String) -> String? {
        formatterLock.lock()
        defer { formatterLock.unlock() }
        resetFormattersIfLocaleChanged()
        let baseKey = FormatterKey(style: Int(NumberFormatter.Style.currency.rawValue), currencyCode: code, fractionDigits: nil)
        let base: NumberFormatter
        if let cached = formatters[baseKey] {
            base = cached
        } else {
            let created = NumberFormatter()
            created.numberStyle = .currency
            created.currencyCode = code
            formatters[baseKey] = created
            base = created
        }
        let defaultDigits = base.maximumFractionDigits
        let needsExtraDigits = value != 0 && (abs(value) < 0.01 || abs(value) < pow(10, -Double(defaultDigits)) / 2)
        if !needsExtraDigits {
            return base.string(from: NSNumber(value: value))
        }
        let targetDigits = min(8, Int((-log10(abs(value))).rounded(.up)) + 1)
        let key = FormatterKey(style: Int(NumberFormatter.Style.currency.rawValue), currencyCode: code, fractionDigits: targetDigits)
        let formatter: NumberFormatter
        if let cached = formatters[key] {
            formatter = cached
        } else {
            let created = NumberFormatter()
            created.numberStyle = .currency
            created.currencyCode = code
            created.maximumFractionDigits = targetDigits
            formatters[key] = created
            formatter = created
        }
        return formatter.string(from: NSNumber(value: value))
    }

    /// The same prices the market itself reads: `18,50` and `1 200` are fine, but `1,200` is a thousand to some and one to others.
    static func readable(_ text: String) -> Bool {
        let price = text.filter { !$0.isWhitespace }
        guard !price.isEmpty else { return true }
        guard price.count <= 24 else { return false }
        let range = NSRange(price.startIndex..., in: price)
        return readablePattern.firstMatch(in: price, range: range) != nil
    }
    static func sats(_ value: UInt64, test: Bool = false) -> String { value.formatted() + (test ? " test sat" : " sat") + (value == 1 ? "" : "s") }
    static func display(sats: UInt64, currency: String, testOnly: Bool, rate: Double?, rateCurrency: String?, stale: Bool = false) -> String {
        if testOnly { return self.sats(sats, test: true) }
        let currency = currency.uppercased()
        if ["SAT", "SATS"].contains(currency) { return self.sats(sats) }
        let value: Double
        if currency == "BTC" { value = Double(sats) / 100_000_000 }
        else if sats == 0 { value = 0 }
        else {
            guard let rate, rate.isFinite, rate > 0, rateCurrency?.uppercased() == currency else { return self.sats(sats) }
            value = Double(sats) * rate
        }
        guard value.isFinite else { return self.sats(sats) }
        return amount(value, currency) + (stale && sats > 0 ? " · older rate" : "")
    }
    /// One way to write every price, however small.
    static func amount(_ value: Double, _ currency: String) -> String {
        let code = currency.uppercased()
        if ["SAT", "SATS", "BTC", "TESTSAT", "TESTSATS"].contains(code) {
            let formatted = decimal(value, maxFractionDigits: code == "BTC" ? 8 : 0) ?? String(value)
            return formatted + (code == "BTC" ? " BTC" : (code.hasPrefix("TEST") ? " test sat" : " sat") + (value == 1 ? "" : "s"))
        }
        return currencyString(value, code: code) ?? "\(value) \(code)"
    }
}
