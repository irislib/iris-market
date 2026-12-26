private struct Card: Identifiable { let id: String }

@main struct FeedOrderChecks {
    static func main() {
        let order = FeedOrder()
        func show(_ items: String, key: String = "home", mine: String = "") -> String {
            order.arrange(items.map { Card(id: String($0)) }, key: key) { mine.contains($0.id) }.map(\.id).joined()
        }
        precondition(show("abcdef") == "abcdef")
        "ab".forEach { order.appeared(String($0)) }
        precondition(show("xbacdef") == "abxcdef", "a better match goes right below what was seen")
        "abx".forEach { order.disappeared(String($0)) }
        order.appeared("c")
        precondition(show("yfedcxba") == "abxcyfed", "what was scrolled past stays too")
        precondition(show("yfedcba") == "abcyfed", "one that is gone leaves no gap")
        precondition(show("yfedmcba", mine: "m") == "mabcyfed", "an own new listing comes first")
        precondition(show("yfedcbam", mine: "m") == "mabcyfed", "and stays there")
        precondition(show("nmabcyfed", key: "refreshed", mine: "m") == "mnabcyfed", "a fresh list starts over")
        precondition(show("xmnabcyfed", key: "refreshed") == "mnabcxyfed", "the cards still on screen hold their places again")
        let unseen = FeedOrder()
        _ = unseen.arrange([Card(id: "a"), Card(id: "b")], key: "home") { _ in false }
        precondition(unseen.arrange([Card(id: "b"), Card(id: "a")], key: "home") { _ in false }.map(\.id) == ["b", "a"], "nothing seen moves freely")
        print("Feed order: 9 checks passed")
    }
}
