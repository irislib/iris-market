import Foundation

@main struct NativeVariationsChecks {
    static func main() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase

        let spec = try decoder.decode(MarketListingSpec.self, from: Data(#"{"name":"Size","value":"M"}"#.utf8))
        precondition(spec.name == "Size" && spec.value == "M")

        let axisJSON = """
        {
          "name": "Size",
          "options": [
            {"value": "S", "listing_id": "abc:hoodie-s-charcoal", "selected": false},
            {"value": "M", "listing_id": "abc:hoodie-m-charcoal", "selected": true}
          ]
        }
        """
        let axis = try decoder.decode(MarketVariationAxis.self, from: Data(axisJSON.utf8))
        precondition(axis.name == "Size")
        precondition(axis.options.count == 2)
        precondition(axis.options[0].listingId == "abc:hoodie-s-charcoal" && !axis.options[0].selected)
        precondition(axis.options[1].listingId == "abc:hoodie-m-charcoal" && axis.options[1].selected)

        print("Native variations: 5 decoding checks passed")
    }
}
