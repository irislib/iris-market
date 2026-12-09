import Foundation

struct MarketListingSpec: Decodable, Hashable {
    let name: String
    let value: String
}

struct MarketVariationAxisOption: Decodable, Hashable, Identifiable {
    let value: String
    let listingId: String
    let selected: Bool
    var id: String { value }
}

struct MarketVariationAxis: Decodable, Hashable, Identifiable {
    let name: String
    let options: [MarketVariationAxisOption]
    var id: String { name }
}
