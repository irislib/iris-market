import Foundation

struct PersonalHomeSummary: Decodable, Equatable {
    let stage: String
    let engaged: Int
    let purchases: Int
    let categories: Int
    let trainMs: Double
    let hasData: Bool

    func statusText(enabled: Bool) -> String {
        if !enabled { return "Off. Home uses public social connections, freshness and location." }
        if !hasData { return "Learns locally from listings you open, save or order. Never leaves this device." }
        let noun = engaged == 1 ? "listing" : "listings"
        if stage == "personalized" {
            let cats = categories == 1 ? "category" : "categories"
            return "Based on \(engaged) \(noun) in \(categories) \(cats). This stays on your device."
        }
        if stage == "prior" {
            return "Based on \(engaged) \(noun) you opened, saved or ordered. It learns more as you go."
        }
        return "\(engaged) \(noun) so far. It starts after you open 2, or save or order 1."
    }
}
