import Foundation

/// Cards somebody has seen keep their places. Everything further down may still move, so a new
/// listing turns up right below them instead of at the very end (as on the web).
final class FeedOrder {
    private var key: String?
    private var ids: [String] = []
    private var indexByID: [String: Int] = [:]
    private var seen = 0
    private var visible: Set<String> = []

    func appeared(_ id: String) { visible.insert(id); saw(id) }
    func disappeared(_ id: String) { saw(id); visible.remove(id) }
    private func saw(_ id: String) { if let index = indexByID[id] { seen = max(seen, index + 1) } }

    /// A new `key` starts afresh. `leads` names what goes first, before the cards that keep their places.
    func arrange<Item: Identifiable>(_ items: [Item], key: String, leads: (Item) -> Bool) -> [Item] where Item.ID == String {
        if key == self.key { visible.forEach(saw) } else { self.key = key; ids = []; indexByID = [:]; seen = 0 }
        let byID = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let kept = ids.prefix(seen).compactMap { byID[$0] }, keptIDs = Set(kept.map(\.id))
        let rest = items.filter { !keptIDs.contains($0.id) }, first = rest.filter(leads)
        if !kept.isEmpty { seen = first.count + kept.count }
        let ordered = first + kept + rest.filter { !leads($0) }
        ids = ordered.map(\.id)
        var lookup: [String: Int] = [:]
        lookup.reserveCapacity(ids.count)
        for (index, id) in ids.enumerated() { lookup[id] = index }
        indexByID = lookup
        return ordered
    }
}
