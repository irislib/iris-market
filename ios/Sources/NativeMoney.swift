import Foundation

/// Presentation uses the existing cached price rate; the ledger remains exact sats.
enum NativeMoney {
    static func display(sats: UInt64, currency: String, testOnly: Bool, rate: Double?, rateCurrency: String?, stale: Bool = false) -> String {
        if testOnly { return sats.formatted() + " test sats" }
        let currency = currency.uppercased()
        if ["SAT", "SATS"].contains(currency) { return sats.formatted() + " sats" }
        let value: Double
        if currency == "BTC" { value = Double(sats) / 100_000_000 }
        else if sats == 0 { value = 0 }
        else {
            guard let rate, rate.isFinite, rate > 0, rateCurrency?.uppercased() == currency else { return sats.formatted() + " sats" }
            value = Double(sats) * rate
        }
        guard value.isFinite else { return sats.formatted() + " sats" }
        return amount(value, currency) + (stale && sats > 0 ? " · older rate" : "")
    }
    /// One way to write every price, however small.
    static func amount(_ value: Double, _ currency: String) -> String {
        let code = currency.uppercased(), format = NumberFormatter()
        if ["SAT", "SATS", "BTC", "TESTSAT", "TESTSATS"].contains(code) {
            format.numberStyle = .decimal; format.maximumFractionDigits = code == "BTC" ? 8 : 0
            return (format.string(from: NSNumber(value: value)) ?? String(value)) + (code == "BTC" ? " BTC" : code.hasPrefix("TEST") ? " test sats" : " sats")
        }
        format.numberStyle = .currency; format.currencyCode = code
        if value != 0 && (abs(value) < 0.01 || abs(value) < pow(10, -Double(format.maximumFractionDigits)) / 2) { format.maximumFractionDigits = min(8, Int((-log10(abs(value))).rounded(.up)) + 1) } // Two digits that mean something, as on the web.
        return format.string(from: NSNumber(value: value)) ?? "\(value) \(code)"
    }
}
