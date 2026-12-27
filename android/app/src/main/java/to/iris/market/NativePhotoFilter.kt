package to.iris.market

/** Presentation-only entry-feed preference; saved/profile projections remain complete. */
object NativePhotoFilter {
    /** Nothing is missing yet while listings are on their way, or still being chosen for Home. A typed search says so itself. */
    fun loading(underway: Boolean, searching: Boolean, browsing: Boolean): Boolean = if (searching) browsing else underway
    /** A round of loading goes on until its end was seen, whatever other news the status shows meanwhile. */
    fun underway(before: Boolean, status: String): Boolean = when {
        status == "Connected" || status.startsWith("Offline") || status.startsWith("Could not connect") -> false
        status.startsWith("Opening") || status == "Connecting" || status == "Refreshing" -> true
        else -> before
    }
    /** The automatic default gives way when nothing has a photo, so the first page is never empty because of it. */
    fun resolved(choice: Boolean?, loading: Boolean, anyPhotos: () -> Boolean): Boolean? =
        choice ?: if (loading || anyPhotos()) null else false
    fun wantsPhotos(choice: Boolean?, query: String, side: String, map: Boolean): Boolean =
        choice ?: (!map && query.isBlank() && side == "offer")
    fun includes(imageURL: String?, choice: Boolean?, query: String, side: String, map: Boolean, photoless: Boolean = false): Boolean =
        // Bitcoin, rides and deliveries are offered without a photo, and nobody should miss their own listing.
        (photoless && choice == null) || !wantsPhotos(choice,query,side,map) || !imageURL.isNullOrEmpty()
}
