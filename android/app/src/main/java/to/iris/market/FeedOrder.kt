package to.iris.market

/**
 * Cards somebody has seen keep their places. Everything further down may still move, so a new
 * listing turns up right below them instead of at the very end (as on the web).
 */
internal class FeedOrder {
    private var key: String? = null
    private var ids = emptyList<String>()
    private var seen = 0
    private val visible = mutableSetOf<String>()

    fun appeared(id: String) { visible += id; saw(id) }
    fun disappeared(id: String) { saw(id); visible -= id }
    private fun saw(id: String) { seen = maxOf(seen, ids.indexOf(id) + 1) }

    /** A new [key] starts afresh. [leads] names what goes first, before the cards that keep their places. */
    fun <T> arrange(items: List<T>, key: String, id: (T) -> String, leads: (T) -> Boolean): List<T> {
        if (key == this.key) visible.forEach(::saw) else { this.key = key; ids = emptyList(); seen = 0 }
        val remaining = items.associateByTo(LinkedHashMap(), id)
        val kept = ids.take(seen).mapNotNull(remaining::remove)
        val (first, rest) = remaining.values.partition(leads)
        if (kept.isNotEmpty()) seen = first.size + kept.size
        val ordered = first + kept + rest
        ids = ordered.map(id)
        return ordered
    }
}
