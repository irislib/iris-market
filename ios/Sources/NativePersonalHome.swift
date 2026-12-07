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
            return "Personalized locally from \(engaged) \(noun) across \(categories) \(cats)."
        }
        if stage == "prior" {
            return "Using local taste from \(engaged) \(noun); adapts weights further as you browse or order."
        }
        return "Recorded \(engaged) local \(noun) so far; activates after 2 opens or 1 save/order."
    }
}
