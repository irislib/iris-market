import Foundation

@main struct NativePersonalHomeChecks {
    static func main() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase

        let summaryJSON = #"{"stage":"personalized","engaged":12,"purchases":2,"categories":3,"train_ms":0.8,"has_data":true}"#
        let summary = try decoder.decode(PersonalHomeSummary.self, from: Data(summaryJSON.utf8))
        precondition(summary.stage == "personalized" && summary.engaged == 12 && summary.purchases == 2 && summary.categories == 3 && summary.hasData)
        precondition(summary.statusText(enabled: false) == "Off. Home uses public social connections, freshness and location.")
        precondition(summary.statusText(enabled: true) == "Personalized locally from 12 listings across 3 categories.")

        let empty = PersonalHomeSummary(stage: "insufficient-data", engaged: 0, purchases: 0, categories: 0, trainMs: 0, hasData: false)
        precondition(empty.statusText(enabled: true) == "Learns locally from listings you open, save or order. Never leaves this device.")

        let one = PersonalHomeSummary(stage: "insufficient-data", engaged: 1, purchases: 0, categories: 1, trainMs: 0, hasData: true)
        precondition(one.statusText(enabled: true) == "Recorded 1 local listing so far; activates after 2 opens or 1 save/order.")

        let prior = PersonalHomeSummary(stage: "prior", engaged: 3, purchases: 1, categories: 2, trainMs: 0, hasData: true)
        precondition(prior.statusText(enabled: true) == "Using local taste from 3 listings; adapts weights further as you browse or order.")

        print("Native personal home: 6 decoding and status checks passed")
    }
}
